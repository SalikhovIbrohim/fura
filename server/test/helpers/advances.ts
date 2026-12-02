import { expect } from "vitest";
import { get, postJson, putJson, signInAs } from "./http.js";
import { uuid } from "./journal.js";
import type { TestApp } from "./test-app.js";

/** What the tests of advances and wallets share: a company with its people and drivers, the calls of the API, and the invariant. */

export type Advance = {
  id: string;
  documentId: string;
  driver: { id: number; name: string };
  trip: { id: number; number: number } | null;
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  status: "pending" | "confirmed" | "cancelled";
  issuedAt: string;
  issuedBy: string | null;
  confirmedAt: string | null;
  confirmedBy: string | null;
  cancelledAt: string | null;
};
export type MyAdvance = {
  id: string;
  issueDocumentId: string;
  currency: string;
  amountMinor: string;
  status: "pending" | "confirmed" | "cancelled";
  issuedOn: string;
  issuedAt: string;
  issuedBy: string | null;
  confirmedAt: string | null;
  tripNumber: number | null;
};
export type Balance = { currency: string; amountMinor: string; usdMinor: string; todayUsdMinor: string; negative: boolean };
export type Pending = { currency: string; amountMinor: string; usdMinor: string };
export type Wallet = { balances: Balance[]; pending: Pending[]; netUsdMinor: string; carryingUsdMinor: string; pendingUsdMinor: string; overdrawn: boolean };
export type Movement = {
  documentId: string;
  kind: string;
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  trip: { id: number; number: number } | null;
  /** The form that made the movement: an expense (with its category) or an exchange. */
  expenseId: string | null;
  category: { nameRu: string; nameUz: string; parent: { nameRu: string; nameUz: string } | null } | null;
  exchangeId: string | null;
  createdAt: string;
  createdBy: string | null;
};
export type WalletDriver = { id: number; name: string; isActive: boolean; hasAccount: boolean; canConfirm: boolean; trip: { id: number; number: number } | null };
export type Wallets = { today: string; closedThrough: string | null; drivers: Array<{ driver: WalletDriver; wallet: Wallet }>; totals: { netUsdMinor: string; pendingUsdMinor: string } };
export type DriverPage = { today: string; closedThrough: string | null; driver: WalletDriver; wallet: Wallet; advances: Advance[]; movements: Movement[]; nextBefore: string | null };
export type MyWallet = { today: string; wallet: Wallet; advances: MyAdvance[]; movements: Movement[]; nextBefore: string | null };
export type MyDriver = { today: string; driver: { id: number; name: string }; trip: { id: number; number: number; truckPlate: string; startedOn: string; odometerStartKm: number | null } | null };

export type AdvanceBody = { id: string; documentId: string; driverId: number; tripId?: number | null; docDate: string; currency: string; amountMinor: string };
export type ReturnBody = { documentId: string; docDate: string; currency: string; amountMinor: string };

/** A driver of a company: the card, and (when a Telegram account is linked to it) the member who signs in as him. */
export type Driver = { id: number; name: string; cookie: string; userId: number; telegramId: number };
export type Company = { id: number; admin: string; owner: string; office: string; adminUserId: number; ownerUserId: number };

/** Noon in Tashkent on Thursday the 26th of November 2026. */
export const NOON = new Date("2026-11-26T07:00:00Z");
export const TODAY = "2026-11-26";
/** Noon in Tashkent on a day. */
export const noonOf = (day: string): Date => new Date(`${day}T07:00:00Z`);

/** The rates the tests count by unless they say their own: [currency, day, units per dollar]. */
export const RATES: ReadonlyArray<readonly [string, string, string]> = [
  ["UZS", "2026-10-01", "12000"],
  ["UZS", "2026-11-20", "12500"],
  ["UZS", "2026-11-26", "12800"],
  ["RUB", "2026-10-01", "100"],
  ["RUB", "2026-11-26", "95"],
];

let nextTelegramId = 91_000;
let plates = 0;

export function advancesKit(app: TestApp) {
  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
  const rate = (companyId: number, currency: string, day: string, unitsPerUsd: string) =>
    app.query(
      "INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, $2, $3, $4, 'manual') ON CONFLICT (company_id, currency_code, day) DO UPDATE SET units_per_usd = EXCLUDED.units_per_usd",
      [companyId, currency, day, unitsPerUsd],
    );

  const member = async (companyId: number, role: "admin" | "owner" | "driver" | "office", name: string) => {
    const telegramId = nextTelegramId++;
    const added = await app.admin.addMember(companyId, telegramId, name, role);
    return { userId: added.userId, telegramId, cookie: await signInAs(app, telegramId) };
  };

  /** A company with an admin, an owner and an office member signed in, and its rates. */
  const newCompany = async (name: string, rates: ReadonlyArray<readonly [string, string, string]> = RATES): Promise<Company> => {
    const id = (await app.admin.createCompany(`${name} ${nextTelegramId}`)).id;
    const [admin, owner, office] = [await member(id, "admin", "Админ"), await member(id, "owner", "Владелец"), await member(id, "office", "Офис")];
    for (const [currency, day, units] of rates) await rate(id, currency, day, units);
    return { id, admin: admin.cookie, owner: owner.cookie, office: office.cookie, adminUserId: admin.userId, ownerUserId: owner.userId };
  };

  /** A driver's card, and a member with the role "driver" signed in and linked to it by the admin, as the app does it. */
  const newDriver = async (company: Company, name: string): Promise<Driver> => {
    const account = await member(company.id, "driver", name);
    const card = await ok<{ driver: { id: number } }>(await postJson(app, "/api/drivers", { name, userId: account.userId }, company.admin), 201);
    return { id: card.driver.id, name, ...account };
  };

  /** A card nobody signs in as. */
  const newCard = (company: Company, name: string): Promise<number> => idOf("INSERT INTO drivers (company_id, name) VALUES ($1, $2) RETURNING id", [company.id, name]);

  const ok = async <Body>(response: Response, status = 200): Promise<Body> => {
    const body = await response.json();
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    expect(response.status).toBe(status);
    return body;
  };
  const refused = async (response: Response, status: number, error: string) => {
    expect(await response.json()).toEqual({ error });
    expect(response.status).toBe(status);
  };

  /** A trip of a driver on a truck of its own: created, and on the road unless said. */
  const newTrip = async (company: Company, driverId: number, started = true): Promise<{ id: number; number: number; truckId: number; plate: string }> => {
    const plate = `80 A ${String(++plates).padStart(4, "0")} AA`;
    const truckId = await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [company.id, plate]);
    const created = await ok<{ trip: { id: number; number: number } }>(await postJson(app, "/api/trips", { truckId, driverId }, company.owner), 201);
    if (started) await ok(await postJson(app, `/api/trips/${created.trip.id}/start`, {}, company.owner));
    return { id: created.trip.id, number: created.trip.number, truckId, plate };
  };

  /** An advance of 500.00 dollars to the driver, today, unless said otherwise. */
  const advanceBody = (driverId: number, changes: Partial<AdvanceBody> = {}): AdvanceBody => ({ id: uuid(), documentId: uuid(), driverId, docDate: TODAY, currency: "USD", amountMinor: "50000", ...changes });
  const postAdvance = (cookie: string | undefined, body: object) => postJson(app, "/api/advances", body, cookie);
  const putAdvance = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/advances/${id}`, body, cookie);
  const cancelAdvance = (cookie: string | undefined, id: string) => postJson(app, `/api/advances/${id}/cancel`, undefined, cookie);
  const unconfirm = (cookie: string | undefined, id: string) => postJson(app, `/api/advances/${id}/unconfirm`, undefined, cookie);
  /**
   * The driver's confirmation. He confirms the issue he was shown: `shown` is the document of that issue, and unless
   * said it is the one the advance points at now (what a screen read this very moment would show; any id for an
   * advance that is not there).
   */
  const confirm = async (cookie: string | undefined, id: string, documentId: string = uuid(), shown?: string) => {
    const issueDocumentId = shown ?? (await app.query<{ id: string }>("SELECT issue_document_id AS id FROM advances WHERE id::text = $1", [id]))[0]?.id ?? uuid();
    return postJson(app, `/api/me/advances/${id}/confirm`, { documentId, issueDocumentId }, cookie);
  };
  /** The body of a correction of an advance: the same fields without the id of the advance, with the id of a new document. */
  const advanceEdit = (body: AdvanceBody, changes: Partial<AdvanceBody> = {}): Omit<AdvanceBody, "id"> => {
    const { driverId, docDate, currency, amountMinor } = body;
    return { documentId: uuid(), driverId, ...(body.tripId === undefined ? {} : { tripId: body.tripId }), docDate, currency, amountMinor, ...changes };
  };
  const issue = async (company: Company, driverId: number, changes: Partial<AdvanceBody> = {}): Promise<AdvanceBody> => {
    const body = advanceBody(driverId, changes);
    await ok(await postAdvance(company.owner, body), 201);
    return body;
  };
  /** An advance issued and confirmed by its driver; answers the body of the issue and the id of the confirmation. */
  const issued = async (company: Company, driver: Driver, changes: Partial<AdvanceBody> = {}): Promise<AdvanceBody & { confirmId: string }> => {
    const body = await issue(company, driver.id, changes);
    const confirmId = uuid();
    await ok(await confirm(driver.cookie, body.id, confirmId), 201);
    return { ...body, confirmId };
  };
  const advances = async (company: Company, query = ""): Promise<{ advances: Advance[]; nextBefore: string | null }> => ok(await get(app, `/api/advances${query}`, company.owner));
  const advanceOf = async (company: Company, id: string): Promise<Advance | undefined> => {
    for (const status of ["pending", "confirmed", "cancelled"]) {
      const found = (await advances(company, `?status=${status}&limit=200`)).advances.find((advance) => advance.id === id);
      if (found) return found;
    }
    return undefined;
  };

  const returnBody = (changes: Partial<ReturnBody> = {}): ReturnBody => ({ documentId: uuid(), docDate: TODAY, currency: "USD", amountMinor: "10000", ...changes });
  const postReturn = (cookie: string | undefined, driverId: number, body: object) => postJson(app, `/api/drivers/${driverId}/returns`, body, cookie);
  const giveBack = async (company: Company, driverId: number, changes: Partial<ReturnBody> = {}): Promise<ReturnBody> => {
    const body = returnBody(changes);
    await ok(await postReturn(company.owner, driverId, body), 201);
    return body;
  };

  const wallets = async (company: Company): Promise<Wallets> => ok(await get(app, "/api/drivers/wallets", company.owner));
  const driverPage = async (company: Company, driverId: number, query = ""): Promise<DriverPage> => ok(await get(app, `/api/drivers/${driverId}/wallet${query}`, company.owner));
  const myWallet = async (cookie: string, query = ""): Promise<MyWallet> => ok(await get(app, `/api/me/wallet${query}`, cookie));
  const myDriver = async (cookie: string): Promise<MyDriver> => ok(await get(app, "/api/me/driver", cookie));

  /** A sum over the journal: [amount, US cents] per currency, of one account, of one driver unless the account has none. */
  const totals = async (companyId: number, account: string, driverId?: number): Promise<Record<string, [string, string]>> => {
    const rows = await app.query<{ currency: string; amount: string; usd: string }>(
      `SELECT currency_code AS currency, sum(amount_minor)::text AS amount, sum(usd_minor)::text AS usd
         FROM entry_lines
        WHERE company_id = $1 AND account = $2 AND ($3::bigint IS NULL OR driver_id = $3)
        GROUP BY currency_code ORDER BY currency_code`,
      [companyId, account, driverId ?? null],
    );
    return Object.fromEntries(rows.map((row) => [row.currency, [row.amount, row.usd]]));
  };

  const linesOf = (documentId: string) =>
    app.query<{ account: string; currency: string; amount: string; rate: string; usd: string; driver: number | null }>(
      `SELECT account, currency_code AS currency, amount_minor::text AS amount, units_per_usd::text AS rate, usd_minor::text AS usd, driver_id::int AS driver
         FROM entry_lines WHERE document_id = $1 ORDER BY id`,
      [documentId],
    );
  const documentOf = async (id: string) =>
    (
      await app.query<{ kind: string; doc_date: string; value_date: string; trip_id: number | null; truck_id: number | null; hidden: boolean; replaced_by: string | null; created_by: number | null }>(
        `SELECT kind, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, to_char(value_date, 'YYYY-MM-DD') AS value_date, trip_id::int AS trip_id, truck_id::int AS truck_id,
                hidden_at IS NOT NULL AS hidden, replaced_by_document_id AS replaced_by, created_by::int AS created_by
           FROM documents WHERE id = $1`,
        [id],
      )
    )[0];
  const rowOf = async (id: string) =>
    (
      await app.query<{ driver_id: number; trip_id: number | null; amount_minor: string; currency_code: string; issue_document_id: string; confirm_document_id: string | null; confirmed: boolean; confirmed_by: number | null }>(
        `SELECT driver_id::int AS driver_id, trip_id::int AS trip_id, amount_minor::text AS amount_minor, currency_code, issue_document_id, confirm_document_id,
                confirmed_at IS NOT NULL AS confirmed, confirmed_by::int AS confirmed_by
           FROM advances WHERE id = $1`,
        [id],
      )
    )[0];
  const count = async (sql: string, params: unknown[] = []): Promise<number> => (await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]!.n;

  /**
   * What must hold for a company whatever was done to its advances and in whatever order:
   *   * every document balances, and the journal sums to nothing;
   *   * an advance is one of three things: waiting (its issue stands, no confirmation), confirmed (its issue stands
   *     and its confirmation stands), cancelled (its issue is reversed, no confirmation); nothing in between;
   *   * every confirmation that stands is the confirmation of one advance, and no other document of that kind stands;
   *   * "issued, not confirmed" in the journal is the sum of the advances that wait, by driver and currency, in the
   *     currency and in US cents; and nothing else is on that account.
   */
  const checkInvariant = async (companyId: number): Promise<void> => {
    expect(await app.query("SELECT document_id FROM entry_lines WHERE company_id = $1 GROUP BY document_id HAVING sum(usd_minor) <> 0", [companyId]), "documents that do not balance").toEqual([]);
    expect(
      await app.query(
        `SELECT a.id FROM advances a
           JOIN documents i ON i.id = a.issue_document_id
           LEFT JOIN documents c ON c.id = a.confirm_document_id
          WHERE a.company_id = $1
            AND NOT ((i.hidden_at IS NULL AND a.confirm_document_id IS NULL)
                  OR (i.hidden_at IS NULL AND c.id IS NOT NULL AND c.hidden_at IS NULL AND c.kind = 'advance_confirm')
                  OR (i.hidden_at IS NOT NULL AND a.confirm_document_id IS NULL))`,
        [companyId],
      ),
      "advances in a state that is none of the three",
    ).toEqual([]);
    expect(
      await app.query(
        `SELECT d.id FROM documents d
          WHERE d.company_id = $1 AND d.kind = 'advance_confirm' AND d.hidden_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM advances a WHERE a.confirm_document_id = d.id)`,
        [companyId],
      ),
      "confirmations that stand and are nobody's",
    ).toEqual([]);
    expect(
      await app.query(
        `SELECT d.id FROM documents d
          WHERE d.company_id = $1 AND d.kind = 'advance_issue' AND d.hidden_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM advances a WHERE a.issue_document_id = d.id)`,
        [companyId],
      ),
      "issues that stand and are nobody's",
    ).toEqual([]);
    const journal = await app.query(
      `SELECT driver_id::int AS driver, currency_code AS currency, sum(amount_minor)::text AS amount, sum(usd_minor)::text AS usd
         FROM entry_lines WHERE company_id = $1 AND account = 'advance_pending'
        GROUP BY driver_id, currency_code HAVING sum(amount_minor) <> 0 OR sum(usd_minor) <> 0 ORDER BY 1, 2`,
      [companyId],
    );
    const waiting = await app.query(
      `SELECT a.driver_id::int AS driver, a.currency_code AS currency, sum(a.amount_minor)::text AS amount,
              sum((SELECT l.usd_minor FROM entry_lines l WHERE l.document_id = a.issue_document_id AND l.account = 'advance_pending'))::text AS usd
         FROM advances a JOIN documents i ON i.id = a.issue_document_id
        WHERE a.company_id = $1 AND i.hidden_at IS NULL AND a.confirm_document_id IS NULL
        GROUP BY a.driver_id, a.currency_code ORDER BY 1, 2`,
      [companyId],
    );
    expect(journal, "issued and not confirmed: the journal against the advances that wait").toEqual(waiting);
  };

  return {
    rate,
    member,
    newCompany,
    newDriver,
    newCard,
    newTrip,
    ok,
    refused,
    advanceBody,
    advanceEdit,
    postAdvance,
    putAdvance,
    cancelAdvance,
    unconfirm,
    confirm,
    issue,
    issued,
    advances,
    advanceOf,
    returnBody,
    postReturn,
    giveBack,
    wallets,
    driverPage,
    myWallet,
    myDriver,
    totals,
    linesOf,
    documentOf,
    rowOf,
    count,
    checkInvariant,
  };
}
