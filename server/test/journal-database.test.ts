import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ACCEPTED,
  CHECK,
  FOREIGN_KEY,
  LINE_SQL,
  NOT_NULL,
  UNIQUE,
  attempt,
  insertDocument,
  insertLine,
  insertPair,
  insertReversal,
  lineParams,
  refusedInside,
  rejected,
  uuid,
  type Dimensions,
} from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the database itself refuses in the journal, whatever the code above it does. Every test here goes past the
 * server and writes SQL straight into the tables, the way a bug in a later ticket would.
 */
describe("the database of the journal", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let first: number;
  let second: number;
  let adminId: number;
  let outsiderId: number;
  let truckId: number;
  let driverId: number;
  let clientId: number;
  let categoryId: number;
  let otherTruckId: number;
  let otherDriverId: number;
  let otherClientId: number;
  let otherCategoryId: number;

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query<{ id: string }>(sql, params)).rows[0]!.id);
  const one = async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<Row> => (await pool.query<Row>(sql, params)).rows[0]!;
  const count = async (sql: string, params: unknown[] = []): Promise<number> => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`, params)).n;
  const newCompany = async (name: string): Promise<number> => (await app.admin.createCompany(name)).id;
  const references = async (companyId: number, plate: string) => ({
    truck: await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [companyId, plate]),
    driver: await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, 'Driver') RETURNING id", [companyId]),
    client: await idOf("INSERT INTO clients (company_id, name) VALUES ($1, 'Client') RETURNING id", [companyId]),
    // A leaf of the starting set: tyres have no subcategories.
    category: await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Шины'", [companyId]),
  });
  /** A committed document of two dollar lines, to attack afterwards. */
  const committed = async (companyId = first, kind = "owner_contribution", docDate = "2026-11-20", extra: Record<string, unknown> = {}): Promise<string> => {
    const id = uuid();
    expect(await attempt(pool, (client) => insertPair(client, companyId, id, kind, docDate, extra))).toEqual(ACCEPTED);
    return id;
  };

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    first = await newCompany("First");
    second = await newCompany("Second");
    adminId = (await app.admin.addMember(first, 1001, "Admin One", "admin")).userId;
    outsiderId = (await app.admin.addMember(second, 2001, "Admin Two", "admin")).userId;
    ({ truck: truckId, driver: driverId, client: clientId, category: categoryId } = await references(first, "01 A 111 AA"));
    ({ truck: otherTruckId, driver: otherDriverId, client: otherClientId, category: otherCategoryId } = await references(second, "02 B 222 BB"));
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("a document and its lines", () => {
    it("two lines that sum to zero are a document", async () => {
      const id = uuid();

      expect(await attempt(pool, (client) => insertPair(client, first, id))).toEqual(ACCEPTED);

      expect(await count("SELECT 1 FROM entry_lines WHERE document_id = $1", [id])).toBe(2);
    });

    it("a document without lines does not commit", async () => {
      const id = uuid();

      expect(await attempt(pool, (client) => insertDocument(client, first, id))).toEqual({ code: CHECK, constraint: "documents_lines_check" });

      expect(await count("SELECT 1 FROM documents WHERE id = $1", [id])).toBe(0);
    });

    it("a document of one line does not commit", async () => {
      const id = uuid();

      const answer = await attempt(pool, async (client) => {
        await insertDocument(client, first, id);
        await insertLine(client, first, id, "cash", "USD", 10000, 1, 10000);
      });

      expect(answer).toEqual({ code: CHECK, constraint: "documents_lines_check" });
      expect(await count("SELECT 1 FROM entry_lines WHERE document_id = $1", [id])).toBe(0);
    });

    it("a document that does not sum to zero in US cents does not commit, by a cent or by a lot", async () => {
      for (const credit of [-9999, -10001, -1, 10000]) {
        const id = uuid();

        const answer = await attempt(pool, async (client) => {
          await insertDocument(client, first, id);
          await insertLine(client, first, id, "cash", "USD", 10000, 1, 10000);
          await insertLine(client, first, id, "owner_equity", "USD", credit, 1, credit);
        });

        expect(answer, String(credit)).toEqual({ code: CHECK, constraint: "documents_balance_check" });
      }
    });

    it("three lines balance as well as two, and it is the cents that must balance, not the amounts", async () => {
      const id = uuid();

      // 1 000 000.00 UZS at 12 650.5 are 79.05 dollars; 79.05 dollars out of the capital.
      const answer = await attempt(pool, async (client) => {
        await insertDocument(client, first, id);
        await insertLine(client, first, id, "cash", "UZS", 100000000, "12650.5", 7905);
        await insertLine(client, first, id, "owner_equity", "USD", -7000, 1, -7000);
        await insertLine(client, first, id, "owner_equity", "USD", -905, 1, -905);
      });

      expect(answer).toEqual(ACCEPTED);
    });

    it("making the checks immediate does not get around them: the document is then refused at once", async () => {
      const id = uuid();

      const answer = await attempt(pool, async (client) => {
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
        await insertDocument(client, first, id);
      });

      expect(answer).toEqual({ code: CHECK, constraint: "documents_lines_check" });
    });

    it("a document has a kind of the list, a date and a company", async () => {
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "gift"))).toEqual({ code: CHECK, constraint: "documents_kind_check" });
      expect((await rejected(pool, "INSERT INTO documents (id, company_id, kind) VALUES ($1, $2, 'owner_contribution')", [uuid(), first])).code).toBe(NOT_NULL);
      // A document of no company has no period to be dated in: the trigger says so before the column does.
      expect(await rejected(pool, "INSERT INTO documents (id, kind, doc_date) VALUES ($1, 'owner_contribution', '2026-11-20')", [uuid()])).toEqual({ code: FOREIGN_KEY, constraint: "documents_settings_fkey" });
      expect((await rejected(pool, "INSERT INTO documents (id, company_id, kind, doc_date) VALUES ($1, 999999, 'owner_contribution', '2026-11-20')", [uuid()])).code).toBe(FOREIGN_KEY);
    });

    it("has the unique sets the pointers of the forms reference: (company_id, id) and (company_id, id, kind)", async () => {
      const sets = await pool.query<{ columns: string[] }>(
        `SELECT (SELECT array_agg(a.attname::text ORDER BY k.position)
                   FROM unnest(c.conkey) WITH ORDINALITY AS k (attnum, position)
                   JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS columns
           FROM pg_constraint c
          WHERE c.conrelid = 'documents'::regclass AND c.contype IN ('u', 'p')`,
      );

      const columns = sets.rows.map((row) => row.columns.join(","));
      expect(columns).toEqual(expect.arrayContaining(["id", "company_id,id", "company_id,id,kind", "reverses_document_id", "company_id,seq"]));
    });

    it("takes the same id once, whatever the company", async () => {
      const id = await committed(first);

      expect(await attempt(pool, (client) => insertPair(client, second, id))).toMatchObject({ code: UNIQUE });
      expect(await attempt(pool, (client) => insertPair(client, first, id))).toMatchObject({ code: UNIQUE });
    });

    it("names its author and whoever hid it through their membership of the same company", async () => {
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "owner_contribution", "2026-11-20", { created_by: adminId }))).toEqual(ACCEPTED);
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "owner_contribution", "2026-11-20", { created_by: outsiderId }))).toEqual({
        code: FOREIGN_KEY,
        constraint: "documents_created_by_fkey",
      });
    });

    it("a line takes its author and its moment from its document, whatever the INSERT says", async () => {
      const id = uuid();
      const at = "2026-11-20T08:00:00.000Z";

      await attempt(pool, async (client) => {
        await insertDocument(client, first, id, "owner_contribution", "2026-11-20", { created_by: adminId, created_at: at });
        await client.query(`${LINE_SQL.replace("category_id)", "category_id, created_by, created_at)").replace("$13)", "$13, NULL, '2001-01-01')")}`, lineParams(first, id, "cash", "USD", 500, 1, 500));
        await insertLine(client, first, id, "owner_equity", "USD", -500, 1, -500);
      });

      const lines = await pool.query<{ created_by: string; created_at: Date }>("SELECT created_by, created_at FROM entry_lines WHERE document_id = $1", [id]);
      expect(lines.rows).toHaveLength(2);
      for (const line of lines.rows) {
        expect(Number(line.created_by)).toBe(adminId);
        expect(line.created_at.toISOString()).toBe(at);
      }
    });
  });

  describe("the value date of a document", () => {
    const valueDate = (id: string) => one<{ day: string }>("SELECT to_char(value_date, 'YYYY-MM-DD') AS day FROM documents WHERE id = $1", [id]);

    it("is the date of the document unless said, and never after it", async () => {
      const plain = await committed(first, "owner_contribution", "2026-11-20");
      const earlier = await committed(first, "owner_contribution", "2026-11-20", { value_date: "2026-10-22" });

      expect(await valueDate(plain)).toEqual({ day: "2026-11-20" });
      expect(await valueDate(earlier)).toEqual({ day: "2026-10-22" });
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "owner_contribution", "2026-11-20", { value_date: "2026-11-21" }))).toEqual({ code: CHECK, constraint: "documents_value_date_check" });
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "owner_contribution", "2026-11-20", { value_date: "2026-11-20" }))).toEqual(ACCEPTED);
    });

    it("does not change afterwards", async () => {
      const id = await committed(first, "owner_contribution", "2026-11-20", { value_date: "2026-10-22" });
      const immutable = { code: CHECK, constraint: "documents_immutable" };

      expect(await rejected(pool, "UPDATE documents SET value_date = '2026-11-20' WHERE id = $1", [id])).toEqual(immutable);
      expect(await rejected(pool, "UPDATE documents SET value_date = '2026-10-21' WHERE id = $1", [id])).toEqual(immutable);
      expect(await rejected(pool, "UPDATE documents SET value_date = NULL WHERE id = $1", [id])).toEqual(immutable);
      expect(await valueDate(id)).toEqual({ day: "2026-10-22" });
    });

    it("of a reversal is that of its target, as its rates are", async () => {
      const id = await committed(first, "owner_contribution", "2026-11-20", { value_date: "2026-10-22" });
      const mirror = { code: CHECK, constraint: "documents_reversal_mirror" };

      // Its own date (what the column takes when nothing is said), and a day that is neither.
      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20", { value_date: null }))).toEqual(mirror);
      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20", { value_date: "2026-11-20" }))).toEqual(mirror);
      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20", { value_date: "2026-10-23" }))).toEqual(mirror);
      expect(await one("SELECT hidden_at FROM documents WHERE id = $1", [id])).toEqual({ hidden_at: null });

      const reversal = uuid();
      expect(await attempt(pool, (client) => insertReversal(client, first, id, reversal, "2026-11-20", { value_date: "2026-10-22" }))).toEqual(ACCEPTED);
      expect(await valueDate(reversal)).toEqual({ day: "2026-10-22" });
    });
  });

  describe("lines only from the transaction that created the document", () => {
    it("a line added later, by another transaction, is refused at once", async () => {
      const id = await committed();

      const answer = await rejected(pool, LINE_SQL, lineParams(first, id, "cash", "USD", 500, 1, 500));

      expect(answer).toEqual({ code: CHECK, constraint: "entry_lines_document_open" });
      // A balanced pair is no better: the document is closed to everybody.
      const pair = await attempt(pool, async (client) => {
        await insertLine(client, first, id, "cash", "USD", 500, 1, 500);
        await insertLine(client, first, id, "owner_equity", "USD", -500, 1, -500);
      });
      expect(pair).toEqual({ code: CHECK, constraint: "entry_lines_document_open" });
      expect(await count("SELECT 1 FROM entry_lines WHERE document_id = $1", [id])).toBe(2);
    });

    it("a document that is being written by one transaction takes no line from another", async () => {
      const id = uuid();
      const writer = await pool.connect();
      try {
        await writer.query("BEGIN");
        await insertPair(writer, first, id);

        // The other transaction does not even see the document.
        expect(await rejected(pool, LINE_SQL, lineParams(first, id, "cash", "USD", 500, 1, 500))).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_document_fkey" });

        await writer.query("COMMIT");
      } finally {
        writer.release();
      }
    });

    it("the stamp of the transaction cannot be forged at the insert or changed later", async () => {
      const id = uuid();
      // Claims to belong to a transaction far in the future, which a later one could then pose as.
      await attempt(pool, (client) => insertPair(client, first, id, "owner_contribution", "2026-11-20", { created_txid: "999999999", created_xact_at: "2099-01-01" }));

      const stamp = await one<{ txid: string; current: string; at: Date }>("SELECT created_txid::text AS txid, pg_current_xact_id()::text AS current, created_xact_at AS at FROM documents WHERE id = $1", [id]);
      expect(BigInt(stamp.txid)).toBeLessThan(BigInt(stamp.current));
      expect(stamp.at.getFullYear()).toBeLessThan(2099);

      expect(await rejected(pool, "UPDATE documents SET created_txid = pg_current_xact_id() WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "documents_immutable" });
      expect(await rejected(pool, "UPDATE documents SET created_xact_at = now() WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "documents_immutable" });
    });

    it("a line goes into a document of its own company only", async () => {
      const id = uuid();

      const answer = await attempt(pool, async (client) => {
        await insertDocument(client, first, id);
        await insertLine(client, second, id, "cash", "USD", 500, 1, 500);
      });

      expect(answer).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_document_fkey" });
      expect((await rejected(pool, LINE_SQL, lineParams(first, uuid(), "cash", "USD", 500, 1, 500))).code).toBe(FOREIGN_KEY);
    });
  });

  describe("nothing is changed, deleted or truncated", () => {
    it("a line is never updated or deleted", async () => {
      const id = await committed();
      const before = (await pool.query("SELECT * FROM entry_lines WHERE document_id = $1 ORDER BY id", [id])).rows;

      for (const sql of [
        "UPDATE entry_lines SET usd_minor = usd_minor * 2 WHERE document_id = $1",
        "UPDATE entry_lines SET amount_minor = 1, usd_minor = 1 WHERE document_id = $1 AND account = 'cash'",
        "UPDATE entry_lines SET account = 'owner_equity' WHERE document_id = $1",
        "UPDATE entry_lines SET truck_id = NULL WHERE document_id = $1",
        "UPDATE entry_lines SET created_at = now() WHERE document_id = $1",
        // A change of nothing is a change all the same.
        "UPDATE entry_lines SET usd_minor = usd_minor WHERE document_id = $1",
        "DELETE FROM entry_lines WHERE document_id = $1",
      ]) {
        expect(await rejected(pool, sql, [id]), sql).toEqual({ code: CHECK, constraint: "entry_lines_immutable" });
      }

      expect((await pool.query("SELECT * FROM entry_lines WHERE document_id = $1 ORDER BY id", [id])).rows).toEqual(before);
    });

    it("a line cannot be moved to another document, even to one being written now", async () => {
      const id = await committed();

      const answer = await attempt(pool, async (client) => {
        const other = uuid();
        await insertPair(client, first, other);
        await client.query("UPDATE entry_lines SET document_id = $2 WHERE document_id = $1", [id, other]);
      });

      expect(answer).toEqual({ code: CHECK, constraint: "entry_lines_immutable" });
    });

    it("a document is never deleted, and nothing of it changes", async () => {
      const id = await committed();
      const other = await committed();
      const before = await one("SELECT * FROM documents WHERE id = $1", [id]);

      for (const sql of [
        "DELETE FROM documents WHERE id = $1",
        "UPDATE documents SET doc_date = '2026-11-21' WHERE id = $1",
        "UPDATE documents SET kind = 'owner_withdrawal' WHERE id = $1",
        `UPDATE documents SET company_id = ${second} WHERE id = $1`,
        `UPDATE documents SET created_by = ${adminId} WHERE id = $1`,
        "UPDATE documents SET created_at = now() WHERE id = $1",
        `UPDATE documents SET truck_id = ${truckId} WHERE id = $1`,
        `UPDATE documents SET kind = 'reversal', reverses_document_id = '${other}' WHERE id = $1`,
        `UPDATE documents SET id = '${uuid()}' WHERE id = $1`,
      ]) {
        expect(await rejected(pool, sql, [id]), sql).toEqual({ code: CHECK, constraint: "documents_immutable" });
      }
      // The order of writing is not even a column an UPDATE may name.
      expect((await rejected(pool, "UPDATE documents SET seq = 1 WHERE id = $1", [id])).code).toBe("428C9");

      expect(await one("SELECT * FROM documents WHERE id = $1", [id])).toEqual(before);
    });

    it("neither table is truncated, on its own or along with another", async () => {
      const documents = await count("SELECT 1 FROM documents");
      const lines = await count("SELECT 1 FROM entry_lines");

      expect(await rejected(pool, "TRUNCATE entry_lines")).toEqual({ code: CHECK, constraint: "entry_lines_immutable" });
      for (const sql of ["TRUNCATE documents CASCADE", "TRUNCATE entry_lines, documents CASCADE", "TRUNCATE companies CASCADE", "TRUNCATE trucks CASCADE"]) {
        const answer = await rejected(pool, sql);
        expect(answer.code, sql).toBe(CHECK);
        expect(answer.constraint, sql).toMatch(/^(documents|entry_lines)_immutable$/);
      }

      expect(await count("SELECT 1 FROM documents")).toBe(documents);
      expect(await count("SELECT 1 FROM entry_lines")).toBe(lines);
    });
  });

  describe("the dimensions of a line", () => {
    const LOAD = "0b0f6a46-58a5-4b63-9f5e-6f4b2a0d7c11";
    const TRIP = 7;
    type Name = keyof Dimensions;
    type Rule = { account: string; allowed: Name[][]; refused: Name[][] };
    const nothing: Name[][] = [["driver_id"], ["client_id"], ["truck_id"], ["trip_id", "truck_id"], ["load_id"], ["category_id"]];
    const driverOnly = {
      allowed: [["driver_id"]] as Name[][],
      refused: [[], ["client_id"], ["driver_id", "client_id"], ["driver_id", "truck_id"], ["driver_id", "trip_id"], ["driver_id", "load_id"], ["driver_id", "category_id"]] as Name[][],
    };
    const RULES: Rule[] = [
      { account: "cash", allowed: [[]], refused: nothing },
      { account: "owner_equity", allowed: [[]], refused: nothing },
      { account: "advance_pending", ...driverOnly },
      { account: "driver_wallet", ...driverOnly },
      {
        account: "client_receivable",
        allowed: [["client_id"], ["client_id", "load_id"]],
        refused: [[], ["load_id"], ["driver_id"], ["client_id", "driver_id"], ["client_id", "trip_id"], ["client_id", "truck_id"], ["client_id", "category_id"]],
      },
      {
        account: "driver_payable",
        allowed: [["driver_id"], ["driver_id", "trip_id"]],
        refused: [[], ["trip_id"], ["driver_id", "client_id"], ["driver_id", "truck_id"], ["driver_id", "load_id"], ["driver_id", "category_id"]],
      },
      {
        account: "income",
        allowed: [["load_id", "trip_id", "truck_id"]],
        refused: [
          [],
          ["load_id", "trip_id"],
          ["load_id", "truck_id"],
          ["trip_id", "truck_id"],
          ["load_id", "trip_id", "truck_id", "driver_id"],
          ["load_id", "trip_id", "truck_id", "client_id"],
          ["load_id", "trip_id", "truck_id", "category_id"],
        ],
      },
      {
        account: "expense",
        allowed: [
          // The company, a truck, a trip of a truck.
          ["category_id"],
          ["category_id", "truck_id"],
          ["category_id", "trip_id", "truck_id"],
          // Who paid from a wallet, and the load of a commission.
          ["category_id", "driver_id"],
          ["category_id", "trip_id", "truck_id", "driver_id"],
          ["category_id", "trip_id", "truck_id", "load_id"],
        ],
        refused: [[], ["truck_id"], ["category_id", "trip_id"], ["category_id", "load_id"], ["category_id", "truck_id", "load_id"], ["category_id", "client_id"]],
      },
      {
        account: "fx_difference",
        allowed: [[], ["trip_id", "truck_id"]],
        refused: [["trip_id"], ["truck_id"], ["driver_id"], ["client_id"], ["load_id"], ["category_id"]],
      },
    ];

    it("covers every account of the journal", async () => {
      const accounts = await one<{ definition: string }>("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'entry_lines_account_check'");

      for (const rule of RULES) expect(accounts.definition).toContain(`'${rule.account}'`);
      expect(accounts.definition.match(/'[a-z_]+'/g)).toHaveLength(RULES.length);
    });

    it.each(RULES)("$account: takes the dimensions it requires and allows, and no others", async (rule) => {
      const values: Dimensions = { driver_id: driverId, client_id: clientId, trip_id: TRIP, truck_id: truckId, load_id: LOAD, category_id: categoryId };
      const pick = (names: Name[]): Dimensions => Object.fromEntries(names.map((name) => [name, values[name]]));
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // As ticket 6 will leave the table, so the rules about trips and loads can be shown now. Taken back below.
        await client.query("ALTER TABLE entry_lines DROP CONSTRAINT entry_lines_no_trips_yet");
        const id = uuid();
        // A load stands in a line of a client's debt only in the accrual of that load.
        await insertDocument(client, first, id, "load_accrual");

        for (const names of rule.allowed) {
          expect(await refusedInside(client, LINE_SQL, lineParams(first, id, rule.account, "USD", 100, 1, 100, pick(names))), `allowed: ${names.join(", ") || "none"}`).toEqual(ACCEPTED);
        }
        for (const names of rule.refused) {
          expect(await refusedInside(client, LINE_SQL, lineParams(first, id, rule.account, "USD", 100, 1, 100, pick(names))), `refused: ${names.join(", ") || "none"}`).toEqual({
            code: CHECK,
            constraint: "entry_lines_dimensions_check",
          });
        }
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("an account that is not on the list has no lines", async () => {
      const answer = await attempt(pool, async (client) => {
        const id = uuid();
        await insertDocument(client, first, id);
        await insertLine(client, first, id, "bank", "USD", 100, 1, 100);
      });

      expect(answer).toEqual({ code: CHECK, constraint: "entry_lines_account_check" });
    });

    it("a load stands in a line of a client's debt only where the load is accrued", async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("ALTER TABLE entry_lines DROP CONSTRAINT entry_lines_no_trips_yet");
        const kinds = { load_accrual: ACCEPTED, opening_balance: ACCEPTED, client_payment: { code: CHECK, constraint: "entry_lines_load_accrual_check" }, revaluation: { code: CHECK, constraint: "entry_lines_load_accrual_check" } };
        for (const [kind, answer] of Object.entries(kinds)) {
          const id = uuid();
          await insertDocument(client, first, id, kind);
          expect(await refusedInside(client, LINE_SQL, lineParams(first, id, "client_receivable", "USD", 100, 1, 100, { client_id: clientId, load_id: LOAD })), kind).toEqual(answer);
          // Without the load the line is fine in any of them.
          expect(await refusedInside(client, LINE_SQL, lineParams(first, id, "client_receivable", "USD", 100, 1, 100, { client_id: clientId })), kind).toEqual(ACCEPTED);
        }
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("each dimension names a row of the same company", async () => {
      const cases: Array<[string, Dimensions, string]> = [
        ["driver_wallet", { driver_id: otherDriverId }, "entry_lines_driver_fkey"],
        ["driver_wallet", { driver_id: 999999 }, "entry_lines_driver_fkey"],
        ["client_receivable", { client_id: otherClientId }, "entry_lines_client_fkey"],
        ["expense", { category_id: categoryId, truck_id: otherTruckId }, "entry_lines_truck_fkey"],
        ["expense", { category_id: otherCategoryId }, "entry_lines_category_fkey"],
        ["expense", { category_id: 999999 }, "entry_lines_category_fkey"],
      ];
      for (const [account, dimensions, constraint] of cases) {
        const answer = await attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id);
          await insertLine(client, first, id, account, "USD", 100, 1, 100, dimensions);
          await insertLine(client, first, id, "cash", "USD", -100, 1, -100);
        });

        expect(answer, constraint).toEqual({ code: FOREIGN_KEY, constraint });
      }
      // The same rows in a document of their own company are fine.
      const own = await attempt(pool, async (client) => {
        const id = uuid();
        await insertDocument(client, second, id);
        await insertLine(client, second, id, "expense", "USD", 100, 1, 100, { category_id: otherCategoryId, truck_id: otherTruckId });
        await insertLine(client, second, id, "cash", "USD", -100, 1, -100);
      });
      expect(own).toEqual(ACCEPTED);
    });

    it("a document names a truck of its own company", async () => {
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "cash_expense", "2026-11-20", { truck_id: truckId }))).toEqual(ACCEPTED);
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "cash_expense", "2026-11-20", { truck_id: otherTruckId }))).toEqual({ code: FOREIGN_KEY, constraint: "documents_truck_fkey" });
    });
  });

  describe("no trips yet", () => {
    it("a document, a line, an expense and a mirror row cannot name a trip, a load or an attachment while those tables are not there", async () => {
      const load = uuid();

      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "salary_accrual", "2026-11-20", { trip_id: 1 }))).toEqual({ code: CHECK, constraint: "documents_no_trips_yet" });
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "salary_accrual", "2026-11-20", { trip_id: 1, truck_id: truckId }))).toEqual({ code: CHECK, constraint: "documents_no_trips_yet" });

      const lines: Array<[string, Dimensions]> = [
        ["expense", { category_id: categoryId, trip_id: 1, truck_id: truckId }],
        ["expense", { category_id: categoryId, trip_id: 1, truck_id: truckId, load_id: load }],
        ["income", { load_id: load, trip_id: 1, truck_id: truckId }],
        ["driver_payable", { driver_id: driverId, trip_id: 1 }],
        ["fx_difference", { trip_id: 1, truck_id: truckId }],
        ["client_receivable", { client_id: clientId, load_id: load }],
      ];
      for (const [account, dimensions] of lines) {
        const answer = await attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, "load_accrual");
          await insertLine(client, first, id, account, "USD", 100, 1, 100, dimensions);
        });
        expect(answer, account).toEqual({ code: CHECK, constraint: "entry_lines_no_trips_yet" });
      }

      const document = await committed(first, "cash_expense");
      const expense = (extra: string, values: string) =>
        rejected(
          pool,
          `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, truck_id, amount_minor, currency_code${extra})
           VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', $5, $6, 100, 'USD'${values})`,
          [uuid(), first, document, categoryId, extra.includes("trip_id") ? "trip" : "truck", truckId],
        );
      expect(await expense(", trip_id", ", 1")).toEqual({ code: CHECK, constraint: "expenses_no_trips_yet" });
      expect(await expense(", trip_id, load_id", `, 1, '${load}'`)).toEqual({ code: CHECK, constraint: "expenses_no_trips_yet" });
      expect(await expense(", load_id", `, '${load}'`)).toEqual({ code: CHECK, constraint: "expenses_load_trip_check" });

      const outbox = (columns: string, values: string, event = "created") =>
        rejected(pool, `INSERT INTO outbox_messages (company_id, channel, event, ${columns}) VALUES ($1, 'telegram', '${event}', ${values})`, [first]);
      expect(await outbox("trip_id", "1", "trip_closed")).toEqual({ code: CHECK, constraint: "outbox_messages_no_trips_yet" });
      expect(await outbox("document_id, trip_id", `'${document}', 1`)).toEqual({ code: CHECK, constraint: "outbox_messages_no_trips_yet" });
      expect(await outbox("document_id, attachment_id", `'${document}', 1`, "proof_added")).toEqual({ code: CHECK, constraint: "outbox_messages_no_attachments_yet" });
    });

    it("once trips are there, a document that names a trip names its truck too", async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // As ticket 6 will leave the table. Taken back below.
        await client.query("ALTER TABLE documents DROP CONSTRAINT documents_no_trips_yet");
        const document = "INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id) VALUES ($1, $2, 'salary_accrual', '2026-11-20', $3, $4)";

        expect(await refusedInside(client, document, [uuid(), first, 1, null])).toEqual({ code: CHECK, constraint: "documents_trip_truck_check" });
        expect(await refusedInside(client, document, [uuid(), first, 1, truckId])).toEqual(ACCEPTED);
        expect(await refusedInside(client, document, [uuid(), first, null, truckId])).toEqual(ACCEPTED);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("once attachments are there, a mirror row names one only for the event of a proof", async () => {
      const document = await committed();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // As ticket 12 will leave the table. Taken back below.
        await client.query("ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_no_attachments_yet");
        const row = "INSERT INTO outbox_messages (company_id, channel, event, document_id, attachment_id) VALUES ($1, 'telegram', $2, $3, 1)";

        expect(await refusedInside(client, row, [first, "created", document])).toEqual({ code: CHECK, constraint: "outbox_messages_attachment_check" });
        expect(await refusedInside(client, row, [first, "proof_added", document])).toEqual(ACCEPTED);
        // A second file of the same expense is a message of its own; the same file is not sent twice.
        expect(await refusedInside(client, row.replace(", 1)", ", 2)"), [first, "proof_added", document])).toEqual(ACCEPTED);
        expect(await refusedInside(client, row, [first, "proof_added", document])).toEqual({ code: UNIQUE, constraint: "outbox_messages_event_key" });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("the columns are there with their types, waiting for the keys the later tickets add", async () => {
      const columns = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name IN ('trip_id', 'load_id', 'attachment_id')
            AND table_name IN ('documents', 'entry_lines', 'expenses', 'outbox_messages')
          ORDER BY table_name, column_name`,
      );

      expect(columns.rows.map((row) => `${row.table_name}.${row.column_name} ${row.data_type}`)).toEqual([
        "documents.trip_id bigint",
        "entry_lines.load_id uuid",
        "entry_lines.trip_id bigint",
        "expenses.load_id uuid",
        "expenses.trip_id bigint",
        "outbox_messages.attachment_id bigint",
        "outbox_messages.trip_id bigint",
      ]);
    });
  });

  describe("the two amounts of a line", () => {
    /** A document of one amount in a currency, in and out, valued as the test says. */
    const valued = (currency: string, amount: number | string, rate: number | string, usd: number | string, kind = "owner_contribution") =>
      attempt(pool, async (client) => {
        const id = uuid();
        await insertDocument(client, first, id, kind);
        await insertLine(client, first, id, "cash", currency, amount, rate, usd);
        await insertLine(client, first, id, "owner_equity", currency, typeof amount === "number" ? -amount : `-${amount}`, rate, typeof usd === "number" ? -usd : `-${usd}`);
      });
    const usdCheck = { code: CHECK, constraint: "entry_lines_usd_check" };

    it("a dollar line has the rate 1 and is worth its amount", async () => {
      expect(await valued("USD", 10000, 1, 10000)).toEqual(ACCEPTED);
      expect(await valued("USD", 10000, "1.00000001", 10000)).toEqual({ code: CHECK, constraint: "entry_lines_usd_line_check" });
      expect(await valued("USD", 10000, 2, 10000)).toEqual({ code: CHECK, constraint: "entry_lines_usd_line_check" });
      expect(await valued("USD", 10000, 2, 5000)).toEqual({ code: CHECK, constraint: "entry_lines_usd_line_check" });
      expect(await valued("USD", 10000, 1, 9999)).toEqual({ code: CHECK, constraint: "entry_lines_usd_line_check" });
    });

    it("no line is worth nothing, and a rate is more than zero", async () => {
      expect(await valued("UZS", 100000000, "12650.5", 0)).toEqual({ code: CHECK, constraint: "entry_lines_usd_nonzero_check" });
      expect(await valued("USD", 0, 1, 0)).toEqual({ code: CHECK, constraint: "entry_lines_usd_nonzero_check" });
      expect(await valued("UZS", 100000000, 0, 7905)).toEqual({ code: CHECK, constraint: "entry_lines_rate_check" });
      expect(await valued("UZS", 100000000, "-12650.5", -7905)).toEqual({ code: CHECK, constraint: "entry_lines_rate_check" });
    });

    it("the cents of a line that is not in dollars are its amount at its rate, within one cent", async () => {
      // 1 000 000.00 UZS at 12 650.5 are 79.0482... dollars.
      expect(await valued("UZS", 100000000, "12650.5", 7905)).toEqual(ACCEPTED);
      expect(await valued("UZS", 100000000, "12650.5", 7904)).toEqual(ACCEPTED);
      expect(await valued("UZS", 100000000, "12650.5", 7906)).toEqual(usdCheck);
      expect(await valued("UZS", 100000000, "12650.5", 7903)).toEqual(usdCheck);
      // The rate of another day, or the amount taken for dollars.
      expect(await valued("UZS", 100000000, "12000", 7905)).toEqual(usdCheck);
      expect(await valued("UZS", 100000000, "12650.5", 100000000)).toEqual(usdCheck);
      // 25 301.00 UZS at 12 650.5 are 2.00 dollars exactly: a cent either way is the edge, two are over it.
      expect(await valued("UZS", 2530100, "12650.5", 200)).toEqual(ACCEPTED);
      expect(await valued("UZS", 2530100, "12650.5", 201)).toEqual(ACCEPTED);
      expect(await valued("UZS", 2530100, "12650.5", 199)).toEqual(ACCEPTED);
      expect(await valued("UZS", 2530100, "12650.5", 202)).toEqual(usdCheck);
      expect(await valued("UZS", 2530100, "12650.5", 198)).toEqual(usdCheck);
    });

    it("the cents have the sign of the amount", async () => {
      const answer = await attempt(pool, async (client) => {
        const id = uuid();
        await insertDocument(client, first, id);
        // Both lines say "money in" in soums and the opposite in cents.
        await insertLine(client, first, id, "cash", "UZS", 2530100, "12650.5", -200);
        await insertLine(client, first, id, "owner_equity", "UZS", -2530100, "12650.5", 200);
      });

      expect(answer).toEqual(usdCheck);
    });

    it("counts by the number of digits the currency has after the point", async () => {
      // A currency without minor units and one with three digits of them. Neither is in the starting list.
      await pool.query("INSERT INTO currencies (code, minor_exponent, name_ru, name_uz) VALUES ('JPY', 0, 'Иена', 'Iyena'), ('KWD', 3, 'Кувейтский динар', 'Quvayt dinori')");
      await pool.query("INSERT INTO company_currencies (company_id, currency_code) VALUES ($1, 'JPY'), ($1, 'KWD')", [first]);

      // 15 000 yen at 150 are 100.00 dollars, not 1.00.
      expect(await valued("JPY", 15000, 150, 10000)).toEqual(ACCEPTED);
      expect(await valued("JPY", 15000, 150, 100)).toEqual(usdCheck);
      // 0.300 dinars at 0.3 are 1.00 dollar, not 10.00.
      expect(await valued("KWD", 300, "0.3", 100)).toEqual(ACCEPTED);
      expect(await valued("KWD", 300, "0.3", 1000)).toEqual(usdCheck);
    });

    it("an amount of zero is for a revaluation alone, where the line carries cents only", async () => {
      const revalued = (kind: string) =>
        attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, kind);
          // The soums in the desk are worth 5.00 dollars less at the rate of the day.
          await insertLine(client, first, id, "cash", "UZS", 0, "12800", -500);
          await insertLine(client, first, id, "fx_difference", "USD", 500, 1, 500);
        });

      expect(await revalued("revaluation")).toEqual(ACCEPTED);
      for (const kind of ["owner_contribution", "cash_expense", "client_payment", "exchange"]) {
        expect(await revalued(kind), kind).toEqual({ code: CHECK, constraint: "entry_lines_zero_amount_check" });
      }
    });

    it("the salary to pay is in dollars", async () => {
      const payable = (currency: string, rate: number | string, usd: number) =>
        attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, "salary_payout");
          await insertLine(client, first, id, "driver_payable", currency, currency === "USD" ? usd : 25301000, rate, usd, { driver_id: driverId });
          await insertLine(client, first, id, "cash", "USD", -usd, 1, -usd);
        });

      expect(await payable("USD", 1, 2000)).toEqual(ACCEPTED);
      expect(await payable("UZS", "12650.5", 2000)).toEqual({ code: CHECK, constraint: "entry_lines_payable_usd_check" });
    });

    it("a line is in a currency the company works with", async () => {
      // A currency of the world that this company never took.
      await pool.query("INSERT INTO currencies (code, minor_exponent, name_ru, name_uz) VALUES ('EUR', 2, 'Евро', 'Yevro')");

      expect(await valued("EUR", 10000, "0.92", 10870)).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_currency_fkey" });
      expect(await valued("XXX", 10000, 1, 10000)).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_currency_fkey" });
    });
  });

  describe("a reversal", () => {
    it("hides its target in the same statement, with its own author and moment", async () => {
      const id = await committed(first, "owner_contribution", "2026-11-20", { created_by: adminId });
      const reversal = uuid();
      const at = "2026-11-22T09:30:00.123Z";

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await insertDocument(client, first, reversal, "reversal", "2026-11-20", { reverses_document_id: id, created_by: adminId, created_at: at });
        // Before a single line of the reversal is there, in the very transaction.
        const hidden = await client.query<{ hidden_at: Date; hidden_by: string }>("SELECT hidden_at, hidden_by FROM documents WHERE id = $1", [id]);
        expect(hidden.rows[0]!.hidden_at.toISOString()).toBe(at);
        expect(Number(hidden.rows[0]!.hidden_by)).toBe(adminId);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      expect(await one("SELECT hidden_at, hidden_by FROM documents WHERE id = $1", [id])).toEqual({ hidden_at: null, hidden_by: null });

      expect(await attempt(pool, (db) => insertReversal(db, first, id, reversal, "2026-11-20", { created_by: adminId, created_at: at }))).toEqual(ACCEPTED);
      const after = await one<{ hidden_at: Date; hidden_by: string }>("SELECT hidden_at, hidden_by FROM documents WHERE id = $1", [id]);
      expect(after.hidden_at.toISOString()).toBe(at);
      expect(Number(after.hidden_by)).toBe(adminId);
      // The two sum to zero in every account.
      const sums = await pool.query("SELECT account, sum(amount_minor)::int AS amount, sum(usd_minor)::int AS usd FROM entry_lines WHERE document_id IN ($1, $2) GROUP BY account ORDER BY account", [id, reversal]);
      expect(sums.rows).toEqual([
        { account: "cash", amount: 0, usd: 0 },
        { account: "owner_equity", amount: 0, usd: 0 },
      ]);
    });

    it("a reversal by the system hides in the name of nobody", async () => {
      const id = await committed();

      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20"))).toEqual(ACCEPTED);

      const hidden = await one<{ hidden_at: Date | null; hidden_by: string | null }>("SELECT hidden_at, hidden_by FROM documents WHERE id = $1", [id]);
      expect(hidden.hidden_at).not.toBeNull();
      expect(hidden.hidden_by).toBeNull();
    });

    it("is the only kind that names a document it reverses, and names another document than itself", async () => {
      const id = await committed();
      const own = uuid();

      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "reversal"))).toEqual({ code: CHECK, constraint: "documents_reversal_check" });
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "owner_withdrawal", "2026-11-20", { reverses_document_id: id }))).toEqual({ code: CHECK, constraint: "documents_reversal_check" });
      expect(await attempt(pool, (client) => insertPair(client, first, own, "reversal", "2026-11-20", { reverses_document_id: own }))).toEqual({ code: CHECK, constraint: "documents_reverses_self_check" });
      expect(await one("SELECT hidden_at FROM documents WHERE id = $1", [id])).toEqual({ hidden_at: null });
    });

    it("cannot target a reversal", async () => {
      const id = await committed();
      const reversal = uuid();
      await attempt(pool, (client) => insertReversal(client, first, id, reversal, "2026-11-20"));

      expect(await attempt(pool, (client) => insertReversal(client, first, reversal, uuid(), "2026-11-20"))).toEqual({ code: CHECK, constraint: "documents_reversal_target" });

      expect(await one("SELECT hidden_at FROM documents WHERE id = $1", [reversal])).toEqual({ hidden_at: null });
    });

    it("cannot target a revaluation", async () => {
      const id = uuid();
      await attempt(pool, async (client) => {
        await insertDocument(client, first, id, "revaluation");
        await insertLine(client, first, id, "cash", "UZS", 0, "12800", -500);
        await insertLine(client, first, id, "fx_difference", "USD", 500, 1, 500);
      });

      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20"))).toEqual({ code: CHECK, constraint: "documents_reversal_target" });
    });

    it("cannot target a document twice", async () => {
      const id = await committed();
      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20"))).toEqual(ACCEPTED);

      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20"))).toEqual({ code: UNIQUE, constraint: "documents_reverses_key" });

      expect(await count("SELECT 1 FROM documents WHERE reverses_document_id = $1", [id])).toBe(1);
    });

    it("two reversals of one document at the same moment: one is written, the other waits and is refused", async () => {
      const id = await committed();

      const answers = await Promise.all([1, 2].map(() => attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20"))));

      expect(answers.filter((answer) => answer.code === "accepted")).toHaveLength(1);
      expect(answers.filter((answer) => answer.code !== "accepted")).toEqual([{ code: UNIQUE, constraint: "documents_reverses_key" }]);
      expect(await count("SELECT 1 FROM documents WHERE reverses_document_id = $1", [id])).toBe(1);
    });

    it("cannot target a document of another company", async () => {
      const id = await committed(second);

      const answer = await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20"));

      expect(answer).toEqual({ code: FOREIGN_KEY, constraint: "documents_reverses_fkey" });
      expect(await one("SELECT hidden_at FROM documents WHERE id = $1", [id])).toEqual({ hidden_at: null });
      expect((await attempt(pool, (client) => insertPair(client, first, uuid(), "reversal", "2026-11-20", { reverses_document_id: uuid() }))).code).toBe(FOREIGN_KEY);
    });

    it("is its target with the signs turned, line for line, and nothing else", async () => {
      const id = uuid();
      await attempt(pool, async (client) => {
        await insertDocument(client, first, id, "cash_expense", "2026-11-20", { truck_id: truckId });
        await insertLine(client, first, id, "expense", "UZS", 100000000, "12650.5", 7905, { category_id: categoryId, truck_id: truckId });
        await insertLine(client, first, id, "cash", "UZS", -100000000, "12650.5", -7905);
      });
      const mirror = { code: CHECK, constraint: "documents_reversal_mirror" };
      type Line = [string, string, number, string, number, Dimensions];
      const reversed = (lines: Line[], truck: number | null = truckId) =>
        attempt(pool, async (client) => {
          const reversal = uuid();
          await insertDocument(client, first, reversal, "reversal", "2026-11-20", { reverses_document_id: id, truck_id: truck });
          for (const [account, currency, amount, rate, usd, dimensions] of lines) await insertLine(client, first, reversal, account, currency, amount, rate, usd, dimensions);
        });
      const expense = { category_id: categoryId, truck_id: truckId };

      // Balanced, every one of them; none is the document turned round.
      expect(await reversed([["expense", "UZS", -100000000, "12650.5", -7904, expense], ["cash", "UZS", 100000000, "12650.5", 7904, {}]]), "other cents").toEqual(mirror);
      expect(await reversed([["expense", "UZS", -100000000, "12650", -7905, expense], ["cash", "UZS", 100000000, "12650", 7905, {}]]), "the rate of another day").toEqual(mirror);
      expect(await reversed([["expense", "UZS", -100000000, "12650.5", -7905, { category_id: categoryId }], ["cash", "UZS", 100000000, "12650.5", 7905, {}]]), "without the truck").toEqual(mirror);
      expect(await reversed([["expense", "USD", -7905, "1", -7905, expense], ["cash", "USD", 7905, "1", 7905, {}]]), "in dollars").toEqual(mirror);
      expect(await reversed([["expense", "UZS", 100000000, "12650.5", 7905, expense], ["cash", "UZS", -100000000, "12650.5", -7905, {}]]), "the signs not turned").toEqual(mirror);
      expect(await reversed([["owner_equity", "UZS", -100000000, "12650.5", -7905, {}], ["cash", "UZS", 100000000, "12650.5", 7905, {}]]), "another account").toEqual(mirror);
      expect(
        await reversed([["expense", "UZS", -100000000, "12650.5", -7905, expense], ["cash", "UZS", 100000000, "12650.5", 7905, {}], ["cash", "USD", 100, "1", 100, {}], ["owner_equity", "USD", -100, "1", -100, {}]]),
        "two lines more",
      ).toEqual(mirror);
      expect(await reversed([["expense", "UZS", -100000000, "12650.5", -7905, expense], ["cash", "UZS", 100000000, "12650.5", 7905, {}]], null), "the document without the truck").toEqual(mirror);
      expect(await one("SELECT hidden_at FROM documents WHERE id = $1", [id])).toEqual({ hidden_at: null });

      expect(await reversed([["expense", "UZS", -100000000, "12650.5", -7905, expense], ["cash", "UZS", 100000000, "12650.5", 7905, {}]])).toEqual(ACCEPTED);
    });

    it("a reversed document takes no more lines, not even from the transaction that wrote it", async () => {
      // One transaction writes a document and its reversal, has both checked at once instead of at the commit, and
      // then adds to the document alone. The reversal is not looked at again when the lines of its target go in: the
      // hidden document would stand with 7 777.00 dollars more than its reversal takes back.
      const id = uuid();
      const reversal = uuid();
      const answer = await attempt(pool, async (client) => {
        await insertPair(client, first, id);
        await insertReversal(client, first, id, reversal, "2026-11-20");
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
        await client.query("SET CONSTRAINTS ALL DEFERRED");
        await insertLine(client, first, id, "cash", "USD", 777700, 1, 777700);
        await insertLine(client, first, id, "owner_equity", "USD", -777700, 1, -777700);
      });

      expect(answer).toEqual({ code: CHECK, constraint: "entry_lines_document_hidden" });
      expect(await count("SELECT 1 FROM documents WHERE id = ANY($1::uuid[])", [[id, reversal]])).toBe(0);

      // The same without the detour, and with the lines of the document written after its reversal.
      const late = await attempt(pool, async (client) => {
        await insertDocument(client, first, id);
        await insertDocument(client, first, reversal, "reversal", "2026-11-20", { reverses_document_id: id });
        await insertLine(client, first, id, "cash", "USD", 10000, 1, 10000);
      });
      expect(late).toEqual({ code: CHECK, constraint: "entry_lines_document_hidden" });

      // A reversal is checked again whenever a line of its own goes in, immediate or not.
      const more = await attempt(pool, async (client) => {
        await insertPair(client, first, id);
        await insertReversal(client, first, id, reversal, "2026-11-20");
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
        await insertLine(client, first, reversal, "cash", "USD", 500, 1, 500);
      });
      expect(more.code).toBe(CHECK);
      expect(await count("SELECT 1 FROM documents WHERE id = ANY($1::uuid[])", [[id, reversal]])).toBe(0);
    });

    it("carries the date of its target while that date is in an open period", async () => {
      const id = await committed();

      for (const date of ["2026-11-21", "2026-12-01"]) {
        expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), date)), date).toEqual({ code: CHECK, constraint: "documents_reversal_date" });
      }
      // An earlier day is before the value date of the target as well; with a value date of its own it is still not the day of the target.
      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-19"))).toEqual({ code: CHECK, constraint: "documents_value_date_check" });
      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-19", { value_date: "2026-11-19" }))).toEqual({ code: CHECK, constraint: "documents_reversal_date" });
      expect(await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20"))).toEqual(ACCEPTED);
    });
  });

  describe("hidden and replaced", () => {
    it("a document is not born hidden or replaced", async () => {
      const other = await committed();
      for (const extra of [{ hidden_at: "2026-11-20T10:00:00Z" }, { hidden_at: "2026-11-20T10:00:00Z", hidden_by: adminId }, { replaced_by_document_id: other }]) {
        expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "owner_contribution", "2026-11-20", extra)), Object.keys(extra).join()).toEqual({ code: CHECK, constraint: "documents_new_check" });
      }
    });

    it("a document hidden by hand, without a reversal, does not commit", async () => {
      const id = await committed();

      expect(await rejected(pool, "UPDATE documents SET hidden_at = now() WHERE id = $1", [id])).toEqual({ code: CHECK, constraint: "documents_hidden_reversal" });
      expect(await rejected(pool, "UPDATE documents SET hidden_at = now(), hidden_by = $2 WHERE id = $1", [id, adminId])).toEqual({ code: CHECK, constraint: "documents_hidden_reversal" });
      // Who hid it is never said without when.
      expect(await rejected(pool, "UPDATE documents SET hidden_by = $2 WHERE id = $1", [id, adminId])).toEqual({ code: CHECK, constraint: "documents_hidden_check" });

      expect(await one("SELECT hidden_at, hidden_by FROM documents WHERE id = $1", [id])).toEqual({ hidden_at: null, hidden_by: null });
    });

    it("hiding by hand first and reversing afterwards does not work either", async () => {
      const id = await committed();

      const answer = await attempt(pool, async (client) => {
        await client.query("UPDATE documents SET hidden_at = '2026-11-01T00:00:00Z' WHERE id = $1", [id]);
        await insertReversal(client, first, id, uuid(), "2026-11-20");
      });

      expect(answer).toEqual({ code: CHECK, constraint: "documents_reversal_once" });
      expect(await one("SELECT hidden_at FROM documents WHERE id = $1", [id])).toEqual({ hidden_at: null });
    });

    it("who hid a document and when cannot be said differently from its reversal, or taken back", async () => {
      const id = await committed();
      await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20", { created_by: adminId }));
      const before = await one("SELECT hidden_at, hidden_by FROM documents WHERE id = $1", [id]);

      for (const sql of [
        "UPDATE documents SET hidden_at = NULL, hidden_by = NULL WHERE id = $1",
        "UPDATE documents SET hidden_at = hidden_at + interval '1 day' WHERE id = $1",
        "UPDATE documents SET hidden_by = NULL WHERE id = $1",
      ]) {
        expect(await rejected(pool, sql, [id]), sql).toEqual({ code: CHECK, constraint: "documents_immutable" });
      }

      expect(await one("SELECT hidden_at, hidden_by FROM documents WHERE id = $1", [id])).toEqual(before);
    });

    it("whoever hid a document is a member of its company", async () => {
      const id = await committed();

      const answer = await attempt(pool, (client) => insertReversal(client, first, id, uuid(), "2026-11-20", { created_by: outsiderId }));

      expect(answer.code).toBe(FOREIGN_KEY);
    });

    it("only a hidden document is replaced: once, by a later document of its company that is no reversal", async () => {
      const old = await committed();
      const reversal = uuid();
      const replacement = uuid();
      const later = await committed();
      const foreign = await committed(second);

      // Not hidden yet.
      expect(await rejected(pool, "UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [old, later])).toEqual({ code: CHECK, constraint: "documents_replaced_hidden_check" });

      const answer = await attempt(pool, async (client) => {
        await insertReversal(client, first, old, reversal, "2026-11-20");
        await insertPair(client, first, replacement);
        const replace = (by: string) => refusedInside(client, "UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [old, by]);
        expect(await replace(old)).toMatchObject({ code: CHECK });
        expect(await replace(reversal)).toEqual({ code: CHECK, constraint: "documents_replaced_by_check" });
        expect(await replace(foreign)).toEqual({ code: CHECK, constraint: "documents_replaced_by_check" });
        expect(await replace(uuid())).toEqual({ code: CHECK, constraint: "documents_replaced_by_check" });
        expect(await replace(replacement)).toEqual(ACCEPTED);
      });
      expect(answer).toEqual(ACCEPTED);

      // Replaced for good, and by this document alone.
      expect(await rejected(pool, "UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [old, later])).toEqual({ code: CHECK, constraint: "documents_immutable" });
      expect(await rejected(pool, "UPDATE documents SET replaced_by_document_id = NULL WHERE id = $1", [old])).toEqual({ code: CHECK, constraint: "documents_immutable" });
      // A document replaces one other: the replacement cannot stand for a second.
      const twice = await attempt(pool, async (client) => {
        await insertReversal(client, first, later, uuid(), "2026-11-20");
        await client.query("UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [later, replacement]);
      });
      expect(twice).toEqual({ code: UNIQUE, constraint: "documents_replaced_by_key" });
      // And the chain runs forward only: the newer cannot be replaced by the older.
      const backwards = await attempt(pool, async (client) => {
        await insertReversal(client, first, replacement, uuid(), "2026-11-20");
        await client.query("UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [replacement, old]);
      });
      expect(backwards).toEqual({ code: CHECK, constraint: "documents_replaced_by_check" });
    });
  });

  describe("a closed period", () => {
    it("takes no document dated on or before the day it is closed through, of any kind", async () => {
      const company = await newCompany("Closed");
      await pool.query("UPDATE company_settings SET closed_through = '2026-10-31' WHERE company_id = $1", [company]);
      const closed = { code: CHECK, constraint: "documents_period_closed" };

      for (const date of ["2026-10-31", "2026-10-01", "2025-01-01"]) {
        expect(await attempt(pool, (client) => insertPair(client, company, uuid(), "owner_contribution", date)), date).toEqual(closed);
      }
      for (const kind of ["cash_expense", "opening_balance", "client_payment", "revaluation"]) {
        expect(await attempt(pool, (client) => insertPair(client, company, uuid(), kind, "2026-10-31")), kind).toEqual(closed);
      }
      expect(await attempt(pool, (client) => insertPair(client, company, uuid(), "owner_contribution", "2026-11-01"))).toEqual(ACCEPTED);
      // Another company's period is its own.
      expect(await attempt(pool, (client) => insertPair(client, first, uuid(), "owner_contribution", "2026-10-31"))).toEqual(ACCEPTED);
    });

    it("the reversal of a document of a closed period is dated after it; of an open period, on the document's own day", async () => {
      const company = await newCompany("Closing");
      const october = await committed(company, "owner_contribution", "2026-10-15");
      const november = await committed(company, "owner_contribution", "2026-11-10");
      await pool.query("UPDATE company_settings SET closed_through = '2026-10-31' WHERE company_id = $1", [company]);

      // The document's own date is in the closed period now.
      expect(await attempt(pool, (client) => insertReversal(client, company, october, uuid(), "2026-10-15"))).toEqual({ code: CHECK, constraint: "documents_period_closed" });
      expect(await attempt(pool, (client) => insertReversal(client, company, october, uuid(), "2026-10-31"))).toEqual({ code: CHECK, constraint: "documents_period_closed" });
      expect(await one("SELECT hidden_at FROM documents WHERE id = $1", [october])).toEqual({ hidden_at: null });
      expect(await attempt(pool, (client) => insertReversal(client, company, october, uuid(), "2026-11-26"))).toEqual(ACCEPTED);

      expect(await attempt(pool, (client) => insertReversal(client, company, november, uuid(), "2026-11-26"))).toEqual({ code: CHECK, constraint: "documents_reversal_date" });
      expect(await attempt(pool, (client) => insertReversal(client, company, november, uuid(), "2026-11-10"))).toEqual(ACCEPTED);
    });

    it("a document on its way in waits for a period that is being closed, and is then refused", async () => {
      const company = await newCompany("Racing");
      const closing = await pool.connect();
      try {
        await closing.query("BEGIN");
        await closing.query("UPDATE company_settings SET closed_through = '2026-11-30' WHERE company_id = $1", [company]);

        let settled = false;
        const posting = attempt(pool, (client) => insertPair(client, company, uuid(), "owner_contribution", "2026-11-20")).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);

        await closing.query("COMMIT");
        expect(await posting).toEqual({ code: CHECK, constraint: "documents_period_closed" });
      } finally {
        closing.release();
      }
    });

    it("a period is not closed under a document that is on its way in", async () => {
      const company = await newCompany("Racing back");
      const posting = await pool.connect();
      try {
        await posting.query("BEGIN");
        await insertPair(posting, company, uuid(), "owner_contribution", "2026-11-20");

        let settled = false;
        const closing = pool.query("UPDATE company_settings SET closed_through = '2026-11-30' WHERE company_id = $1", [company]).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);

        await posting.query("COMMIT");
        await closing;
      } finally {
        posting.release();
      }
    });

    it("is not opened again: the day it is closed through moves forward only", async () => {
      const company = await newCompany("Reopened");
      const closedThrough = () => one<{ day: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS day FROM company_settings WHERE company_id = $1", [company]);
      const move = (day: string | null) => rejected(pool, "UPDATE company_settings SET closed_through = $2 WHERE company_id = $1", [company, day]);
      const forward = { code: CHECK, constraint: "company_settings_closed_forward" };
      expect(await move("2026-10-31")).toEqual(ACCEPTED);

      // Open October, write into it, close it again: the report of a closed month would have changed.
      expect(await move(null)).toEqual(forward);
      expect(await move("2026-10-30")).toEqual(forward);
      expect(await move("2026-09-30")).toEqual(forward);
      expect(await rejected(pool, "UPDATE company_settings SET closed_through = closed_through - 1 WHERE company_id = $1", [company])).toEqual(forward);
      expect(
        await rejected(pool, "INSERT INTO company_settings (company_id, app_name) VALUES ($1, 'Safar') ON CONFLICT (company_id) DO UPDATE SET closed_through = NULL", [company]),
      ).toEqual(forward);
      expect(await closedThrough()).toEqual({ day: "2026-10-31" });
      expect(await attempt(pool, (client) => insertPair(client, company, uuid(), "owner_contribution", "2026-10-15"))).toEqual({ code: CHECK, constraint: "documents_period_closed" });

      // The same day again, a later day, and the other settings of the company are changed as before.
      expect(await move("2026-10-31")).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE company_settings SET payment_due_days = 45 WHERE company_id = $1", [company])).toEqual(ACCEPTED);
      expect(await move("2026-11-30")).toEqual(ACCEPTED);
      expect(await closedThrough()).toEqual({ day: "2026-11-30" });
      // A company that has closed nothing closes its first period on any day.
      expect(await rejected(pool, "UPDATE company_settings SET closed_through = '2020-01-31' WHERE company_id = $1", [second])).toEqual(ACCEPTED);
    });

    it("a company without settings has no documents", async () => {
      const bare = await idOf("INSERT INTO companies (name) VALUES ('Bare') RETURNING id");

      expect(await attempt(pool, (client) => insertPair(client, bare, uuid()))).toEqual({ code: FOREIGN_KEY, constraint: "documents_settings_fkey" });
    });
  });

  describe("the salary of a trip", () => {
    it("has an index that lets one live accrual per trip in", async () => {
      const index = await one<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE indexname = 'documents_salary_trip_key'");

      expect(index.indexdef).toContain("UNIQUE");
      expect(index.indexdef).toContain("(company_id, trip_id)");
      expect(index.indexdef).toMatch(/kind = 'salary_accrual'.*hidden_at IS NULL/);
    });
  });

  describe("the expense form", () => {
    let document: string;
    const EXPENSE = `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, driver_id, scope, truck_id, amount_minor, currency_code, proof_status)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;
    type Expense = { id: string; company: number; document: string; kind: string; category: number; paidFrom: string; driver: number | null; scope: string; truck: number | null; amount: number; currency: string; proof: string };
    const expense = (changes: Partial<Expense> = {}): unknown[] => {
      const row: Expense = { id: uuid(), company: first, document, kind: "cash_expense", category: categoryId, paidFrom: "cash", driver: null, scope: "truck", truck: truckId, amount: 5000, currency: "USD", proof: "not_required", ...changes };
      return [row.id, row.company, row.document, row.kind, row.category, row.paidFrom, row.driver, row.scope, row.truck, row.amount, row.currency, row.proof];
    };
    /** A committed cash expense document with nothing pointing at it yet. */
    const expenseDocument = (companyId = first, kind = "cash_expense") => committed(companyId, kind);

    beforeAll(async () => {
      document = await expenseDocument();
    });

    it("is taken with a document of its kind and of its company, one form per document", async () => {
      expect(await rejected(pool, EXPENSE, expense())).toEqual(ACCEPTED);

      expect(await rejected(pool, EXPENSE, expense())).toEqual({ code: UNIQUE, constraint: "expenses_document_key" });
      const contribution = await committed(first, "owner_contribution");
      expect(await rejected(pool, EXPENSE, expense({ document: contribution }))).toEqual({ code: FOREIGN_KEY, constraint: "expenses_document_fkey" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), kind: "driver_expense", paidFrom: "wallet", driver: driverId }))).toEqual({ code: FOREIGN_KEY, constraint: "expenses_document_fkey" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(second) }))).toEqual({ code: FOREIGN_KEY, constraint: "expenses_document_fkey" });
      expect(await rejected(pool, EXPENSE, expense({ document: uuid() }))).toEqual({ code: FOREIGN_KEY, constraint: "expenses_document_fkey" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), kind: "exchange" }))).toEqual({ code: CHECK, constraint: "expenses_doc_kind_check" });
    });

    it("may be written before its document, in the same transaction: the pointer is checked at commit", async () => {
      const id = uuid();

      const answer = await attempt(pool, async (client) => {
        await client.query(EXPENSE, expense({ document: id }));
        await insertPair(client, first, id, "cash_expense");
      });

      expect(answer).toEqual(ACCEPTED);
    });

    it("says where the money came from, and names the driver exactly when it came from a wallet", async () => {
      const wallet = await committed(first, "driver_expense");

      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), paidFrom: "bank" }))).toEqual({ code: CHECK, constraint: "expenses_paid_from_check" });
      expect(await rejected(pool, EXPENSE, expense({ document: wallet, kind: "driver_expense", paidFrom: "wallet", driver: null }))).toEqual({ code: CHECK, constraint: "expenses_driver_check" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), driver: driverId }))).toEqual({ code: CHECK, constraint: "expenses_driver_check" });
      expect(await rejected(pool, EXPENSE, expense({ document: wallet, kind: "driver_expense", paidFrom: "cash" }))).toEqual({ code: CHECK, constraint: "expenses_paid_from_kind_check" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), paidFrom: "wallet", driver: driverId }))).toEqual({ code: CHECK, constraint: "expenses_paid_from_kind_check" });
      expect(await rejected(pool, EXPENSE, expense({ document: wallet, kind: "driver_expense", paidFrom: "wallet", driver: otherDriverId }))).toEqual({ code: FOREIGN_KEY, constraint: "expenses_driver_fkey" });
      expect(await rejected(pool, EXPENSE, expense({ document: wallet, kind: "driver_expense", paidFrom: "wallet", driver: driverId }))).toEqual(ACCEPTED);
    });

    it("is tied to a truck or to the company, and its dimensions say the same", async () => {
      const scope = { code: CHECK, constraint: "expenses_scope_dimensions_check" };

      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), scope: "truck", truck: null }))).toEqual(scope);
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), scope: "company", truck: truckId }))).toEqual(scope);
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), scope: "trip", truck: truckId }))).toEqual(scope);
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), scope: "fleet" }))).toEqual({ code: CHECK, constraint: "expenses_scope_check" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), truck: otherTruckId }))).toEqual({ code: FOREIGN_KEY, constraint: "expenses_truck_fkey" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), scope: "company", truck: null }))).toEqual(ACCEPTED);
    });

    it("has an amount above zero, a currency of the company and a known state of its proof", async () => {
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), amount: 0 }))).toEqual({ code: CHECK, constraint: "expenses_amount_check" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), amount: -5 }))).toEqual({ code: CHECK, constraint: "expenses_amount_check" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), currency: "EUR" }))).toEqual({ code: FOREIGN_KEY, constraint: "expenses_currency_fkey" });
      expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), proof: "lost" }))).toEqual({ code: CHECK, constraint: "expenses_proof_status_check" });
      for (const proof of ["waiting", "received"]) {
        expect(await rejected(pool, EXPENSE, expense({ document: await expenseDocument(), proof })), proof).toEqual(ACCEPTED);
      }
    });

    describe("its category", () => {
      const CATEGORY = `INSERT INTO expense_categories (company_id, parent_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, is_active)
                        VALUES ($1, $2, $3, 'Toifa', true, true, true, true, true, $4) RETURNING id`;
      const category = (parent: number | null, name: string, active = true, companyId = first) => idOf(CATEGORY, [companyId, parent, name, active]);
      const withCategory = async (categoryOf: number) => rejected(pool, EXPENSE, expense({ document: await expenseDocument(), category: categoryOf }));

      it("is a leaf in use: a subcategory, or a category without subcategories in use", async () => {
        const parent = await category(null, "С подкатегориями");
        const sub = await category(parent, "Подкатегория");
        const offSub = await category(parent, "Выключенная подкатегория", false);
        const lonely = await category(null, "Без подкатегорий");
        const emptied = await category(null, "С выключенными подкатегориями");
        await category(emptied, "Выключена", false);

        expect(await withCategory(parent)).toEqual({ code: CHECK, constraint: "expenses_category_leaf" });
        expect(await withCategory(sub)).toEqual(ACCEPTED);
        expect(await withCategory(offSub)).toEqual({ code: CHECK, constraint: "expenses_category_active" });
        expect(await withCategory(lonely)).toEqual(ACCEPTED);
        // Its only subcategory is out of use: the category itself is the leaf again.
        expect(await withCategory(emptied)).toEqual(ACCEPTED);
      });

      it("is in use, is of the company, and is never the salary", async () => {
        const off = await category(null, "Выключенная", false);
        const salary = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'salary'", [first]);
        const other = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'other'", [first]);

        expect(await withCategory(off)).toEqual({ code: CHECK, constraint: "expenses_category_active" });
        expect(await withCategory(salary)).toEqual({ code: CHECK, constraint: "expenses_category_salary" });
        expect(await withCategory(otherCategoryId)).toEqual({ code: FOREIGN_KEY, constraint: "expenses_category_fkey" });
        expect(await withCategory(999999)).toEqual({ code: FOREIGN_KEY, constraint: "expenses_category_fkey" });
        // "Other" is a system category too, and people do pick it.
        expect(await withCategory(other)).toEqual(ACCEPTED);
      });

      it("is checked again when the expense moves to another category, and not while it keeps its own", async () => {
        const old = await category(null, "Старая категория");
        const id = uuid();
        expect(await rejected(pool, EXPENSE, expense({ id, document: await expenseDocument(), category: old }))).toEqual(ACCEPTED);
        // Since then the category was given a subcategory, and then switched off.
        const parent = await category(null, "Категория");
        const sub = await category(parent, "Её подкатегория");
        await category(old, "Новая подкатегория старой");
        await pool.query("UPDATE expense_categories SET is_active = false WHERE id = $1", [old]);
        const salary = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'salary'", [first]);

        // The old expense lives on in its category: its amount can still be corrected.
        expect(await rejected(pool, "UPDATE expenses SET amount_minor = 6000, category_id = category_id WHERE id = $1", [id])).toEqual(ACCEPTED);
        expect(await rejected(pool, "UPDATE expenses SET category_id = $2 WHERE id = $1", [id, parent])).toEqual({ code: CHECK, constraint: "expenses_category_leaf" });
        expect(await rejected(pool, "UPDATE expenses SET category_id = $2 WHERE id = $1", [id, salary])).toEqual({ code: CHECK, constraint: "expenses_category_salary" });
        expect(await rejected(pool, "UPDATE expenses SET category_id = $2 WHERE id = $1", [id, otherCategoryId])).toEqual({ code: FOREIGN_KEY, constraint: "expenses_category_fkey" });
        expect(await rejected(pool, "UPDATE expenses SET category_id = $2 WHERE id = $1", [id, sub])).toEqual(ACCEPTED);
        // And there is no way back to a category that is out of use.
        expect(await rejected(pool, "UPDATE expenses SET category_id = $2 WHERE id = $1", [id, old])).toEqual({ code: CHECK, constraint: "expenses_category_active" });
      });
    });

    it("writes its changes into the history, with the user of the transaction", async () => {
      const id = uuid();
      const next = await expenseDocument();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('safar.user_id', $1, true)", [String(adminId)]);
        await client.query(EXPENSE, expense({ id, document: await expenseDocument() }));
        await client.query("UPDATE expenses SET amount_minor = 7000, document_id = $2 WHERE id = $1", [id, next]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      const history = await pool.query("SELECT company_id::int AS company_id, user_id::int AS user_id, before, after FROM audit_log WHERE table_name = 'expenses' AND row_id = $1 ORDER BY id", [id]);
      expect(history.rows).toHaveLength(2);
      expect(history.rows[0]).toMatchObject({ company_id: first, user_id: adminId, before: null, after: { id, amount_minor: 5000 } });
      expect(history.rows[1]).toMatchObject({ user_id: adminId, before: { amount_minor: 5000 }, after: { amount_minor: 7000, document_id: next } });
    });
  });

  describe("the queue of the mirrors", () => {
    const OUTBOX = "INSERT INTO outbox_messages (company_id, channel, event, document_id) VALUES ($1, $2, $3, $4)";

    it("takes a channel, an event and a state of the lists, about a document of the company", async () => {
      const document = await committed();

      expect(await rejected(pool, OUTBOX, [first, "telegram", "created", document])).toEqual(ACCEPTED);
      expect(await rejected(pool, OUTBOX, [first, "sheets", "created", document])).toEqual(ACCEPTED);
      expect(await rejected(pool, OUTBOX, [first, "onec", "hidden", document])).toEqual(ACCEPTED);
      expect(await rejected(pool, OUTBOX, [first, "email", "created", document])).toEqual({ code: CHECK, constraint: "outbox_messages_channel_check" });
      expect(await rejected(pool, OUTBOX, [first, "telegram", "edited", document])).toEqual({ code: CHECK, constraint: "outbox_messages_event_check" });
      expect(await rejected(pool, OUTBOX, [first, "telegram", "created", null])).toEqual({ code: CHECK, constraint: "outbox_messages_subject_check" });
      expect(await rejected(pool, OUTBOX, [second, "telegram", "created", document])).toEqual({ code: FOREIGN_KEY, constraint: "outbox_messages_document_fkey" });
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'lost' WHERE document_id = $1", [document])).toEqual({ code: CHECK, constraint: "outbox_messages_status_check" });
      expect(await rejected(pool, "UPDATE outbox_messages SET attempts = -1 WHERE document_id = $1", [document])).toEqual({ code: CHECK, constraint: "outbox_messages_attempts_check" });
      // The sender of a later ticket marks its rows; that is no change to the journal.
      expect(await rejected(pool, "UPDATE outbox_messages SET status = 'sent', attempts = 1, external_ref = '4711' WHERE document_id = $1 AND channel = 'telegram'", [document])).toEqual(ACCEPTED);
      const row = await one("SELECT status, attempts FROM outbox_messages WHERE document_id = $1 AND channel = 'sheets'", [document]);
      expect(row).toEqual({ status: "pending", attempts: 0 });
    });

    it("holds an event of a document once per channel, though the other columns of the key are empty", async () => {
      const document = await committed();
      await pool.query(OUTBOX, [first, "telegram", "created", document]);

      expect(await rejected(pool, OUTBOX, [first, "telegram", "created", document])).toEqual({ code: UNIQUE, constraint: "outbox_messages_event_key" });

      expect(await rejected(pool, OUTBOX, [first, "telegram", "hidden", document])).toEqual(ACCEPTED);
      expect(await rejected(pool, OUTBOX, [first, "sheets", "created", document])).toEqual(ACCEPTED);
    });

    it("has the index the sender reads the queue by", async () => {
      const index = await one<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE indexname = 'outbox_messages_queue_idx'");

      expect(index.indexdef).toContain("(status, next_try_at)");
    });
  });

  describe("the indexes of the journal", () => {
    it("are those the balances are read by", async () => {
      const indexes = await pool.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE tablename IN ('entry_lines', 'documents')");
      const definitions = indexes.rows.map((row) => row.indexdef.replace(/^.* USING btree /, ""));

      expect(definitions).toEqual(
        expect.arrayContaining([
          "(document_id)",
          "(company_id, account, currency_code)",
          "(company_id, driver_id, account, currency_code)",
          "(company_id, client_id)",
          "(company_id, trip_id)",
          "(company_id, truck_id)",
          "(company_id, category_id)",
          "(company_id, doc_date)",
        ]),
      );
    });
  });

  it("after every attack above, the journal is whole", async () => {
    // Every document has two lines or more and sums to zero.
    expect(await count("SELECT d.id FROM documents d LEFT JOIN entry_lines l ON l.document_id = d.id GROUP BY d.id HAVING count(l.id) < 2 OR COALESCE(sum(l.usd_minor), 0) <> 0")).toBe(0);
    expect(await one("SELECT COALESCE(sum(usd_minor), 0)::int AS total FROM entry_lines")).toEqual({ total: 0 });
    // Hidden and reversed are one fact.
    expect(await count("SELECT 1 FROM documents d WHERE d.hidden_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM documents r WHERE r.reverses_document_id = d.id)")).toBe(0);
    expect(await count("SELECT 1 FROM documents r JOIN documents d ON d.id = r.reverses_document_id WHERE d.hidden_at IS NULL")).toBe(0);
    // A hidden document and its reversal are nothing, in every account and currency.
    expect(
      await count(
        `SELECT 1 FROM documents r JOIN entry_lines l ON l.document_id IN (r.id, r.reverses_document_id)
          WHERE r.kind = 'reversal'
          GROUP BY r.id, l.account, l.currency_code, l.driver_id, l.client_id, l.truck_id, l.category_id
         HAVING sum(l.amount_minor) <> 0 OR sum(l.usd_minor) <> 0`,
      ),
    ).toBe(0);
  });
});
