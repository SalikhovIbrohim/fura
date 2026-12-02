import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, type Company, type Driver } from "./helpers/advances.js";
import { ACCEPTED, CHECK, FOREIGN_KEY, NOT_NULL, UNIQUE, rejected } from "./helpers/journal.js";
import { spendingKit } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the database itself keeps about the files of expenses, whatever the code above it does: every statement here
 * is plain SQL against the tables of migration 0012.
 */
describe("the database of attachments", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let kit: ReturnType<typeof spendingKit>;
  let first: Company;
  let second: Company;
  let driver: Driver;
  let stranger: Driver;
  let expense: { id: string; documentId: string };
  let another: { id: string; documentId: string };
  let foreign: { id: string; documentId: string };
  let files = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    kit = spendingKit(app);
    [first, second] = [await kit.newCompany("Files one"), await kit.newCompany("Files two")];
    [driver, stranger] = [await kit.newDriver(first, "Свой"), await kit.newDriver(second, "Чужой")];
    await kit.newTrip(first, driver.id);
    await kit.newTrip(second, stranger.id);
    const tyres = await kit.categoryId(first, "Шины");
    const tyresThere = Number((await app.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Шины'", [second.id]))[0]!.id);
    [expense, another, foreign] = [await kit.spend(driver, tyres), await kit.spend(driver, tyres), await kit.spend(stranger, tyresThere)];
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  /** What a SHA-256 looks like, a different one for each number. */
  const sha = (n: number): string => n.toString(16).padStart(64, "0");

  /** An attachment written straight into the table; `changes` are other values by column. */
  const insert = (changes: Record<string, unknown> = {}) => {
    const name = `file-${++files}`;
    const columns: Record<string, unknown> = { company_id: first.id, expense_id: expense.id, kind: "photo", telegram_file_id: name, telegram_file_unique_id: `${name}-u`, telegram_chat_id: driver.telegramId, telegram_message_id: 100 + files, sent_by: driver.userId, ...changes };
    const names = Object.keys(columns);
    return rejected(pool, `INSERT INTO attachments (${names.join(", ")}) VALUES (${names.map((_name, index) => `$${index + 1}`).join(", ")})`, Object.values(columns));
  };
  const stored = async (changes: Record<string, unknown> = {}): Promise<number> => {
    expect(await insert(changes)).toEqual(ACCEPTED);
    return Number((await app.query<{ id: string }>("SELECT max(id) AS id FROM attachments"))[0]!.id);
  };

  describe("attachments", () => {
    it("takes a file of an expense of the company, sent by a member of it, and several files for one expense", async () => {
      expect(await insert()).toEqual(ACCEPTED);
      expect(await insert({ kind: "video", size_bytes: 3_000_000, duration_seconds: 12 })).toEqual(ACCEPTED);
      expect(await insert({ kind: "video_note", source: "chat", telegram_media_group_id: "album" })).toEqual(ACCEPTED);
      expect(await insert({ source: "form", content_sha256: sha(1) })).toEqual(ACCEPTED);
      expect((await app.query<{ n: number }>("SELECT count(*)::int AS n FROM attachments WHERE expense_id = $1", [expense.id]))[0]!.n).toBeGreaterThanOrEqual(4);
    });

    it("keeps the bytes of a photo of the form by their SHA-256: one picture is one file, in one company, and only a photo of the form has it", async () => {
      // The same picture again, for the same expense and for another: refused, whatever Telegram named the upload.
      expect(await insert({ source: "form", content_sha256: sha(2) })).toEqual(ACCEPTED);
      expect(await insert({ source: "form", content_sha256: sha(2) })).toEqual({ code: UNIQUE, constraint: "attachments_content_key" });
      expect(await insert({ source: "form", content_sha256: sha(2), expense_id: another.id })).toEqual({ code: UNIQUE, constraint: "attachments_content_key" });
      // Another company may hold the same picture.
      expect(await insert({ source: "form", content_sha256: sha(2), company_id: second.id, expense_id: foreign.id, sent_by: stranger.userId })).toEqual(ACCEPTED);
      // A photo of the form without its bytes named, a file of the chat with them, and what is no SHA-256.
      expect(await insert({ source: "form" })).toEqual({ code: CHECK, constraint: "attachments_content_source_check" });
      expect(await insert({ source: "chat", content_sha256: sha(3) })).toEqual({ code: CHECK, constraint: "attachments_content_source_check" });
      for (const not of ["", "abc", "A".repeat(64), "g".repeat(64), `${sha(4)}0`, sha(4).slice(1)]) expect(await insert({ source: "form", content_sha256: not }), not).toEqual({ code: CHECK, constraint: "attachments_content_sha256_check" });
      // Any number of files of the chat have none.
      expect(await insert()).toEqual(ACCEPTED);
      expect(await insert()).toEqual(ACCEPTED);
    });

    it("refuses a file for an expense of another company, and for an expense that does not exist", async () => {
      expect(await insert({ expense_id: foreign.id })).toEqual({ code: FOREIGN_KEY, constraint: "attachments_expense_fkey" });
      expect(await insert({ company_id: second.id, sent_by: stranger.userId })).toEqual({ code: FOREIGN_KEY, constraint: "attachments_expense_fkey" });
      expect(await insert({ expense_id: "11111111-1111-4111-8111-111111111111" })).toEqual({ code: FOREIGN_KEY, constraint: "attachments_expense_fkey" });
    });

    it("refuses a sender who is not a member of the company", async () => {
      expect(await insert({ sent_by: stranger.userId })).toEqual({ code: FOREIGN_KEY, constraint: "attachments_sent_by_fkey" });
      expect(await insert({ sent_by: 99_999_999 })).toEqual({ code: FOREIGN_KEY, constraint: "attachments_sent_by_fkey" });
      expect(await insert({ sent_by: null })).toEqual({ code: NOT_NULL, constraint: undefined });
    });

    it("refuses the same file for two expenses, and for the same expense twice; another company may hold a file by that id", async () => {
      expect(await insert({ telegram_file_unique_id: "one-file" })).toEqual(ACCEPTED);
      expect(await insert({ telegram_file_unique_id: "one-file", expense_id: another.id })).toEqual({ code: UNIQUE, constraint: "attachments_file_key" });
      expect(await insert({ telegram_file_unique_id: "one-file" })).toEqual({ code: UNIQUE, constraint: "attachments_file_key" });
      expect(await insert({ telegram_file_unique_id: "one-file", company_id: second.id, expense_id: foreign.id, sent_by: stranger.userId })).toEqual(ACCEPTED);
    });

    it("refuses a kind and a source it does not know, an empty file id, and a size or a length below zero", async () => {
      expect(await insert({ kind: "document" })).toEqual({ code: CHECK, constraint: "attachments_kind_check" });
      expect(await insert({ source: "email" })).toEqual({ code: CHECK, constraint: "attachments_source_check" });
      expect(await insert({ telegram_file_id: "" })).toEqual({ code: CHECK, constraint: "attachments_file_id_check" });
      expect(await insert({ telegram_file_unique_id: "" })).toEqual({ code: CHECK, constraint: "attachments_file_unique_id_check" });
      expect(await insert({ size_bytes: -1 })).toEqual({ code: CHECK, constraint: "attachments_size_check" });
      expect(await insert({ duration_seconds: -1 })).toEqual({ code: CHECK, constraint: "attachments_duration_check" });
      for (const column of ["expense_id", "kind", "telegram_file_id", "telegram_file_unique_id", "telegram_chat_id", "telegram_message_id"]) expect((await insert({ [column]: null })).code, column).toBe(NOT_NULL);
    });

    it("lets nothing that identifies a file change: only where a copy of it lies may be filled in", async () => {
      const id = await stored({ size_bytes: 1000, duration_seconds: 3 });
      const update = (set: string, params: unknown[] = []) => rejected(pool, `UPDATE attachments SET ${set} WHERE id = ${id}`, params);

      for (const set of [
        `expense_id = '${another.id}'`,
        "kind = 'video'",
        "source = 'form'",
        `content_sha256 = '${"a".repeat(64)}'`,
        "telegram_file_id = 'other'",
        "telegram_file_unique_id = 'other-u'",
        "size_bytes = 5",
        "size_bytes = NULL",
        "duration_seconds = 9",
        "telegram_chat_id = 1",
        "telegram_message_id = 1",
        "telegram_media_group_id = 'g'",
        "created_at = now() + interval '1 day'",
      ]) {
        expect(await update(set), set).toEqual({ code: CHECK, constraint: "attachments_fixed" });
      }
      expect(await update("sent_by = $1", [first.ownerUserId])).toEqual({ code: CHECK, constraint: "attachments_fixed" });
      // Its id is the database's own to give, and is given once.
      expect((await update("id = id + 100000")).code).toBe("428C9");
      // To another company: the guard speaks before the keys would.
      expect(await update(`company_id = ${second.id}`)).toEqual({ code: CHECK, constraint: "attachments_fixed" });
      expect(await update("storage_path = 'proofs/2026/11/file.jpg'")).toEqual(ACCEPTED);
      expect(await app.query("SELECT expense_id, kind, telegram_file_id, size_bytes::int AS size, storage_path FROM attachments WHERE id = $1", [id])).toEqual([{ expense_id: expense.id, kind: "photo", telegram_file_id: expect.any(String), size: 1000, storage_path: "proofs/2026/11/file.jpg" }]);
    });

    it("is never deleted, one by one or all at once", async () => {
      const id = await stored();
      const before = (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM attachments"))[0]!.n;

      expect(await rejected(pool, "DELETE FROM attachments WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "attachments_immutable" });
      expect(await rejected(pool, "DELETE FROM attachments")).toEqual({ code: CHECK, constraint: "attachments_immutable" });
      expect((await rejected(pool, "TRUNCATE attachments CASCADE")).code).not.toBe("accepted");
      // Nor does the expense it hangs on go while it is there.
      expect((await rejected(pool, "DELETE FROM expenses WHERE id = $1", [expense.id])).code).not.toBe("accepted");

      expect((await app.query<{ n: number }>("SELECT count(*)::int AS n FROM attachments"))[0]!.n).toBe(before);
    });

    it("writes every file into the history of changes", async () => {
      const id = await stored();
      expect(await app.query("SELECT before, after ->> 'expense_id' AS expense FROM audit_log WHERE company_id = $1 AND table_name = 'attachments' AND row_id = $2", [first.id, String(id)])).toEqual([{ before: null, expense: expense.id }]);
    });
  });

  describe("the queue of the mirrors", () => {
    const outbox = (columns: Record<string, unknown>) => {
      const row: Record<string, unknown> = { company_id: first.id, channel: "telegram", ...columns };
      const names = Object.keys(row);
      return rejected(pool, `INSERT INTO outbox_messages (${names.join(", ")}) VALUES (${names.map((_name, index) => `$${index + 1}`).join(", ")})`, Object.values(row));
    };

    it("takes a file with the event \"proof_added\" and the document of its expense, once per channel, and a second file as a message of its own", async () => {
      const [one, two] = [await stored(), await stored()];
      expect(await outbox({ event: "proof_added", document_id: expense.documentId, attachment_id: one })).toEqual(ACCEPTED);
      expect(await outbox({ event: "proof_added", document_id: expense.documentId, attachment_id: one, channel: "sheets" })).toEqual(ACCEPTED);
      expect(await outbox({ event: "proof_added", document_id: expense.documentId, attachment_id: one })).toEqual({ code: UNIQUE, constraint: "outbox_messages_event_key" });
      expect(await outbox({ event: "proof_added", document_id: expense.documentId, attachment_id: two })).toEqual(ACCEPTED);
    });

    it("refuses an attachment with any other event, an attachment without a document, and \"proof_added\" without an attachment", async () => {
      const id = await stored();
      for (const event of ["created", "hidden", "trip_closed"]) expect(await outbox({ event, document_id: expense.documentId, attachment_id: id }), event).toEqual({ code: CHECK, constraint: "outbox_messages_attachment_check" });
      const trip = Number((await app.query<{ id: string }>("SELECT trip_id AS id FROM expenses WHERE id = $1", [expense.id]))[0]!.id);
      expect(await outbox({ event: "proof_added", trip_id: trip, attachment_id: id })).toEqual({ code: CHECK, constraint: "outbox_messages_attachment_document_check" });
      expect(await outbox({ event: "proof_added", document_id: expense.documentId })).toEqual({ code: CHECK, constraint: "outbox_messages_proof_attachment_check" });
    });

    it("refuses an attachment of another company, and one that does not exist", async () => {
      const theirs = await stored({ company_id: second.id, expense_id: foreign.id, sent_by: stranger.userId });
      expect(await outbox({ event: "proof_added", document_id: expense.documentId, attachment_id: theirs })).toEqual({ code: FOREIGN_KEY, constraint: "outbox_messages_attachment_fkey" });
      expect(await outbox({ event: "proof_added", document_id: expense.documentId, attachment_id: 987_654_321 })).toEqual({ code: FOREIGN_KEY, constraint: "outbox_messages_attachment_fkey" });
      // In its own company, with a document of its own company, it is taken.
      expect(await outbox({ company_id: second.id, event: "proof_added", document_id: foreign.documentId, attachment_id: theirs })).toEqual(ACCEPTED);
    });

    it("the guard that kept attachments out until they came is gone", async () => {
      expect((await pool.query("SELECT 1 FROM pg_constraint WHERE conname = 'outbox_messages_no_attachments_yet'")).rowCount).toBe(0);
    });
  });

  describe("the updates of the bot", () => {
    it("keeps the id of an update once", async () => {
      expect(await rejected(pool, "INSERT INTO telegram_updates (update_id) VALUES (700001)")).toEqual(ACCEPTED);
      expect(await rejected(pool, "INSERT INTO telegram_updates (update_id) VALUES (700001)")).toEqual({ code: UNIQUE, constraint: "telegram_updates_pkey" });
      expect((await pool.query("INSERT INTO telegram_updates (update_id) VALUES (700001) ON CONFLICT DO NOTHING")).rowCount).toBe(0);
    });

    it("an update that was handled stays handled: its row is not changed, not deleted and not truncated away", async () => {
      expect(await rejected(pool, "INSERT INTO telegram_updates (update_id) VALUES (700002)")).toEqual(ACCEPTED);
      const before = await app.query("SELECT update_id::text, received_at FROM telegram_updates ORDER BY update_id");

      // Deleted, the update would be handled a second time when delivered again; renumbered, another one would be dropped unread.
      expect(await rejected(pool, "DELETE FROM telegram_updates WHERE update_id = 700002")).toEqual({ code: CHECK, constraint: "telegram_updates_immutable" });
      expect(await rejected(pool, "DELETE FROM telegram_updates")).toEqual({ code: CHECK, constraint: "telegram_updates_immutable" });
      expect(await rejected(pool, "UPDATE telegram_updates SET update_id = 700003 WHERE update_id = 700002")).toEqual({ code: CHECK, constraint: "telegram_updates_immutable" });
      expect(await rejected(pool, "UPDATE telegram_updates SET received_at = now() - interval '1 year' WHERE update_id = 700002")).toEqual({ code: CHECK, constraint: "telegram_updates_immutable" });
      expect(await rejected(pool, "TRUNCATE telegram_updates")).toEqual({ code: CHECK, constraint: "telegram_updates_immutable" });

      expect(await app.query("SELECT update_id::text, received_at FROM telegram_updates ORDER BY update_id")).toEqual(before);
    });
  });
});
