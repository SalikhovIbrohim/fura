import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCEPTED, CHECK, FOREIGN_KEY, UNIQUE, attempt, insertCities, insertDocument, insertLine, insertReversal, insertTripInTransit, rejected, uuid, type Refused } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the database itself refuses about payments and their allocations, whatever the code above it does. Every test
 * here goes past the server and writes SQL straight into the tables, the way a bug in a later ticket would. Two
 * companies: whatever the first may not do with its own rows, it may not do with the rows of the second either.
 */
describe("the database of payments and allocations", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let first: number;
  let second: number;
  let userId: number;
  let clientA: number;
  let clientB: number;
  let incomeType: number;
  let trip: number;
  let cities: [number, number];
  /** The second company: a client, an income type, a trip, a load and a payment of its own. */
  let other: { client: number; incomeType: number; load: string; payment: string };

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query<{ id: string }>(sql, params)).rows[0]!.id);
  const one = async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<Row> => (await pool.query<Row>(sql, params)).rows[0]!;
  const RATE: Record<string, number> = { USD: 1, UZS: 12500, RUB: 100 };
  const cents = (amount: number, currency: string) => Math.round(amount / RATE[currency]!);

  /** In a transaction of its own, committed. */
  const committed = async <Result>(work: (client: pg.PoolClient) => Promise<Result>): Promise<Result> => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };

  type LoadSpec = { companyId?: number; clientId?: number; tripId?: number; cities?: [number, number]; amount?: number; currency?: string; day?: string };
  /** A load of a trip with its accrual, written straight into the tables: 1 000.00 dollars of client A unless said. Returns its id. */
  const load = (spec: LoadSpec = {}): Promise<string> =>
    committed(async (client) => {
      const [companyId, clientId, tripId, amount, currency, day] = [spec.companyId ?? first, spec.clientId ?? clientA, spec.tripId ?? trip, spec.amount ?? 100000, spec.currency ?? "USD", spec.day ?? "2026-11-20"];
      const [id, documentId] = [uuid(), uuid()];
      const truck = (await client.query<{ truck_id: string }>("SELECT truck_id FROM trips WHERE id = $1", [tripId])).rows[0]!.truck_id;
      const route = spec.cities ?? cities;
      await client.query(
        "INSERT INTO loads (id, company_id, kind, trip_id, client_id, from_city_id, to_city_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind) VALUES ($1, $2, 'trip', $3, $4, $5, $6, $7, $8, $9, $10, 'load_accrual')",
        [id, companyId, tripId, clientId, route[0], route[1], day, amount, currency, documentId],
      );
      await insertDocument(client, companyId, documentId, "load_accrual", day, { trip_id: tripId, truck_id: truck });
      await insertLine(client, companyId, documentId, "client_receivable", currency, amount, RATE[currency]!, cents(amount, currency), { client_id: clientId, load_id: id });
      await insertLine(client, companyId, documentId, "income", currency, -amount, RATE[currency]!, -cents(amount, currency), { load_id: id, trip_id: tripId, truck_id: truck });
      return id;
    });

  type PaymentSpec = { companyId?: number; clientId?: number; incomeTypeId?: number; amount?: number; currency?: string; day?: string };
  /** A payment with its document, written straight into the tables: 1 000.00 dollars from client A unless said. Returns its id. */
  const payment = (spec: PaymentSpec = {}): Promise<string> =>
    committed(async (client) => {
      const [companyId, clientId, amount, currency, day] = [spec.companyId ?? first, spec.clientId ?? clientA, spec.amount ?? 100000, spec.currency ?? "USD", spec.day ?? "2026-11-21"];
      const [id, documentId] = [uuid(), uuid()];
      await insertDocument(client, companyId, documentId, "client_payment", day);
      await insertLine(client, companyId, documentId, "cash", currency, amount, RATE[currency]!, cents(amount, currency));
      await insertLine(client, companyId, documentId, "client_receivable", currency, -amount, RATE[currency]!, -cents(amount, currency), { client_id: clientId });
      await client.query(
        "INSERT INTO payments (id, company_id, document_id, client_id, income_type_id, received_amount_minor, received_currency, settled_amount_minor, settled_currency) VALUES ($1, $2, $3, $4, $5, $6, $7, $6, $7)",
        [id, companyId, documentId, clientId, spec.incomeTypeId ?? (companyId === first ? incomeType : other.incomeType), amount, currency],
      );
      return id;
    });

  /** Cancels a load or a payment as the server does: the reversal of its document, which hides it. */
  const cancel = async (table: "loads" | "payments", id: string): Promise<void> => {
    const row = await one<{ company_id: string; document: string; day: string; trip_id: string | null; truck_id: string | null }>(
      `SELECT t.company_id, d.id AS document, to_char(d.doc_date, 'YYYY-MM-DD') AS day, d.trip_id, d.truck_id FROM ${table} t JOIN documents d ON d.id = t.${table === "loads" ? "accrual_document_id" : "document_id"} WHERE t.id = $1`,
      [id],
    );
    // The reversal is about what its target is about: the same trip and truck.
    await committed((client) => insertReversal(client, row.company_id, row.document, uuid(), row.day, row.trip_id === null ? {} : { trip_id: row.trip_id, truck_id: row.truck_id }));
  };

  const ROW = "INSERT INTO payment_allocations (company_id, payment_id, load_id, client_id, currency_code, amount_minor) VALUES ($1, $2, $3, $4, $5, $6)";
  /** What the database answers to an allocation of a payment to a load, written as a row: of client A, in dollars, of the first company unless said. */
  const allocation = (paymentId: string, loadId: string, amount: number, row: { companyId?: number; clientId?: number; currency?: string } = {}, db: pg.Pool | pg.PoolClient = pool): Promise<Refused> =>
    rejected(db, ROW, [row.companyId ?? first, paymentId, loadId, row.clientId ?? clientA, row.currency ?? "USD", amount]);
  const allocated = async (column: "load_id" | "payment_id", id: string): Promise<number> => (await one<{ sum: number }>(`SELECT COALESCE(sum(amount_minor), 0)::int AS sum FROM live_payment_allocations WHERE ${column} = $1`, [id])).sum;
  const refusal = (code: string, constraint: string): Refused => ({ code, constraint });

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl, max: 20 });
    first = (await app.admin.createCompany("First")).id;
    second = (await app.admin.createCompany("Second")).id;
    userId = (await app.admin.addMember(first, 91001, "Владелец", "owner")).userId;
    const client = (companyId: number, name: string) => idOf("INSERT INTO clients (company_id, name) VALUES ($1, $2) RETURNING id", [companyId, name]);
    const incomeTypeOf = (companyId: number) => idOf("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [companyId]);
    const tripOf = async (companyId: number, plate: string) =>
      insertTripInTransit(
        pool,
        companyId,
        await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [companyId, plate]),
        await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, 'Driver') RETURNING id", [companyId]),
      );
    [clientA, clientB] = [await client(first, "A"), await client(first, "B")];
    incomeType = await incomeTypeOf(first);
    cities = await insertCities(pool, first);
    trip = await tripOf(first, "80 A 001 AA");
    other = { client: await client(second, "Other"), incomeType: await incomeTypeOf(second), load: "", payment: "" };
    other.load = await load({ companyId: second, clientId: other.client, tripId: await tripOf(second, "80 B 001 BB"), cities: await insertCities(pool, second) });
    other.payment = await payment({ companyId: second, clientId: other.client });
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("a payment", () => {
    const PAYMENT =
      "INSERT INTO payments (id, company_id, document_id, client_id, income_type_id, received_amount_minor, received_currency, settled_amount_minor, settled_currency, doc_kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)";
    /** What the database answers to a payment row over a document of 1 000.00 dollars that is written with it. */
    const row = (changes: { companyId?: number; documentId?: string; documentKind?: string; clientId?: number; incomeTypeId?: number; received?: [number, string]; settled?: [number, string]; docKind?: string; documentCompany?: number } = {}) =>
      attempt(pool, async (client) => {
        const documentId = changes.documentId ?? uuid();
        if (changes.documentId === undefined) {
          await insertDocument(client, changes.documentCompany ?? first, documentId, changes.documentKind ?? "client_payment", "2026-11-21");
          await insertLine(client, changes.documentCompany ?? first, documentId, "cash", "USD", 100000, 1, 100000);
          await insertLine(client, changes.documentCompany ?? first, documentId, "owner_equity", "USD", -100000, 1, -100000);
        }
        const [received, settled] = [changes.received ?? [100000, "USD"], changes.settled ?? changes.received ?? [100000, "USD"]];
        await client.query(PAYMENT, [uuid(), changes.companyId ?? first, documentId, changes.clientId ?? clientA, changes.incomeTypeId ?? incomeType, received[0], received[1], settled[0], settled[1], changes.docKind ?? "client_payment"]);
      });

    it("points at a document of its own company and of the kind of a payment, one payment per document", async () => {
      expect(await row()).toEqual(ACCEPTED);
      // The pointer is checked at commit: the payment may go in before its document, in the same transaction.
      expect(
        await attempt(pool, async (client) => {
          const documentId = uuid();
          await client.query(PAYMENT, [uuid(), first, documentId, clientA, incomeType, 100000, "USD", 100000, "USD", "client_payment"]);
          await insertDocument(client, first, documentId, "client_payment", "2026-11-21");
          await insertLine(client, first, documentId, "cash", "USD", 100000, 1, 100000);
          await insertLine(client, first, documentId, "client_receivable", "USD", -100000, 1, -100000, { client_id: clientA });
        }),
      ).toEqual(ACCEPTED);
      expect(await row({ documentId: uuid() })).toEqual(refusal(FOREIGN_KEY, "payments_document_fkey"));
      expect(await row({ documentKind: "owner_contribution" })).toEqual(refusal(FOREIGN_KEY, "payments_document_fkey"));
      expect(await row({ documentCompany: second })).toEqual(refusal(FOREIGN_KEY, "payments_document_fkey"));
      expect(await row({ docKind: "load_accrual", documentKind: "load_accrual" })).toEqual(refusal(CHECK, "payments_doc_kind_check"));
      const taken = (await one<{ document_id: string }>("SELECT document_id FROM payments WHERE company_id = $1 LIMIT 1", [first])).document_id;
      expect(await row({ documentId: taken })).toEqual(refusal(UNIQUE, "payments_document_key"));
    });

    it("has a client and an income type of its own company, amounts above zero and currencies of the company", async () => {
      expect(await row({ clientId: other.client })).toEqual(refusal(FOREIGN_KEY, "payments_client_fkey"));
      expect(await row({ incomeTypeId: other.incomeType })).toEqual(refusal(FOREIGN_KEY, "payments_income_type_fkey"));
      expect(await row({ received: [0, "USD"] })).toEqual(refusal(CHECK, "payments_received_amount_check"));
      expect(await row({ received: [100000, "USD"], settled: [-1, "UZS"] })).toEqual(refusal(CHECK, "payments_settled_amount_check"));
      expect(await row({ received: [100000, "XXX"] })).toEqual(refusal(FOREIGN_KEY, "payments_received_currency_fkey"));
      expect(await row({ received: [100000, "USD"], settled: [5, "XXX"] })).toEqual(refusal(FOREIGN_KEY, "payments_settled_currency_fkey"));
    });

    it("in one currency settles what came; in two, each side has its own amount", async () => {
      expect(await row({ received: [100000, "USD"], settled: [99999, "USD"] })).toEqual(refusal(CHECK, "payments_same_currency_check"));
      expect(await row({ received: [100000, "USD"], settled: [1250000000, "UZS"] })).toEqual(ACCEPTED);
    });

    it("does not move to another company; its client may change while nothing is allocated of it", async () => {
      const id = await payment();
      expect(await rejected(pool, "UPDATE payments SET company_id = $2 WHERE id = $1", [id, second])).toEqual(refusal(CHECK, "payments_company_fixed"));
      expect(await rejected(pool, "UPDATE payments SET client_id = $2 WHERE id = $1", [id, clientB])).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE payments SET client_id = $2 WHERE id = $1", [id, other.client])).toEqual(refusal(FOREIGN_KEY, "payments_client_fkey"));
    });

    it("stands while its document stands: live_payments has it until the document is reversed", async () => {
      const id = await payment();
      expect((await pool.query("SELECT 1 FROM live_payments WHERE id = $1", [id])).rowCount).toBe(1);
      await cancel("payments", id);
      expect((await pool.query("SELECT 1 FROM live_payments WHERE id = $1", [id])).rowCount).toBe(0);
      expect((await pool.query("SELECT 1 FROM payments WHERE id = $1", [id])).rowCount).toBe(1);
    });

    it("writes its changes into the history, with the user of the transaction", async () => {
      const id = await payment();
      await committed(async (client) => {
        await client.query("SELECT set_config('safar.user_id', $1, true)", [String(userId)]);
        await client.query("UPDATE payments SET income_type_id = income_type_id WHERE id = $1", [id]);
        await client.query("UPDATE payments SET received_amount_minor = 90000, settled_amount_minor = 90000 WHERE id = $1", [id]);
      });
      const history = await pool.query<{ before: { settled_amount_minor: number } | null; after: { settled_amount_minor: number }; user_id: string | null }>("SELECT before, after, user_id FROM audit_log WHERE table_name = 'payments' AND row_id = $1 ORDER BY id", [id]);
      // The insert, and the one update that changed something.
      expect(history.rows.map((entry) => [entry.before?.settled_amount_minor ?? null, entry.after.settled_amount_minor, entry.user_id === null ? null : Number(entry.user_id)])).toEqual([
        [null, 100000, null],
        [100000, 90000, userId],
      ]);
    });

    it("has the unique sets the junction references, and the index its client's page is read by", async () => {
      const names = (await pool.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE tablename IN ('payments', 'payment_allocations') ORDER BY indexname")).rows.map((index) => index.indexname);
      expect(names).toEqual(["payment_allocations_load_idx", "payment_allocations_pkey", "payments_client_currency_key", "payments_client_idx", "payments_company_id_key", "payments_document_key", "payments_pkey"]);
    });
  });

  describe("an allocation", () => {
    it("joins a payment and a load of one client: client A's payment does not go to client B's load, whatever the row says of itself", async () => {
      const [paymentA, loadA, loadB] = [await payment(), await load(), await load({ clientId: clientB })];

      expect(await allocation(paymentA, loadA, 100)).toEqual(ACCEPTED);
      // The row names one client: said as A, the load is not A's; said as B, the payment is not B's.
      expect(await allocation(paymentA, loadB, 100, { clientId: clientA })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      expect(await allocation(paymentA, loadB, 100, { clientId: clientB })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      // Through the function of the database the row takes the client of the payment: the load is refused.
      expect(await rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, paymentA, [loadB], [100]])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
    });

    it("joins a payment and a load of one currency", async () => {
      const [dollars, soums, loadInSoums, loadInDollars] = [await payment(), await payment({ amount: 1250000000, currency: "UZS" }), await load({ amount: 1250000000, currency: "UZS" }), await load()];

      expect(await allocation(dollars, loadInSoums, 100, { currency: "USD" })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      expect(await allocation(dollars, loadInSoums, 100, { currency: "UZS" })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      expect(await allocation(soums, loadInDollars, 100, { currency: "UZS" })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      expect(await rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, dollars, [loadInSoums], [100]])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      expect(await allocation(soums, loadInSoums, 1250000000, { currency: "UZS" })).toEqual(ACCEPTED);
      // A currency the company does not have is no currency of a payment or of a load.
      expect(await allocation(dollars, loadInDollars, 100, { currency: "XXX" })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
    });

    it("stays inside one company: neither side may be the other company's, whichever company the row is written for", async () => {
      const [mine, myLoad] = [await payment(), await load()];

      expect(await allocation(mine, other.load, 100)).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      expect(await allocation(other.payment, myLoad, 100)).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      expect(await allocation(mine, other.load, 100, { companyId: second, clientId: other.client })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      expect(await allocation(other.payment, myLoad, 100, { companyId: second, clientId: other.client })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      expect(await allocation(mine, myLoad, 100, { companyId: second })).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      expect(await rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, other.payment, [myLoad], [100]])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      expect(await rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [second, other.payment, [myLoad], [100]])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      // Inside the second company the same thing is fine.
      expect(await allocation(other.payment, other.load, 100, { companyId: second, clientId: other.client })).toEqual(ACCEPTED);
    });

    it("has an amount above zero, and there is one row per payment and load", async () => {
      const [paymentA, loadA] = [await payment(), await load()];

      expect(await allocation(paymentA, loadA, 0)).toEqual(refusal(CHECK, "payment_allocations_amount_check"));
      expect(await allocation(paymentA, loadA, -5)).toEqual(refusal(CHECK, "payment_allocations_amount_check"));
      expect(await allocation(paymentA, loadA, 100)).toEqual(ACCEPTED);
      expect(await allocation(paymentA, loadA, 200)).toEqual(refusal(UNIQUE, "payment_allocations_pkey"));
    });

    it("never exceeds its load: by one row, by several payments together, by a cent", async () => {
      const loadA = await load({ amount: 100000 });
      const [big, small, third] = [await payment({ amount: 500000 }), await payment({ amount: 500000 }), await payment({ amount: 500000 })];

      expect(await allocation(big, loadA, 100001)).toEqual(refusal(CHECK, "payment_allocations_load_sum"));
      expect(await allocation(big, loadA, 60000)).toEqual(ACCEPTED);
      expect(await allocation(small, loadA, 40001)).toEqual(refusal(CHECK, "payment_allocations_load_sum"));
      expect(await allocation(small, loadA, 40000)).toEqual(ACCEPTED);
      expect(await allocation(third, loadA, 1)).toEqual(refusal(CHECK, "payment_allocations_load_sum"));
      expect(await allocated("load_id", loadA)).toBe(100000);
      // Several rows in one statement are counted together.
      const another = await load({ amount: 100000 });
      expect(await rejected(pool, `${ROW}, ($1, $7, $3, $4, $5, $8)`, [first, big, another, clientA, "USD", 60000, small, 40001])).toEqual(refusal(CHECK, "payment_allocations_load_sum"));
      expect(await allocated("load_id", another)).toBe(0);
    });

    it("never exceeds its payment: by one row, over several loads together, by a cent", async () => {
      const paid = await payment({ amount: 100000 });
      const [one_, two, three] = [await load({ amount: 500000 }), await load({ amount: 500000 }), await load({ amount: 500000 })];

      expect(await allocation(paid, one_, 100001)).toEqual(refusal(CHECK, "payment_allocations_payment_sum"));
      expect(await allocation(paid, one_, 70000)).toEqual(ACCEPTED);
      expect(await allocation(paid, two, 30001)).toEqual(refusal(CHECK, "payment_allocations_payment_sum"));
      expect(await allocation(paid, two, 30000)).toEqual(ACCEPTED);
      expect(await allocation(paid, three, 1)).toEqual(refusal(CHECK, "payment_allocations_payment_sum"));
      expect(await allocated("payment_id", paid)).toBe(100000);
      expect(await rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, paid, [one_, two, three], [50000, 50000, 1]])).toEqual(refusal(CHECK, "payment_allocations_payment_sum"));
      // Refused as a whole: what was there is there.
      expect(await allocated("payment_id", paid)).toBe(100000);
    });

    it("is not left over its sums by a change of its payment or of its load: neither is made smaller than what is allocated", async () => {
      const [paid, loadA] = [await payment({ amount: 100000 }), await load({ amount: 100000 })];
      expect(await allocation(paid, loadA, 80000)).toEqual(ACCEPTED);

      expect(await rejected(pool, "UPDATE payments SET received_amount_minor = 79999, settled_amount_minor = 79999 WHERE id = $1", [paid])).toEqual(refusal(CHECK, "payments_allocated_check"));
      expect(await rejected(pool, "UPDATE loads SET amount_minor = 79999 WHERE id = $1", [loadA])).toEqual(refusal(CHECK, "loads_allocated_check"));
      expect(await rejected(pool, "UPDATE payments SET received_amount_minor = 80000, settled_amount_minor = 80000 WHERE id = $1", [paid])).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE loads SET amount_minor = 80000 WHERE id = $1", [loadA])).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE loads SET amount_minor = 500000 WHERE id = $1", [loadA])).toEqual(ACCEPTED);
      // Once the row is gone the payment may be anything again.
      expect(await rejected(pool, "DELETE FROM payment_allocations WHERE payment_id = $1", [paid])).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE payments SET received_amount_minor = 1, settled_amount_minor = 1 WHERE id = $1", [paid])).toEqual(ACCEPTED);
    });

    it("is not left over its sums by a new document either: a payment or a load pointed at a document that stands is checked again", async () => {
      // A cancelled payment keeps its rows, and they count for nothing: the load is free for another payment.
      const [dead, alive, loadA] = [await payment({ amount: 100000 }), await payment({ amount: 100000 }), await load({ amount: 100000 })];
      expect(await allocation(dead, loadA, 100000)).toEqual(ACCEPTED);
      await cancel("payments", dead);
      expect(await allocated("load_id", loadA)).toBe(0);
      expect(await allocation(alive, loadA, 100000)).toEqual(ACCEPTED);
      // Brought back to life by a new document, the cancelled payment would make the load paid twice: refused.
      const revived = await attempt(pool, async (client) => {
        const documentId = uuid();
        await insertDocument(client, first, documentId, "client_payment", "2026-11-21");
        await insertLine(client, first, documentId, "cash", "USD", 100000, 1, 100000);
        await insertLine(client, first, documentId, "client_receivable", "USD", -100000, 1, -100000, { client_id: clientA });
        await client.query("UPDATE payments SET document_id = $2 WHERE id = $1", [dead, documentId]);
      });
      expect(revived).toEqual(refusal(CHECK, "payment_allocations_load_sum"));
      expect(await allocated("load_id", loadA)).toBe(100000);

      // The same from the other side: a cancelled load keeps the row of its payment, the payment goes to another load,
      // and the cancelled load, given a new accrual, would have the payment allocated twice over.
      const [paid, gone, next] = [await payment({ amount: 100000 }), await load({ amount: 100000 }), await load({ amount: 100000 })];
      expect(await allocation(paid, gone, 100000)).toEqual(ACCEPTED);
      await cancel("loads", gone);
      expect(await allocation(paid, next, 100000)).toEqual(ACCEPTED);
      const restored = await attempt(pool, async (client) => {
        const documentId = uuid();
        const truck = (await client.query<{ truck_id: string }>("SELECT truck_id FROM trips WHERE id = $1", [trip])).rows[0]!.truck_id;
        await insertDocument(client, first, documentId, "load_accrual", "2026-11-20", { trip_id: trip, truck_id: truck });
        await insertLine(client, first, documentId, "client_receivable", "USD", 100000, 1, 100000, { client_id: clientA, load_id: gone });
        await insertLine(client, first, documentId, "income", "USD", -100000, 1, -100000, { load_id: gone, trip_id: trip, truck_id: truck });
        await client.query("UPDATE loads SET accrual_document_id = $2 WHERE id = $1", [gone, documentId]);
      });
      expect(restored).toEqual(refusal(CHECK, "payment_allocations_payment_sum"));
      expect(await allocated("payment_id", paid)).toBe(100000);
      // A correction as the server makes it (the document hidden and the row pointed at a new one, with nothing taken meanwhile) passes.
      const corrected = await attempt(pool, async (client) => {
        const documentId = uuid();
        const current = (await client.query<{ document_id: string }>("SELECT document_id FROM payments WHERE id = $1", [paid])).rows[0]!.document_id;
        await insertReversal(client, first, current, uuid(), "2026-11-21");
        await insertDocument(client, first, documentId, "client_payment", "2026-11-21");
        await insertLine(client, first, documentId, "cash", "USD", 100000, 1, 100000);
        await insertLine(client, first, documentId, "client_receivable", "USD", -100000, 1, -100000, { client_id: clientA });
        await client.query("UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [current, documentId]);
        await client.query("UPDATE payments SET document_id = $2 WHERE id = $1", [paid, documentId]);
      });
      expect(corrected).toEqual(ACCEPTED);
      expect(await allocated("load_id", next)).toBe(100000);
    });

    it("is written only while its payment and its load both stand", async () => {
      const [paid, cancelledPayment, loadA, cancelledLoad] = [await payment(), await payment(), await load(), await load()];
      await cancel("payments", cancelledPayment);
      await cancel("loads", cancelledLoad);

      expect(await allocation(cancelledPayment, loadA, 100)).toEqual(refusal(CHECK, "payment_allocations_live_check"));
      expect(await allocation(paid, cancelledLoad, 100)).toEqual(refusal(CHECK, "payment_allocations_live_check"));
      expect(await rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, paid, [cancelledLoad], [100]])).toEqual(refusal(CHECK, "payment_allocations_live_check"));
      expect(await allocation(paid, loadA, 100)).toEqual(ACCEPTED);
    });

    it("stops counting, without a change to its row, once its payment or its load is cancelled: live_payment_allocations", async () => {
      const [paidOne, paidTwo, loadOne, loadTwo] = [await payment(), await payment(), await load(), await load()];
      for (const [paid, loadId] of [
        [paidOne, loadOne],
        [paidOne, loadTwo],
        [paidTwo, loadTwo],
      ] as const) {
        expect(await allocation(paid, loadId, 30000)).toEqual(ACCEPTED);
      }
      const live = async () => (await pool.query<{ payment_id: string; load_id: string }>("SELECT payment_id, load_id FROM live_payment_allocations WHERE payment_id = ANY($1::uuid[])", [[paidOne, paidTwo]])).rows.map((row) => `${row.payment_id}:${row.load_id}`).sort();
      const rows = () => pool.query("SELECT * FROM payment_allocations WHERE payment_id = ANY($1::uuid[]) ORDER BY payment_id, load_id", [[paidOne, paidTwo]]);
      const before = (await rows()).rows;
      expect(await live()).toEqual([`${paidOne}:${loadOne}`, `${paidOne}:${loadTwo}`, `${paidTwo}:${loadTwo}`].sort());

      await cancel("loads", loadOne);
      expect(await live()).toEqual([`${paidOne}:${loadTwo}`, `${paidTwo}:${loadTwo}`].sort());
      await cancel("payments", paidTwo);
      expect(await live()).toEqual([`${paidOne}:${loadTwo}`]);
      expect((await rows()).rows).toEqual(before);
      expect(await allocated("payment_id", paidOne)).toBe(30000);
      expect(await allocated("load_id", loadTwo)).toBe(30000);
    });

    it("is never updated: a row is deleted and written anew; and the table is never truncated", async () => {
      const [paid, loadA, loadB] = [await payment(), await load(), await load()];
      expect(await allocation(paid, loadA, 100)).toEqual(ACCEPTED);
      const before = await one("SELECT * FROM payment_allocations WHERE payment_id = $1", [paid]);

      for (const [column, value] of [
        ["amount_minor", 50],
        ["amount_minor", 100],
        ["load_id", loadB],
        ["payment_id", await payment()],
        ["client_id", clientB],
        ["currency_code", "UZS"],
        ["company_id", second],
        ["created_at", "2020-01-01"],
      ] as const) {
        expect(await rejected(pool, `UPDATE payment_allocations SET ${column} = $2 WHERE payment_id = $1`, [paid, value]), column).toEqual(refusal(CHECK, "payment_allocations_no_update"));
      }
      expect(await rejected(pool, "TRUNCATE payment_allocations")).toEqual(refusal(CHECK, "payment_allocations_immutable"));
      expect(await one("SELECT * FROM payment_allocations WHERE payment_id = $1", [paid])).toEqual(before);
      // Replaced the one way there is.
      expect(await rejected(pool, "DELETE FROM payment_allocations WHERE payment_id = $1 AND load_id = $2", [paid, loadA])).toEqual(ACCEPTED);
      expect(await allocation(paid, loadA, 50)).toEqual(ACCEPTED);
    });

    it("keeps the client and the currency of its payment and of its load where they are: they change only once the rows are removed", async () => {
      const [paid, loadA] = [await payment({ amount: 100000 }), await load({ amount: 100000 })];
      expect(await allocation(paid, loadA, 100000)).toEqual(ACCEPTED);

      expect(await rejected(pool, "UPDATE payments SET client_id = $2 WHERE id = $1", [paid, clientB])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      expect(await rejected(pool, "UPDATE payments SET settled_currency = 'UZS', settled_amount_minor = 100000 WHERE id = $1", [paid])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      expect(await rejected(pool, "UPDATE loads SET currency_code = 'UZS' WHERE id = $1", [loadA])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      // The allocations of the load are removed by the function of the database, then the load may change.
      expect(await rejected(pool, "SELECT release_load_allocations($1, $2)", [first, loadA])).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE loads SET currency_code = 'UZS' WHERE id = $1", [loadA])).toEqual(ACCEPTED);
      expect(await rejected(pool, "UPDATE payments SET client_id = $2 WHERE id = $1", [paid, clientB])).toEqual(ACCEPTED);
      // The function removes the rows of its own company's load and of no other.
      expect(await allocation(other.payment, other.load, 5, { companyId: second, clientId: other.client })).toEqual(refusal(UNIQUE, "payment_allocations_pkey"));
      await pool.query("SELECT release_load_allocations($1, $2)", [first, other.load]);
      expect(await allocated("load_id", other.load)).toBe(100);
    });

    it("writes the replaced sets into the history: what a statement removed, what a statement wrote, per payment", async () => {
      const [paid, loadA, loadB, loadC] = [await payment({ amount: 100000 }), await load(), await load(), await load()];
      const history = async () =>
        (await pool.query<{ before: Array<{ load_id: string; amount_minor: number }> | null; after: Array<{ load_id: string; amount_minor: number }> | null; user_id: string | null }>("SELECT before, after, user_id FROM audit_log WHERE table_name = 'payment_allocations' AND row_id = $1 ORDER BY id", [paid])).rows.map((entry) => ({
          before: entry.before?.map((row) => `${row.load_id}:${row.amount_minor}`) ?? null,
          after: entry.after?.map((row) => `${row.load_id}:${row.amount_minor}`) ?? null,
          user: entry.user_id === null ? null : Number(entry.user_id),
        }));
      const set = (...pairs: Array<[string, number]>) => pairs.map(([id, amount]) => `${id}:${amount}`).sort();
      const as = (work: (client: pg.PoolClient) => Promise<unknown>) =>
        committed(async (client) => {
          await client.query("SELECT set_config('safar.user_id', $1, true)", [String(userId)]);
          await work(client);
        });

      await as((client) => client.query("SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, paid, [loadA, loadB], [60000, 40000]]));
      // The whole set replaced: the two rows go, two others come.
      await as((client) => client.query("SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, paid, [loadC, loadA], [70000, 30000]]));
      // One pair replaced, the other left alone.
      await as((client) => client.query("SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[], false)", [first, paid, [loadA], [10000]]));
      // Cleared, by the system.
      await pool.query("SELECT allocate_payment($1, $2, '{}'::uuid[], '{}'::bigint[])", [first, paid]);

      expect(await history()).toEqual([
        { before: null, after: set([loadA, 60000], [loadB, 40000]), user: userId },
        { before: set([loadA, 60000], [loadB, 40000]), after: null, user: userId },
        { before: null, after: set([loadA, 30000], [loadC, 70000]), user: userId },
        { before: set([loadA, 30000]), after: null, user: userId },
        { before: null, after: set([loadA, 10000]), user: userId },
        { before: set([loadA, 10000], [loadC, 70000]), after: null, user: null },
      ]);
      // The rows say who wrote them.
      await as((client) => client.query("SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, paid, [loadA], [5]]));
      expect(await one("SELECT created_by::int AS by FROM payment_allocations WHERE payment_id = $1", [paid])).toEqual({ by: userId });
    });

    it("is written through the function of the database in pairs that make sense", async () => {
      const [paid, loadA, loadB] = [await payment({ amount: 100000 }), await load(), await load()];
      const call = (loads: Array<string | null>, amounts: Array<number | null>) => rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, paid, loads, amounts]);

      expect(await call([loadA, loadB], [100])).toEqual(refusal(CHECK, "payment_allocations_pairs_check"));
      expect(await call([loadA, loadA], [100, 200])).toEqual(refusal(CHECK, "payment_allocations_pairs_check"));
      expect(await call([loadA], [-1])).toEqual(refusal(CHECK, "payment_allocations_pairs_check"));
      expect(await call([loadA], [null])).toEqual(refusal(CHECK, "payment_allocations_pairs_check"));
      expect(await call([null], [100])).toEqual(refusal(CHECK, "payment_allocations_pairs_check"));
      expect(await rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, uuid(), [loadA], [100]])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_payment_fkey"));
      expect(await call([uuid()], [100])).toEqual(refusal(FOREIGN_KEY, "payment_allocations_load_fkey"));
      // An amount of nothing is no row.
      expect(await call([loadA, loadB], [100, 0])).toEqual(ACCEPTED);
      expect((await pool.query("SELECT load_id FROM payment_allocations WHERE payment_id = $1", [paid])).rows).toEqual([{ load_id: loadA }]);
    });

    it("is written under READ COMMITTED alone: a snapshot taken once would not see what another payment has just taken", async () => {
      const [paid, loadA] = [await payment({ amount: 100000 }), await load({ amount: 100000 })];
      for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
        const refused = await attempt(pool, async (client) => {
          await client.query(`SET TRANSACTION ISOLATION LEVEL ${level}`);
          await client.query(ROW, [first, paid, loadA, clientA, "USD", 100]);
        });
        expect(refused, level).toEqual(refusal(CHECK, "payment_allocations_isolation"));
        const update = await attempt(pool, async (client) => {
          await client.query(`SET TRANSACTION ISOLATION LEVEL ${level}`);
          await client.query("UPDATE loads SET amount_minor = 90000 WHERE id = $1", [loadA]);
        });
        expect(update, level).toEqual(refusal(CHECK, "payment_allocations_isolation"));
      }
      expect(await allocated("load_id", loadA)).toBe(0);
    });
  });

  describe("at the same moment", () => {
    /** A connection inside a transaction, for a test that holds it open. */
    const begin = async (): Promise<pg.PoolClient> => {
      const client = await pool.connect();
      await client.query("BEGIN");
      return client;
    };
    const waiting = async (pid: number): Promise<boolean> => (await one<{ waiting: boolean }>("SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1", [pid])).waiting === true;
    /** The backend of a connection, as `pg` knows it without asking (the connection may be busy waiting). */
    const pidOf = (client: pg.PoolClient): number => (client as unknown as { processID: number }).processID;
    const until = async (condition: () => Promise<boolean>) => {
      for (let attempts = 0; attempts < 200; attempts++) {
        if (await condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("the other transaction never came to wait");
    };

    it("two payments racing for one load: the second waits for the first, sees its row, and is refused; the load is never paid twice", async () => {
      const loadA = await load({ amount: 100000 });
      const [one_, two] = [await payment({ amount: 100000 }), await payment({ amount: 100000 })];
      const [firstClient, secondClient] = [await begin(), await begin()];
      try {
        await firstClient.query(ROW, [first, one_, loadA, clientA, "USD", 100000]);
        // The second cannot go on while the first holds the load.
        const racing = rejected(secondClient, ROW, [first, two, loadA, clientA, "USD", 100000]);
        await until(() => waiting(pidOf(secondClient)));
        await firstClient.query("COMMIT");
        expect(await racing).toEqual(refusal(CHECK, "payment_allocations_load_sum"));
      } finally {
        await secondClient.query("ROLLBACK").catch(() => {});
        await firstClient.query("ROLLBACK").catch(() => {});
        firstClient.release();
        secondClient.release();
      }
      expect(await allocated("load_id", loadA)).toBe(100000);
    });

    it("many payments racing for one load, as rows and through the function: as many get in as the load has room for", async () => {
      for (const through of ["row", "function"] as const) {
        const loadA = await load({ amount: 100000 });
        const payments = await Promise.all(Array.from({ length: 12 }, () => payment({ amount: 30000 })));

        const answers = await Promise.all(
          payments.map((paid) => (through === "row" ? allocation(paid, loadA, 30000) : rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, paid, [loadA], [30000]]))),
        );

        // 1 000.00 has room for three payments of 300.00 and for no fourth.
        expect(answers.filter((answer) => answer.code === "accepted"), through).toHaveLength(3);
        expect(new Set(answers.filter((answer) => answer.code !== "accepted").map((answer) => answer.constraint)), through).toEqual(new Set(["payment_allocations_load_sum"]));
        expect(await allocated("load_id", loadA), through).toBe(90000);
      }
    });

    it("many loads racing for one payment: as many get a part as the payment has", async () => {
      const paid = await payment({ amount: 100000 });
      const loads = await Promise.all(Array.from({ length: 12 }, () => load({ amount: 30000 })));

      const answers = await Promise.all(loads.map((loadId) => allocation(paid, loadId, 30000)));

      expect(answers.filter((answer) => answer.code === "accepted")).toHaveLength(3);
      expect(new Set(answers.filter((answer) => answer.code !== "accepted").map((answer) => answer.constraint))).toEqual(new Set(["payment_allocations_payment_sum"]));
      expect(await allocated("payment_id", paid)).toBe(90000);
    });

    it("a load made smaller while a payment is on its way to it: the row waits and is checked against the new amount", async () => {
      const [loadA, paid] = [await load({ amount: 100000 }), await payment({ amount: 100000 })];
      const [shrinking, allocating] = [await begin(), await begin()];
      try {
        await shrinking.query("UPDATE loads SET amount_minor = 50000 WHERE id = $1", [loadA]);
        const racing = rejected(allocating, ROW, [first, paid, loadA, clientA, "USD", 100000]);
        await until(() => waiting(pidOf(allocating)));
        await shrinking.query("COMMIT");
        expect(await racing).toEqual(refusal(CHECK, "payment_allocations_load_sum"));
      } finally {
        await allocating.query("ROLLBACK").catch(() => {});
        await shrinking.query("ROLLBACK").catch(() => {});
        shrinking.release();
        allocating.release();
      }
      // And the other way round: the row first, the smaller amount waits for it and is refused.
      const [loadB, payer] = [await load({ amount: 100000 }), await payment({ amount: 100000 })];
      const [writer, shrinker] = [await begin(), await begin()];
      try {
        await writer.query(ROW, [first, payer, loadB, clientA, "USD", 100000]);
        const racing = rejected(shrinker, "UPDATE loads SET amount_minor = 50000 WHERE id = $1", [loadB]);
        await until(() => waiting(pidOf(shrinker)));
        await writer.query("COMMIT");
        expect(await racing).toEqual(refusal(CHECK, "loads_allocated_check"));
      } finally {
        await shrinker.query("ROLLBACK").catch(() => {});
        await writer.query("ROLLBACK").catch(() => {});
        writer.release();
        shrinker.release();
      }
      expect(await one("SELECT amount_minor::int AS amount FROM loads WHERE id = $1", [loadB])).toEqual({ amount: 100000 });
    });

    it("a deadlock attempt: two payments over the same two loads named in opposite order go through the function one after the other, and both are written", async () => {
      for (let round = 0; round < 15; round++) {
        const [loadA, loadB] = [await load({ amount: 100000 }), await load({ amount: 100000 })];
        const [one_, two] = [await payment({ amount: 100000 }), await payment({ amount: 100000 })];
        // Somebody holds both loads, so the two calls are both waiting when they are let go: the worst moment.
        const holder = await begin();
        await holder.query("SELECT 1 FROM loads WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [[loadA, loadB]]);
        const calls = [
          rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, one_, [loadA, loadB], [50000, 50000]]),
          rejected(pool, "SELECT allocate_payment($1, $2, $3::uuid[], $4::bigint[])", [first, two, [loadB, loadA], [50000, 50000]]),
        ];
        await until(async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'SELECT allocate_payment%'")).n === 2);
        await holder.query("COMMIT");
        holder.release();

        // No "deadlock detected" (40P01): the loads are locked in the order of their ids whatever order they are named in.
        expect(await Promise.all(calls), `round ${round}`).toEqual([ACCEPTED, ACCEPTED]);
        expect([await allocated("load_id", loadA), await allocated("load_id", loadB)]).toEqual([100000, 100000]);
      }
    });

    it("the same attempt with rows written past the function: the database ends the deadlock by failing one of the two, and nothing is over-allocated", async () => {
      const [loadA, loadB] = [await load({ amount: 100000 }), await load({ amount: 100000 })];
      const [one_, two] = [await payment({ amount: 200000 }), await payment({ amount: 200000 })];
      const [left, right] = [await begin(), await begin()];
      let answers: Refused[];
      try {
        // Each takes one load, then asks for the other's.
        await left.query(ROW, [first, one_, loadA, clientA, "USD", 100000]);
        await right.query(ROW, [first, two, loadB, clientA, "USD", 100000]);
        const crossing = [rejected(left, ROW, [first, one_, loadB, clientA, "USD", 100000]), rejected(right, ROW, [first, two, loadA, clientA, "USD", 100000])];
        // PostgreSQL finds the circle after its deadlock_timeout (a second) and fails one of the two.
        const firstAnswer = await Promise.race(crossing.map(async (answer, index) => ({ index, answer: await answer })));
        expect(firstAnswer.answer.code).toBe("40P01");
        // The one that was failed lets go; the other is then checked against what is there, and is refused or let in.
        await [left, right][firstAnswer.index]!.query("ROLLBACK");
        answers = await Promise.all(crossing);
        await [left, right][1 - firstAnswer.index]!.query("COMMIT");
      } finally {
        await left.query("ROLLBACK").catch(() => {});
        await right.query("ROLLBACK").catch(() => {});
        left.release();
        right.release();
      }
      expect(answers.map((answer) => answer.code).sort()).toEqual(["40P01", "accepted"]);
      for (const loadId of [loadA, loadB]) expect(await allocated("load_id", loadId)).toBeLessThanOrEqual(100000);
      expect((await allocated("load_id", loadA)) + (await allocated("load_id", loadB))).toBe(200000);
    });
  });

  it("after every attack above, no allocation that counts exceeds its load or its payment, and none joins two clients, currencies or companies", async () => {
    const count = async (sql: string): Promise<number> => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`)).n;
    expect(await count("SELECT 1 FROM payment_allocations")).toBeGreaterThan(20);
    expect(await count("SELECT l.id FROM loads l WHERE l.amount_minor < COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.load_id = l.id), 0)")).toBe(0);
    expect(await count("SELECT p.id FROM payments p WHERE p.settled_amount_minor < COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.payment_id = p.id), 0)")).toBe(0);
    expect(
      await count(
        `SELECT 1 FROM payment_allocations a JOIN payments p ON p.id = a.payment_id JOIN loads l ON l.id = a.load_id
          WHERE p.client_id <> l.client_id OR p.settled_currency <> l.currency_code OR p.company_id <> l.company_id OR a.company_id <> p.company_id OR a.client_id <> p.client_id OR a.currency_code <> p.settled_currency`,
      ),
    ).toBe(0);
    // Every document written here balances: the journal took no harm.
    expect(await count("SELECT d.id FROM documents d WHERE (SELECT sum(l.usd_minor) FROM entry_lines l WHERE l.document_id = d.id) <> 0")).toBe(0);
  });
});
