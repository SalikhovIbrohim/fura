import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { partsOf, termStart, writePaperMonths } from "../src/papers.js";
import { NOON, RATES, TODAY, type Company } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The papers of a truck and what they cost (docs/spec.md, section 31): paid at once, a cost month by month over the
 * term that was bought, and all of it taken back by one cancellation.
 */

type Card = { truck: { id: number; insuranceUntil: string | null; inspectionUntil: string | null }; expenses: { id: string; nameRu: string; docDate: string; amountMinor: string; currency: string }[] };

describe("the term and its parts", () => {
  it("begins after the old one, or on the day it is paid when that is over", () => {
    expect(termStart("2027-01-31", "2026-12-24")).toBe("2027-02-01");
    expect(termStart("2026-12-24", "2026-12-24")).toBe("2026-12-25");
    expect(termStart("2026-12-23", "2026-12-24")).toBe("2026-12-24");
    expect(termStart(null, "2026-12-24")).toBe("2026-12-24");
  });
  it("is one part a calendar month, and the parts are the sum to the cent", () => {
    const year = partsOf("insurance", "2027-01-31", "2028-01-30", 100_003n);
    expect(year.map((part) => part.startsOn)).toEqual(["2027-01-31", "2027-02-01", "2027-03-01", "2027-04-01", "2027-05-01", "2027-06-01", "2027-07-01", "2027-08-01", "2027-09-01", "2027-10-01", "2027-11-01", "2027-12-01"]);
    expect(year.reduce((sum, part) => sum + part.usd, 0n)).toBe(100_003n);
    expect([...new Set(year.map((part) => part.usd))]).toEqual([8334n, 8333n]);
    expect(partsOf("insurance", "2026-12-24", "2027-06-23", 600n)).toHaveLength(6);
    expect(partsOf("insurance", "2026-12-24", "2026-12-30", 600n)).toEqual([{ startsOn: "2026-12-24", usd: 600n }]);
    expect(partsOf("inspection", "2026-12-24", "2027-12-23", 600n)).toEqual([{ startsOn: "2026-12-24", usd: 600n }]);
  });
});

describe("the papers of a truck", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let pool: pg.Pool;
  let plates = 100;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    pool = new pg.Pool({ connectionString: app.databaseUrl });
  });
  afterEach(() => app.setNow(NOON));
  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  const YEAR = Number(TODAY.slice(0, 4));
  const zone = "Asia/Tashkent";
  const newCompany = async (name = "Papers") => {
    const company = await kit.newCompany(name, RATES);
    await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "1000000" }, company.owner), 201);
    return company;
  };
  const newTruck = async (company: Company, papers: object = {}): Promise<number> =>
    (await kit.ok<{ truck: { id: number } }>(await postJson(app, "/api/trucks", { plate: `01 ${++plates} AAA`, trailerType: "tent", tankLiters: 900, ...papers }, company.admin), 201)).truck.id;
  const renew = (cookie: string | undefined, truckId: number, body: object) => postJson(app, `/api/trucks/${truckId}/papers`, { id: uuid(), kind: "insurance", until: `${YEAR + 1}-12-31`, currency: "USD", amountMinor: "120000", ...body }, cookie);
  const card = async (company: Company, truckId: number): Promise<Card> => kit.ok(await get(app, `/api/trucks/${truckId}/card`, company.owner));
  const usd = async (company: Company, account: string) => Object.values(await kit.totals(company.id, account)).reduce((sum, [, value]) => sum + BigInt(value), 0n);
  const answer = async (response: Response) => ({ status: response.status, ...((await response.json()) as object) });
  const cancel = (cookie: string | undefined, id: string) => postJson(app, `/api/cash/documents/${id}/cancel`, undefined, cookie);
  /** The daily check, and how many parts it has made a cost of for this company (it goes over all of them). */
  const months = async (company: Company, at: Date): Promise<number> => {
    const count = async () => (await app.query<{ count: number }>("SELECT count(document_id)::int AS count FROM truck_paper_parts WHERE company_id = $1", [company.id]))[0]!.count;
    const before = await count();
    await writePaperMonths(pool, at, zone);
    return (await count()) - before;
  };
  const paymentOf = async (truckId: number): Promise<string> => (await app.query<{ id: string }>("SELECT document_id AS id FROM truck_papers WHERE truck_id = $1 AND document_id IS NOT NULL ORDER BY cancelled_at IS NULL DESC, created_at DESC LIMIT 1", [truckId]))[0]!.id;

  it("an insurance paid ahead costs nothing today; each month of the new term brings its part, once", async () => {
    const company = await newCompany();
    const truckId = await newTruck(company, { insuranceUntil: `${YEAR}-12-31` });
    const id = uuid();
    expect((await kit.ok<Card>(await renew(company.owner, truckId, { id }))).truck.insuranceUntil).toBe(`${YEAR + 1}-12-31`);
    // Sent twice, paid once.
    await kit.ok(await renew(company.owner, truckId, { id }));
    expect(await usd(company, "cash")).toBe(880_000n);
    expect(await usd(company, "expense")).toBe(0n);
    expect(await usd(company, "prepaid_cost")).toBe(120_000n);
    const { money } = await kit.ok<{ money: Record<string, string> }>(await get(app, "/api/overview", company.owner));
    expect(money.papersUsdMinor).toBe("120000");
    // The list of the cash desk says of which truck, and for what.
    const { operations } = await kit.ok<{ operations: Array<{ kind: string; truck: { id: number } | null; category: { nameRu: string } | null; amountMinor: string }> }>(await get(app, "/api/cash/operations", company.owner));
    expect(operations.find((item) => item.kind === "truck_paper")).toMatchObject({ truck: { id: truckId }, category: { nameRu: "Страховка" }, amountMinor: "-120000" });

    expect(await months(company, new Date(`${YEAR}-12-31T07:00:00Z`))).toBe(0);
    const [january, march] = [new Date(`${YEAR + 1}-01-01T07:00:00Z`), new Date(`${YEAR + 1}-03-05T07:00:00Z`)];
    expect(await months(company, january)).toBe(1);
    expect(await months(company, january)).toBe(0);
    // A server that stood for two months catches up, each part on its own day.
    expect(await months(company, march)).toBe(2);
    const view = await card(company, truckId);
    expect(view.expenses.map((item) => [item.nameRu, item.docDate, item.amountMinor])).toEqual([`${YEAR + 1}-03-01`, `${YEAR + 1}-02-01`, `${YEAR + 1}-01-01`].map((day) => ["Страховка", day, "10000"]));
    expect(await usd(company, "prepaid_cost")).toBe(90_000n);
    expect(await kit.journalSum(company.id)).toBe("0");
  });

  it("one that is over costs from the day it is paid; an inspection is a cost at once and whole", async () => {
    const company = await newCompany();
    const truckId = await newTruck(company, { insuranceUntil: `${YEAR - 1}-06-01` });
    await kit.ok(await renew(company.owner, truckId, { until: `${YEAR + 1}-${TODAY.slice(5)}` }));
    await kit.ok(await renew(company.owner, truckId, { kind: "inspection", amountMinor: "5000" }));
    const view = await card(company, truckId);
    expect(view.expenses.map((item) => [item.nameRu, item.docDate, item.amountMinor]).sort()).toEqual([["Страховка", TODAY, "10000"], ["Техосмотр", TODAY, "5000"]]);
    // The category the company has is used, and the other is made, both marked.
    expect(await app.query("SELECT paper, name_ru, created_by IS NULL AS seeded FROM expense_categories WHERE company_id = $1 AND paper IS NOT NULL ORDER BY paper DESC", [company.id])).toEqual([
      { paper: "insurance", name_ru: "Страховка", seeded: true },
      { paper: "inspection", name_ru: "Техосмотр", seeded: false },
    ]);
  });

  it("a cancellation takes back the money, the parts that were a cost and the day", async () => {
    const company = await newCompany();
    const was = `${YEAR - 1}-06-01`;
    const truckId = await newTruck(company, { insuranceUntil: was });
    await kit.ok(await renew(company.owner, truckId, {}));
    const first = await paymentOf(truckId);
    await kit.ok(await cancel(company.owner, first));
    await kit.refused(await cancel(company.owner, first), 409, "already_hidden");
    expect(await card(company, truckId)).toMatchObject({ truck: { insuranceUntil: was }, expenses: [] });
    for (const [account, value] of [["cash", 1_000_000n], ["expense", 0n], ["prepaid_cost", 0n]] as const) expect(await usd(company, account), account).toBe(value);
    // Nothing of it comes back with the months.
    expect(await months(company, new Date(`${YEAR + 1}-06-01T07:00:00Z`))).toBe(0);
    // A day that was moved again since stays.
    await kit.ok(await renew(company.owner, truckId, {}));
    const second = await paymentOf(truckId);
    await kit.ok(await renew(company.owner, truckId, { until: `${YEAR + 2}-12-31`, amountMinor: undefined, currency: undefined, checked: true }));
    await kit.ok(await cancel(company.owner, second));
    expect((await card(company, truckId)).truck.insuranceUntil).toBe(`${YEAR + 2}-12-31`);
  });

  it("asks twice about what is odd and refuses what cannot be", async () => {
    const company = await newCompany();
    const truckId = await newTruck(company);
    const free = { amountMinor: undefined, currency: undefined };
    expect(await answer(await renew(company.owner, truckId, free))).toMatchObject({ status: 409, error: "check", checks: ["unpaid"] });
    expect(await answer(await renew(company.owner, truckId, { amountMinor: "900" }))).toMatchObject({ checks: ["tiny"] });
    await kit.ok(await renew(company.owner, truckId, { until: `${YEAR + 1}-06-01` }));
    expect(await answer(await renew(company.owner, truckId, {}))).toMatchObject({ checks: ["twin"] });
    await kit.refused(await renew(company.owner, truckId, { until: `${YEAR + 1}-06-01`, checked: true }), 409, "paper_date");
    await kit.refused(await renew(company.owner, truckId, { until: TODAY, checked: true }), 409, "paper_date");
    await kit.refused(await renew(company.owner, truckId, { amountMinor: "99999900", checked: true }), 409, "not_enough");
    await kit.refused(await renew(company.owner, truckId, { day: `${YEAR + 1}-01-01`, checked: true }), 409, "future_date");
    // A cent for a year cannot be divided; a sum needs its currency.
    await kit.refused(await renew(company.owner, truckId, { amountMinor: "1", checked: true }), 400, "bad_request");
    await kit.refused(await renew(company.owner, truckId, { currency: undefined, checked: true }), 400, "bad_request");
    expect((await card(company, truckId)).truck.insuranceUntil).toBe(`${YEAR + 1}-06-01`);
    expect(await usd(company, "cash")).toBe(880_000n);

    const other = await newCompany("Papers of another");
    const theirs = await newTruck(other);
    await kit.refused(await renew(other.owner, truckId, {}), 404, "not_found");
    await kit.refused(await cancel(other.owner, await paymentOf(truckId)), 404, "not_found");
    const taken = (await app.query<{ id: string }>("SELECT id FROM truck_papers WHERE truck_id = $1 LIMIT 1", [truckId]))[0]!.id;
    await kit.refused(await renew(other.owner, theirs, { id: taken }), 409, "id_conflict");
    const driver = await kit.newDriver(company, "Водитель");
    await kit.refused(await renew(driver.cookie, truckId, {}), 403, "forbidden");
  });

  it("a part whose month is closed is written today", async () => {
    const company = await newCompany();
    const truckId = await newTruck(company, { insuranceUntil: `${YEAR}-12-31` });
    await kit.ok(await renew(company.owner, truckId, {}));
    await app.query("UPDATE company_settings SET closed_through = $2 WHERE company_id = $1", [company.id, `${YEAR + 1}-01-31`]);
    const at = new Date(`${YEAR + 1}-02-10T07:00:00Z`);
    expect(await months(company, at)).toBe(2);
    expect((await app.query<{ day: string }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE company_id = $1 AND kind = 'truck_paper_month' ORDER BY seq", [company.id])).map((row) => row.day)).toEqual([`${YEAR + 1}-02-10`, `${YEAR + 1}-02-01`]);
  });

  it("the database keeps the papers, their parts and the journal together", async () => {
    const company = await newCompany();
    const other = await newCompany("Papers of a stranger");
    const [truckId, strange] = [await newTruck(company), await newTruck(other)];
    await kit.ok(await renew(company.owner, truckId, {}));
    const [paper] = await app.query<{ id: string; document_id: string }>("SELECT id, document_id FROM truck_papers WHERE truck_id = $1", [truckId]);
    const refused = async (sql: string, params: unknown[] = []): Promise<string | undefined> =>
      app.query(sql, params).then(
        () => undefined,
        (error: { constraint?: string }) => error.constraint,
      );
    const insert = "INSERT INTO truck_papers (id, company_id, truck_id, kind, was_until, valid_until, document_id, doc_kind, amount_minor, currency_code, usd_minor) VALUES";
    expect(await refused(`${insert} ($1, $2, $3, 'insurance', NULL, '2030-01-01', NULL, NULL, NULL, NULL, NULL)`, [uuid(), company.id, strange])).toBe("truck_papers_truck_fkey");
    expect(await refused(`${insert} ($1, $2, $3, 'visa', NULL, '2030-01-01', NULL, NULL, NULL, NULL, NULL)`, [uuid(), company.id, truckId])).toBe("truck_papers_kind_check");
    expect(await refused(`${insert} ($1, $2, $3, 'insurance', '2030-01-01', '2030-01-01', NULL, NULL, NULL, NULL, NULL)`, [uuid(), company.id, truckId])).toBe("truck_papers_forward_check");
    expect(await refused(`${insert} ($1, $2, $3, 'insurance', NULL, '2030-01-01', NULL, NULL, 5, 'USD', 5)`, [uuid(), company.id, truckId])).toBe("truck_papers_paid_check");
    expect(await refused(`${insert} ($1, $2, $3, 'insurance', NULL, '2030-01-01', $4, 'truck_paper', 5, 'USD', 5)`, [uuid(), company.id, truckId, paper!.document_id])).toBe("truck_papers_document_key");
    expect(await refused("UPDATE truck_papers SET valid_until = '2031-01-01' WHERE id = $1", [paper!.id])).toBe("truck_papers_immutable");
    expect(await refused("DELETE FROM truck_papers WHERE id = $1", [paper!.id])).toBe("truck_papers_immutable");
    // Cancelled without its documents, or with a part more than was paid for.
    expect(await refused("UPDATE truck_papers SET cancelled_at = now() WHERE id = $1", [paper!.id])).toBe("truck_papers_whole");
    expect(await refused("INSERT INTO truck_paper_parts (paper_id, number, company_id, starts_on, usd_minor) VALUES ($1, 50, $2, '2030-01-01', 1)", [paper!.id, company.id])).toBe("truck_papers_whole");
    expect(await refused("INSERT INTO truck_paper_parts (paper_id, number, company_id, starts_on, usd_minor) VALUES ($1, 50, $2, '2030-01-01', 1)", [paper!.id, other.id])).toBe("truck_paper_parts_paper_fkey");
    expect(await refused("UPDATE truck_paper_parts SET usd_minor = 1 WHERE paper_id = $1 AND number = 2", [paper!.id])).toBe("truck_paper_parts_immutable");
    expect(await refused("UPDATE truck_paper_parts SET document_id = NULL, doc_kind = NULL WHERE paper_id = $1 AND number = 1", [paper!.id])).toBe("truck_paper_parts_immutable");
    expect(await refused("UPDATE truck_paper_parts SET document_id = $2, doc_kind = 'truck_paper_month' WHERE paper_id = $1 AND number = 2", [paper!.id, paper!.document_id])).toBe("truck_paper_parts_document_fkey");
    expect(await refused("UPDATE expense_categories SET paper = 'insurance' WHERE id = (SELECT id FROM expense_categories WHERE company_id = $1 AND paper IS NULL LIMIT 1)", [company.id])).toBe("expense_categories_paper_key");
  });
});
