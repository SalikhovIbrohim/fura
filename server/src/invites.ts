import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { NAME_MAX_LENGTH, ROLES, addMember, lockCompanyMembers, updateMember, type Role } from "./accounts.js";
import { withTransaction } from "./db.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long an invite waits for its person. */
export const INVITE_DAYS = 7;
/** How long a used, revoked or expired invite stays on the admin's list. */
export const INVITE_HISTORY_DAYS = 30;

/** What a code looks like (see the CHECK in migrations/0002_invites.sql). Anything else is no invite, without asking the database. */
const CODE_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

export type InviteStatus = "pending" | "used" | "revoked" | "expired";

/** An invite as the API shows one. The links, and with them the secret code, are there only while it can still be used. */
export type Invite = {
  id: number;
  name: string;
  role: Role;
  status: InviteStatus;
  createdAt: string;
  expiresAt: string;
  telegramLink: string | null;
  webLink: string | null;
};

export type InviteRow = {
  id: string;
  company_id: string;
  code: string;
  name: string;
  role: Role;
  created_by: string | null;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
  used_by: string | null;
  revoked_at: Date | null;
};

const INVITE_COLUMNS = "id, company_id, code, name, role, created_by, created_at, expires_at, used_at, used_by, revoked_at";

/** Where the links lead: the bot whose Mini App opens, and the address of the app in a browser. Either may be unknown. */
export type LinkSettings = { botUsername: string | undefined; origin: string | null | undefined };

/** Used and revoked are final; one that is neither is pending until its time runs out by the application's clock. */
export function inviteStatus(row: Pick<InviteRow, "used_at" | "revoked_at" | "expires_at">, at: Date): InviteStatus {
  if (row.used_at !== null) return "used";
  if (row.revoked_at !== null) return "revoked";
  return row.expires_at.getTime() <= at.getTime() ? "expired" : "pending";
}

/** The two links of a code: the one that opens the Mini App in Telegram, and the one for a browser. */
export function inviteLinks(code: string, settings: LinkSettings): { telegramLink: string | null; webLink: string | null } {
  return {
    telegramLink: settings.botUsername ? `https://t.me/${settings.botUsername}?startapp=${code}` : null,
    webLink: settings.origin ? `${settings.origin}/?invite=${code}` : null,
  };
}

export function toInvite(row: InviteRow, at: Date, settings: LinkSettings): Invite {
  const status = inviteStatus(row, at);
  return {
    id: Number(row.id),
    name: row.name,
    role: row.role,
    status,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    ...(status === "pending" ? inviteLinks(row.code, settings) : { telegramLink: null, webLink: null }),
  };
}

/**
 * A new invite into a company, good for INVITE_DAYS. The code is 16 random bytes: nobody guesses it, and it is the
 * only thing the link carries. `createdBy` is the inviting admin, or null for the system (the admin command line).
 */
export async function createInvite(
  db: pg.Pool | pg.PoolClient,
  input: { companyId: string | number; name: string; role: Role; createdBy: string | number | null; at: Date },
): Promise<InviteRow> {
  const result = await db.query<InviteRow>(
    `INSERT INTO invites (company_id, code, name, role, created_by, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${INVITE_COLUMNS}`,
    [
      input.companyId,
      randomBytes(16).toString("base64url"),
      input.name,
      input.role,
      input.createdBy,
      input.at,
      new Date(input.at.getTime() + INVITE_DAYS * DAY_MS),
    ],
  );
  return result.rows[0]!;
}

/** The invite a link carries, whatever its state; null when there is none. The UNIQUE index does the comparing. */
export async function findInviteByCode(client: pg.PoolClient, code: string): Promise<InviteRow | null> {
  if (!CODE_PATTERN.test(code)) return null;
  const result = await client.query<InviteRow>(`SELECT ${INVITE_COLUMNS} FROM invites WHERE code = $1`, [code]);
  return result.rows[0] ?? null;
}

/** The invite again, locked until the transaction ends: whoever else wants to use or revoke it waits. */
export async function lockInvite(client: pg.PoolClient, companyId: string | number, id: string | number): Promise<InviteRow | null> {
  const result = await client.query<InviteRow>(`SELECT ${INVITE_COLUMNS} FROM invites WHERE company_id = $1 AND id = $2 FOR UPDATE`, [
    companyId,
    id,
  ]);
  return result.rows[0] ?? null;
}

/**
 * Lets the Telegram account in by a pending invite: the membership gets the invite's name and role (one that was
 * switched off is switched on again under them), and the invite is marked used. Call it inside a transaction, after
 * `lockCompanyMembers` and `lockInvite`, having checked that the invite is pending and that the account has no active
 * membership in its company. From here on the transaction's history names the invite's creator as the one who acted:
 * the person who joined was nobody in this company before.
 */
export async function acceptInvite(
  client: pg.PoolClient,
  invite: InviteRow,
  telegramId: string,
  at: Date,
): Promise<{ company_id: string; user_id: string }> {
  await client.query("SELECT set_config('safar.user_id', $1, true)", [invite.created_by ?? ""]);

  const existing = await client.query<{ user_id: string }>(
    `SELECT m.user_id FROM users u JOIN memberships m ON m.user_id = u.id
      WHERE u.telegram_id = $1 AND m.company_id = $2`,
    [telegramId, invite.company_id],
  );
  let userId = existing.rows[0]?.user_id;
  if (userId !== undefined) {
    // Was here before and lost access: back in, as whom the invite says. Sessions left from before end here too.
    // A driver's card linked to the account goes with the role of a driver only: an invite into another role takes
    // the link off (the card itself stays), in the name of the admin who invited.
    if (invite.role !== "driver") {
      await client.query("UPDATE drivers SET user_id = NULL WHERE company_id = $1 AND user_id = $2", [invite.company_id, userId]);
    }
    await updateMember(client, {
      companyId: invite.company_id,
      userId,
      name: invite.name,
      role: invite.role,
      isActive: true,
      actor: invite.created_by,
      at,
    });
  } else {
    const member = await addMember(client, {
      companyId: invite.company_id,
      telegramId,
      name: invite.name,
      role: invite.role,
      createdBy: invite.created_by,
    });
    userId = String(member.userId);
  }
  await client.query("UPDATE invites SET used_at = $2, used_by = $3 WHERE id = $1", [invite.id, at, userId]);
  return { company_id: invite.company_id, user_id: userId };
}

const CREATE_BODY = {
  type: "object",
  required: ["name", "role"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: NAME_MAX_LENGTH },
    role: { type: "string", enum: ROLES },
  },
} as const;

const ID_PARAMS = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: "^[1-9][0-9]{0,15}$" } },
} as const;

class Forbidden extends Error {}
class NotFound extends Error {}
class InviteUsed extends Error {}

export type InviteRoutesOptions = {
  pool: pg.Pool;
  now: () => Date;
  botUsername: string | undefined;
  /** The origin the app is reached at, the same one the Origin check compares with; null when the request names none. */
  ownOrigin: (request: FastifyRequest) => string | null;
};

/** The invites of the signed-in admin's company. Every query here is bound to that company and to no other. */
export async function registerInvites(app: FastifyInstance, options: InviteRoutesOptions) {
  const { pool, now } = options;
  const adminOnly = { onRequest: [app.authenticate, app.requireAdmin] };
  const settings = (request: FastifyRequest): LinkSettings => ({ botUsername: options.botUsername, origin: options.ownOrigin(request) });

  /**
   * A change to the invites, as the admin of the request: in one transaction, under the company's lock (the same one
   * every change to the members takes, and a sign-in that uses an invite), and only if the admin is still one.
   */
  const asAdmin = <Result>(request: FastifyRequest, work: (client: pg.PoolClient) => Promise<Result>) => {
    const auth = request.auth!;
    return withTransaction(pool, auth.user.id, async (client) => {
      await lockCompanyMembers(client, auth.company.id);
      const still = await client.query("SELECT 1 FROM memberships WHERE company_id = $1 AND user_id = $2 AND role = 'admin' AND is_active", [
        auth.company.id,
        auth.user.id,
      ]);
      if (still.rowCount !== 1) throw new Forbidden();
      return work(client);
    });
  };

  app.get("/api/invites", adminOnly, async (request) => {
    const at = now();
    const result = await pool.query<InviteRow>(
      `SELECT ${INVITE_COLUMNS}
         FROM invites
        WHERE company_id = $1
          AND CASE
                WHEN used_at IS NOT NULL THEN used_at > $2
                WHEN revoked_at IS NOT NULL THEN revoked_at > $2
                ELSE expires_at > $2
              END
        ORDER BY created_at DESC, id DESC`,
      // A pending one always passes: it runs out in the future.
      [request.auth!.company.id, new Date(at.getTime() - INVITE_HISTORY_DAYS * DAY_MS)],
    );
    return { invites: result.rows.map((row) => toInvite(row, at, settings(request))) };
  });

  app.post<{ Body: { name: string; role: Role } }>("/api/invites", { ...adminOnly, schema: { body: CREATE_BODY } }, async (request, reply) => {
    const auth = request.auth!;
    const name = request.body.name.trim();
    // Blank, or with the NUL character in it, which PostgreSQL keeps in no text.
    if (name === "" || name.includes("\u0000")) return reply.code(400).send({ error: "bad_request" });
    const at = now();
    try {
      const row = await asAdmin(request, (client) =>
        createInvite(client, { companyId: auth.company.id, name, role: request.body.role, createdBy: auth.user.id, at }),
      );
      return reply.code(201).send({ invite: toInvite(row, at, settings(request)) });
    } catch (error) {
      if (error instanceof Forbidden) return reply.code(403).send({ error: "forbidden" });
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>("/api/invites/:id/revoke", { ...adminOnly, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const auth = request.auth!;
    const at = now();
    try {
      const row = await asAdmin(request, async (client) => {
        // An invite of another company is, from here, no invite at all.
        const invite = await lockInvite(client, auth.company.id, request.params.id);
        if (!invite) throw new NotFound();
        const status = inviteStatus(invite, at);
        if (status === "used") throw new InviteUsed();
        // Revoked already, or run out: there is nothing left to take back.
        if (status !== "pending") return invite;
        await client.query("UPDATE invites SET revoked_at = $2, revoked_by = $3 WHERE id = $1", [invite.id, at, auth.user.id]);
        return { ...invite, revoked_at: at };
      });
      return { invite: toInvite(row, at, settings(request)) };
    } catch (error) {
      if (error instanceof Forbidden) return reply.code(403).send({ error: "forbidden" });
      if (error instanceof NotFound) return reply.code(404).send({ error: "not_found" });
      if (error instanceof InviteUsed) return reply.code(409).send({ error: "invite_used" });
      throw error;
    }
  });
}
