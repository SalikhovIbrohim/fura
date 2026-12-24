import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Company } from "./helpers/advances.js";
import { ACCEPTED, CHECK, FOREIGN_KEY, UNIQUE, committedLoad, rejected } from "./helpers/journal.js";
import { NOON, mirrorsKit } from "./helpers/mirrors.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the database itself keeps about the mirrors and the notifications, whatever the code above it does: every
 * statement here is plain SQL against the tables and columns of migration 0013.
 */
describe("the database of the mirrors and the notifications", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let kit: ReturnType<typeof mirrorsKit>;
  let first: Company;
  let second: Company;
  let tripId: number;
  let foreignTripId: number;
  let documentId: string;
  let foreignDocumentId: string;
  let loadId: string;
  let foreignLoadId: string;
  let driverUserId: number;
  let strangerUserId: number;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    kit = mirrorsKit(app);
    [first, second] = [await kit.newCompany("Notes one"), await kit.newCompany("Notes two")];
    const [driver, stranger] = [await kit.onRoad(first, "Свой"), await kit.onRoad(second, "Чужой")];
    [tripId, foreignTripId, driverUserId, strangerUserId] = [driver.tripId, stranger.tripId, driver.userId, stranger.userId];
    documentId = (await kit.cashMove(first, "contributions")).id;
    foreignDocumentId = (await kit.cashMove(second, "contributions")).id;
    loadId = (await committedLoad(pool, first.id, { tripId: null, clientId: await kit.newClient(first, "Должник") })).id;
    foreignLoadId = (await committedLoad(pool, second.id, { tripId: null, clientId: await kit.newClient(second, "Чужой должник") })).id;
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  /** A notification written straight into the table: for the owner of the first company about its trip, unless said. */
  const note = (changes: Record<string, unknown> = {}) => {
    const columns: Record<string, unknown> = { company_id: first.id, user_id: first.ownerUserId, kind: "trip_closed", trip_id: tripId, ...changes };
    const names = Object.keys(columns);
    return rejected(pool, `INSERT INTO notifications (${names.join(", ")}) VALUES (${names.map((_name, index) => `$${index + 1}`).join(", ")})`, Object.values(columns));
  };

  describe("notifications", () => {
    it("takes one of each kind with the subject of its kind, pending and with nothing sent", async () => {
      expect(await note()).toEqual(ACCEPTED);
      expect(await note({ kind: "wallet_overdrawn", trip_id: null, document_id: documentId })).toEqual(ACCEPTED);
      expect(await note({ kind: "payment_overdue", trip_id: null, load_id: loadId })).toEqual(ACCEPTED);
      const rows = await app.query("SELECT kind, status, attempts, error, sent_at, external_ref, created_by FROM notifications WHERE company_id = $1 AND kind <> 'trip_ready' ORDER BY id", [first.id]);
      expect(rows).toEqual(["trip_closed", "wallet_overdrawn", "payment_overdue"].map((kind) => ({ kind, status: "pending", attempts: 0, error: null, sent_at: null, external_ref: null, created_by: null })));
    });

    it("refuses a kind that is none, and a notification without the subject of its kind or with the subject of another", async () => {
      expect(await note({ kind: "salary_paid" })).toEqual({ code: CHECK, constraint: "notifications_kind_check" });
      const subject = { code: CHECK, constraint: "notifications_subject_check" };
      expect(await note({ trip_id: null })).toEqual(subject);
      expect(await note({ kind: "wallet_overdrawn" })).toEqual(subject);
      expect(await note({ kind: "wallet_overdrawn", trip_id: null })).toEqual(subject);
      expect(await note({ kind: "payment_overdue", trip_id: null })).toEqual(subject);
      expect(await note({ kind: "payment_overdue", trip_id: null, document_id: documentId })).toEqual(subject);
      // Two subjects at once are no subject either.
      expect(await note({ document_id: documentId })).toEqual(subject);
      expect(await note({ kind: "payment_overdue", load_id: loadId })).toEqual(subject);
    });

    it("tells a person of one event once: a second row for the same person and subject is refused, another person or subject is not", async () => {
      expect(await note()).toEqual({ code: UNIQUE, constraint: "notifications_trip_key" });
      expect(await note({ kind: "wallet_overdrawn", trip_id: null, document_id: documentId })).toEqual({ code: UNIQUE, constraint: "notifications_document_key" });
      expect(await note({ kind: "payment_overdue", trip_id: null, load_id: loadId })).toEqual({ code: UNIQUE, constraint: "notifications_load_key" });
      // The admin of the same company about the same trip; the same owner about another document.
      expect(await note({ user_id: first.adminUserId })).toEqual(ACCEPTED);
      const other = (await kit.cashMove(first, "contributions")).id;
      expect(await note({ kind: "wallet_overdrawn", trip_id: null, document_id: other })).toEqual(ACCEPTED);
      // What the code writes with: the same row again is stepped over, not an error.
      expect(await rejected(pool, "INSERT INTO notifications (company_id, user_id, kind, trip_id) VALUES ($1, $2, 'trip_closed', $3) ON CONFLICT DO NOTHING", [first.id, first.ownerUserId, tripId])).toEqual(ACCEPTED);
      expect(await kit.count("notifications WHERE company_id = $1 AND kind = 'trip_closed' AND user_id = $2", [first.id, first.ownerUserId])).toBe(1);
    });

    it("refuses a person who is not a member of the company, and a subject of another company", async () => {
      const member = { code: FOREIGN_KEY, constraint: "notifications_user_fkey" };
      // A member of the other company; a user that does not exist.
      expect(await note({ user_id: second.ownerUserId })).toEqual(member);
      expect(await note({ user_id: strangerUserId })).toEqual(member);
      expect(await note({ user_id: 999_999_999 })).toEqual(member);
      expect(await note({ user_id: null })).toMatchObject({ code: "23502" });
      // A driver of the company is a member: the database lets it; that only owners are told is the code's rule.
      expect(await note({ user_id: driverUserId })).toEqual(ACCEPTED);
      expect(await note({ user_id: first.adminUserId, trip_id: foreignTripId })).toEqual({ code: FOREIGN_KEY, constraint: "notifications_trip_fkey" });
      expect(await note({ user_id: first.adminUserId, kind: "wallet_overdrawn", trip_id: null, document_id: foreignDocumentId })).toEqual({ code: FOREIGN_KEY, constraint: "notifications_document_fkey" });
      expect(await note({ user_id: first.adminUserId, kind: "payment_overdue", trip_id: null, load_id: foreignLoadId })).toEqual({ code: FOREIGN_KEY, constraint: "notifications_load_fkey" });
      expect(await note({ user_id: first.adminUserId, kind: "payment_overdue", trip_id: null, load_id: loadId, created_by: second.ownerUserId })).toEqual({ code: FOREIGN_KEY, constraint: "notifications_created_by_fkey" });
    });

    it("keeps the delivery honest: sent means a moment, failed means a reason, and a status is one of three", async () => {
      const id = (await app.query<{ id: string }>("SELECT id FROM notifications WHERE company_id = $1 ORDER BY id LIMIT 1", [first.id]))[0]!.id;
      expect(await rejected(pool, "UPDATE notifications SET status = 'sent' WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "notifications_sent_check" });
      expect(await rejected(pool, "UPDATE notifications SET sent_at = now() WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "notifications_sent_check" });
      expect(await rejected(pool, "UPDATE notifications SET status = 'failed' WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "notifications_error_check" });
      expect(await rejected(pool, "UPDATE notifications SET status = 'skipped' WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "notifications_status_check" });
      expect(await rejected(pool, "UPDATE notifications SET attempts = -1 WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "notifications_attempts_check" });
      expect(await rejected(pool, "UPDATE notifications SET status = 'failed', error = 'forbidden' WHERE id = $1", [id])).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE notifications SET status = 'sent', sent_at = now(), error = NULL, external_ref = '77' WHERE id = $1", [id])).toEqual(ACCEPTED);
    });
  });

  describe("notification_settings", () => {
    const set = (companyId: number, userId: number | null, changes = "") => rejected(pool, `INSERT INTO notification_settings (company_id, user_id${changes ? ", trip_closed" : ""}) VALUES ($1, $2${changes ? `, ${changes}` : ""})`, [companyId, userId]);

    it("is one row per membership, all three on unless said, and only of a member of the company", async () => {
      expect(await set(first.id, first.ownerUserId)).toEqual(ACCEPTED);
      expect(await app.query("SELECT trip_closed, wallet_overdrawn, payment_overdue FROM notification_settings WHERE company_id = $1", [first.id])).toEqual([{ trip_closed: true, wallet_overdrawn: true, payment_overdue: true }]);
      expect(await set(first.id, first.ownerUserId)).toEqual({ code: UNIQUE, constraint: "notification_settings_pkey" });
      expect(await set(first.id, second.ownerUserId)).toEqual({ code: FOREIGN_KEY, constraint: "notification_settings_member_fkey" });
      expect(await set(second.id, second.ownerUserId, "false")).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE notification_settings SET trip_closed = NULL WHERE company_id = $1", [first.id])).toMatchObject({ code: "23502" });
    });

    it("writes its changes to the history of the company", async () => {
      await pool.query("UPDATE notification_settings SET payment_overdue = false WHERE company_id = $1 AND user_id = $2", [first.id, first.ownerUserId]);
      const audit = await app.query<{ row_id: string; before: { payment_overdue: boolean } | null; after: { payment_overdue: boolean } }>("SELECT row_id, before, after FROM audit_log WHERE company_id = $1 AND table_name = 'notification_settings' ORDER BY id", [first.id]);
      expect(audit).toMatchObject([
        { row_id: String(first.ownerUserId), before: null, after: { payment_overdue: true } },
        { row_id: String(first.ownerUserId), before: { payment_overdue: true }, after: { payment_overdue: false } },
      ]);
    });
  });

  describe("outbox_messages", () => {
    const rowId = async (): Promise<string> => (await app.query<{ id: string }>("SELECT id FROM outbox_messages WHERE company_id = $1 AND channel = 'telegram' AND document_id = $2", [first.id, documentId]))[0]!.id;

    it("has four statuses: a row may be skipped, with a reason, and a row that failed says why", async () => {
      const id = await rowId();
      expect(await app.query("SELECT status, attempts, last_error, sent_at, external_ref FROM outbox_messages WHERE id = $1", [id])).toEqual([{ status: "pending", attempts: 0, last_error: null, sent_at: null, external_ref: null }]);
      const reason = { code: CHECK, constraint: "outbox_messages_reason_check" };
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'skipped' WHERE id = $1", [id])).toEqual(reason);
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'failed' WHERE id = $1", [id])).toEqual(reason);
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'ignored', last_error = 'x' WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "outbox_messages_status_check" });
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'skipped', last_error = 'not_configured' WHERE id = $1", [id])).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'failed', last_error = 'refused' WHERE id = $1", [id])).toEqual(ACCEPTED);
      // A failure that is being tried again keeps its code while it waits.
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'pending', last_error = 'unreachable' WHERE id = $1", [id])).toEqual(ACCEPTED);
    });

    it("is sent exactly when it says when", async () => {
      const id = await rowId();
      const sent = { code: CHECK, constraint: "outbox_messages_sent_check" };
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'sent' WHERE id = $1", [id])).toEqual(sent);
      expect(await rejected(pool, "UPDATE outbox_messages SET sent_at = now() WHERE id = $1", [id])).toEqual(sent);
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'sent', sent_at = now(), external_ref = '501', last_error = NULL WHERE id = $1", [id])).toEqual(ACCEPTED);
      // And still one row per event and channel, whatever its status.
      expect(await rejected(pool, "INSERT INTO outbox_messages (company_id, channel, event, document_id) VALUES ($1, 'telegram', 'created', $2)", [first.id, documentId])).toEqual({ code: UNIQUE, constraint: "outbox_messages_event_key" });
    });
  });

  describe("company_settings", () => {
    const settings = (companyId: number) => app.query("SELECT lang, telegram_group_id::text AS group_id, telegram_group_is_forum AS forum, telegram_cash_thread_id::text AS cash, google_sheet_id AS sheet FROM company_settings WHERE company_id = $1", [companyId]);
    const set = (companyId: number, column: string, value: unknown) => rejected(pool, `UPDATE company_settings SET ${column} = $2 WHERE company_id = $1`, [companyId, value]);

    it("starts in Russian, with no group, no topics and no sheet", async () => {
      expect(await settings(first.id)).toEqual([{ lang: "ru", group_id: null, forum: false, cash: null, sheet: null }]);
    });

    it("takes Russian and Uzbek, the id of a group (below zero) and the id of a spreadsheet, and nothing that is none", async () => {
      expect(await set(first.id, "lang", "uz")).toEqual(ACCEPTED);
      expect(await set(first.id, "lang", "en")).toEqual({ code: CHECK, constraint: "company_settings_lang_check" });
      expect(await set(first.id, "lang", null)).toMatchObject({ code: "23502" });
      // The id of a private chat is above zero: a person is never the mirror of a company.
      expect(await set(first.id, "telegram_group_id", 123456789)).toEqual({ code: CHECK, constraint: "company_settings_telegram_group_check" });
      expect(await set(first.id, "telegram_group_id", 0)).toEqual({ code: CHECK, constraint: "company_settings_telegram_group_check" });
      expect(await set(first.id, "telegram_group_id", "-1001234567890")).toEqual(ACCEPTED);
      expect(await set(first.id, "telegram_cash_thread_id", 12)).toEqual(ACCEPTED);
      expect(await set(first.id, "telegram_group_is_forum", true)).toEqual(ACCEPTED);
      for (const bad of ["", "short", "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit", "has spaces in it, twenty of them"]) {
        expect(await set(first.id, "google_sheet_id", bad), bad).toEqual({ code: CHECK, constraint: "company_settings_google_sheet_check" });
      }
      expect(await set(first.id, "google_sheet_id", "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd")).toEqual(ACCEPTED);
      expect(await settings(first.id)).toEqual([{ lang: "uz", group_id: "-1001234567890", forum: true, cash: "12", sheet: "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd" }]);
    });

    it("lets one group mirror one company; two companies may share a sheet, and many have no group", async () => {
      expect(await set(second.id, "telegram_group_id", "-1001234567890")).toEqual({ code: UNIQUE, constraint: "company_settings_telegram_group_key" });
      expect(await set(second.id, "telegram_group_id", "-1001234567891")).toEqual(ACCEPTED);
      expect(await set(second.id, "google_sheet_id", "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd")).toEqual(ACCEPTED);
      const third = await kit.newCompany("Notes three");
      const fourth = await kit.newCompany("Notes four");
      expect((await settings(third.id))[0]).toMatchObject({ group_id: null });
      expect((await settings(fourth.id))[0]).toMatchObject({ group_id: null });
    });
  });
});
