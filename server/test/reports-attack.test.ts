import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPORT_ROWS_MAX, oneAtATime, type Queue, type SummaryReport, type TripsReport, type TrucksReport } from "../src/reports.js";
import { get, postJson, patchJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { monthEndKit, type Company, type Driver } from "./helpers/month-end.js";
import { reportsKit, type Link } from "./helpers/reports.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";
import { readXlsx, type ReadCell } from "./helpers/xlsx.js";

/**
 * What a review of the reports found, kept as tests.
 *
 * 1. THE SIGN OF AN EXCHANGE DIFFERENCE IN THE FILES. The journal carries a difference as a cost (a loss above zero),
 *    the screen shows it as people say it (a gain above zero, a loss below). The files had it as the journal has it
 *    in the columns of the trucks and of the trips and in the summary, and as the screen has it one row lower, in the
 *    company's own difference of the same sheet. A file says a loss below zero everywhere.
 * 2. THE FILE OF THE TRIPS IS BOUNDED. It lists every line of every trip of the period: on a long journal it held the
 *    server for the best part of a second and hundreds of megabytes, and nothing kept three of them from being made
 *    at once. A file is made one at a time, and the file of the trips is refused beyond a number of lines.
 * 3. A TICKET HAD FOUR SPELLINGS. The last character of its signature has two bits that mean nothing, and the server
 *    took any of the four characters that differ only there. Nothing could be forged with it, but the test that
 *    changes "the signature by a character" changed exactly that character and failed one run in sixteen.
 *
 * THE STORY, all in dollars but the exchanges; a rouble is 100 to the dollar throughout.
 * October: truck A makes trip 1 (a load of 1 000.00; its driver changes 100.00 dollars for 9 300.00 roubles, worth
 * 93.00: 7.00 are lost; a meal of 20.00). Truck B makes trip 2 (a load of 2 000.00; its driver changes 100.00 dollars
 * for 10 500.00 roubles, worth 105.00: 5.00 are gained). A driver who is on no trip changes 100.00 dollars for
 * 10 300.00 roubles: 3.00 gained by the company itself. November: a meal of 10.00 on trip 2.
 * So the lines under the trips are five in October and one in November.
 */

const RATES: ReadonlyArray<readonly [string, string, string]> = [
  ["RUB", "2026-10-01", "100"],
  ["UZS", "2026-10-01", "12000"],
];
const OCTOBER = { from: "2026-10-01", to: "2026-10-31" };
const NOVEMBER = { from: "2026-11-01", to: "2026-11-30" };
const BOTH = { from: "2026-10-01", to: "2026-11-30" };
/** As many lines as October has under its trips: its file is the longest that is still made. */
const ROWS_MAX = 5;

const values = (row: ReadCell[]): Array<string | null> => row.map((cell) => cell?.v ?? null);
/** A decimal of a file as cents. */
const cents = (value: string | null | undefined): bigint => {
  const [, sign, whole, part] = /^(-?)(\d+)\.(\d\d)$/.exec(value ?? "") ?? [];
  if (whole === undefined) throw new Error(`not an amount: ${String(value)}`);
  return BigInt(`${sign}${whole}${part}`);
};

describe("the reports under attack", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;
  let reports: ReturnType<typeof reportsKit>;
  let company: Company;
  let first: Driver;
  let second: Driver;
  let idle: Driver;
  let trip1: number;
  let trip2: number;
  let meals: number;
  /** A link to the file of both months, handed out while it still fitted. */
  let early: Link;
  /** The queue the server makes its files through, watched: how many it was given, and the most it ran at once. */
  const watched = { given: 0, running: 0, most: 0 };
  const inner = oneAtATime();
  const queue: Queue = (task) => {
    watched.given += 1;
    return inner(async () => {
      watched.running += 1;
      watched.most = Math.max(watched.most, watched.running);
      try {
        return await task();
      } finally {
        watched.running -= 1;
      }
    });
  };

  const insertId = async (sql: string, params: unknown[]): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
  const days = (period: { from: string; to: string }): string => `from=${period.from}&to=${period.to}`;
  const linkTo = (body: object) => reports.link(company.owner, body);

  beforeAll(async () => {
    app = await startTestApp({ reportExportRowsMax: ROWS_MAX, reportExportQueue: queue });
    kit = monthEndKit(app);
    reports = reportsKit(app);

    kit.at("2026-10-01");
    company = await kit.newCompany("Проверка", RATES);
    first = await kit.newDriver(company, "Первый");
    second = await kit.newDriver(company, "Второй");
    idle = await kit.newDriver(company, "Третий");
    const truckA = await insertId("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '10 A 100 AA', 'tent') RETURNING id", [company.id]);
    const truckB = await insertId("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '20 B 200 BB', 'tent') RETURNING id", [company.id]);
    const client = await kit.newClient(company, "Клиент");
    const from = await insertId("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [company.id]);
    const to = await insertId("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [company.id]);
    meals = await kit.categoryId(company, "Питание");
    await kit.openCash(company, "2026-10-01", "USD", "1000000");
    for (const driver of [first, second, idle]) await kit.openWallet(company, driver.id, { docDate: "2026-10-01", currency: "USD", amountMinor: "50000" });

    const startTrip = async (truckId: number, driver: Driver): Promise<number> => {
      const created = await kit.ok<{ trip: { id: number } }>(await postJson(app, "/api/trips", { truckId, driverId: driver.id }, company.owner), 201);
      await kit.ok(await patchJson(app, `/api/trips/${created.trip.id}`, { salaryMinor: "10000", odometerStartKm: 1000 }, company.owner));
      await kit.ok(await postJson(app, `/api/trips/${created.trip.id}/start`, {}, company.owner));
      return created.trip.id;
    };
    const load = async (tripId: number, amountMinor: string, day: string): Promise<void> => {
      await kit.ok(await postJson(app, `/api/trips/${tripId}/loads`, { id: uuid(), documentId: uuid(), clientId: client, fromCityId: from, toCityId: to, loadDate: day, currency: "USD", amountMinor }, company.owner), 201);
    };

    kit.at("2026-10-05");
    trip1 = await startTrip(truckA, first);
    await load(trip1, "100000", "2026-10-05");
    await kit.exchange(first, { docDate: "2026-10-05", fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "930000" });
    await kit.spend(first, meals, { docDate: "2026-10-05", currency: "USD", amountMinor: "2000" });

    kit.at("2026-10-06");
    trip2 = await startTrip(truckB, second);
    await load(trip2, "200000", "2026-10-06");
    await kit.exchange(second, { docDate: "2026-10-06", fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "1050000" });
    await kit.exchange(idle, { docDate: "2026-10-06", fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "1030000" });

    // The 3rd of November. A link to the file of both months is asked for while it has five lines; then a sixth is
    // written.
    kit.at("2026-11-03");
    early = await reports.ok<Link>(await linkTo({ report: "trips", ...BOTH }));
    await kit.spend(second, meals, { docDate: "2026-11-03", currency: "USD", amountMinor: "1000" });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  // ---------------------------------------------------------------------------------------------------------------
  // The sign of an exchange difference

  it("the journal and the API carry an exchange loss above zero, as a cost", async () => {
    const trucks = await reports.trucks(company.owner, OCTOBER);
    expect(trucks.trucks.map((row) => [row.truck.plate, row.fxUsdMinor])).toEqual([
      ["10 A 100 AA", "700"],
      ["20 B 200 BB", "-500"],
    ]);
    expect([trucks.totals.fxUsdMinor, trucks.company.fxUsdMinor]).toEqual(["200", "-300"]);
  });

  for (const lang of ["ru", "uz"] as const) {
    it(`the file of the trucks says a loss below zero and a gain above, in every row (${lang})`, async () => {
      const report: TrucksReport = await reports.trucks(company.owner, OCTOBER);
      const sheet = readXlsx(await reports.download(company.owner, "trucks", `${days(OCTOBER)}&lang=${lang}`)).sheets[0]!;
      const rows = sheet.rows.slice(2).map(values);
      // Truck, income, expenses of trips, salary, exchange difference, expenses outside trips, profit.
      expect(rows.slice(0, 3).map((row) => row.slice(1))).toEqual([
        ["1000.00", "20.00", "0.00", "-7.00", "0.00", "973.00"],
        ["2000.00", "0.00", "0.00", "5.00", "0.00", "2005.00"],
        ["3000.00", "20.00", "0.00", "-2.00", "0.00", "2978.00"],
      ]);
      // The company's own difference, a gain of 3.00, has the same sign as the column above it.
      expect(rows.slice(3).map((row) => row[6])).toEqual(["0.00", "3.00", "2981.00"]);
      // What a person with a calculator checks: every row adds up with the difference as it is written.
      for (const row of rows.slice(0, 3)) expect(cents(row[1]) - cents(row[2]) - cents(row[3]) + cents(row[4]) - cents(row[5]), row[0]!).toBe(cents(row[6]));
      expect(cents(rows[2]![6]) + cents(rows[3]![6]) + cents(rows[4]![6])).toBe(cents(rows[5]![6]));
      // And it is the figure of the API with its sign turned, nothing else.
      expect(rows.slice(0, 2).map((row) => cents(row[4]))).toEqual(report.trucks.map((row) => -BigInt(row.fxUsdMinor)));
    });

    it(`the file of the trips says a loss below zero and a gain above (${lang})`, async () => {
      const report: TripsReport = await reports.trips(company.owner, OCTOBER);
      const book = readXlsx(await reports.download(company.owner, "trips", `${days(OCTOBER)}&lang=${lang}`));
      const header = values(book.sheets[0]!.rows[1]!);
      const rows = book.sheets[0]!.rows.slice(2).map(values);
      expect(rows).toHaveLength(report.trips.length + 1);
      const width = header.length;
      // The last five columns: income, expenses, salary, exchange difference, profit.
      const figures = (row: Array<string | null>) => row.slice(width - 5).map(cents);
      const byTrip = new Map(report.trips.map((row, index) => [row.trip.id, figures(rows[index]!)]));
      expect(byTrip.get(trip1)).toEqual([100000n, 2000n, 0n, -700n, 97300n]);
      expect(byTrip.get(trip2)).toEqual([200000n, 0n, 0n, 500n, 200500n]);
      expect(figures(rows.at(-1)!)).toEqual([300000n, 2000n, 0n, -200n, 297800n]);
      for (const row of rows) {
        const [income, expenses, salary, fx, profit] = figures(row) as [bigint, bigint, bigint, bigint, bigint];
        expect(income - expenses - salary + fx, row[0]!).toBe(profit);
      }
      // Among the lines of a trip a difference is in the column of what was spent, like the meal next to it: the
      // loss takes 7.00 away, the gain gives 5.00 back, and the column sums to the expenses less the difference.
      const lines = book.sheets[1]!.rows.slice(2).map(values);
      const spent = lines.slice(0, -1).map((row) => row.at(-1)).filter((value) => value !== null);
      expect(spent.map(cents).sort((a, b) => Number(a - b))).toEqual([-500n, 700n, 2000n]);
      expect(cents(lines.at(-1)!.at(-1))).toBe(2200n);
    });

    it(`the file of the summary says a loss below zero and a gain above (${lang})`, async () => {
      const report: SummaryReport = await reports.summary(company.owner);
      expect([report.profit.previous.tripFxUsdMinor, report.profit.previous.companyFxUsdMinor]).toEqual(["200", "-300"]);
      const sheet = readXlsx(await reports.download(company.owner, "summary", `lang=${lang}`)).sheets[0]!;
      const rows = sheet.rows.slice(2).map(values);
      // The profit of November, then of October: income, expenses of trucks, of the company, two differences, profit.
      const blocks = [rows.slice(0, 6), rows.slice(6, 12)].map((block) => block.map((row) => cents(row[4])));
      expect(blocks[0]).toEqual([0n, 1000n, 0n, 0n, 0n, -1000n]);
      expect(blocks[1]).toEqual([300000n, 2000n, 0n, -200n, 300n, 298100n]);
      for (const [income, trucks, own, tripFx, companyFx, profit] of blocks as Array<[bigint, bigint, bigint, bigint, bigint, bigint]>) expect(income - trucks - own + tripFx + companyFx).toBe(profit);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The file of the trips is bounded

  it("a file of the trips with as many lines as a file may have is made whole", async () => {
    const link = await reports.ok<Link>(await linkTo({ report: "trips", ...OCTOBER }));
    const file = await reports.fetchFile(link.url);
    expect(file.status).toBe(200);
    const lines = readXlsx(file.body).sheets[1]!.rows.slice(2);
    // Five lines and the row of the totals.
    expect(lines).toHaveLength(ROWS_MAX + 1);
    expect(readXlsx(await reports.download(company.owner, "trips", days(NOVEMBER))).sheets[1]!.rows.slice(2)).toHaveLength(2);
  });

  it("a longer one is refused with a code, when the link is asked for and when the file is", async () => {
    const refused = await linkTo({ report: "trips", ...BOTH });
    expect([refused.status, await refused.json()]).toEqual([400, { error: "report_too_large" }]);
    const file = await get(app, `/api/reports/export/trips?${days(BOTH)}`, company.owner);
    expect([file.status, await file.json()]).toEqual([400, { error: "report_too_large" }]);
    expect(file.headers.get("content-disposition")).toBeNull();
    // A link handed out while the file fitted does not get round it.
    const late = await reports.fetchFile(early.url);
    expect([late.status, JSON.parse(late.body.toString("utf8"))]).toEqual([400, { error: "report_too_large" }]);
  });

  it("nothing else is refused: the screen of the same period, its drill-down, and the other files", async () => {
    const trips = await reports.trips(company.owner, BOTH);
    expect(trips.trips).toHaveLength(2);
    let lines = 0;
    for (const row of trips.trips) lines += (await reports.trip(company.owner, row.trip.id, BOTH)).rows.length;
    expect(lines).toBe(ROWS_MAX + 1);
    for (const report of ["trucks", "expenses"] as const) {
      expect((await reports.ok<Link>(await linkTo({ report, ...BOTH }))).url).toContain(`/api/reports/export/${report}?`);
      expect(readXlsx(await reports.download(company.owner, report, days(BOTH))).sheets).toHaveLength(1);
    }
    for (const report of ["summary", "debts"] as const) expect(readXlsx(await reports.download(company.owner, report)).sheets).toHaveLength(1);
  });

  it("another company's lines do not count against a company", async () => {
    const other = await kit.newCompany("Соседи", RATES);
    // The neighbours have no trips: their file of both months has no lines, whatever this company has.
    const file = readXlsx(await reports.download(other.owner, "trips", days(BOTH)));
    expect(file.sheets[1]!.rows.slice(2)).toHaveLength(1);
  });

  it("the bound of a real server is two hundred thousand lines", () => {
    expect(EXPORT_ROWS_MAX).toBe(200_000);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // A ticket is one text

  it("a ticket is good only as it was handed out: no other spelling of its signature is taken", async () => {
    // The signature is 32 bytes in 43 characters of base64url: the last character carries four bits of them and two
    // that mean nothing. A decoder that does not look at those two takes four spellings for one signature.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const link = await reports.ok<Link>(await linkTo({ report: "summary" }));
    expect((await reports.fetchFile(link.url)).status).toBe(200);
    const last = alphabet.indexOf(link.url.at(-1)!);
    expect(last % 4).toBe(0);
    for (const spare of [1, 2, 3]) {
      const other = `${link.url.slice(0, -1)}${alphabet[last + spare]!}`;
      const response = await get(app, other);
      expect([response.status, await response.json()], other).toEqual([401, { error: "unauthorized" }]);
    }
    // A character that does carry the signature, changed: nobody's, as before.
    const first = link.url.lastIndexOf(".") + 1;
    const changed = `${link.url.slice(0, first)}${link.url[first] === "A" ? "B" : "A"}${link.url.slice(first + 1)}`;
    expect((await get(app, changed)).status).toBe(401);
    expect((await reports.fetchFile(link.url)).status).toBe(200);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // One file at a time

  it("files asked for at once are all made, and each is the file it would be alone", async () => {
    const asked = [`trips?${days(OCTOBER)}`, `trucks?${days(OCTOBER)}`, "summary", `trips?${days(OCTOBER)}&lang=uz`, `expenses?${days(BOTH)}`, "debts", `trips?${days(BOTH)}`];
    const alone: Array<[number, Buffer]> = [];
    for (const path of asked) {
      const file = await reports.fetchFile(`/api/reports/export/${path}`, company.owner);
      alone.push([file.status, file.body]);
    }
    const before = watched.given;
    watched.most = 0;
    const together = await Promise.all(asked.map((path) => reports.fetchFile(`/api/reports/export/${path}`, company.owner)));
    expect(together.map((file) => file.status)).toEqual([200, 200, 200, 200, 200, 200, 400]);
    // Every one of them, the refused one too, went through the queue of the files, which ran one at a time. The
    // screens do not wait in it.
    expect([watched.given - before, watched.most, watched.running]).toEqual([asked.length, 1, 0]);
    await reports.trips(company.owner, BOTH);
    await reports.summary(company.owner);
    expect(watched.given - before).toBe(asked.length);
    together.forEach((file, index) => expect(file.body.equals(alone[index]![1]), asked[index]!).toBe(true));
    // A refused file in the queue held nobody up: the next one is made.
    expect((await reports.fetchFile(`/api/reports/export/trips?${days(NOVEMBER)}`, company.owner)).status).toBe(200);
  });

  it("the queue of the files runs one task at a time, in the order they came, whatever becomes of each", async () => {
    const inTurn = oneAtATime();
    const log: string[] = [];
    let running = 0;
    let most = 0;
    const task = (name: string, turns: number, fails = false) => async (): Promise<string> => {
      running += 1;
      most = Math.max(most, running);
      log.push(`${name} starts`);
      for (let turn = 0; turn < turns; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      log.push(`${name} ends`);
      running -= 1;
      if (fails) throw new Error(name);
      return name;
    };
    // The first takes the longest; without a queue the others would end before it.
    const results = await Promise.allSettled([inTurn(task("a", 20)), inTurn(task("b", 5, true)), inTurn(task("c", 0)), inTurn(task("d", 3))]);
    expect(results.map((result) => (result.status === "fulfilled" ? result.value : `failed: ${(result.reason as Error).message}`))).toEqual(["a", "failed: b", "c", "d"]);
    expect(log).toEqual(["a starts", "a ends", "b starts", "b ends", "c starts", "c ends", "d starts", "d ends"]);
    expect(most).toBe(1);
    // Another queue is another line: the two do not wait for each other.
    const other = oneAtATime();
    const order: string[] = [];
    await Promise.all([inTurn(async () => void (await new Promise((resolve) => setTimeout(resolve, 20)), order.push("slow"))), other(async () => void order.push("quick"))]);
    expect(order).toEqual(["quick", "slow"]);
  });
});
