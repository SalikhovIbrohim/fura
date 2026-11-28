import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTransaction } from "../src/db.js";
import { JournalError, accountTotals, getDocument, journalStatus, postDocument, replaceDocument, reverseDocument, type DocumentContent, type LineInput } from "../src/journal.js";
import { ACCEPTED, CHECK, LOAD_SQL, attempt, insertCities, insertDocument, insertLine, insertTrip, uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const ZONE = "Asia/Tashkent";
/** Noon in Tashkent on Thursday the 26th of November 2026. */
const NOON = new Date("2026-11-26T07:00:00Z");
const TODAY = "2026-11-26";

/**
 * The journal as tickets 6, 7 and 11 use it: documents that name a trip and a load. The trips and the loads are
 * written straight into their tables here (the routes of ticket 6 have tests of their own): a load goes in in the
 * transaction of its accrual, the row first, as the lines of the accrual name it.
 */
describe("the journal, once documents name trips and loads", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let company: number;
  let adminId: number;
  let truckId: number;
  let driverId: number;
  let clientId: number;
  let salaryId: number;
  let cities: [number, number];
  /** The trip the loads of these tests are of. */
  let TRIP: number;

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query<{ id: string }>(sql, params)).rows[0]!.id);
  const count = async (sql: string, params: unknown[] = []): Promise<number> => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`, params)).rows[0]!.n;
  const acting = () => ({ companyId: company, actor: adminId, at: NOON, timeZone: ZONE });
  const post = (content: Omit<DocumentContent, "id" | "docDate"> & { id?: string; docDate?: string }) =>
    withTransaction(pool, adminId, (client) => postDocument(client, { ...acting(), id: uuid(), docDate: TODAY, ...content }));
  const newTrip = () => insertTrip(pool, company, truckId, driverId);
  /** A load and its accrual in one transaction: the row of the load (of the trip, or an opening debt without one), then the document. */
  const accrue = (load: string, content: Omit<DocumentContent, "id" | "docDate">) =>
    withTransaction(pool, adminId, async (client) => {
      const id = uuid();
      const ofTrip = content.kind === "load_accrual";
      await client.query(LOAD_SQL, [load, company, ofTrip ? "trip" : "opening", ofTrip ? TRIP : null, clientId, ofTrip ? cities[0] : null, ofTrip ? cities[1] : null, TODAY, 1, "USD", id, content.kind]);
      return postDocument(client, { ...acting(), id, docDate: TODAY, ...content });
    });
  const reverse = (documentId: string) => withTransaction(pool, adminId, (client) => reverseDocument(client, { ...acting(), documentId }));
  const replace = (documentId: string, lines: LineInput[], extra: { tripId?: number; truckId?: number } = {}) =>
    withTransaction(pool, adminId, (client) => replaceDocument(client, { ...acting(), documentId, document: { id: uuid(), docDate: TODAY, lines, ...extra } }));
  const refused = async (work: Promise<unknown>): Promise<JournalError> => {
    const error = await work.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error, "the journal should have refused").toBeInstanceOf(JournalError);
    return error as JournalError;
  };

  /** Dr the debt of the client (the load) / Cr income (the load, the trip, the truck). */
  const accrual = (loadId: string, amountMinor: bigint): LineInput[] => [
    { account: "client_receivable", currency: "USD", amountMinor, clientId, loadId },
    { account: "income", currency: "USD", amountMinor: -amountMinor, loadId, tripId: TRIP, truckId },
  ];
  /** The debt of a client on the day the books begin, kept as a load without a trip: Dr the debt (the load) / Cr the owner's capital. */
  const openingDebt = (loadId: string, amountMinor: bigint): LineInput[] => [
    { account: "client_receivable", currency: "USD", amountMinor, clientId, loadId },
    { account: "owner_equity", currency: "USD", amountMinor: -amountMinor },
  ];
  /** Dr expense (the salary, the trip, the truck) / Cr the salary to pay (the driver, the trip). */
  const salary = (tripId: number, amountMinor: bigint): LineInput[] => [
    { account: "expense", currency: "USD", amountMinor, categoryId: salaryId, tripId, truckId },
    { account: "driver_payable", currency: "USD", amountMinor: -amountMinor, driverId, tripId },
  ];

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    company = (await app.admin.createCompany("Trips")).id;
    adminId = (await app.admin.addMember(company, 8101, "Admin", "admin")).userId;
    truckId = await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 111 AA', 'tent') RETURNING id", [company]);
    driverId = await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, 'Driver') RETURNING id", [company]);
    clientId = await idOf("INSERT INTO clients (company_id, name) VALUES ($1, 'Client') RETURNING id", [company]);
    salaryId = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'salary'", [company]);
    cities = await insertCities(pool, company);
    TRIP = await newTrip();
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("the accrual of a load", () => {
    it("is cancelled: the reversal copies the line of the debt with its load", async () => {
      const load = uuid();
      const { document } = await accrue(load, { kind: "load_accrual", tripId: TRIP, truckId, lines: accrual(load, 250_000n) });

      const { original, reversal } = await reverse(document.id);

      expect(original.hiddenAt).not.toBeNull();
      expect(reversal).toMatchObject({ kind: "reversal", tripId: String(TRIP), truckId: String(truckId) });
      expect(reversal.lines.map((line) => [line.account, line.amountMinor, line.clientId, line.loadId, line.tripId])).toEqual([
        ["client_receivable", -250_000n, String(clientId), load, null],
        ["income", 250_000n, null, load, String(TRIP)],
      ]);
      // The load is worth nothing again, in the debt and in the income.
      expect(await accountTotals(pool, company, { account: ["client_receivable", "income"], loadId: load })).toEqual([{ currency: "USD", amountMinor: 0n, usdMinor: 0n }]);
    });

    it("is corrected: the old accrual is reversed and the new one stands", async () => {
      const load = uuid();
      const { document } = await accrue(load, { kind: "load_accrual", tripId: TRIP, truckId, lines: accrual(load, 250_000n) });

      const result = await replace(document.id, accrual(load, 300_000n), { tripId: TRIP, truckId });

      expect(result.created).toBe(true);
      expect(result.original).toMatchObject({ replacedByDocumentId: result.document.id });
      expect(result.document).toMatchObject({ kind: "load_accrual", hiddenAt: null });
      expect(await accountTotals(pool, company, { account: "client_receivable", loadId: load })).toEqual([{ currency: "USD", amountMinor: 300_000n, usdMinor: 300_000n }]);
      expect(await accountTotals(pool, company, { account: "income", loadId: load })).toEqual([{ currency: "USD", amountMinor: -300_000n, usdMinor: -300_000n }]);
    });

    it("the debt of a client on the day the books begin, which names its load too, is cancelled and corrected the same way", async () => {
      const cancelled = uuid();
      const corrected = uuid();
      const first = (await accrue(cancelled, { kind: "opening_balance", lines: openingDebt(cancelled, 80_000n) })).document;
      const second = (await accrue(corrected, { kind: "opening_balance", lines: openingDebt(corrected, 80_000n) })).document;

      const { reversal } = await reverse(first.id);
      const result = await replace(second.id, openingDebt(corrected, 95_000n));

      expect(reversal.lines[0]).toMatchObject({ account: "client_receivable", amountMinor: -80_000n, loadId: cancelled });
      expect(result.reversal.lines[0]).toMatchObject({ account: "client_receivable", amountMinor: -80_000n, loadId: corrected });
      expect(await accountTotals(pool, company, { account: "client_receivable", loadId: cancelled })).toEqual([{ currency: "USD", amountMinor: 0n, usdMinor: 0n }]);
      expect(await accountTotals(pool, company, { account: "client_receivable", loadId: corrected })).toEqual([{ currency: "USD", amountMinor: 95_000n, usdMinor: 95_000n }]);
    });

    it("a reversal names a load only where its target does; a payment still names none", async () => {
      // A load that stands, so that only the rule about the kind of the document speaks.
      const load = uuid();
      await accrue(load, { kind: "load_accrual", tripId: TRIP, truckId, lines: accrual(load, 100n) });
      // A payment: Dr cash / Cr the debt of the client, without a load.
      const payment = uuid();
      expect(
        await attempt(pool, async (client) => {
          await insertDocument(client, company, payment, "client_payment", TODAY);
          await insertLine(client, company, payment, "cash", "USD", 100, 1, 100);
          await insertLine(client, company, payment, "client_receivable", "USD", -100, 1, -100, { client_id: clientId });
        }),
      ).toEqual(ACCEPTED);

      const withLoad = await attempt(pool, async (client) => {
        const id = uuid();
        await insertDocument(client, company, id, "client_payment", TODAY);
        await insertLine(client, company, id, "cash", "USD", 100, 1, 100);
        await insertLine(client, company, id, "client_receivable", "USD", -100, 1, -100, { client_id: clientId, load_id: load });
      });
      expect(withLoad).toEqual({ code: CHECK, constraint: "entry_lines_load_accrual_check" });

      // The line is taken in a reversal, and the reversal is then refused whole: it is not its target turned round.
      const reversal = await attempt(pool, async (client) => {
        const id = uuid();
        await insertDocument(client, company, id, "reversal", TODAY, { reverses_document_id: payment });
        await insertLine(client, company, id, "cash", "USD", -100, 1, -100);
        await insertLine(client, company, id, "client_receivable", "USD", 100, 1, 100, { client_id: clientId, load_id: load });
      });
      expect(reversal).toEqual({ code: CHECK, constraint: "documents_reversal_mirror" });
      expect((await getDocument(pool, company, payment))!.hiddenAt).toBeNull();
    });
  });

  describe("a second document where the database lets one stand", () => {
    it("is refused as a duplicate that names the unique set, not as a conflict of ids", async () => {
      const trip = await newTrip();
      const first = (await post({ kind: "salary_accrual", tripId: trip, truckId, lines: salary(trip, 30_000n) })).document;
      const documents = await count("SELECT 1 FROM documents");

      // A double tap on "confirm the trip" that made two ids: another id, the same trip.
      const error = await refused(post({ kind: "salary_accrual", tripId: trip, truckId, lines: salary(trip, 30_000n) }));

      expect(error.code).toBe("duplicate");
      expect(error.constraint).toBe("documents_salary_trip_key");
      expect(journalStatus("duplicate")).toBe(409);
      expect(await count("SELECT 1 FROM documents")).toBe(documents);
      // The first one stands as it was, and its own id sent again is still the same request.
      expect((await post({ id: first.id, kind: "salary_accrual", tripId: trip, truckId, lines: salary(trip, 30_000n) })).created).toBe(false);
      // The same id with another content is still a conflict of ids.
      expect((await refused(post({ id: first.id, kind: "salary_accrual", tripId: trip, truckId, lines: salary(trip, 31_000n) }))).code).toBe("id_conflict");
    });

    it("leaves the caller's transaction alive, with what it wrote before", async () => {
      const trip = await newTrip();
      await post({ kind: "salary_accrual", tripId: trip, truckId, lines: salary(trip, 30_000n) });
      const kept = uuid();

      const code = await withTransaction(pool, adminId, async (client) => {
        await postDocument(client, { ...acting(), id: kept, kind: "owner_contribution", docDate: TODAY, lines: [{ account: "cash", currency: "USD", amountMinor: 100n }, { account: "owner_equity", currency: "USD", amountMinor: -100n }] });
        const error = await refused(postDocument(client, { ...acting(), id: uuid(), kind: "salary_accrual", docDate: TODAY, tripId: trip, truckId, lines: salary(trip, 30_000n) }));
        // The transaction still answers, and commits what the caller chooses to keep.
        expect((await client.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
        return error.code;
      });

      expect(code).toBe("duplicate");
      expect(await getDocument(pool, company, kept)).not.toBeNull();
    });

    it("two at the same moment: one is written, the other is a duplicate", async () => {
      const trip = await newTrip();
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () =>
          post({ kind: "salary_accrual", tripId: trip, truckId, lines: salary(trip, 30_000n) }).then(
            () => "created",
            (error: unknown) => (error instanceof JournalError ? error.code : String(error)),
          ),
        ),
      );

      expect(outcomes.filter((outcome) => outcome === "created")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === "duplicate")).toHaveLength(7);
      expect(await accountTotals(pool, company, { account: "driver_payable", tripId: trip })).toEqual([{ currency: "USD", amountMinor: -30_000n, usdMinor: -30_000n }]);
    });

    it("another trip, and the same trip once its accrual is cancelled, are no duplicates", async () => {
      const trip = await newTrip();
      const another = await newTrip();
      const first = (await post({ kind: "salary_accrual", tripId: trip, truckId, lines: salary(trip, 30_000n) })).document;

      expect((await post({ kind: "salary_accrual", tripId: another, truckId, lines: salary(another, 30_000n) })).created).toBe(true);
      await reverse(first.id);
      expect((await post({ kind: "salary_accrual", tripId: trip, truckId, lines: salary(trip, 32_000n) })).created).toBe(true);
      expect(await accountTotals(pool, company, { account: "driver_payable", driverId, tripId: trip })).toEqual([{ currency: "USD", amountMinor: -32_000n, usdMinor: -32_000n }]);
    });
  });
});
