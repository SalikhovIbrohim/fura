import type pg from "pg";
import { withTransaction } from "./db.js";

export const ROLES = ["admin", "owner", "driver", "office"] as const;
export type Role = (typeof ROLES)[number];

export const LANGS = ["ru", "uz"] as const;
export type Lang = (typeof LANGS)[number];

export const NAME_MAX_LENGTH = 100;

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/** A member of a company as the API shows one. `telegramId` is text: it can exceed what a JavaScript number keeps. */
export type Member = {
  userId: number;
  telegramId: string;
  name: string;
  role: Role;
  isActive: boolean;
};

export type AccountErrorCode = "company_not_found" | "already_member" | "member_not_found" | "last_admin" | "driver_card_linked";

/** A change that the rules of accounts refuse. The code is for the caller to turn into an answer. */
export class AccountError extends Error {
  constructor(readonly code: AccountErrorCode) {
    super(code);
  }
}

type Queryable = pg.Pool | pg.PoolClient;

type MemberRow = { user_id: string; telegram_id: string; name: string; role: Role; is_active: boolean };

const MEMBER_COLUMNS = "m.user_id, u.telegram_id, m.name, m.role, m.is_active";

function toMember(row: MemberRow): Member {
  return {
    // Ids are small sequence numbers; telegram_id is the one that stays text.
    userId: Number(row.user_id),
    telegramId: row.telegram_id,
    name: row.name,
    role: row.role,
    isActive: row.is_active,
  };
}

export type Company = { id: number; name: string; appName: string };

/**
 * Gives a company the starting set of its reference lists: the expense categories with their subcategories and the
 * income types. The set is written once, in SQL (`seed_company_defaults` in migrations/0004_categories.sql), which
 * the migration itself calls for the companies that were there before it. A list that has rows already is left as
 * it is, so calling this again changes nothing.
 */
export async function seedCompanyDefaults(client: pg.Pool | pg.PoolClient, companyId: string | number): Promise<void> {
  await client.query("SELECT seed_company_defaults($1)", [companyId]);
}

/**
 * Creates a company with everything it cannot live without, in one transaction: its settings row, all currencies
 * of the global list, and the starting set of expense categories and income types. The acting user is the system
 * (no membership exists yet).
 */
export async function createCompany(pool: pg.Pool, input: { name: string; appName?: string }): Promise<Company> {
  const name = input.name.trim();
  const appName = (input.appName ?? "Trucknote").trim();
  return withTransaction(pool, null, async (client) => {
    const created = await client.query<{ id: string }>("INSERT INTO companies (name) VALUES ($1) RETURNING id", [name]);
    const id = created.rows[0]!.id;
    await client.query("INSERT INTO company_settings (company_id, app_name) VALUES ($1, $2)", [id, appName]);
    await client.query(
      "INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies ORDER BY code",
      [id],
    );
    await seedCompanyDefaults(client, id);
    return { id: Number(id), name, appName };
  });
}

/**
 * Takes the company's lock for changes to its members. Every such change goes through it, so two of them never
 * run at once in one company: that is what makes the last-admin guard hold under concurrency. NO KEY UPDATE, so
 * foreign-key checks of unrelated inserts are not held up. False when there is no such company.
 */
export async function lockCompanyMembers(client: pg.PoolClient, companyId: string | number): Promise<boolean> {
  const locked = await client.query("SELECT id FROM companies WHERE id = $1 FOR NO KEY UPDATE", [companyId]);
  return locked.rowCount === 1;
}

export async function listMembers(db: Queryable, companyId: string | number): Promise<Member[]> {
  const result = await db.query<MemberRow>(
    `SELECT ${MEMBER_COLUMNS}
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.company_id = $1
      ORDER BY m.is_active DESC, lower(m.name), m.user_id`,
    [companyId],
  );
  return result.rows.map(toMember);
}

async function findMember(client: pg.PoolClient, companyId: string | number, userId: string | number): Promise<MemberRow | undefined> {
  const result = await client.query<MemberRow>(
    `SELECT ${MEMBER_COLUMNS}
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.company_id = $1 AND m.user_id = $2`,
    [companyId, userId],
  );
  return result.rows[0];
}

/**
 * Gives a Telegram account a role in a company, under the name this company gives it. The person (`users`, global,
 * identity only) is created when the Telegram id is new and reused when it is not; the name belongs to the membership,
 * so nothing another company stored is read or changed. Call it inside `withTransaction`, after `lockCompanyMembers`.
 */
export async function addMember(
  client: pg.PoolClient,
  input: { companyId: string | number; telegramId: string; name: string; role: Role; createdBy: string | number | null },
): Promise<Member> {
  await client.query("INSERT INTO users (telegram_id) VALUES ($1) ON CONFLICT (telegram_id) DO NOTHING", [input.telegramId]);
  const user = await client.query<{ id: string }>("SELECT id FROM users WHERE telegram_id = $1", [input.telegramId]);
  const userId = user.rows[0]!.id;
  const inserted = await client.query(
    `INSERT INTO memberships (company_id, user_id, name, role, created_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id, user_id) DO NOTHING`,
    [input.companyId, userId, input.name, input.role, input.createdBy],
  );
  if (inserted.rowCount !== 1) throw new AccountError("already_member");
  return toMember((await findMember(client, input.companyId, userId))!);
}

/**
 * Changes a member's name (in this company only), role or access. Call it inside `withTransaction`, after
 * `lockCompanyMembers`.
 *
 * Refuses a change that would leave the company without an active admin. Taking access away ends the member's
 * sessions in the same transaction, and so does giving it back: a sign-in that raced with the deactivation must not
 * come alive again. A new role needs no such thing, because it is read on every request.
 *
 * An admin who stops being one (access taken away, or another role) loses the invites they handed out that nobody has
 * used yet: they are revoked here, in the same transaction, at `at` and in the name of `actor` (the member of this
 * company who makes the change; null is the system). Otherwise a link kept in a pocket would let them back in.
 *
 * A member whose account a driver's card is linked to (`drivers.user_id`) stays a driver: another role is refused
 * with "driver_card_linked" until the card is unlinked. Linking a card takes the same company lock, so the two
 * cannot pass each other.
 */
export async function updateMember(
  client: pg.PoolClient,
  input: {
    companyId: string | number;
    userId: string | number;
    name?: string;
    role?: Role;
    isActive?: boolean;
    actor: string | number | null;
    at: Date;
  },
): Promise<Member> {
  const current = await findMember(client, input.companyId, input.userId);
  if (!current) throw new AccountError("member_not_found");
  const switches = await maySwitchRole(client, input.companyId, input.userId);

  const role = input.role ?? current.role;
  const isActive = input.isActive ?? current.is_active;
  const wasAdmin = current.role === "admin" && current.is_active;
  const staysAdmin = role === "admin" && isActive;
  if (wasAdmin && !staysAdmin) {
    const others = await client.query(
      "SELECT 1 FROM memberships WHERE company_id = $1 AND user_id <> $2 AND role = 'admin' AND is_active LIMIT 1",
      [input.companyId, input.userId],
    );
    if (others.rowCount === 0) throw new AccountError("last_admin");
  }

  // One who switches roles keeps his card while he is something else (`switchRole`).
  if (role !== "driver" && (current.role === "driver" || (switches && role !== current.role))) {
    const card = await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND user_id = $2", [input.companyId, input.userId]);
    if (card.rowCount !== 0) throw new AccountError("driver_card_linked");
  }

  const name = input.name ?? current.name;
  if (name !== current.name || role !== current.role || isActive !== current.is_active) {
    await client.query("UPDATE memberships SET name = $3, role = $4, is_active = $5 WHERE company_id = $1 AND user_id = $2", [
      input.companyId,
      input.userId,
      name,
      role,
      isActive,
    ]);
  }
  // Somebody else decided what this person is: he does not go back by himself.
  if (switches && (role !== current.role || isActive !== current.is_active)) {
    await client.query("UPDATE memberships SET may_switch_role = false WHERE company_id = $1 AND user_id = $2", [input.companyId, input.userId]);
  }
  if (wasAdmin && !staysAdmin) {
    await client.query(
      `UPDATE invites SET revoked_at = $3, revoked_by = $4
        WHERE company_id = $1 AND created_by = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $3`,
      [input.companyId, input.userId, input.at, input.actor],
    );
  }
  if (!isActive || !current.is_active) {
    await client.query("DELETE FROM sessions WHERE company_id = $1 AND user_id = $2", [input.companyId, input.userId]);
  }
  return toMember((await findMember(client, input.companyId, input.userId))!);
}

/** Whether a member may move himself to another role. Read through the row as JSON: a database that is still being updated has no such column. */
async function maySwitchRole(client: pg.PoolClient, companyId: string | number, userId: string | number): Promise<boolean> {
  const found = await client.query<{ may: boolean | null }>("SELECT (to_jsonb(m) ->> 'may_switch_role')::boolean AS may FROM memberships m WHERE company_id = $1 AND user_id = $2", [companyId, userId]);
  return found.rows[0]?.may ?? false;
}

/**
 * An admin moves himself to another role, and back: the way one person tries the whole program from one phone. Only
 * an admin starts it; `may_switch_role` is what lets him return, and `updateMember` takes it away. The role is a real
 * one: nothing of an admin is left to him until he comes back, so the last admin may do it too.
 *
 * The first time as a driver or in the office he gets what the role cannot work without: a driver's card and a desk
 * under his own name. They stay his when he is something else, and the admin switches them off like any other.
 *
 * Call it inside `withTransaction`. False: he may not.
 */
export async function switchRole(client: pg.PoolClient, input: { companyId: string; userId: string; role: Role }): Promise<boolean> {
  await lockCompanyMembers(client, input.companyId);
  const current = await findMember(client, input.companyId, input.userId);
  if (!current?.is_active || (current.role !== "admin" && !(await maySwitchRole(client, input.companyId, input.userId)))) return false;
  if (current.role === input.role) return true;
  await client.query("UPDATE memberships SET role = $3, may_switch_role = true WHERE company_id = $1 AND user_id = $2", [input.companyId, input.userId, input.role]);
  if (input.role === "driver") {
    await client.query("INSERT INTO drivers (company_id, name, user_id, created_by) VALUES ($1, $2, $3, $3) ON CONFLICT (company_id, user_id) DO NOTHING", [input.companyId, current.name, input.userId]);
  }
  if (input.role === "office") {
    await client.query("INSERT INTO cash_desks (company_id, name, user_id, created_by) VALUES ($1, $2, $3, $3) ON CONFLICT (company_id, user_id) DO NOTHING", [input.companyId, current.name, input.userId]);
  }
  return true;
}
