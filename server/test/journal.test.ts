import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTransaction } from "../src/db.js";
import {
  JournalError,
  accountTotals,
  accountTotalsBy,
  cashBalances,
  documentVersions,
  getDocument,
  journalStatus,
  postDocument,
  replaceDocument,
  reverseDocument,
  usdMinorOf,
  type DocumentContent,
  type LineInput,
  type PostedDocument,
} from "../src/journal.js";
import { committedLoad, insertCities, insertTrip, uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const ZONE = "Asia/Tashkent";
/** Noon in Tashkent on Thursday the 26th of November 2026. */
const NOON = new Date("2026-11-26T07:00:00Z");
const TODAY = "2026-11-26";
const TOMORROW = "2026-11-27";

type Company = { id: number; adminId: number; truckId: number; driverId: number; clientId: number; categoryId: number };

/** The journal module as the later tickets use it: inside a transaction, against a real database. */
describe("the journal", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let main: Company;
  let other: Company;
  let nextTelegramId = 7000;

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query<{ id: string }>(sql, params)).rows[0]!.id);
  const count = async (sql: string, params: unknown[] = []): Promise<number> => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`, params)).rows[0]!.n;
  const rate = (companyId: number, currency: string, day: string, unitsPerUsd: string) =>
    pool.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, $2, $3, $4, 'manual')", [companyId, currency, day, unitsPerUsd]);

  /** A company with its admin, a truck, a driver, a client, a leaf category and the rates the tests count by. */
  const newCompany = async (name: string): Promise<Company> => {
    const id = (await app.admin.createCompany(`${name} ${nextTelegramId}`)).id;
    const adminId = (await app.admin.addMember(id, nextTelegramId++, "Admin", "admin")).userId;
    await rate(id, "UZS", "2026-11-20", "12650.5");
    await rate(id, "UZS", "2026-11-25", "12700");
    await rate(id, "RUB", "2026-11-10", "95");
    await rate(id, "RUB", "2026-11-26", "95.37");
    await rate(id, "KGS", "2026-11-01", "200");
    return {
      id,
      adminId,
      truckId: await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 111 AA', 'tent') RETURNING id", [id]),
      driverId: await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, 'Driver') RETURNING id", [id]),
      clientId: await idOf("INSERT INTO clients (company_id, name) VALUES ($1, 'Client') RETURNING id", [id]),
      categoryId: await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Шины'", [id]),
    };
  };

  const acting = (company: Company, at: Date = NOON, timeZone = ZONE) => ({ companyId: company.id, actor: company.adminId, at, timeZone });
  type Content = Partial<DocumentContent> & { lines: LineInput[] };
  const content = (given: Content): DocumentContent => ({ id: uuid(), kind: "owner_contribution", docDate: TODAY, ...given });
  /** Posts in a transaction of its own, as a route does. */
  const post = (company: Company, given: Content, at: Date = NOON, timeZone = ZONE) =>
    withTransaction(pool, company.adminId, (client) => postDocument(client, { ...acting(company, at, timeZone), ...content(given) }));
  const reverse = (company: Company, documentId: string, at: Date = NOON) => withTransaction(pool, company.adminId, (client) => reverseDocument(client, { ...acting(company, at), documentId }));
  const replace = (company: Company, documentId: string, document: Omit<DocumentContent, "kind"> & { kind?: DocumentContent["kind"] }, at: Date = NOON) =>
    withTransaction(pool, company.adminId, (client) => replaceDocument(client, { ...acting(company, at), documentId, document }));

  /** The code of the refusal of the journal; fails when the work was not refused by the journal. */
  const refusal = async (work: Promise<unknown>): Promise<string> => {
    const error = await work.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error, "the journal should have refused").toBeInstanceOf(JournalError);
    return (error as JournalError).code;
  };

  /** Money into the cash desk from the owner's capital, in one currency. */
  const contribution = (currency: string, amountMinor: bigint): LineInput[] => [
    { account: "cash", currency, amountMinor },
    { account: "owner_equity", currency, amountMinor: -amountMinor },
  ];
  /** The lines in short: "cash UZS 100000000 @12650.50000000 = 7905". */
  const short = (document: PostedDocument) => document.lines.map((line) => `${line.account} ${line.currency} ${line.amountMinor} @${line.unitsPerUsd} = ${line.usdMinor}`);
  const outbox = (documentId: string) =>
    pool.query<{ channel: string; event: string; status: string }>("SELECT channel, event, status FROM outbox_messages WHERE document_id = $1 ORDER BY id", [documentId]).then((result) => result.rows);

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    main = await newCompany("Main");
    other = await newCompany("Other");
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("usdMinorOf: an amount in US cents, exactly", () => {
    it("divides by the rate and rounds half up", () => {
      // 1 000 000.00 UZS / 12 650.5 = 79.04825... dollars.
      expect(usdMinorOf(100_000_000n, "12650.5", 2)).toBe(7905n);
      // 33.33 RUB / 95.37 = 0.34948... dollars.
      expect(usdMinorOf(3333n, "95.37", 2)).toBe(35n);
      // 9 000.00 RUB / 95 = 94.7368... dollars: the exchange of docs/data-model.md, section 6.
      expect(usdMinorOf(900_000n, "95", 2)).toBe(9474n);
      // 10 000 000.00 UZS / 12 500 = 800.00 dollars exactly.
      expect(usdMinorOf(1_000_000_000n, "12500", 2)).toBe(80_000n);
      expect(usdMinorOf(12345n, "1", 2)).toBe(12345n);
    });

    it("rounds a half away from zero, so a debit and a credit of one amount cancel", () => {
      // 1.00 at 200 is half a cent; 5.00 is two and a half; 0.99 is just under half.
      expect(usdMinorOf(100n, "200", 2)).toBe(1n);
      expect(usdMinorOf(-100n, "200", 2)).toBe(-1n);
      expect(usdMinorOf(500n, "200", 2)).toBe(3n);
      expect(usdMinorOf(-500n, "200", 2)).toBe(-3n);
      expect(usdMinorOf(99n, "200", 2)).toBe(0n);
      expect(usdMinorOf(-99n, "200", 2)).toBe(0n);
      expect(usdMinorOf(-3333n, "95.37", 2)).toBe(-35n);
    });

    it("counts by the digits the currency has after the point", () => {
      // 15 000 of a currency without minor units at 150; 0.300 of one with three digits at 0.3.
      expect(usdMinorOf(15000n, "150", 0)).toBe(10000n);
      expect(usdMinorOf(300n, "0.3", 3)).toBe(100n);
    });

    it("is exact where a floating-point number is not", () => {
      // 2^53 + 1 minor units: the first whole number a JavaScript number cannot hold.
      expect(usdMinorOf(9_007_199_254_740_993n, "3", 2)).toBe(3_002_399_751_580_331n);
      expect(usdMinorOf(9_007_199_254_740_993n, "0.00000001", 2)).toBe(900_719_925_474_099_300_000_000n);
      expect(usdMinorOf(1n, "0.00000001", 2)).toBe(100_000_000n);
    });
  });

  describe("postDocument", () => {
    it("writes the document and its lines as asked, and answers what it wrote", async () => {
      const id = uuid();
      const at = new Date("2026-11-26T05:15:30.250Z");

      const { document, created } = await post(main, { id, kind: "cash_expense", docDate: "2026-11-25", truckId: main.truckId, lines: [
        { account: "expense", currency: "UZS", amountMinor: 100_000_000n, categoryId: main.categoryId, truckId: main.truckId },
        { account: "cash", currency: "UZS", amountMinor: "-100000000" },
      ] }, at);

      expect(created).toBe(true);
      expect(document).toMatchObject({
        id,
        companyId: String(main.id),
        kind: "cash_expense",
        docDate: "2026-11-25",
        tripId: null,
        truckId: String(main.truckId),
        reversesDocumentId: null,
        replacedByDocumentId: null,
        hiddenAt: null,
        hiddenBy: null,
        createdBy: String(main.adminId),
      });
      expect(document.createdAt.toISOString()).toBe(at.toISOString());
      expect(BigInt(document.seq)).toBeGreaterThan(0n);
      // 1 000 000.00 UZS at 12 700, the rate of the 25th: 78.74 dollars.
      expect(short(document)).toEqual(["expense UZS 100000000 @12700.00000000 = 7874", "cash UZS -100000000 @12700.00000000 = -7874"]);
      expect(document.lines[0]).toMatchObject({ categoryId: String(main.categoryId), truckId: String(main.truckId), driverId: null, clientId: null, tripId: null, loadId: null });
      expect(document.lines[1]).toMatchObject({ categoryId: null, truckId: null });
      expect(await getDocument(pool, main.id, id)).toEqual(document);
      // The lines carry the author and the moment of their document.
      const lines = await pool.query<{ created_by: string; created_at: Date }>("SELECT created_by, created_at FROM entry_lines WHERE document_id = $1", [id]);
      for (const line of lines.rows) expect([Number(line.created_by), line.created_at.toISOString()]).toEqual([main.adminId, at.toISOString()]);
    });

    it("takes the reference rate of the document's day, or of the nearest day before it", async () => {
      const usdOn = async (docDate: string, currency = "UZS", amountMinor = 100_000_000n) => short((await post(main, { docDate, lines: contribution(currency, amountMinor) })).document)[0];

      // The day itself: 12 700 on the 25th, 12 650.5 on the 20th.
      expect(await usdOn("2026-11-25")).toBe("cash UZS 100000000 @12700.00000000 = 7874");
      expect(await usdOn("2026-11-20")).toBe("cash UZS 100000000 @12650.50000000 = 7905");
      // Days without a rate of their own take the one before them.
      expect(await usdOn("2026-11-24")).toBe("cash UZS 100000000 @12650.50000000 = 7905");
      expect(await usdOn("2026-11-21")).toBe("cash UZS 100000000 @12650.50000000 = 7905");
      expect(await usdOn(TODAY)).toBe("cash UZS 100000000 @12700.00000000 = 7874");
      // 33.33 RUB at 95.37 today, at 95 on the 25th.
      expect(await usdOn(TODAY, "RUB", 3333n)).toBe("cash RUB 3333 @95.37000000 = 35");
      expect(await usdOn("2026-11-25", "RUB", 3333n)).toBe("cash RUB 3333 @95.00000000 = 35");
      // The dollar needs no rate.
      expect(await usdOn("2020-01-01", "USD", 12345n)).toBe("cash USD 12345 @1.00000000 = 12345");
    });

    it("refuses a currency that has no rate that early: no_rate, and nothing is written", async () => {
      const id = uuid();

      // The first rate of the soum is of the 20th; the tenge has none at all.
      expect(await refusal(post(main, { id, docDate: "2026-11-19", lines: contribution("UZS", 100_000_000n) }))).toBe("no_rate");
      expect(await refusal(post(main, { docDate: TODAY, lines: contribution("KZT", 100_000n) }))).toBe("no_rate");
      // One line with a rate does not help the other.
      expect(await refusal(post(main, { docDate: TODAY, lines: [{ account: "cash", currency: "KZT", amountMinor: 48000n }, { account: "owner_equity", currency: "USD", amountMinor: -100n }] }))).toBe("no_rate");

      expect(await getDocument(pool, main.id, id)).toBeNull();
      expect(journalStatus("no_rate")).toBe(409);
    });

    it("rounds each line by hand's rule: half up, the same for a debit and a credit", async () => {
      const lines = async (currency: string, amountMinor: bigint, docDate = TODAY) => short((await post(main, { docDate, lines: contribution(currency, amountMinor) })).document);

      // 1 000 000.00 UZS at 12 650.5 = 79.0482... -> 79.05
      expect(await lines("UZS", 100_000_000n, "2026-11-20")).toEqual(["cash UZS 100000000 @12650.50000000 = 7905", "owner_equity UZS -100000000 @12650.50000000 = -7905"]);
      // 33.33 RUB at 95.37 = 0.3494... -> 0.35
      expect(await lines("RUB", 3333n)).toEqual(["cash RUB 3333 @95.37000000 = 35", "owner_equity RUB -3333 @95.37000000 = -35"]);
      // 1.00 KGS at 200 = 0.005 -> 0.01; 5.00 = 0.025 -> 0.03
      expect(await lines("KGS", 100n)).toEqual(["cash KGS 100 @200.00000000 = 1", "owner_equity KGS -100 @200.00000000 = -1"]);
      expect(await lines("KGS", 500n)).toEqual(["cash KGS 500 @200.00000000 = 3", "owner_equity KGS -500 @200.00000000 = -3"]);
      // 2^53 + 1 tiyin at 12 700: 9007199254740993 * 100 / 1270000 = 709228287774.88... -> ...775
      expect(await lines("UZS", 9_007_199_254_740_993n)).toEqual(["cash UZS 9007199254740993 @12700.00000000 = 709228287775", "owner_equity UZS -9007199254740993 @12700.00000000 = -709228287775"]);
    });

    it("refuses an amount that is worth less than half a cent: no line is worth nothing", async () => {
      // 0.99 KGS at 200 is 0.495 of a cent.
      expect(await refusal(post(main, { lines: contribution("KGS", 99n) }))).toBe("bad_amount");
      expect(await refusal(post(main, { lines: contribution("UZS", 1n) }))).toBe("bad_amount");
    });

    describe("the balancing line", () => {
      it("takes the remainder of the document: the exchange of the data model", async () => {
        // A driver gave 100 dollars and got 9 000 roubles; the reference rate is 95.
        const { document } = await post(main, { kind: "exchange", docDate: "2026-11-10", lines: [
          { account: "driver_wallet", currency: "RUB", amountMinor: 900_000n, driverId: main.driverId },
          { account: "driver_wallet", currency: "USD", amountMinor: -10_000n, driverId: main.driverId },
          { account: "fx_difference", currency: "USD", balancing: true },
        ] });

        expect(short(document)).toEqual(["driver_wallet RUB 900000 @95.00000000 = 9474", "driver_wallet USD -10000 @1.00000000 = -10000", "fx_difference USD 526 @1.00000000 = 526"]);
      });

      it("is left out when nothing remains", async () => {
        const { document } = await post(main, { kind: "exchange", lines: [
          { account: "driver_wallet", currency: "USD", amountMinor: 10_000n, driverId: main.driverId },
          { account: "cash", currency: "USD", amountMinor: -10_000n },
          { account: "fx_difference", currency: "USD", balancing: true },
        ] });

        expect(short(document)).toEqual(["driver_wallet USD 10000 @1.00000000 = 10000", "cash USD -10000 @1.00000000 = -10000"]);
      });

      it("may stand anywhere among the lines, and may be the credit", async () => {
        const { document } = await post(main, { kind: "exchange", docDate: "2026-11-10", lines: [
          { account: "fx_difference", currency: "USD", balancing: true },
          { account: "driver_wallet", currency: "RUB", amountMinor: -900_000n, driverId: main.driverId },
          { account: "driver_wallet", currency: "USD", amountMinor: 10_000n, driverId: main.driverId },
        ] });

        expect(short(document)).toEqual(["fx_difference USD -526 @1.00000000 = -526", "driver_wallet RUB -900000 @95.00000000 = -9474", "driver_wallet USD 10000 @1.00000000 = 10000"]);
      });

      it("in another currency than the dollar is the remainder only while that is its amount at the rate, within a cent", async () => {
        // 78.74 dollars of capital against 1 000 000.00 UZS at 12 700: the soum line is given what remains.
        const within = await post(main, { lines: [
          { account: "owner_equity", currency: "USD", amountMinor: -7875n },
          { account: "cash", currency: "UZS", amountMinor: 100_000_000n, balancing: true },
        ] });
        expect(short(within.document)).toEqual(["owner_equity USD -7875 @1.00000000 = -7875", "cash UZS 100000000 @12700.00000000 = 7875"]);

        const far = post(main, { lines: [
          { account: "owner_equity", currency: "USD", amountMinor: -7900n },
          { account: "cash", currency: "UZS", amountMinor: 100_000_000n, balancing: true },
        ] });
        expect(await refusal(far)).toBe("unbalanced");
      });

      it("is one line at most, is not given its cents, and must agree with an amount it is given", async () => {
        const two = refusal(post(main, { lines: [{ account: "cash", currency: "USD", balancing: true }, { account: "owner_equity", currency: "USD", balancing: true }] }));
        const withCents = refusal(post(main, { lines: [{ account: "cash", currency: "USD", amountMinor: 100n }, { account: "owner_equity", currency: "USD", usdMinor: -100n, balancing: true }] }));
        const disagreeing = refusal(post(main, { lines: [{ account: "cash", currency: "USD", amountMinor: 100n }, { account: "owner_equity", currency: "USD", amountMinor: -90n, balancing: true }] }));
        const alone = post(main, { lines: [{ account: "cash", currency: "USD", amountMinor: -100n }, { account: "fx_difference", currency: "USD", balancing: true }] });

        expect(await two).toBe("bad_document");
        expect(await withCents).toBe("bad_document");
        expect(await disagreeing).toBe("unbalanced");
        // One real line and a balancing one that takes all of it: a document of two lines, and a fair one.
        expect(short((await alone).document)).toEqual(["cash USD -100 @1.00000000 = -100", "fx_difference USD 100 @1.00000000 = 100"]);
      });
    });

    describe("a rate and cents given by the caller", () => {
      it("are written as given: an advance is confirmed at the value it was issued at", async () => {
        // Issued at 12 500; today's reference rate is 12 700.
        const { document } = await post(main, { kind: "advance_confirm", lines: [
          { account: "driver_wallet", currency: "UZS", amountMinor: 1_000_000_000n, unitsPerUsd: "12500", usdMinor: 80_000n, driverId: main.driverId },
          { account: "advance_pending", currency: "UZS", amountMinor: -1_000_000_000n, unitsPerUsd: "12500", usdMinor: "-80000", driverId: main.driverId },
        ] });

        expect(short(document)).toEqual(["driver_wallet UZS 1000000000 @12500.00000000 = 80000", "advance_pending UZS -1000000000 @12500.00000000 = -80000"]);
      });

      it("a rate alone is divided by, instead of the rate of the day, even for a currency that has none", async () => {
        const { document } = await post(main, { lines: [
          { account: "cash", currency: "KZT", amountMinor: 4_800_000n, unitsPerUsd: "480.5" },
          { account: "owner_equity", currency: "KZT", amountMinor: -4_800_000n, unitsPerUsd: "480.5" },
        ] });

        // 48 000.00 KZT / 480.5 = 99.8959... dollars.
        expect(short(document)).toEqual(["cash KZT 4800000 @480.50000000 = 9990", "owner_equity KZT -4800000 @480.50000000 = -9990"]);
      });

      it("cents within a cent of the amount at the rate are taken, others are not", async () => {
        const valued = (usdMinor: bigint) =>
          post(main, { lines: [
            { account: "cash", currency: "UZS", amountMinor: 2_530_100n, unitsPerUsd: "12650.5", usdMinor },
            { account: "owner_equity", currency: "USD", amountMinor: -usdMinor },
          ] });

        // 25 301.00 UZS at 12 650.5 are 2.00 dollars exactly.
        for (const cents of [199n, 200n, 201n]) expect((await valued(cents)).created, String(cents)).toBe(true);
        for (const cents of [198n, 202n, -200n, 20000n]) expect(await refusal(valued(cents)), String(cents)).toBe("bad_amount");
      });

      it("cannot say a dollar is worth anything but itself", async () => {
        const dollar = (line: Partial<LineInput>) => post(main, { lines: [{ account: "cash", currency: "USD", amountMinor: 100n, ...line }, { account: "owner_equity", currency: "USD", amountMinor: -100n }] });

        expect(await refusal(dollar({ unitsPerUsd: "2" }))).toBe("bad_amount");
        expect(await refusal(dollar({ usdMinor: 99n }))).toBe("bad_amount");
        expect((await dollar({ unitsPerUsd: "1.0", usdMinor: 100n })).created).toBe(true);
      });

      it("a line without an amount carries cents alone, in a revaluation and nowhere else", async () => {
        // 9 000 roubles in a wallet, carried at 94.74 dollars, are worth 92.00 at 97.83.
        const lines: LineInput[] = [
          { account: "driver_wallet", currency: "RUB", amountMinor: 0n, unitsPerUsd: "97.83", usdMinor: -274n, driverId: main.driverId },
          { account: "fx_difference", currency: "USD", amountMinor: 274n },
        ];

        const { document } = await post(main, { kind: "revaluation", lines });
        expect(short(document)).toEqual(["driver_wallet RUB 0 @97.83000000 = -274", "fx_difference USD 274 @1.00000000 = 274"]);
        // The rate of the day when none is given; the other line may be the balancing one.
        const byDay = await post(main, { kind: "revaluation", lines: [{ ...lines[0]!, unitsPerUsd: undefined }, { account: "fx_difference", currency: "USD", balancing: true }] });
        expect(short(byDay.document)).toEqual(["driver_wallet RUB 0 @95.37000000 = -274", "fx_difference USD 274 @1.00000000 = 274"]);

        expect(await refusal(post(main, { kind: "exchange", lines }))).toBe("bad_amount");
        expect(await refusal(post(main, { kind: "revaluation", lines: [{ ...lines[0]!, usdMinor: undefined }, lines[1]!] }))).toBe("bad_amount");
        expect(await refusal(post(main, { kind: "revaluation", lines: [{ account: "cash", currency: "USD", amountMinor: 0n }, { account: "fx_difference", currency: "USD", balancing: true }] }))).toBe("bad_amount");
      });
    });

    it("refuses lines that do not sum to zero in US cents: unbalanced", async () => {
      const id = uuid();
      // Each is given to `refusal` at once: a promise that is refused while nobody listens to it yet fails the run.
      const off = refusal(post(main, { id, lines: [{ account: "cash", currency: "USD", amountMinor: 10_000n }, { account: "owner_equity", currency: "USD", amountMinor: -9_999n }] }));
      // Equal amounts of two currencies are not equal money.
      const mixed = refusal(post(main, { lines: [{ account: "cash", currency: "UZS", amountMinor: 10_000n }, { account: "owner_equity", currency: "RUB", amountMinor: -10_000n }] }));

      expect(await off).toBe("unbalanced");
      expect(await mixed).toBe("unbalanced");
      expect(await getDocument(pool, main.id, id)).toBeNull();
      expect(journalStatus("unbalanced")).toBe(400);
    });

    it("refuses dimensions an account does not take, lacks, or that are not the company's: bad_dimensions", async () => {
      const against = (line: LineInput, kind: DocumentContent["kind"] = "cash_expense") => refusal(post(main, { kind, lines: [line, { account: "cash", currency: "USD", amountMinor: -100n }] }));
      const usd = { currency: "USD", amountMinor: 100n };

      expect(await against({ account: "cash", ...usd, driverId: main.driverId })).toBe("bad_dimensions");
      expect(await against({ account: "owner_equity", ...usd, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "expense", ...usd })).toBe("bad_dimensions");
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId, clientId: main.clientId })).toBe("bad_dimensions");
      expect(await against({ account: "driver_wallet", ...usd })).toBe("bad_dimensions");
      expect(await against({ account: "driver_wallet", ...usd, driverId: main.driverId, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "client_receivable", ...usd })).toBe("bad_dimensions");
      expect(await against({ account: "client_receivable", ...usd, clientId: main.clientId, loadId: uuid() }, "client_payment")).toBe("bad_dimensions");
      expect(await against({ account: "fx_difference", ...usd, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "income", ...usd, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "driver_payable", ...usd, driverId: main.driverId, categoryId: main.categoryId })).toBe("bad_dimensions");
      // Rows of another company, and rows that are not there: the database says so.
      expect(await against({ account: "driver_wallet", ...usd, driverId: other.driverId })).toBe("bad_dimensions");
      expect(await against({ account: "client_receivable", ...usd, clientId: 999_999 })).toBe("bad_dimensions");
      expect(await against({ account: "expense", ...usd, categoryId: other.categoryId })).toBe("bad_dimensions");
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId, truckId: other.truckId })).toBe("bad_dimensions");
      // A trip that is not there: nothing is posted against it.
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId, tripId: 999_999, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId, tripId: 999_999 })).toBe("bad_dimensions");
      expect(await refusal(post(main, { tripId: 999_999, truckId: main.truckId, lines: contribution("USD", 100n) }))).toBe("bad_dimensions");
      expect(await refusal(post(main, { tripId: 999_999, lines: contribution("USD", 100n) }))).toBe("bad_dimensions");
      expect(await refusal(post(main, { truckId: other.truckId, lines: contribution("USD", 100n) }))).toBe("bad_dimensions");
      expect(journalStatus("bad_dimensions")).toBe(400);
    });

    it("refuses a trip or a load that is not the company's, and pairs that do not belong together: bad_dimensions, not an error of the database", async () => {
      // Two trips of the company on two trucks, a load of the first for the client, and a trip and a load of another company.
      const secondTruck = Number((await pool.query<{ id: string }>("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 Z 999 ZZ', 'tent') RETURNING id", [main.id])).rows[0]!.id);
      const secondClient = Number((await pool.query<{ id: string }>("INSERT INTO clients (company_id, name) VALUES ($1, 'Second') RETURNING id", [main.id])).rows[0]!.id);
      const [trip, anotherTrip] = [await insertTrip(pool, main.id, main.truckId, main.driverId), await insertTrip(pool, main.id, secondTruck, main.driverId)];
      const load = (await committedLoad(pool, main.id, { tripId: trip, clientId: main.clientId, cities: await insertCities(pool, main.id) })).id;
      const theirTrip = await insertTrip(pool, other.id, other.truckId, other.driverId);
      const theirLoad = (await committedLoad(pool, other.id, { tripId: theirTrip, clientId: other.clientId, cities: await insertCities(pool, other.id) })).id;
      const usd = { currency: "USD", amountMinor: 100n };
      const against = (line: LineInput, document: Partial<DocumentContent> = {}) => refusal(post(main, { kind: "load_accrual", ...document, lines: [line, { account: "cash", currency: "USD", amountMinor: -100n }] }));
      const documents = (await pool.query("SELECT 1 FROM documents WHERE company_id = $1", [main.id])).rowCount;

      // The document: a trip of another company, a truck that is not the trip's.
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId }, { tripId: theirTrip, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId }, { tripId: trip, truckId: secondTruck })).toBe("bad_dimensions");
      // A line: a trip of another company, a truck that is not the trip's.
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId, tripId: theirTrip, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId, tripId: trip, truckId: secondTruck })).toBe("bad_dimensions");
      expect(await against({ account: "fx_difference", ...usd, tripId: trip, truckId: secondTruck })).toBe("bad_dimensions");
      expect(await against({ account: "driver_payable", ...usd, driverId: main.driverId, tripId: theirTrip })).toBe("bad_dimensions");
      // A load: of another company, not there at all, of another trip, of another client.
      expect(await against({ account: "income", ...usd, loadId: theirLoad, tripId: trip, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "income", ...usd, loadId: uuid(), tripId: trip, truckId: main.truckId })).toBe("bad_dimensions");
      expect(await against({ account: "income", ...usd, loadId: load, tripId: anotherTrip, truckId: secondTruck })).toBe("bad_dimensions");
      expect(await against({ account: "expense", ...usd, categoryId: main.categoryId, loadId: load, tripId: anotherTrip, truckId: secondTruck })).toBe("bad_dimensions");
      expect(await against({ account: "client_receivable", ...usd, clientId: secondClient, loadId: load })).toBe("bad_dimensions");
      expect(await against({ account: "client_receivable", ...usd, clientId: main.clientId, loadId: theirLoad })).toBe("bad_dimensions");
      expect((await pool.query("SELECT 1 FROM documents WHERE company_id = $1", [main.id])).rowCount).toBe(documents);

      // What does belong together is posted: the income of the load in its trip on its truck, a commission on the load.
      expect((await post(main, { kind: "cash_expense", tripId: trip, truckId: main.truckId, lines: [{ account: "expense", ...usd, categoryId: main.categoryId, loadId: load, tripId: trip, truckId: main.truckId }, { account: "cash", currency: "USD", amountMinor: -100n }] })).created).toBe(true);
      // Reversed again, so the sums the later tests of this file read are what they were.
      const kept = await post(main, { kind: "load_accrual", tripId: trip, truckId: main.truckId, lines: [{ account: "client_receivable", ...usd, clientId: main.clientId, loadId: load }, { account: "income", currency: "USD", amountMinor: -100n, loadId: load, tripId: trip, truckId: main.truckId }] });
      expect(kept.created).toBe(true);
      await reverse(main, kept.document.id);
    });

    it("refuses a currency the company does not work with: bad_currency", async () => {
      await pool.query("INSERT INTO currencies (code, minor_exponent, name_ru, name_uz) VALUES ('EUR', 2, 'Евро', 'Yevro') ON CONFLICT DO NOTHING");

      expect(await refusal(post(main, { lines: contribution("EUR", 100n) }))).toBe("bad_currency");
      expect(await refusal(post(main, { lines: contribution("usd", 100n) }))).toBe("bad_currency");
      expect(await refusal(post(main, { lines: contribution("", 100n) }))).toBe("bad_currency");
    });

    it("refuses what is no document or no amount at all", async () => {
      const usd = contribution("USD", 100n);
      const amount = (amountMinor: unknown) => refusal(post(main, { lines: [{ account: "cash", currency: "USD", amountMinor: amountMinor as bigint }, usd[1]!] }));

      expect(await refusal(post(main, { id: "not-a-uuid", lines: usd }))).toBe("bad_document");
      expect(await refusal(post(main, { id: uuid().toUpperCase(), lines: usd }))).toBe("bad_document");
      // The nil UUID is what a client that could not make an id sends: every such request would pass for the first one sent again.
      expect(await refusal(post(main, { id: "00000000-0000-0000-0000-000000000000", lines: usd }))).toBe("bad_document");
      expect(await getDocument(pool, main.id, "00000000-0000-0000-0000-000000000000")).toBeNull();
      expect(await refusal(post(main, { kind: "reversal" as DocumentContent["kind"], lines: usd }))).toBe("bad_document");
      expect(await refusal(post(main, { kind: "gift" as DocumentContent["kind"], lines: usd }))).toBe("bad_document");
      expect(await refusal(post(main, { docDate: "2026-02-30", lines: usd }))).toBe("bad_document");
      expect(await refusal(post(main, { docDate: "26.11.2026", lines: usd }))).toBe("bad_document");
      expect(await refusal(post(main, { lines: [usd[0]!] }))).toBe("bad_document");
      expect(await refusal(post(main, { lines: [] }))).toBe("bad_document");
      expect(await refusal(post(main, { lines: [{ ...usd[0]!, account: "bank" as LineInput["account"] }, usd[1]!] }))).toBe("bad_document");
      // Money is a BigInt or a decimal string of whole minor units, never a JavaScript number.
      expect(await amount(100)).toBe("bad_amount");
      expect(await amount("1.5")).toBe("bad_amount");
      expect(await amount("1e3")).toBe("bad_amount");
      expect(await amount("")).toBe("bad_amount");
      expect(await amount(undefined)).toBe("bad_amount");
      expect(await amount(0n)).toBe("bad_amount");
      expect(await amount(2n ** 63n)).toBe("bad_amount");
      expect(await refusal(post(main, { lines: [{ ...usd[0]!, unitsPerUsd: "0" }, usd[1]!] }))).toBe("bad_amount");
      expect(await refusal(post(main, { lines: [{ account: "cash", currency: "UZS", amountMinor: 100_000n, unitsPerUsd: "12 650" }, usd[1]!] }))).toBe("bad_amount");
    });

    it("refuses a date after the current business day: future_date", async () => {
      expect(await refusal(post(main, { docDate: TOMORROW, lines: contribution("USD", 100n) }))).toBe("future_date");
      expect((await post(main, { docDate: TODAY, lines: contribution("USD", 100n) })).created).toBe(true);
      // Nine in the evening in London is the 27th in Tashkent already, and not yet in UTC.
      const late = new Date("2026-11-26T21:00:00Z");
      expect((await post(main, { docDate: TOMORROW, lines: contribution("USD", 100n) }, late, ZONE)).created).toBe(true);
      expect(await refusal(post(main, { docDate: TOMORROW, lines: contribution("USD", 100n) }, late, "UTC"))).toBe("future_date");
      expect(journalStatus("future_date")).toBe(409);
    });

    it("refuses a date in a closed period: period_closed", async () => {
      const company = await newCompany("Closed");
      await pool.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);

      expect(await refusal(post(company, { docDate: "2026-11-22", lines: contribution("USD", 100n) }))).toBe("period_closed");
      expect(await refusal(post(company, { docDate: "2026-11-01", lines: contribution("USD", 100n) }))).toBe("period_closed");
      expect((await post(company, { docDate: "2026-11-23", lines: contribution("USD", 100n) })).created).toBe(true);
      expect(journalStatus("period_closed")).toBe(409);
    });

    it("writes the mirror rows of the event once, in the same transaction; none when the caller says so", async () => {
      const { document } = await post(main, { lines: contribution("USD", 100n) });
      const quiet = await post(main, { mirror: false, lines: contribution("USD", 100n) });

      expect(await outbox(document.id)).toEqual([
        { channel: "telegram", event: "created", status: "pending" },
        { channel: "sheets", event: "created", status: "pending" },
      ]);
      expect(await outbox(quiet.document.id)).toEqual([]);
    });

    it("keeps nothing when the caller's transaction does not commit", async () => {
      const id = uuid();

      const failed = withTransaction(pool, main.adminId, async (client) => {
        await postDocument(client, { ...acting(main), ...content({ id, lines: contribution("USD", 100n) }) });
        throw new Error("the form could not be written");
      });

      await expect(failed).rejects.toThrow("the form could not be written");
      expect(await count("SELECT 1 FROM documents WHERE id = $1", [id])).toBe(0);
      expect(await count("SELECT 1 FROM entry_lines WHERE document_id = $1", [id])).toBe(0);
      expect(await count("SELECT 1 FROM outbox_messages WHERE document_id = $1", [id])).toBe(0);
    });

    describe("the same id again", () => {
      const snapshot = async () => ({
        documents: await count("SELECT 1 FROM documents"),
        lines: await count("SELECT 1 FROM entry_lines"),
        outbox: await count("SELECT 1 FROM outbox_messages"),
      });

      it("with the same content answers the document that is there and writes nothing", async () => {
        const given: Content = { id: uuid(), kind: "cash_expense", docDate: "2026-11-25", truckId: main.truckId, lines: [
          { account: "expense", currency: "UZS", amountMinor: 100_000_000n, categoryId: main.categoryId, truckId: main.truckId },
          { account: "cash", currency: "UZS", amountMinor: -100_000_000n },
        ] };
        const first = await post(main, given);
        const before = await snapshot();

        // An hour later, by the same person or another member; ids and amounts as numbers or text.
        const second = await post(main, { ...given, truckId: String(main.truckId), lines: [{ ...given.lines[0]!, amountMinor: "100000000" }, given.lines[1]!] }, new Date(NOON.getTime() + 3_600_000));

        expect(first.created).toBe(true);
        expect(second.created).toBe(false);
        expect(second.document).toEqual(first.document);
        expect(await snapshot()).toEqual(before);
      });

      it("is the same request even after the rate of the day was corrected in between", async () => {
        const company = await newCompany("Corrected");
        const given: Content = { id: uuid(), docDate: "2026-11-20", lines: contribution("UZS", 100_000_000n) };
        const first = await post(company, given);
        await pool.query("UPDATE rates SET units_per_usd = 13000 WHERE company_id = $1 AND currency_code = 'UZS' AND day = '2026-11-20'", [company.id]);

        const second = await post(company, given);

        expect(second.created).toBe(false);
        // What was written stays as it was valued then.
        expect(short(second.document)).toEqual(short(first.document));
        expect(short(second.document)[0]).toBe("cash UZS 100000000 @12650.50000000 = 7905");
      });

      it("with another content is refused: id_conflict, and the document stays as it was", async () => {
        const id = uuid();
        const base: Content = { id, kind: "cash_expense", docDate: "2026-11-25", truckId: main.truckId, lines: [
          { account: "expense", currency: "UZS", amountMinor: 100_000_000n, categoryId: main.categoryId, truckId: main.truckId },
          { account: "cash", currency: "UZS", amountMinor: -100_000_000n },
        ] };
        const first = await post(main, base);
        const [debit, credit] = base.lines as [LineInput, LineInput];
        const otherCategory = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'other'", [main.id]);

        const changed: Record<string, Content> = {
          "another amount": { ...base, lines: [{ ...debit, amountMinor: 100_000_001n }, { ...credit, amountMinor: -100_000_001n }] },
          "another currency": { ...base, lines: [{ ...debit, currency: "RUB" }, { ...credit, currency: "RUB" }] },
          "another date": { ...base, docDate: "2026-11-24" },
          "another kind": { ...base, kind: "driver_expense" },
          "another category": { ...base, lines: [{ ...debit, categoryId: otherCategory }, credit] },
          "without the truck on the line": { ...base, lines: [{ ...debit, truckId: null }, credit] },
          "without the truck on the document": { ...base, truckId: null },
          "another account": { ...base, lines: [debit, { ...credit, account: "owner_equity" }] },
          "the lines the other way round": { ...base, lines: [credit, debit] },
          "a rate where there was none": { ...base, lines: [{ ...debit, unitsPerUsd: "12600" }, { ...credit, unitsPerUsd: "12600" }] },
          "one line more": { ...base, lines: [debit, credit, { account: "cash", currency: "USD", amountMinor: 1n }, { account: "owner_equity", currency: "USD", amountMinor: -1n }] },
        };
        for (const [what, given] of Object.entries(changed)) expect(await refusal(post(main, given)), what).toBe("id_conflict");

        expect(await getDocument(pool, main.id, id)).toEqual(first.document);
        expect(journalStatus("id_conflict")).toBe(409);
      });

      it("of a document of another company is taken, and says nothing about that document", async () => {
        const given: Content = { id: uuid(), lines: contribution("USD", 100n) };
        await post(other, given);

        expect(await refusal(post(main, given))).toBe("id_conflict");
        expect(await getDocument(pool, main.id, given.id!)).toBeNull();
      });

      it("two posts of one id at the same moment write one document; both are answered with it", async () => {
        // Many rounds: the id stands in three unique indexes, and which of them two inserts meet on is a matter of
        // timing (meeting on another than the primary key was an error once).
        for (let round = 0; round < 60; round++) {
          const given: Content = { id: uuid(), lines: contribution("UZS", 100_000_000n) };

          const answers = await Promise.all([post(main, given), post(main, given), post(main, given), post(main, given), post(main, given)]);

          expect(answers.map((answer) => answer.created).sort()).toEqual([false, false, false, false, true]);
          for (const answer of answers) expect(answer.document).toEqual(answers[0]!.document);
          expect(await count("SELECT 1 FROM documents WHERE id = $1", [given.id])).toBe(1);
          expect(await count("SELECT 1 FROM entry_lines WHERE document_id = $1", [given.id])).toBe(2);
          expect(await count("SELECT 1 FROM outbox_messages WHERE document_id = $1", [given.id])).toBe(2);
        }
      });

      it("posts of one id with different contents, or from two companies, at the same moment: one is written, the others are id_conflict", async () => {
        for (let round = 0; round < 30; round++) {
          const id = uuid();

          const answers = await Promise.allSettled([post(main, { id, lines: contribution("USD", 100n) }), post(main, { id, lines: contribution("USD", 200n) }), post(other, { id, lines: contribution("USD", 100n) })]);

          expect(answers.filter((answer) => answer.status === "fulfilled")).toHaveLength(1);
          for (const failed of answers.filter((answer) => answer.status === "rejected") as PromiseRejectedResult[]) {
            expect(failed.reason).toBeInstanceOf(JournalError);
            expect((failed.reason as JournalError).code).toBe("id_conflict");
          }
          expect(await count("SELECT 1 FROM entry_lines WHERE document_id = $1", [id])).toBe(2);
        }
      });
    });
  });

  describe("the value date", () => {
    const soums = (amountMinor: bigint): LineInput[] => contribution("UZS", amountMinor);

    it("is the date of the document unless said, and the day whose rates value the lines", async () => {
      const plain = (await post(main, { docDate: TODAY, lines: soums(100_000_000n) })).document;
      const earlier = (await post(main, { docDate: TODAY, valueDate: "2026-11-20", lines: soums(100_000_000n) })).document;

      // Today 12 700 (the rate of the 25th); on the 20th 12 650.5.
      expect(plain).toMatchObject({ docDate: TODAY, valueDate: TODAY });
      expect(short(plain)[0]).toBe("cash UZS 100000000 @12700.00000000 = 7874");
      expect(earlier).toMatchObject({ docDate: TODAY, valueDate: "2026-11-20" });
      expect(short(earlier)[0]).toBe("cash UZS 100000000 @12650.50000000 = 7905");
      expect((await getDocument(pool, main.id, earlier.id))!.valueDate).toBe("2026-11-20");
    });

    it("is never after the date of the document, and is a day", async () => {
      const documents = await count("SELECT 1 FROM documents");

      expect(await refusal(post(main, { docDate: "2026-11-25", valueDate: TODAY, lines: soums(100_000_000n) }))).toBe("bad_document");
      expect(await refusal(post(main, { docDate: TODAY, valueDate: "2026-02-30", lines: soums(100_000_000n) }))).toBe("bad_document");
      expect(await refusal(post(main, { docDate: TODAY, valueDate: 20261120 as unknown as string, lines: soums(100_000_000n) }))).toBe("bad_document");
      // A day without a rate on it or before it is a day without a rate, whatever the date of the document.
      expect(await refusal(post(main, { docDate: TODAY, valueDate: "2026-11-19", lines: soums(100_000_000n) }))).toBe("no_rate");
      expect(await count("SELECT 1 FROM documents")).toBe(documents);
    });

    it("is part of what the same id again is compared by", async () => {
      const id = uuid();
      const first = await post(main, { id, docDate: TODAY, valueDate: "2026-11-20", lines: soums(100_000_000n) });

      expect((await post(main, { id, docDate: TODAY, valueDate: "2026-11-20", lines: soums(100_000_000n) })).document).toEqual(first.document);
      expect(await refusal(post(main, { id, docDate: TODAY, valueDate: "2026-11-25", lines: soums(100_000_000n) }))).toBe("id_conflict");
      // Not said is the date of the document: another day than the one that was written.
      expect(await refusal(post(main, { id, docDate: TODAY, lines: soums(100_000_000n) }))).toBe("id_conflict");
      const plain = uuid();
      await post(main, { id: plain, docDate: TODAY, lines: soums(100_000_000n) });
      expect((await post(main, { id: plain, docDate: TODAY, valueDate: TODAY, lines: soums(100_000_000n) })).created).toBe(false);
    });

    it("goes to the reversal with the rates", async () => {
      const { document } = await post(main, { docDate: TODAY, valueDate: "2026-11-20", lines: soums(100_000_000n) });

      const { reversal } = await reverse(main, document.id, new Date("2026-12-15T07:00:00Z"));

      expect(reversal).toMatchObject({ docDate: TODAY, valueDate: "2026-11-20" });
      expect(short(reversal)[0]).toBe("cash UZS -100000000 @12650.50000000 = -7905");
    });
  });

  describe("reverseDocument", () => {
    /** An expense of a truck in soums, valued at 12 650.5 on the 20th. */
    const expense = (company: Company, docDate = "2026-11-20") =>
      post(company, { kind: "cash_expense", docDate, truckId: company.truckId, lines: [
        { account: "expense", currency: "UZS", amountMinor: 100_000_000n, categoryId: company.categoryId, truckId: company.truckId },
        { account: "cash", currency: "UZS", amountMinor: -100_000_000n },
      ] });

    it("writes the lines of the original with the signs turned, the same rates and dimensions, and hides the original", async () => {
      const { document } = await expense(main);
      const at = new Date("2026-11-26T09:45:00.500Z");

      const { original, reversal } = await reverse(main, document.id, at);

      expect(reversal).toMatchObject({ kind: "reversal", reversesDocumentId: document.id, truckId: String(main.truckId), createdBy: String(main.adminId), hiddenAt: null });
      expect(reversal.createdAt.toISOString()).toBe(at.toISOString());
      // The rate of the original, not of the day of the reversal (12 700 by now).
      expect(short(reversal)).toEqual(["expense UZS -100000000 @12650.50000000 = -7905", "cash UZS 100000000 @12650.50000000 = 7905"]);
      expect(reversal.lines[0]).toMatchObject({ categoryId: String(main.categoryId), truckId: String(main.truckId) });
      expect(original.id).toBe(document.id);
      expect(original.hiddenAt?.toISOString()).toBe(at.toISOString());
      expect(original.hiddenBy).toBe(String(main.adminId));
      expect(original.replacedByDocumentId).toBeNull();
      expect(original.lines).toEqual(document.lines);
    });

    it("the original and its reversal sum to zero in every account and every dimension", async () => {
      const company = await newCompany("Zero");
      const documents = [
        (await expense(company)).document,
        (await post(company, { kind: "exchange", docDate: "2026-11-10", lines: [
          { account: "driver_wallet", currency: "RUB", amountMinor: 900_000n, driverId: company.driverId },
          { account: "driver_wallet", currency: "USD", amountMinor: -10_000n, driverId: company.driverId },
          { account: "fx_difference", currency: "USD", balancing: true },
        ] })).document,
        (await post(company, { kind: "client_payment", lines: [
          { account: "cash", currency: "USD", amountMinor: 315_000n },
          { account: "client_receivable", currency: "UZS", amountMinor: -4_000_000_000n, unitsPerUsd: "12500", usdMinor: -320_000n, clientId: company.clientId },
          { account: "fx_difference", currency: "USD", balancing: true },
        ] })).document,
      ];
      const sums = () =>
        pool.query(
          `SELECT account, currency_code, driver_id, client_id, trip_id, truck_id, load_id, category_id, sum(amount_minor)::text AS amount, sum(usd_minor)::text AS usd
             FROM entry_lines WHERE company_id = $1
            GROUP BY account, currency_code, driver_id, client_id, trip_id, truck_id, load_id, category_id
           HAVING sum(amount_minor) <> 0 OR sum(usd_minor) <> 0`,
          [company.id],
        );
      expect((await sums()).rowCount).toBeGreaterThan(0);

      for (const document of documents) await reverse(company, document.id);

      expect((await sums()).rows).toEqual([]);
      // And so do the sums the screens are made of.
      expect(await cashBalances(pool, company.id)).toEqual([
        { currency: "USD", amountMinor: 0n, usdMinor: 0n },
        { currency: "UZS", amountMinor: 0n, usdMinor: 0n },
      ]);
      expect(await accountTotals(pool, company.id, { account: "driver_wallet", driverId: company.driverId })).toEqual([
        { currency: "RUB", amountMinor: 0n, usdMinor: 0n },
        { currency: "USD", amountMinor: 0n, usdMinor: 0n },
      ]);
    });

    it("carries the date of the original while that date is in an open period, whatever today is", async () => {
      const { document } = await expense(main, "2026-11-20");

      const { reversal } = await reverse(main, document.id, new Date("2026-12-15T07:00:00Z"));

      expect(reversal.docDate).toBe("2026-11-20");
    });

    it("of a document of a closed period is dated on the current business day, with the rates of the original", async () => {
      const company = await newCompany("Closing");
      const { document } = await expense(company, "2026-11-20");
      await pool.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);

      const { reversal, original } = await reverse(company, document.id);

      expect(reversal.docDate).toBe(TODAY);
      expect(short(reversal)).toEqual(["expense UZS -100000000 @12650.50000000 = -7905", "cash UZS 100000000 @12650.50000000 = 7905"]);
      expect(original.docDate).toBe("2026-11-20");
      // The closed period reads as it did: the expense is still in it, its reversal is not.
      expect(await accountTotals(pool, company.id, { account: "expense", through: "2026-11-22" })).toEqual([{ currency: "UZS", amountMinor: 100_000_000n, usdMinor: 7905n }]);
      expect(await accountTotals(pool, company.id, { account: "expense", from: "2026-11-23" })).toEqual([{ currency: "UZS", amountMinor: -100_000_000n, usdMinor: -7905n }]);
      expect(await accountTotals(pool, company.id, { account: "expense" })).toEqual([{ currency: "UZS", amountMinor: 0n, usdMinor: 0n }]);
    });

    it("is refused while today itself is in the closed period", async () => {
      const company = await newCompany("Closed today");
      const { document } = await expense(company, "2026-11-20");
      await pool.query("UPDATE company_settings SET closed_through = $2 WHERE company_id = $1", [company.id, TODAY]);

      expect(await refusal(reverse(company, document.id))).toBe("period_closed");
      expect((await getDocument(pool, company.id, document.id))!.hiddenAt).toBeNull();
    });

    it("refuses a second reversal: already_hidden", async () => {
      const { document } = await expense(main);
      await reverse(main, document.id);

      expect(await refusal(reverse(main, document.id))).toBe("already_hidden");
      expect(await count("SELECT 1 FROM documents WHERE reverses_document_id = $1", [document.id])).toBe(1);
      expect(journalStatus("already_hidden")).toBe(409);
    });

    it("two reversals of one document at the same moment: one is written, the other is already_hidden", async () => {
      for (let round = 0; round < 5; round++) {
        const { document } = await expense(main);

        const answers = await Promise.allSettled([reverse(main, document.id), reverse(main, document.id)]);

        expect(answers.filter((answer) => answer.status === "fulfilled")).toHaveLength(1);
        const failed = answers.find((answer) => answer.status === "rejected") as PromiseRejectedResult;
        expect((failed.reason as JournalError).code).toBe("already_hidden");
        expect(await count("SELECT 1 FROM documents WHERE reverses_document_id = $1", [document.id])).toBe(1);
      }
    });

    it("refuses to reverse a reversal or a revaluation: not_reversible", async () => {
      const { document } = await expense(main);
      const { reversal } = await reverse(main, document.id);
      const revaluation = await post(main, { kind: "revaluation", lines: [
        { account: "cash", currency: "UZS", amountMinor: 0n, usdMinor: -500n },
        { account: "fx_difference", currency: "USD", balancing: true },
      ] });

      expect(await refusal(reverse(main, reversal.id))).toBe("not_reversible");
      expect(await refusal(reverse(main, revaluation.document.id))).toBe("not_reversible");
      expect((await getDocument(pool, main.id, reversal.id))!.hiddenAt).toBeNull();
      expect((await getDocument(pool, main.id, revaluation.document.id))!.hiddenAt).toBeNull();
      expect(journalStatus("not_reversible")).toBe(409);
    });

    it("does not find a document of another company, or one that is not there: not_found", async () => {
      const { document } = await expense(other);

      expect(await refusal(reverse(main, document.id))).toBe("not_found");
      expect(await refusal(reverse(main, uuid()))).toBe("not_found");
      expect(await refusal(reverse(main, "not-a-uuid"))).toBe("not_found");
      expect((await getDocument(pool, other.id, document.id))!.hiddenAt).toBeNull();
      expect(journalStatus("not_found")).toBe(404);
    });

    it("writes the mirror rows of the event 'hidden' once, for the original; the reversal itself is no event", async () => {
      const { document } = await expense(main);
      const quiet = await post(main, { mirror: false, lines: contribution("USD", 100n) });

      const { reversal } = await reverse(main, document.id);
      const quietly = await reverse(main, quiet.document.id);

      expect(await outbox(document.id)).toEqual([
        { channel: "telegram", event: "created", status: "pending" },
        { channel: "sheets", event: "created", status: "pending" },
        { channel: "telegram", event: "hidden", status: "pending" },
        { channel: "sheets", event: "hidden", status: "pending" },
      ]);
      expect(await outbox(reversal.id)).toEqual([]);
      // What the mirrors never heard of, they are not told is gone.
      expect(await outbox(quiet.document.id)).toEqual([]);
      expect(await outbox(quietly.reversal.id)).toEqual([]);
    });
  });

  describe("replaceDocument", () => {
    const lines = (company: Company, amountMinor: bigint, currency = "UZS"): LineInput[] => [
      { account: "expense", currency, amountMinor, categoryId: company.categoryId, truckId: company.truckId },
      { account: "cash", currency, amountMinor: -amountMinor },
    ];
    const expense = (company: Company, docDate = "2026-11-20", amountMinor = 100_000_000n) => post(company, { kind: "cash_expense", docDate, truckId: company.truckId, lines: lines(company, amountMinor) });

    it("reverses the old document, writes the new one and marks the old as replaced by it, in one transaction", async () => {
      const company = await newCompany("Corrected");
      const old = (await expense(company)).document;
      const id = uuid();
      const at = new Date("2026-11-26T10:00:00Z");

      const result = await replace(company, old.id, { id, docDate: "2026-11-25", truckId: company.truckId, lines: lines(company, 120_000_000n) }, at);

      expect(result.created).toBe(true);
      expect(result.original).toMatchObject({ id: old.id, replacedByDocumentId: id, hiddenBy: String(company.adminId) });
      expect(result.original.hiddenAt?.toISOString()).toBe(at.toISOString());
      expect(result.reversal).toMatchObject({ kind: "reversal", reversesDocumentId: old.id, docDate: "2026-11-20" });
      // The kind of the old document; the date and the rate of the new one.
      expect(result.document).toMatchObject({ id, kind: "cash_expense", docDate: "2026-11-25", hiddenAt: null, replacedByDocumentId: null });
      expect(short(result.document)).toEqual(["expense UZS 120000000 @12700.00000000 = 9449", "cash UZS -120000000 @12700.00000000 = -9449"]);
      // What is left in the journal is the new document alone.
      expect(await accountTotals(pool, company.id, { account: "expense", truckId: company.truckId })).toEqual([{ currency: "UZS", amountMinor: 120_000_000n, usdMinor: 9449n }]);
      expect(await cashBalances(pool, company.id)).toEqual([{ currency: "UZS", amountMinor: -120_000_000n, usdMinor: -9449n }]);
      expect((await outbox(old.id)).map((row) => row.event)).toEqual(["created", "created", "hidden", "hidden"]);
      expect((await outbox(id)).map((row) => row.event)).toEqual(["created", "created"]);
    });

    it("builds a chain of versions that is read from any of its members, oldest first", async () => {
      const first = (await expense(main)).document;
      const second = (await replace(main, first.id, { id: uuid(), docDate: "2026-11-20", truckId: main.truckId, lines: lines(main, 110_000_000n) })).document;
      const third = (await replace(main, second.id, { id: uuid(), docDate: "2026-11-20", truckId: main.truckId, lines: lines(main, 120_000_000n) })).document;
      const chain = [first.id, second.id, third.id];

      for (const id of chain) expect(await documentVersions(pool, main.id, id)).toEqual(chain);
      // A document that was never corrected is a chain of one; another company sees none of it.
      const alone = (await expense(main)).document;
      expect(await documentVersions(pool, main.id, alone.id)).toEqual([alone.id]);
      expect(await documentVersions(pool, other.id, first.id)).toEqual([]);
      expect(await documentVersions(pool, main.id, uuid())).toEqual([]);
      expect(await documentVersions(pool, main.id, "not-a-uuid")).toEqual([]);
    });

    it("a correction of a document of a closed period lands on the current business day, the reversal and the new document both", async () => {
      const company = await newCompany("Closed");
      const old = (await expense(company, "2026-11-20")).document;
      await pool.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);

      // The form still shows the old date: it is in the closed period, and is not what the new document carries.
      const result = await replace(company, old.id, { id: uuid(), docDate: "2026-11-20", truckId: company.truckId, lines: lines(company, 120_000_000n) });

      expect(result.reversal.docDate).toBe(TODAY);
      expect(result.document.docDate).toBe(TODAY);
      // Both at the rate of the day of the original (12 650.5), not of today (12 700): 1 200 000.00 soums are 94.86.
      expect(short(result.reversal)[0]).toBe("expense UZS -100000000 @12650.50000000 = -7905");
      expect(short(result.document)[0]).toBe("expense UZS 120000000 @12650.50000000 = 9486");
      expect(await accountTotals(pool, company.id, { account: "expense", through: "2026-11-22" })).toEqual([{ currency: "UZS", amountMinor: 100_000_000n, usdMinor: 7905n }]);
    });

    describe("a correction of a document of a closed period is valued at the rates of the day it corrects", () => {
      /** 500 000.00 soums of tyres on the 22nd of October at 12 000 (41.67 dollars); October is closed; today the rate is 12 700. */
      const october = async (name: string) => {
        const company = await newCompany(name);
        await rate(company.id, "UZS", "2026-10-22", "12000");
        await rate(company.id, "RUB", "2026-10-01", "90");
        const old = (await expense(company, "2026-10-22", 50_000_000n)).document;
        await pool.query("UPDATE company_settings SET closed_through = '2026-10-31' WHERE company_id = $1", [company.id]);
        const insurance = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Страховка'", [company.id]);
        return { company, old, insurance };
      };
      const november = (company: Company, extra: object = {}) => accountTotals(pool, company.id, { account: "expense", from: "2026-11-01", ...extra });

      it("a correction of the category alone moves no dollars into the current period", async () => {
        const { company, old, insurance } = await october("Category only");

        const result = await replace(company, old.id, { id: uuid(), docDate: "2026-10-22", truckId: company.truckId, lines: [
          { account: "expense", currency: "UZS", amountMinor: 50_000_000n, categoryId: insurance, truckId: company.truckId },
          { account: "cash", currency: "UZS", amountMinor: -50_000_000n },
        ] });

        expect(result.reversal.docDate).toBe(TODAY);
        expect(result.document.docDate).toBe(TODAY);
        expect(short(result.reversal)).toEqual(["expense UZS -50000000 @12000.00000000 = -4167", "cash UZS 50000000 @12000.00000000 = 4167"]);
        // At today's 12 700 this would be 3937, and November would show 2.30 dollars less of expenses out of nothing.
        expect(short(result.document)).toEqual(["expense UZS 50000000 @12000.00000000 = 4167", "cash UZS -50000000 @12000.00000000 = -4167"]);
        expect(await november(company)).toEqual([{ currency: "UZS", amountMinor: 0n, usdMinor: 0n }]);
        expect(await november(company, { categoryId: company.categoryId })).toEqual([{ currency: "UZS", amountMinor: -50_000_000n, usdMinor: -4167n }]);
        expect(await november(company, { categoryId: insurance })).toEqual([{ currency: "UZS", amountMinor: 50_000_000n, usdMinor: 4167n }]);
        expect(await accountTotals(pool, company.id, { account: "cash", from: "2026-11-01" })).toEqual([{ currency: "UZS", amountMinor: 0n, usdMinor: 0n }]);
        // October reads as it did.
        expect(await accountTotals(pool, company.id, { account: "expense", through: "2026-10-31" })).toEqual([{ currency: "UZS", amountMinor: 50_000_000n, usdMinor: 4167n }]);
      });

      it("a correction of the amount shows the difference at that rate", async () => {
        const { company, old } = await october("Amount");

        const result = await replace(company, old.id, { id: uuid(), docDate: TODAY, truckId: company.truckId, lines: lines(company, 70_000_000n) });

        // 700 000.00 soums at 12 000 are 58.33 (at today's 12 700 they would be 55.12, and the difference 13.45).
        expect(short(result.document)).toEqual(["expense UZS 70000000 @12000.00000000 = 5833", "cash UZS -70000000 @12000.00000000 = -5833"]);
        // The 200 000.00 soums more, at 12 000: 58.33 - 41.67.
        expect(await november(company)).toEqual([{ currency: "UZS", amountMinor: 20_000_000n, usdMinor: 1666n }]);
      });

      it("also a currency the old document did not have; without a rate on that day or before it, no_rate", async () => {
        const { company, old } = await october("Currency");

        // The som has its first rate on the 1st of November: none on the 22nd of October or before it.
        expect(await refusal(replace(company, old.id, { id: uuid(), docDate: TODAY, truckId: company.truckId, lines: lines(company, 100_000n, "KGS") }))).toBe("no_rate");
        expect((await getDocument(pool, company.id, old.id))!.hiddenAt).toBeNull();

        // The rouble was 90 on the 1st of October; it is 95.37 today.
        const result = await replace(company, old.id, { id: uuid(), docDate: TODAY, truckId: company.truckId, lines: lines(company, 900_000n, "RUB") });
        expect(short(result.document)).toEqual(["expense RUB 900000 @90.00000000 = 10000", "cash RUB -900000 @90.00000000 = -10000"]);
      });

      it("a line that is given its rate keeps it", async () => {
        const { company, old } = await october("Given");

        const result = await replace(company, old.id, { id: uuid(), docDate: TODAY, truckId: company.truckId, lines: [
          { account: "expense", currency: "UZS", amountMinor: 50_000_000n, unitsPerUsd: "12500", categoryId: company.categoryId, truckId: company.truckId },
          { account: "cash", currency: "UZS", amountMinor: -50_000_000n, unitsPerUsd: "12500" },
        ] });

        expect(short(result.document)).toEqual(["expense UZS 50000000 @12500.00000000 = 4000", "cash UZS -50000000 @12500.00000000 = -4000"]);
      });

      it("a document of an open period is corrected at the rate of the day the new one carries, as before", async () => {
        const { company } = await october("Open");
        const open = (await expense(company, "2026-11-20", 50_000_000n)).document;

        const result = await replace(company, open.id, { id: uuid(), docDate: TODAY, truckId: company.truckId, lines: lines(company, 50_000_000n) });

        expect(result.reversal.docDate).toBe("2026-11-20");
        expect(short(result.reversal)[0]).toBe("expense UZS -50000000 @12650.50000000 = -3952");
        expect(short(result.document)[0]).toBe("expense UZS 50000000 @12700.00000000 = 3937");
      });

      it("and so is every later correction of it, however long the chain: the value date goes along", async () => {
        const { company, old, insurance } = await october("Chain");
        await rate(company.id, "UZS", "2026-12-10", "13100");
        const tyres = (categoryId: number, amountMinor = 50_000_000n): LineInput[] => [
          { account: "expense", currency: "UZS", amountMinor, categoryId, truckId: company.truckId },
          { account: "cash", currency: "UZS", amountMinor: -amountMinor },
        ];
        const since = (day: string) => accountTotals(pool, company.id, { account: ["expense", "cash"], from: day });
        const nothing = [{ currency: "UZS", amountMinor: 0n, usdMinor: 0n }];

        // The category alone, on the 26th of November (the rate is 12 700).
        const first = await replace(company, old.id, { id: uuid(), docDate: "2026-10-22", truckId: company.truckId, lines: tyres(insurance) });
        expect(first.document).toMatchObject({ docDate: TODAY, valueDate: "2026-10-22" });
        expect(first.reversal).toMatchObject({ docDate: TODAY, valueDate: "2026-10-22" });
        expect(await accountTotals(pool, company.id, { account: "expense", from: "2026-11-01" })).toEqual(nothing);

        // The category alone again, weeks later (the rate is 13 100): the form shows the date the document carries.
        const december = new Date("2026-12-15T07:00:00Z");
        const second = await replace(company, first.document.id, { id: uuid(), docDate: TODAY, truckId: company.truckId, lines: tyres(company.categoryId) }, december);
        // November is open, so the two documents stay on the 26th; they are valued as the expense was on the 22nd of October.
        expect(second.reversal).toMatchObject({ docDate: TODAY, valueDate: "2026-10-22" });
        expect(second.document).toMatchObject({ docDate: TODAY, valueDate: "2026-10-22" });
        expect(short(second.reversal)).toEqual(["expense UZS -50000000 @12000.00000000 = -4167", "cash UZS 50000000 @12000.00000000 = 4167"]);
        expect(short(second.document)).toEqual(["expense UZS 50000000 @12000.00000000 = 4167", "cash UZS -50000000 @12000.00000000 = -4167"]);
        expect(await accountTotals(pool, company.id, { account: "expense", from: "2026-11-01" })).toEqual(nothing);
        expect(await accountTotals(pool, company.id, { account: "cash", from: "2026-11-01" })).toEqual(nothing);
        expect(await accountTotals(pool, company.id, { account: "expense" })).toEqual([{ currency: "UZS", amountMinor: 50_000_000n, usdMinor: 4167n }]);

        // November is closed too; then the amount is corrected: 700 000.00 soums, still at the 12 000 of October.
        await pool.query("UPDATE company_settings SET closed_through = '2026-11-30' WHERE company_id = $1", [company.id]);
        const third = await replace(company, second.document.id, { id: uuid(), docDate: TODAY, truckId: company.truckId, lines: tyres(company.categoryId, 70_000_000n) }, new Date("2026-12-16T07:00:00Z"));
        expect(third.document).toMatchObject({ docDate: "2026-12-16", valueDate: "2026-10-22" });
        expect(short(third.document)).toEqual(["expense UZS 70000000 @12000.00000000 = 5833", "cash UZS -70000000 @12000.00000000 = -5833"]);
        // December shows the 200 000.00 soums more at that rate, and nothing else.
        expect(await since("2026-12-01")).toEqual([{ currency: "UZS", amountMinor: 0n, usdMinor: 0n }]);
        expect(await accountTotals(pool, company.id, { account: "expense", from: "2026-12-01" })).toEqual([{ currency: "UZS", amountMinor: 20_000_000n, usdMinor: 1666n }]);
        expect(await accountTotals(pool, company.id, { account: "expense" })).toEqual([{ currency: "UZS", amountMinor: 70_000_000n, usdMinor: 5833n }]);
      });

      it("a correction that moves the operation to another day of an open period is valued at that day", async () => {
        const { company, old } = await october("Moved");
        const open = (await expense(company, "2026-11-20", 50_000_000n)).document;

        // From the 20th (12 650.5) to the 25th (12 700).
        const moved = await replace(company, open.id, { id: uuid(), docDate: "2026-11-25", truckId: company.truckId, lines: lines(company, 50_000_000n) });
        expect(moved.reversal).toMatchObject({ docDate: "2026-11-20", valueDate: "2026-11-20" });
        expect(moved.document).toMatchObject({ docDate: "2026-11-25", valueDate: "2026-11-25" });
        expect(short(moved.document)[0]).toBe("expense UZS 50000000 @12700.00000000 = 3937");
        // Corrected again without moving it: the day of the rates stays the 25th.
        const kept = await replace(company, moved.document.id, { id: uuid(), docDate: "2026-11-25", truckId: company.truckId, lines: lines(company, 60_000_000n) }, new Date("2026-12-15T07:00:00Z"));
        expect(kept.document).toMatchObject({ docDate: "2026-11-25", valueDate: "2026-11-25" });

        // The correction of the October expense stands on the 26th at the value date of October; moved to the 25th by
        // a later correction, it is an operation of the 25th and is valued so.
        const first = await replace(company, old.id, { id: uuid(), docDate: "2026-10-22", truckId: company.truckId, lines: lines(company, 50_000_000n) });
        expect(first.document).toMatchObject({ docDate: TODAY, valueDate: "2026-10-22" });
        const again = await replace(company, first.document.id, { id: uuid(), docDate: "2026-11-25", truckId: company.truckId, lines: lines(company, 50_000_000n) });
        expect(again.reversal).toMatchObject({ docDate: TODAY, valueDate: "2026-10-22" });
        expect(again.document).toMatchObject({ docDate: "2026-11-25", valueDate: "2026-11-25" });
        expect(short(again.document)[0]).toBe("expense UZS 50000000 @12700.00000000 = 3937");
      });

      it("asked again, a correction is the same request with the value date it wrote, and another with another", async () => {
        const { company, old, insurance } = await october("Repeat");
        const document = { id: uuid(), docDate: "2026-10-22", truckId: company.truckId, lines: [
          { account: "expense" as const, currency: "UZS", amountMinor: 50_000_000n, categoryId: insurance, truckId: company.truckId },
          { account: "cash" as const, currency: "UZS", amountMinor: -50_000_000n },
        ] };
        const first = await replace(company, old.id, document);

        const second = await replace(company, old.id, document, new Date("2026-12-15T07:00:00Z"));

        expect(second.created).toBe(false);
        expect(second.document).toEqual(first.document);
        // The value date is not the caller's to say in a correction: one that is slipped in is not looked at.
        const slipped = await replace(company, old.id, { ...document, valueDate: "2026-11-26" } as typeof document);
        expect(slipped.document.valueDate).toBe("2026-10-22");
      });
    });

    it("a document of an open period is not moved into a closed one, or into the future", async () => {
      const company = await newCompany("Half closed");
      const old = (await expense(company, "2026-11-24")).document;
      await pool.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);
      const moved = (docDate: string) => replace(company, old.id, { id: uuid(), docDate, truckId: company.truckId, lines: lines(company, 120_000_000n) });

      expect(await refusal(moved("2026-11-22"))).toBe("period_closed");
      expect(await refusal(moved(TOMORROW))).toBe("future_date");
      // Nothing of the refused corrections was kept: the old document is as it was.
      expect(await getDocument(pool, company.id, old.id)).toEqual(old);
      expect((await moved("2026-11-23")).document.docDate).toBe("2026-11-23");
    });

    it("keeps nothing when the new document is refused: the old one is not hidden", async () => {
      const old = (await expense(main)).document;
      const documents = await count("SELECT 1 FROM documents");

      // The tenge has no rate; the cents do not balance; the category is another company's.
      expect(await refusal(replace(main, old.id, { id: uuid(), docDate: TODAY, truckId: main.truckId, lines: lines(main, 100_000n, "KZT") }))).toBe("no_rate");
      expect(await refusal(replace(main, old.id, { id: uuid(), docDate: TODAY, lines: [{ account: "cash", currency: "USD", amountMinor: 5n }, { account: "owner_equity", currency: "USD", amountMinor: -4n }] }))).toBe("unbalanced");
      expect(await refusal(replace(main, old.id, { id: uuid(), docDate: TODAY, truckId: main.truckId, lines: lines(other, 100_000_000n) }))).toBe("bad_dimensions");

      expect(await getDocument(pool, main.id, old.id)).toEqual(old);
      expect(await count("SELECT 1 FROM documents")).toBe(documents);
    });

    it("asked again with the same new id and content answers what the first time wrote", async () => {
      const old = (await expense(main)).document;
      const document = { id: uuid(), docDate: "2026-11-25", truckId: main.truckId, lines: lines(main, 120_000_000n) };
      const first = await replace(main, old.id, document);
      const documents = await count("SELECT 1 FROM documents");

      const second = await replace(main, old.id, document);

      expect(second.created).toBe(false);
      expect(second.document).toEqual(first.document);
      expect(second.reversal).toEqual(first.reversal);
      expect(second.original).toEqual(first.original);
      expect(await count("SELECT 1 FROM documents")).toBe(documents);
      // The same id with another content is no repeat.
      expect(await refusal(replace(main, old.id, { ...document, lines: lines(main, 130_000_000n) }))).toBe("id_conflict");
      // And another correction of the old document comes too late: it is the new one that is corrected now.
      expect(await refusal(replace(main, old.id, { ...document, id: uuid() }))).toBe("already_hidden");
    });

    it("asked again for a document of a closed period, it is the same request whatever date it wrote", async () => {
      const company = await newCompany("Closed again");
      const old = (await expense(company, "2026-11-20")).document;
      await pool.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);
      const document = { id: uuid(), docDate: "2026-11-20", truckId: company.truckId, lines: lines(company, 120_000_000n) };
      const first = await replace(company, old.id, document);

      const second = await replace(company, old.id, document);

      expect(first.document.docDate).toBe(TODAY);
      expect(second.created).toBe(false);
      expect(second.document).toEqual(first.document);
    });

    it("refuses a new id that is taken, a document that is cancelled, and what cannot be reversed", async () => {
      const old = (await expense(main)).document;
      const taken = (await expense(main)).document;
      const cancelled = (await expense(main)).document;
      const { reversal } = await reverse(main, cancelled.id);
      const fresh = () => ({ id: uuid(), docDate: TODAY, truckId: main.truckId, lines: lines(main, 120_000_000n) });

      expect(await refusal(replace(main, old.id, { ...fresh(), id: taken.id }))).toBe("id_conflict");
      // Even when what is there by that id says the very same.
      expect(await refusal(replace(main, old.id, { id: taken.id, docDate: taken.docDate, truckId: main.truckId, lines: lines(main, 100_000_000n) }))).toBe("id_conflict");
      expect(await refusal(replace(main, old.id, { ...fresh(), id: old.id }))).toBe("id_conflict");
      expect(await refusal(replace(main, cancelled.id, fresh()))).toBe("already_hidden");
      expect(await refusal(replace(main, reversal.id, fresh()))).toBe("not_reversible");
      expect(await refusal(replace(other, old.id, fresh()))).toBe("not_found");
      expect(await getDocument(pool, main.id, old.id)).toEqual(old);
      expect(await getDocument(pool, main.id, taken.id)).toEqual(taken);
    });
  });

  describe("the balances", () => {
    let company: Company;

    beforeAll(async () => {
      company = await newCompany("Balances");
      const fuel = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Дизель'", [company.id]);
      // 500.00 dollars and 2 000 000.00 soums in (157.48 at 12 700), 300 000.00 soums of tyres on the truck on the
      // 20th (23.71 at 12 650.5), 50.00 dollars of fuel on the company on the 25th, a wallet of 9 000 roubles.
      await post(company, { kind: "opening_balance", docDate: "2026-11-20", lines: contribution("USD", 50_000n) });
      await post(company, { docDate: "2026-11-25", lines: contribution("UZS", 200_000_000n) });
      await post(company, { kind: "cash_expense", docDate: "2026-11-20", truckId: company.truckId, lines: [
        { account: "expense", currency: "UZS", amountMinor: 30_000_000n, categoryId: company.categoryId, truckId: company.truckId },
        { account: "cash", currency: "UZS", amountMinor: -30_000_000n },
      ] });
      await post(company, { kind: "cash_expense", docDate: "2026-11-25", lines: [
        { account: "expense", currency: "USD", amountMinor: 5_000n, categoryId: fuel },
        { account: "cash", currency: "USD", amountMinor: -5_000n },
      ] });
      await post(company, { kind: "advance_confirm", docDate: "2026-11-10", lines: [
        { account: "driver_wallet", currency: "RUB", amountMinor: 900_000n, driverId: company.driverId },
        { account: "advance_pending", currency: "RUB", amountMinor: -900_000n, driverId: company.driverId },
      ] });
    });

    it("the cash desk: the amounts and the cents of every currency that moved through it", async () => {
      // USD: 500.00 - 50.00. UZS: 2 000 000.00 - 300 000.00; in cents 15748 - 2371.
      expect(await cashBalances(pool, company.id)).toEqual([
        { currency: "USD", amountMinor: 45_000n, usdMinor: 45_000n },
        { currency: "UZS", amountMinor: 170_000_000n, usdMinor: 13_377n },
      ]);
      expect(await cashBalances(pool, other.id)).not.toContainEqual(expect.objectContaining({ amountMinor: 45_000n }));
    });

    it("an account by its dimensions: a row, no row, or any", async () => {
      const fuel = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Дизель'", [company.id]);

      expect(await accountTotals(pool, company.id, { account: "expense" })).toEqual([
        { currency: "USD", amountMinor: 5_000n, usdMinor: 5_000n },
        { currency: "UZS", amountMinor: 30_000_000n, usdMinor: 2_371n },
      ]);
      expect(await accountTotals(pool, company.id, { account: "expense", truckId: company.truckId })).toEqual([{ currency: "UZS", amountMinor: 30_000_000n, usdMinor: 2_371n }]);
      // The expenses of the company itself: those of no truck.
      expect(await accountTotals(pool, company.id, { account: "expense", truckId: null })).toEqual([{ currency: "USD", amountMinor: 5_000n, usdMinor: 5_000n }]);
      expect(await accountTotals(pool, company.id, { account: "expense", categoryId: fuel })).toEqual([{ currency: "USD", amountMinor: 5_000n, usdMinor: 5_000n }]);
      expect(await accountTotals(pool, company.id, { account: "expense", categoryId: fuel, truckId: company.truckId })).toEqual([]);
      expect(await accountTotals(pool, company.id, { account: "driver_wallet", driverId: company.driverId })).toEqual([{ currency: "RUB", amountMinor: 900_000n, usdMinor: 9_474n }]);
      expect(await accountTotals(pool, company.id, { account: "driver_wallet", driverId: other.driverId })).toEqual([]);
      expect(await accountTotals(pool, company.id, { account: "client_receivable", clientId: company.clientId })).toEqual([]);
    });

    it("by currency, by several accounts at once, and by the days of the documents", async () => {
      expect(await accountTotals(pool, company.id, { account: "cash", currency: "UZS" })).toEqual([{ currency: "UZS", amountMinor: 170_000_000n, usdMinor: 13_377n }]);
      // The capital mirrors what the owner put in.
      expect(await accountTotals(pool, company.id, { account: "owner_equity" })).toEqual([
        { currency: "USD", amountMinor: -50_000n, usdMinor: -50_000n },
        { currency: "UZS", amountMinor: -200_000_000n, usdMinor: -15_748n },
      ]);
      // The profit of the truck is minus the cents of its income, expense and exchange difference.
      expect(await accountTotals(pool, company.id, { account: ["income", "expense", "fx_difference"], truckId: company.truckId })).toEqual([{ currency: "UZS", amountMinor: 30_000_000n, usdMinor: 2_371n }]);
      expect(await accountTotals(pool, company.id, { account: "cash", through: "2026-11-20" })).toEqual([
        { currency: "USD", amountMinor: 50_000n, usdMinor: 50_000n },
        { currency: "UZS", amountMinor: -30_000_000n, usdMinor: -2_371n },
      ]);
      expect(await accountTotals(pool, company.id, { account: "cash", from: "2026-11-21", through: "2026-11-25" })).toEqual([
        { currency: "USD", amountMinor: -5_000n, usdMinor: -5_000n },
        { currency: "UZS", amountMinor: 200_000_000n, usdMinor: 15_748n },
      ]);
      expect(await accountTotals(pool, company.id, { account: "cash", from: "2026-11-26" })).toEqual([]);
    });

    it("the whole journal of a company sums to zero in US cents", async () => {
      const all = await accountTotals(pool, company.id, { account: ["cash", "advance_pending", "driver_wallet", "client_receivable", "driver_payable", "income", "expense", "fx_difference", "owner_equity"] });

      expect(all.reduce((sum, total) => sum + total.usdMinor, 0n)).toBe(0n);
    });
  });

  describe("the balances split by a dimension", () => {
    let company: Company;
    let second: { driverId: number; clientId: number };
    let third: { driverId: number };
    let fuel: number;

    beforeAll(async () => {
      company = await newCompany("Grouped");
      second = {
        driverId: await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, 'Second driver') RETURNING id", [company.id]),
        clientId: await idOf("INSERT INTO clients (company_id, name) VALUES ($1, 'Second client') RETURNING id", [company.id]),
      };
      third = { driverId: await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, 'Third driver') RETURNING id", [company.id]) };
      fuel = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Дизель'", [company.id]);
      const wallet = (driverId: number, currency: string, amountMinor: bigint, docDate: string) =>
        post(company, { kind: "advance_confirm", docDate, lines: [
          { account: "driver_wallet", currency, amountMinor, driverId },
          { account: "advance_pending", currency, amountMinor: -amountMinor, driverId },
        ] });
      const spent = (driverId: number, currency: string, amountMinor: bigint, docDate: string, categoryId: number, truckId: number | null) =>
        post(company, { kind: "driver_expense", docDate, truckId, lines: [
          { account: "expense", currency, amountMinor, categoryId, truckId, driverId },
          { account: "driver_wallet", currency, amountMinor: -amountMinor, driverId },
        ] });
      const debt = (clientId: number, currency: string, amountMinor: bigint, docDate: string) =>
        post(company, { kind: "opening_balance", docDate, lines: [
          { account: "client_receivable", currency, amountMinor, clientId },
          { account: "owner_equity", currency, amountMinor: -amountMinor },
        ] });
      // The first driver: 9 000.00 roubles on the 10th (94.74 at 95), 3 000.00 of them spent on tyres of the truck
      // today (31.46 at 95.37). The second: 1 000 000.00 soums on the 20th (79.05 at 12 650.5) and 100.00 dollars,
      // 40.00 of them spent on fuel of no truck. The third: 50.00 dollars in and out again.
      await wallet(company.driverId, "RUB", 900_000n, "2026-11-10");
      await spent(company.driverId, "RUB", 300_000n, TODAY, company.categoryId, company.truckId);
      await wallet(second.driverId, "UZS", 100_000_000n, "2026-11-20");
      await wallet(second.driverId, "USD", 10_000n, "2026-11-20");
      await spent(second.driverId, "USD", 4_000n, "2026-11-25", fuel, null);
      await wallet(third.driverId, "USD", 5_000n, "2026-11-20");
      await spent(third.driverId, "USD", 5_000n, "2026-11-25", fuel, null);
      // The clients: 2 000.00 dollars and 5 000 000.00 soums (395.24 at 12 650.5) owed by the first, 300.00 dollars by the second.
      await debt(company.clientId, "USD", 200_000n, "2026-11-20");
      await debt(company.clientId, "UZS", 500_000_000n, "2026-11-20");
      await debt(second.clientId, "USD", 30_000n, "2026-11-25");
      // Another company's wallet is another company's.
      await withTransaction(pool, other.adminId, (client) =>
        postDocument(client, { ...acting(other), id: uuid(), kind: "advance_confirm", docDate: TODAY, lines: [
          { account: "driver_wallet", currency: "USD", amountMinor: 77_700n, driverId: other.driverId },
          { account: "advance_pending", currency: "USD", amountMinor: -77_700n, driverId: other.driverId },
        ] }),
      );
    });

    it("every wallet in one query: a row per driver and currency, in the order of the ids and the codes", async () => {
      expect(await accountTotalsBy(pool, company.id, { account: "driver_wallet", groupBy: "driver" })).toEqual([
        { key: String(company.driverId), currency: "RUB", amountMinor: 600_000n, usdMinor: 6_328n },
        { key: String(second.driverId), currency: "USD", amountMinor: 6_000n, usdMinor: 6_000n },
        { key: String(second.driverId), currency: "UZS", amountMinor: 100_000_000n, usdMinor: 7_905n },
        // In and out again: the wallet has moved, and stands at nothing.
        { key: String(third.driverId), currency: "USD", amountMinor: 0n, usdMinor: 0n },
      ]);
    });

    it("says what accountTotals says of each row", async () => {
      const grouped = await accountTotalsBy(pool, company.id, { account: "driver_wallet", groupBy: "driver" });

      for (const driverId of [company.driverId, second.driverId, third.driverId]) {
        const one = await accountTotals(pool, company.id, { account: "driver_wallet", driverId });
        expect(grouped.filter((row) => row.key === String(driverId)).map(({ currency, amountMinor, usdMinor }) => ({ currency, amountMinor, usdMinor }))).toEqual(one);
      }
    });

    it("every debt of the clients; narrowed by the currency and by the days of the documents", async () => {
      expect(await accountTotalsBy(pool, company.id, { account: "client_receivable", groupBy: "client" })).toEqual([
        { key: String(company.clientId), currency: "USD", amountMinor: 200_000n, usdMinor: 200_000n },
        { key: String(company.clientId), currency: "UZS", amountMinor: 500_000_000n, usdMinor: 39_524n },
        { key: String(second.clientId), currency: "USD", amountMinor: 30_000n, usdMinor: 30_000n },
      ]);
      expect(await accountTotalsBy(pool, company.id, { account: "client_receivable", groupBy: "client", currency: "UZS" })).toEqual([
        { key: String(company.clientId), currency: "UZS", amountMinor: 500_000_000n, usdMinor: 39_524n },
      ]);
      // What a revaluation on the 24th works from: the balances by that day.
      expect(await accountTotalsBy(pool, company.id, { account: "client_receivable", groupBy: "client", through: "2026-11-24" })).toEqual([
        { key: String(company.clientId), currency: "USD", amountMinor: 200_000n, usdMinor: 200_000n },
        { key: String(company.clientId), currency: "UZS", amountMinor: 500_000_000n, usdMinor: 39_524n },
      ]);
      expect(await accountTotalsBy(pool, company.id, { account: "driver_wallet", groupBy: "driver", through: "2026-11-20" })).toEqual([
        { key: String(company.driverId), currency: "RUB", amountMinor: 900_000n, usdMinor: 9_474n },
        { key: String(second.driverId), currency: "USD", amountMinor: 10_000n, usdMinor: 10_000n },
        { key: String(second.driverId), currency: "UZS", amountMinor: 100_000_000n, usdMinor: 7_905n },
        { key: String(third.driverId), currency: "USD", amountMinor: 5_000n, usdMinor: 5_000n },
      ]);
      expect(await accountTotalsBy(pool, company.id, { account: "driver_wallet", groupBy: "driver", from: "2026-11-25", through: "2026-11-25" })).toEqual([
        { key: String(second.driverId), currency: "USD", amountMinor: -4_000n, usdMinor: -4_000n },
        { key: String(third.driverId), currency: "USD", amountMinor: -5_000n, usdMinor: -5_000n },
      ]);
    });

    it("the expenses by truck, by category and by who paid; the lines that name no row come last, under null", async () => {
      expect(await accountTotalsBy(pool, company.id, { account: "expense", groupBy: "truck" })).toEqual([
        { key: String(company.truckId), currency: "RUB", amountMinor: 300_000n, usdMinor: 3_146n },
        { key: null, currency: "USD", amountMinor: 9_000n, usdMinor: 9_000n },
      ]);
      expect(await accountTotalsBy(pool, company.id, { account: "expense", groupBy: "category" })).toEqual(
        [
          { key: String(company.categoryId), currency: "RUB", amountMinor: 300_000n, usdMinor: 3_146n },
          { key: String(fuel), currency: "USD", amountMinor: 9_000n, usdMinor: 9_000n },
        ].sort((a, b) => Number(a.key) - Number(b.key)),
      );
      // The other filters narrow the lines as they do in accountTotals: the fuel, by who paid for it.
      expect(await accountTotalsBy(pool, company.id, { account: "expense", groupBy: "driver", categoryId: fuel })).toEqual([
        { key: String(second.driverId), currency: "USD", amountMinor: 4_000n, usdMinor: 4_000n },
        { key: String(third.driverId), currency: "USD", amountMinor: 5_000n, usdMinor: 5_000n },
      ]);
      expect(await accountTotalsBy(pool, company.id, { account: "expense", groupBy: "driver", truckId: null, driverId: second.driverId })).toEqual([
        { key: String(second.driverId), currency: "USD", amountMinor: 4_000n, usdMinor: 4_000n },
      ]);
    });

    it("several accounts at once, nothing of another company, and no dimension that is not one", async () => {
      // What each driver holds, confirmed or not: the wallet and the advances on the way net to what was spent.
      expect(await accountTotalsBy(pool, company.id, { account: ["driver_wallet", "advance_pending"], groupBy: "driver", currency: "USD" })).toEqual([
        { key: String(second.driverId), currency: "USD", amountMinor: -4_000n, usdMinor: -4_000n },
        { key: String(third.driverId), currency: "USD", amountMinor: -5_000n, usdMinor: -5_000n },
      ]);
      expect((await accountTotalsBy(pool, company.id, { account: "driver_wallet", groupBy: "driver" })).some((row) => row.key === String(other.driverId))).toBe(false);
      expect(await accountTotalsBy(pool, company.id, { account: "income", groupBy: "trip" })).toEqual([]);
      expect(await refusal(accountTotalsBy(pool, company.id, { account: "cash", groupBy: "currency_code; DROP TABLE documents" as "driver" }))).toBe("bad_dimensions");
    });
  });
});
