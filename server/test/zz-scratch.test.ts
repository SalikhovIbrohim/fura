import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { get, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { monthEndKit } from "./helpers/month-end.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const OUT = "/tmp/claude-0/-home-user/e60cbfb7-148d-5842-a2c6-7be8cd05ac39/scratchpad/atk/x";
let app: TestApp;
beforeAll(async () => { app = await startTestApp({ monthCloseGraceDays: 5 }); });
afterAll(async () => { await app?.close(); });

it("scratch: hostile names and huge amounts", { timeout: 120_000 }, async () => {
  const kit = monthEndKit(app);
  const { ok } = kit;
  kit.at("2026-09-02");
  const company = await kit.newCompany("Hostile", [["UZS", "2026-08-20", "12500"], ["RUB", "2026-08-20", "95.5"], ["UZS", "2026-09-30", "12600"], ["RUB", "2026-09-30", "96"]]);
  const one = async (sql: string, params: unknown[]) => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
  const names = [
    '=HYPERLINK("http://evil.example","x")', "+1", "-1", "@SUM(A1)", `<tag>&"'`, "]]>", "a\u0001b\u0008c\u000bd\u001fe", "x￾y￿z", "tab\there\nnewline\r\nCRLF",
    "_x000D_ _x0041_ _xZZZZ_", "😀🚚 emoji", "‮שלום RTL مرحبا", "  spaces around  ", "'apostrophe", "=1+1\u0000", "L".repeat(40000), "é́ ñ oʻzbek gʻ", "1E5", "0012", "TRUE", "2026-09-01", "=cmd|' /C calc'!A0",
  ];
  const hostile = (i: number) => names[i % names.length]!.replace(/\u0000/g, "");
  await app.query("UPDATE companies SET name = $2 WHERE id = $1", [company.id, `Co "quoted"\r\nX-Injected: 1 <b>&amp; ${"N".repeat(50)} oʻ Ў =1+1`]);
  const trucks: number[] = [];
  for (let i = 0; i < 6; i += 1) trucks.push(await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [company.id, `${hostile(i)}#${i}`]));
  const drivers = [];
  for (let i = 0; i < 6; i += 1) drivers.push(await kit.newDriver(company, `D${i}`));
  for (let i = 0; i < 6; i += 1) await app.query("UPDATE drivers SET name = $2 WHERE id = $1", [drivers[i]!.id, `${hostile(i + 6)}#${i}`]);
  const clients: number[] = [];
  for (let i = 0; i < names.length; i += 1) clients.push(await kit.newClient(company, `${hostile(i)}#c${i}`));
  const cities: number[] = [];
  for (let i = 0; i < names.length; i += 1) cities.push(await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, $2, $3) RETURNING id", [company.id, `${hostile(i)}#ru${i}`, `${hostile(i + 1)}#uz${i}`]));
  const cats = await app.query<{ id: number; name_ru: string }>("SELECT id::int AS id, name_ru FROM expense_categories WHERE company_id = $1 ORDER BY id", [company.id]);
  for (let i = 0; i < cats.length; i += 1) await app.query("UPDATE expense_categories SET name_ru = $2, name_uz = $3 WHERE id = $1", [cats[i]!.id, `${hostile(i)}#k${i}`, `${hostile(i + 3)}#u${i}`]);
  const cat = (name: string) => cats.find((c) => c.name_ru === name)!.id;
  await kit.openCash(company, "2026-09-02", "USD", "900000000000000000");
  await kit.openCash(company, "2026-09-02", "UZS", "900000000000000000");
  const amounts = ["123456789012345678", "9007199254740993", "999999999999999", "100000000000000001", "1250000", "990000", "1000000", "1234567", "900719925474099301", "62501"];
  const tripIds: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    const created = await ok<{ trip: { id: number } }>(await postJson(app, "/api/trips", { truckId: trucks[i], driverId: drivers[i]!.id, salaryMinor: "1000", odometerStartKm: 1 }, company.owner), 201);
    tripIds.push(created.trip.id);
    await ok(await postJson(app, `/api/trips/${created.trip.id}/start`, {}, company.owner));
    for (let j = 0; j < 4; j += 1) {
      const k = i * 4 + j;
      const cur = ["USD", "UZS", "RUB"][k % 3]!;
      const load = { id: uuid(), documentId: uuid(), clientId: clients[k % clients.length], fromCityId: cities[k % cities.length], toCityId: cities[(k + 5) % cities.length], loadDate: "2026-09-02", currency: cur, amountMinor: amounts[k % amounts.length] };
      const lr = await postJson(app, `/api/trips/${created.trip.id}/loads`, load, company.owner); if (lr.status !== 201) { console.log(JSON.stringify(load), await lr.text()); throw new Error("load"); }
    }
    const adv = kit.advanceBody(drivers[i]!.id, { docDate: "2026-09-02", currency: "USD", amountMinor: "200000000000000000" });
    await ok(await kit.postAdvance(company.owner, adv), 201);
    await ok(await kit.confirm(drivers[i]!.cookie, adv.id, uuid()), 201);
    await ok(await kit.postExpense(drivers[i]!.cookie, kit.expenseBody(cat("Дизель"), { docDate: "2026-09-02", currency: "USD", amountMinor: i === 1 ? "190000000000000007" : "12345", litersMilli: "100000", odometerKm: 100 })), 201);
    await ok(await kit.postExpense(drivers[i]!.cookie, kit.expenseBody(cat("Штрафы"), { docDate: "2026-09-02", currency: "USD", amountMinor: "777" })), 201);
    await ok(await kit.postExchange(drivers[i]!.cookie, kit.exchangeBody({ docDate: "2026-09-02", fromCurrency: "USD", fromAmountMinor: "1000000", toCurrency: "UZS", toAmountMinor: i % 2 ? "100000" : "99999999999999" })), 201);
  }
  await ok(await postJson(app, "/api/cash/expenses", { id: uuid(), expenseId: uuid(), docDate: "2026-09-02", currency: "UZS", amountMinor: "800000000000000001", categoryId: cat("Связь и офис"), scope: "company" }, company.owner), 201);
  await ok(await postJson(app, "/api/cash/expenses", { id: uuid(), expenseId: uuid(), docDate: "2026-09-02", currency: "USD", amountMinor: "333", categoryId: cat("Страховка"), scope: "truck", truckId: trucks[2] }, company.owner), 201);
  // a prepayment and partial payments
  await kit.pay(company, clients[0]!, { docDate: "2026-09-02", receivedCurrency: "USD", receivedAmountMinor: "999999999999999999" });
  await kit.pay(company, clients[1]!, { docDate: "2026-09-02", receivedCurrency: "UZS", receivedAmountMinor: "70000" });
  kit.at("2026-10-07");
  console.log(JSON.stringify(await kit.tick(company)));
  kit.at("2026-10-08");
  const q = "from=2026-01-01&to=2026-12-31";
  for (const lang of ["ru", "uz"]) {
    for (const [name, path] of [["summary", ""], ["trucks", q], ["trips", q], ["expenses", q], ["debts", ""]] as const) {
      const file = await get(app, `/api/reports/export/${name}?${path}${path ? "&" : ""}lang=${lang}`, company.owner);
      expect(file.status).toBe(200);
      console.log(name, lang, file.headers.get("content-disposition"));
      writeFileSync(`${OUT}/${name}-${lang}.xlsx`, Buffer.from(await file.arrayBuffer()));
      if (lang === "ru") writeFileSync(`${OUT}/${name}.json`, await (await get(app, `/api/reports/${name}${path ? "?" + path : ""}`, company.owner)).text());
    }
  }
  const rows: unknown[] = [];
  for (const id of tripIds) rows.push(await (await get(app, `/api/reports/trips/${id}?${q}`, company.owner)).json());
  writeFileSync(`${OUT}/trip-rows.json`, JSON.stringify(rows));
});
