import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, noonOf, type Company, type Driver } from "./helpers/advances.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { cents, spendingKit, type Exchange, type MyExchange } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

describe("currency exchanges by the driver", () => {
  let app: TestApp;
  let kit: ReturnType<typeof spendingKit>;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = spendingKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** The exchange difference of a company that no trip carries: the lines of fx_difference without a trip. */
  const companyFx = async (company: Company): Promise<string> =>
    (await app.query<{ usd: string }>("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1 AND account = 'fx_difference' AND trip_id IS NULL", [company.id]))[0]!.usd;

  describe("the worked example of the data model", () => {
    it("100.00 dollars given for 9 000.00 roubles at a reference rate of 95: the wallet has the roubles at 94.74, and the trip carries 5.26", async () => {
      const company = await kit.newCompany("Example");
      const driver = await kit.newDriver(company, "Меняла");
      const trip = await kit.newTrip(company, driver.id);
      await kit.issued(company, driver, { amountMinor: "50000" });

      const body = kit.exchangeBody();
      const answer = await kit.ok<{ exchange: MyExchange }>(await kit.postExchange(driver.cookie, body), 201);

      expect(await kit.fullLines(body.documentId)).toEqual([
        { account: "driver_wallet", currency: "RUB", amount: "900000", rate: "95.00000000", usd: "9474", driver: driver.id, trip: null, truck: null, load: null, category: null },
        { account: "driver_wallet", currency: "USD", amount: "-10000", rate: "1.00000000", usd: "-10000", driver: driver.id, trip: null, truck: null, load: null, category: null },
        { account: "fx_difference", currency: "USD", amount: "526", rate: "1.00000000", usd: "526", driver: null, trip: trip.id, truck: trip.truckId, load: null, category: null },
      ]);
      expect(await kit.documentOf(body.documentId)).toMatchObject({ kind: "exchange", doc_date: TODAY, value_date: TODAY, trip_id: trip.id, truck_id: trip.truckId, hidden: false, created_by: driver.userId });
      expect(await kit.exchangeRow(body.id)).toEqual({ document_id: body.documentId, driver_id: driver.id, trip_id: trip.id, from_currency: "USD", from_amount_minor: "10000", to_currency: "RUB", to_amount_minor: "900000" });

      // The driver sees what he gave and got, and the rate his two amounts make beside the reference one.
      expect(answer.exchange).toEqual({
        id: body.id,
        documentId: body.documentId,
        docDate: TODAY,
        trip: { id: trip.id, number: trip.number },
        fromCurrency: "USD",
        fromAmountMinor: "10000",
        toCurrency: "RUB",
        toAmountMinor: "900000",
        rate: { base: "USD", quote: "RUB", actual: "90.0000", reference: "95.0000" },
        editable: true,
        cancelled: false,
      });

      // The wallet: 400.00 dollars left, 9 000.00 roubles carried at 94.74.
      expect((await kit.myWallet(driver.cookie)).wallet).toEqual({
        balances: [
          { currency: "USD", amountMinor: "40000", usdMinor: "40000", todayUsdMinor: "40000", negative: false },
          { currency: "RUB", amountMinor: "900000", usdMinor: "9474", todayUsdMinor: "9474", negative: false },
        ],
        pending: [],
        netUsdMinor: "49474",
        carryingUsdMinor: "49474",
        pendingUsdMinor: "0",
        overdrawn: false,
      });
      // The two movements of the one exchange, each naming it.
      expect((await kit.movementsOf(driver.cookie)).slice(0, 2).map((movement) => [movement.kind, movement.currency, movement.amountMinor, movement.usdMinor, movement.exchangeId, movement.trip?.id])).toEqual([
        ["exchange", "USD", "-10000", "-10000", body.id, trip.id],
        ["exchange", "RUB", "900000", "9474", body.id, trip.id],
      ]);

      // The owner sees who exchanged badly: the trip lost 5.26 to the rate, and that is all it has lost so far.
      expect(await kit.tripTotals(company, trip.id)).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "0", salaryUsdMinor: "0", fxUsdMinor: "526", profitUsdMinor: "-526" });
      const expected: Exchange = {
        id: body.id,
        documentId: body.documentId,
        docDate: TODAY,
        driver: { id: driver.id, name: "Меняла" },
        trip: { id: trip.id, number: trip.number },
        fromCurrency: "USD",
        fromAmountMinor: "10000",
        toCurrency: "RUB",
        toAmountMinor: "900000",
        fromUsdMinor: "10000",
        toUsdMinor: "9474",
        fxUsdMinor: "526",
        rate: { base: "USD", quote: "RUB", actual: "90.0000", reference: "95.0000" },
        createdAt: NOON.toISOString(),
        createdBy: "Меняла",
        hiddenAt: null,
      };
      expect(await kit.exchanges(company.owner, `?tripId=${trip.id}`)).toEqual({ today: TODAY, closedThrough: null, exchanges: [expected], nextBefore: null, totals: { count: 1, fxUsdMinor: "526" } });
      expect((await kit.exchanges(company.admin, `?driverId=${driver.id}`)).exchanges).toEqual([expected]);
      expect((await kit.tripDetail(company, trip.id)).exchanges).toEqual([expected]);
      // The list of trips carries the same figure.
      const list = await kit.ok<{ trips: Array<{ id: number; totals: { fxUsdMinor: string; profitUsdMinor: string } }> }>(await get(app, "/api/trips", company.owner));
      expect(list.trips.find((item) => item.id === trip.id)!.totals).toMatchObject({ fxUsdMinor: "526", profitUsdMinor: "-526" });
      // Nothing of it is the company's own exchange difference, and the journal balances.
      expect(await companyFx(company)).toBe("0");
      await kit.checkInvariant(company.id);
      expect(await app.query("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1", [company.id])).toEqual([{ usd: "0" }]);
    });

    it("the mirrors hear of an exchange as of every document", async () => {
      const company = await kit.newCompany("Mirrors");
      const driver = await kit.newDriver(company, "Зеркало");
      const body = await kit.exchange(driver);
      expect(await app.query("SELECT channel, event FROM outbox_messages WHERE document_id = $1 ORDER BY channel", [body.documentId])).toEqual([
        { channel: "sheets", event: "created" },
        { channel: "telegram", event: "created" },
      ]);
    });
  });

  describe("an exchange and a balance below zero", () => {
    it("closes a balance an expense left below zero: he spent roubles he did not hold, then exchanged into them", async () => {
      const company = await kit.newCompany("Negative");
      const driver = await kit.newDriver(company, "В минус");
      const trip = await kit.newTrip(company, driver.id);
      await kit.issued(company, driver, { amountMinor: "50000" });
      const food = await kit.categoryId(company, "Питание");

      // 5 000.00 roubles of food at 95: 52.63 dollars. He holds no roubles.
      await kit.spend(driver, food, { currency: "RUB", amountMinor: "500000" });
      expect((await kit.myWallet(driver.cookie)).wallet.balances).toEqual([
        { currency: "USD", amountMinor: "50000", usdMinor: "50000", todayUsdMinor: "50000", negative: false },
        { currency: "RUB", amountMinor: "-500000", usdMinor: "-5263", todayUsdMinor: "-5263", negative: true },
      ]);

      // 100.00 dollars for 9 300.00 roubles: 97.89 at the reference rate, so 2.11 are lost.
      const body = await kit.exchange(driver, { toAmountMinor: "930000" });
      expect((await kit.fullLines(body.documentId)).map((line) => [line.account, line.currency, line.amount, line.usd])).toEqual([
        ["driver_wallet", "RUB", "930000", "9789"],
        ["driver_wallet", "USD", "-10000", "-10000"],
        ["fx_difference", "USD", "211", "211"],
      ]);
      // The roubles are above zero again: 4 300.00, carried at 97.89 − 52.63 = 45.26.
      expect((await kit.myWallet(driver.cookie)).wallet).toMatchObject({
        balances: [
          { currency: "USD", amountMinor: "40000", usdMinor: "40000", negative: false },
          { currency: "RUB", amountMinor: "430000", usdMinor: "4526", todayUsdMinor: "4526", negative: false },
        ],
        netUsdMinor: "44526",
        carryingUsdMinor: "44526",
        overdrawn: false,
      });
      // The trip: 52.63 of food and 2.11 lost on the exchange.
      expect(await kit.tripTotals(company, trip.id)).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "5263", salaryUsdMinor: "0", fxUsdMinor: "211", profitUsdMinor: "-5474" });
    });

    it("may itself leave the currency given below zero: nothing stops a driver who gives what he does not hold", async () => {
      const company = await kit.newCompany("Overgiven");
      const driver = await kit.newDriver(company, "Без денег");

      await kit.exchange(driver);

      expect((await kit.myWallet(driver.cookie)).wallet).toMatchObject({
        balances: [
          { currency: "USD", amountMinor: "-10000", negative: true },
          { currency: "RUB", amountMinor: "900000", negative: false },
        ],
        // 94.74 − 100.00: the company owes him nothing, he owes the rate 5.26.
        netUsdMinor: "-526",
        overdrawn: true,
      });
    });
  });

  describe("outside a trip", () => {
    it("the exchange difference is the company's: no trip on the document, the line or the exchange", async () => {
      const company = await kit.newCompany("No trip");
      const driver = await kit.newDriver(company, "На базе");
      const other = await kit.newDriver(company, "В рейсе");
      // Another driver is on the road: his trip is not this driver's.
      const elsewhere = await kit.newTrip(company, other.id);

      const body = kit.exchangeBody();
      const answer = await kit.ok<{ exchange: MyExchange }>(await kit.postExchange(driver.cookie, body), 201);

      expect(answer.exchange.trip).toBeNull();
      expect((await kit.fullLines(body.documentId)).at(-1)).toEqual({ account: "fx_difference", currency: "USD", amount: "526", rate: "1.00000000", usd: "526", driver: null, trip: null, truck: null, load: null, category: null });
      expect(await kit.documentOf(body.documentId)).toMatchObject({ kind: "exchange", trip_id: null, truck_id: null });
      expect((await kit.exchangeRow(body.id))!.trip_id).toBeNull();
      expect(await companyFx(company)).toBe("526");
      expect(await kit.tripTotals(company, elsewhere.id)).toMatchObject({ fxUsdMinor: "0", profitUsdMinor: "0" });
      expect((await kit.exchanges(company.owner, `?driverId=${driver.id}`)).exchanges).toMatchObject([{ id: body.id, trip: null, fxUsdMinor: "526" }]);
      expect((await kit.exchanges(company.owner, `?tripId=${elsewhere.id}`)).exchanges).toEqual([]);
    });

    it("an exchange made after the trip began goes to that trip; one made before stays the company's when the trip begins", async () => {
      const company = await kit.newCompany("Before and after");
      const driver = await kit.newDriver(company, "До и после");
      const before = await kit.exchange(driver);
      const trip = await kit.newTrip(company, driver.id);
      const after = await kit.exchange(driver, { toAmountMinor: "940000" });

      expect((await kit.exchangeRow(before.id))!.trip_id).toBeNull();
      expect((await kit.exchangeRow(after.id))!.trip_id).toBe(trip.id);
      // 9 400.00 roubles at 95 are 98.95: the trip lost 1.05, the company 5.26.
      expect(await kit.tripTotals(company, trip.id)).toMatchObject({ fxUsdMinor: "105", profitUsdMinor: "-105" });
      expect(await companyFx(company)).toBe("526");
    });
  });

  describe("rates with three digits after the point, and the cent they leave", () => {
    let company: Company;
    let driver: Driver;
    let tripId: number;

    beforeAll(async () => {
      company = await kit.newCompany("Thirds", [
        ["RUB", "2026-11-01", "91.027"],
        ["KZT", "2026-11-01", "478.125"],
        ["UZS", "2026-11-01", "12650.555"],
      ]);
      driver = await kit.newDriver(company, "Точный");
      tripId = (await kit.newTrip(company, driver.id)).id;
    });

    const linesOf = async (documentId: string) => (await kit.fullLines(documentId)).map((line) => [line.account, line.currency, line.amount, line.rate, line.usd]);

    it("250.00 dollars for 22 700.00 roubles at 91.027: 249.3766 dollars, so 62 cents are lost", async () => {
      const body = await kit.exchange(driver, { fromAmountMinor: "25000", toAmountMinor: "2270000" });
      expect(await linesOf(body.documentId)).toEqual([
        ["driver_wallet", "RUB", "2270000", "91.02700000", "24938"],
        ["driver_wallet", "USD", "-25000", "1.00000000", "-25000"],
        ["fx_difference", "USD", "62", "1.00000000", "62"],
      ]);
      expect(cents(2270000n, "91.027")).toBe(24938n);
      expect((await kit.myExchanges(driver.cookie)).exchanges[0]!.rate).toEqual({ base: "USD", quote: "RUB", actual: "90.8000", reference: "91.0270" });
    });

    it("roubles for tenge, neither of them the dollar: each side at its own rate, the difference in dollars", async () => {
      // 10 000.00 RUB at 91.027 are 109.8575 dollars; 52 000.00 KZT at 478.125 are 108.7582.
      const body = await kit.exchange(driver, { fromCurrency: "RUB", fromAmountMinor: "1000000", toCurrency: "KZT", toAmountMinor: "5200000" });
      expect(await linesOf(body.documentId)).toEqual([
        ["driver_wallet", "KZT", "5200000", "478.12500000", "10876"],
        ["driver_wallet", "RUB", "-1000000", "91.02700000", "-10986"],
        ["fx_difference", "USD", "110", "1.00000000", "110"],
      ]);
      // The smaller amount is the base: 1 RUB bought 5.2 KZT, and the reference rates say 478.125 / 91.027 = 5.25256...
      const shown = (await kit.exchanges(company.owner, `?driverId=${driver.id}`)).exchanges.find((item) => item.id === body.id)!;
      expect(shown).toMatchObject({ fromUsdMinor: "10986", toUsdMinor: "10876", fxUsdMinor: "110", rate: { base: "RUB", quote: "KZT", actual: "5.2000", reference: "5.2526" } });
    });

    it("tenge for roubles: the base is still the rouble, though it is now the currency got", async () => {
      const body = await kit.exchange(driver, { fromCurrency: "KZT", fromAmountMinor: "5300000", toCurrency: "RUB", toAmountMinor: "1000000" });
      // 53 000.00 KZT are 110.8497 dollars; 10 000.00 RUB are 109.8575: 99 cents lost.
      expect(await linesOf(body.documentId)).toEqual([
        ["driver_wallet", "RUB", "1000000", "91.02700000", "10986"],
        ["driver_wallet", "KZT", "-5300000", "478.12500000", "-11085"],
        ["fx_difference", "USD", "99", "1.00000000", "99"],
      ]);
      expect((await kit.myExchanges(driver.cookie)).exchanges.find((item) => item.id === body.id)!.rate).toEqual({ base: "RUB", quote: "KZT", actual: "5.3000", reference: "5.2526" });
    });

    it("a rate better than the reference one is a gain: the exchange difference is below zero", async () => {
      // 1 270 000.00 UZS at 12 650.555 are 100.3909 dollars.
      const body = await kit.exchange(driver, { toCurrency: "UZS", toAmountMinor: "127000000" });
      expect(await linesOf(body.documentId)).toEqual([
        ["driver_wallet", "UZS", "127000000", "12650.55500000", "10039"],
        ["driver_wallet", "USD", "-10000", "1.00000000", "-10000"],
        ["fx_difference", "USD", "-39", "1.00000000", "-39"],
      ]);
      expect((await kit.exchanges(company.owner, `?driverId=${driver.id}`)).exchanges.find((item) => item.id === body.id)!).toMatchObject({ fxUsdMinor: "-39", rate: { base: "USD", quote: "UZS", actual: "12700.0000", reference: "12650.5550" } });
    });

    it("an exchange at exactly the reference rate leaves nothing: two lines, no exchange difference, and the same request again is the same", async () => {
      // 9 102.70 RUB at 91.027 are 100.00 dollars to the cent.
      const body = kit.exchangeBody({ toAmountMinor: "910270" });
      await kit.ok(await kit.postExchange(driver.cookie, body), 201);
      expect(await linesOf(body.documentId)).toEqual([
        ["driver_wallet", "RUB", "910270", "91.02700000", "10000"],
        ["driver_wallet", "USD", "-10000", "1.00000000", "-10000"],
      ]);
      await kit.ok(await kit.postExchange(driver.cookie, body), 200);
      expect((await kit.exchanges(company.owner, `?driverId=${driver.id}`)).exchanges.find((item) => item.id === body.id)!).toMatchObject({ fxUsdMinor: "0", rate: { actual: "91.0270", reference: "91.0270" } });
    });

    it("a tiny exchange keeps its cent: one side rounds up, the other down, and the difference carries what is left", async () => {
      // 0.50 RUB are 0.55 of a cent: one cent. 2.40 KZT are 0.502 of a cent: one cent as well.
      const body = await kit.exchange(driver, { fromCurrency: "RUB", fromAmountMinor: "50", toCurrency: "KZT", toAmountMinor: "240" });
      expect(await linesOf(body.documentId)).toEqual([
        ["driver_wallet", "KZT", "240", "478.12500000", "1"],
        ["driver_wallet", "RUB", "-50", "91.02700000", "-1"],
      ]);
      // 2.39 KZT are 0.4999 of a cent, and 0.40 RUB 0.44 of one: less than half a cent is no line of the journal.
      await kit.refused(await kit.postExchange(driver.cookie, kit.exchangeBody({ fromCurrency: "RUB", fromAmountMinor: "50", toCurrency: "KZT", toAmountMinor: "239" })), 400, "bad_request");
      await kit.refused(await kit.postExchange(driver.cookie, kit.exchangeBody({ fromCurrency: "RUB", fromAmountMinor: "40", toCurrency: "KZT", toAmountMinor: "240" })), 400, "bad_request");
    });

    it("all of them together are what the trip lost to the rate, and the wallet adds up in every currency", async () => {
      // 62 + 110 + 99 − 39 + 0 + 0.
      expect(await kit.tripTotals(company, tripId)).toMatchObject({ fxUsdMinor: "232", profitUsdMinor: "-232" });
      expect((await kit.exchanges(company.owner, `?tripId=${tripId}`)).totals).toEqual({ count: 6, fxUsdMinor: "232" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({
        // +52 000.00 − 53 000.00 + 2.40
        KZT: ["-99760", String(10876 - 11085 + 1)],
        // +22 700.00 − 10 000.00 + 10 000.00 + 9 102.70 − 0.50
        RUB: ["3180220", String(24938 - 10986 + 10986 + 10000 - 1)],
        // −250.00 − 100.00 − 100.00
        USD: ["-45000", "-45000"],
        UZS: ["127000000", "10039"],
      });
      await kit.checkInvariant(company.id);
    });
  });

  describe("a correction and a cancellation", () => {
    it("the driver corrects what he got: the old document is reversed line for line, the new one says the new amounts", async () => {
      const company = await kit.newCompany("Correct");
      const driver = await kit.newDriver(company, "Правит");
      const trip = await kit.newTrip(company, driver.id);
      await kit.issued(company, driver, { amountMinor: "50000" });
      const body = await kit.exchange(driver);

      // He got 9 200.00, not 9 000.00, and gave 98.00.
      const edit = kit.exchangeEdit(body, { fromAmountMinor: "9800", toAmountMinor: "920000" });
      const answer = await kit.ok<{ exchange: MyExchange }>(await kit.putExchange(driver.cookie, body.id, edit));

      expect(answer.exchange).toMatchObject({ id: body.id, documentId: edit.documentId, fromAmountMinor: "9800", toAmountMinor: "920000", rate: { actual: "93.8776", reference: "95.0000" }, editable: true });
      expect(await kit.documentOf(body.documentId)).toMatchObject({ hidden: true, replaced_by: edit.documentId });
      const reversal = (await app.query<{ id: string }>("SELECT id FROM documents WHERE reverses_document_id = $1", [body.documentId]))[0]!.id;
      expect((await kit.fullLines(reversal)).map((line) => [line.account, line.currency, line.amount, line.usd, line.trip])).toEqual([
        ["driver_wallet", "RUB", "-900000", "-9474", null],
        ["driver_wallet", "USD", "10000", "10000", null],
        ["fx_difference", "USD", "-526", "-526", trip.id],
      ]);
      // 9 200.00 RUB at 95 are 96.84; 98.00 given: 1.16 lost.
      expect((await kit.fullLines(edit.documentId)).map((line) => [line.account, line.currency, line.amount, line.usd, line.trip])).toEqual([
        ["driver_wallet", "RUB", "920000", "9684", null],
        ["driver_wallet", "USD", "-9800", "-9800", null],
        ["fx_difference", "USD", "116", "116", trip.id],
      ]);
      expect(await kit.exchangeRow(body.id)).toMatchObject({ document_id: edit.documentId, trip_id: trip.id, from_amount_minor: "9800", to_amount_minor: "920000" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["920000", "9684"], USD: ["40200", "40200"] });
      expect(await kit.tripTotals(company, trip.id)).toMatchObject({ fxUsdMinor: "116", profitUsdMinor: "-116" });
      // One exchange in the lists, and its two movements.
      expect((await kit.myExchanges(driver.cookie)).exchanges.map((item) => [item.id, item.documentId])).toEqual([[body.id, edit.documentId]]);
      expect((await kit.movementsOf(driver.cookie)).filter((movement) => movement.kind === "exchange").map((movement) => [movement.currency, movement.amountMinor])).toEqual([
        ["USD", "-9800"],
        ["RUB", "920000"],
      ]);

      // The same correction sent again writes nothing; another one under its id is refused.
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);
      await kit.ok(await kit.putExchange(driver.cookie, body.id, edit));
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
      await kit.refused(await kit.putExchange(driver.cookie, body.id, { ...edit, toAmountMinor: "1" }), 409, "id_conflict");

      // A correction that changes nothing writes nothing either.
      const same = kit.exchangeEdit({ ...body, ...edit }, {});
      await kit.ok(await kit.putExchange(driver.cookie, body.id, { ...same, currentDocumentId: edit.documentId }));
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
      expect((await kit.exchangeRow(body.id))!.document_id).toBe(edit.documentId);
    });

    it("a correction may change the currencies and the day; the exchange is valued at the rates of its new day", async () => {
      const company = await kit.newCompany("Other day");
      const driver = await kit.newDriver(company, "Вчера");
      app.setNow(noonOf("2026-11-24"));
      const trip = await kit.newTrip(company, driver.id);
      app.setNow(NOON);
      const body = await kit.exchange(driver);

      // It was the day before yesterday, and soums, not roubles: 1 240 000.00 at 12 500 are 99.20.
      const edit = kit.exchangeEdit(body, { docDate: "2026-11-24", toCurrency: "UZS", toAmountMinor: "124000000" });
      await kit.ok(await kit.putExchange(driver.cookie, body.id, edit));

      expect(await kit.documentOf(edit.documentId)).toMatchObject({ doc_date: "2026-11-24", value_date: "2026-11-24", trip_id: trip.id });
      expect((await kit.fullLines(edit.documentId)).map((line) => [line.account, line.currency, line.amount, line.rate, line.usd])).toEqual([
        ["driver_wallet", "UZS", "124000000", "12500.00000000", "9920"],
        ["driver_wallet", "USD", "-10000", "1.00000000", "-10000"],
        ["fx_difference", "USD", "80", "1.00000000", "80"],
      ]);
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["0", "0"], USD: ["-10000", "-10000"], UZS: ["124000000", "9920"] });
      // Not to a day before the trip started, not into the future, and never into the same currency twice.
      await kit.refused(await kit.putExchange(driver.cookie, body.id, kit.exchangeEdit({ ...body, ...edit }, { docDate: "2026-11-23" })), 409, "date_too_early");
      await kit.refused(await kit.putExchange(driver.cookie, body.id, kit.exchangeEdit({ ...body, ...edit }, { docDate: "2026-11-27" })), 409, "future_date");
      await kit.refused(await kit.putExchange(driver.cookie, body.id, kit.exchangeEdit({ ...body, ...edit }, { toCurrency: "USD" })), 400, "bad_request");
      expect((await kit.exchangeRow(body.id))!.document_id).toBe(edit.documentId);
    });

    it("a cancellation brings the wallet and the trip back to what they were, and the exchange leaves the lists", async () => {
      const company = await kit.newCompany("Cancel");
      const driver = await kit.newDriver(company, "Отменяет");
      const trip = await kit.newTrip(company, driver.id);
      await kit.issued(company, driver, { amountMinor: "50000" });
      const body = await kit.exchange(driver);

      const answer = await kit.ok<{ exchange: MyExchange }>(await kit.cancelExchange(driver.cookie, body.id, body.documentId));

      expect(answer.exchange).toMatchObject({ id: body.id, cancelled: true, editable: false });
      expect(await kit.documentOf(body.documentId)).toMatchObject({ hidden: true, replaced_by: null });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["0", "0"], USD: ["50000", "50000"] });
      expect(await kit.tripTotals(company, trip.id)).toMatchObject({ fxUsdMinor: "0", profitUsdMinor: "0" });
      expect((await kit.myExchanges(driver.cookie)).exchanges).toEqual([]);
      expect((await kit.exchanges(company.owner, `?driverId=${driver.id}`)).exchanges).toEqual([]);
      expect((await kit.tripDetail(company, trip.id)).exchanges).toEqual([]);
      expect((await kit.movementsOf(driver.cookie)).map((movement) => movement.kind)).toEqual(["advance_confirm"]);
      // The exchange stays in its table, pointing at its hidden document: that is how it is known as cancelled.
      expect((await kit.exchangeRow(body.id))!.document_id).toBe(body.documentId);
      // Pressed twice, cancelled once; and a cancelled exchange is not corrected.
      await kit.ok(await kit.cancelExchange(driver.cookie, body.id, body.documentId));
      expect(await kit.count("documents WHERE company_id = $1 AND kind = 'reversal'", [company.id])).toBe(1);
      await kit.refused(await kit.putExchange(driver.cookie, body.id, kit.exchangeEdit(body, { toAmountMinor: "910000" })), 409, "already_hidden");
    });
  });

  describe("recording", () => {
    let company: Company;
    let driver: Driver;

    beforeAll(async () => {
      company = await kit.newCompany("Record");
      driver = await kit.newDriver(company, "Записывает");
    });

    it("the same request sent twice is one exchange; the same ids with another content are refused", async () => {
      const body = kit.exchangeBody();
      const first = await kit.ok<{ exchange: MyExchange }>(await kit.postExchange(driver.cookie, body), 201);
      const second = await kit.ok<{ exchange: MyExchange }>(await kit.postExchange(driver.cookie, body), 200);
      expect(second).toEqual(first);
      expect(await kit.count("exchanges WHERE company_id = $1", [company.id])).toBe(1);

      await kit.refused(await kit.postExchange(driver.cookie, { ...body, toAmountMinor: "910000" }), 409, "id_conflict");
      // The id of the document is free, the id of the exchange is taken: nothing of the request is kept.
      const taken = kit.exchangeBody({ id: body.id });
      await kit.refused(await kit.postExchange(driver.cookie, taken), 409, "id_conflict");
      expect(await kit.documentOf(taken.documentId)).toBeUndefined();
      // The id of a document that is something else.
      const advance = await kit.issue(company, driver.id);
      await kit.refused(await kit.postExchange(driver.cookie, kit.exchangeBody({ documentId: advance.documentId })), 409, "id_conflict");
      await kit.ok(await kit.cancelAdvance(company.owner, advance.id));
    });

    it("sent twice at the same moment, it is still one exchange", async () => {
      for (let round = 0; round < 5; round++) {
        const body = kit.exchangeBody({ toAmountMinor: String(900000 + round) });
        const answers = await Promise.all([kit.postExchange(driver.cookie, body), kit.postExchange(driver.cookie, body)]);
        expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201]);
        expect(await kit.count("exchanges WHERE id = $1", [body.id])).toBe(1);
        expect(await kit.count("documents WHERE id = $1", [body.documentId])).toBe(1);
      }
    });

    it("refuses what is no exchange: one currency twice, an amount of nothing, a day that is none, a field nobody asked for", async () => {
      const refused = async (changes: object) => kit.refused(await kit.postExchange(driver.cookie, { ...kit.exchangeBody(), ...changes }), 400, "bad_request");
      await refused({ toCurrency: "USD" });
      await refused({ fromAmountMinor: "0" });
      await refused({ toAmountMinor: "-5" });
      await refused({ toAmountMinor: 900000 });
      await refused({ fromAmountMinor: "100.5" });
      await refused({ docDate: "2026-02-30" });
      await refused({ id: "00000000-0000-0000-0000-000000000000" });
      // A rate is not his to say, nor a trip, nor a driver.
      await refused({ rate: "95" });
      await refused({ tripId: 1 });
      await refused({ driverId: driver.id });
      // A currency the company does not have at all.
      await refused({ toCurrency: "EUR" });
      const { documentId: _documentId, ...withoutDocument } = kit.exchangeBody();
      await kit.refused(await kit.postExchange(driver.cookie, withoutDocument), 400, "bad_request");
    });

    it("refuses a currency that is switched off or has no rate, a day in the future, and a day too far back", async () => {
      // The tenge has no rate in this company.
      await kit.refused(await kit.postExchange(driver.cookie, kit.exchangeBody({ toCurrency: "KZT" })), 409, "no_rate");
      await kit.refused(await kit.postExchange(driver.cookie, kit.exchangeBody({ docDate: "2026-11-27" })), 409, "future_date");
      // Not on the road: three days back at most.
      await kit.ok(await kit.postExchange(driver.cookie, kit.exchangeBody({ docDate: "2026-11-23" })), 201);
      await kit.refused(await kit.postExchange(driver.cookie, kit.exchangeBody({ docDate: "2026-11-22" })), 409, "date_too_early");
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'RUB'", [company.id]);
      await kit.refused(await kit.postExchange(driver.cookie, kit.exchangeBody()), 409, "inactive");
      await app.query("UPDATE company_currencies SET is_active = true WHERE company_id = $1 AND currency_code = 'RUB'", [company.id]);
    });

    it("refuses a day of a closed period, and a day before the trip started", async () => {
      const closed = await kit.newCompany("Closed");
      const onRoad = await kit.newDriver(closed, "Закрытый месяц");
      app.setNow(noonOf("2026-11-20"));
      await kit.newTrip(closed, onRoad.id);
      app.setNow(NOON);
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [closed.id]);

      await kit.refused(await kit.postExchange(onRoad.cookie, kit.exchangeBody({ docDate: "2026-11-19" })), 409, "date_too_early");
      await kit.refused(await kit.postExchange(onRoad.cookie, kit.exchangeBody({ docDate: "2026-11-21" })), 409, "period_closed");
      await kit.ok(await kit.postExchange(onRoad.cookie, kit.exchangeBody({ docDate: "2026-11-23" })), 201);
    });
  });

  describe("who may change an exchange, and until when", () => {
    let company: Company;
    let driver: Driver;
    let colleague: Driver;

    beforeAll(async () => {
      company = await kit.newCompany("Rules");
      driver = await kit.newDriver(company, "Свой");
      colleague = await kit.newDriver(company, "Чужой");
    });

    it("the driver, while the trip is on the road; after he closed it: locked, for a correction and a cancellation alike", async () => {
      const onRoad = await kit.newDriver(company, "Закрыл");
      const trip = await kit.newTrip(company, onRoad.id);
      const body = await kit.exchange(onRoad);
      expect((await kit.myExchanges(onRoad.cookie)).exchanges[0]).toMatchObject({ id: body.id, editable: true });

      await kit.closeTrip(trip.id);

      expect((await kit.myExchanges(onRoad.cookie)).exchanges[0]).toMatchObject({ id: body.id, editable: false });
      await kit.refused(await kit.putExchange(onRoad.cookie, body.id, kit.exchangeEdit(body, { toAmountMinor: "950000" })), 409, "locked");
      await kit.refused(await kit.cancelExchange(onRoad.cookie, body.id, body.documentId), 409, "locked");
      await kit.confirmTrip(trip.id);
      await kit.refused(await kit.cancelExchange(onRoad.cookie, body.id, body.documentId), 409, "locked");
      expect(await kit.documentOf(body.documentId)).toMatchObject({ hidden: false });
      // The trip is closed, so a new exchange is the company's, not that trip's.
      const next = await kit.exchange(onRoad, { toAmountMinor: "940000" });
      expect((await kit.exchangeRow(next.id))!.trip_id).toBeNull();
    });

    it("an exchange outside a trip: for three days after its day, and not on the fourth", async () => {
      const body = await kit.exchange(driver);
      app.setNow(noonOf("2026-11-29"));
      expect((await kit.myExchanges(driver.cookie)).exchanges.find((item) => item.id === body.id)).toMatchObject({ editable: true });
      const edit = kit.exchangeEdit(body, { toAmountMinor: "910000" });
      await kit.ok(await kit.putExchange(driver.cookie, body.id, edit));

      app.setNow(noonOf("2026-11-30"));
      expect((await kit.myExchanges(driver.cookie)).exchanges.find((item) => item.id === body.id)).toMatchObject({ editable: false });
      await kit.refused(await kit.putExchange(driver.cookie, body.id, kit.exchangeEdit({ ...body, ...edit }, { toAmountMinor: "920000" })), 409, "locked");
      await kit.refused(await kit.cancelExchange(driver.cookie, body.id, edit.documentId), 409, "locked");
      app.setNow(NOON);
    });

    it("only what his form showed: an exchange corrected since is not corrected or cancelled unseen", async () => {
      const body = await kit.exchange(driver);
      // The admin corrects it while the driver's form is open.
      const admin = { documentId: uuid(), docDate: TODAY, fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "930000" };
      await kit.ok(await putJson(app, `/api/exchanges/${body.id}`, admin, company.admin));

      await kit.refused(await kit.putExchange(driver.cookie, body.id, kit.exchangeEdit(body, { toAmountMinor: "950000" })), 409, "changed");
      await kit.refused(await kit.cancelExchange(driver.cookie, body.id, body.documentId), 409, "changed");
      expect(await kit.exchangeRow(body.id)).toMatchObject({ document_id: admin.documentId, to_amount_minor: "930000" });
      // He reads it again, and then he may.
      const shown = (await kit.myExchanges(driver.cookie)).exchanges.find((item) => item.id === body.id)!;
      expect(shown).toMatchObject({ documentId: admin.documentId, toAmountMinor: "930000" });
      await kit.ok(await kit.cancelExchange(driver.cookie, body.id, shown.documentId));
    });

    it("never another driver's: it answers as one that does not exist, to a correction, a cancellation and the list", async () => {
      const theirs = await kit.exchange(colleague);
      const missing = uuid();

      for (const send of [(id: string) => kit.putExchange(driver.cookie, id, kit.exchangeEdit(theirs, { toAmountMinor: "1" })), (id: string) => kit.cancelExchange(driver.cookie, id, theirs.documentId)]) {
        const answers = [await send(theirs.id), await send(missing)];
        const bodies = await Promise.all(answers.map((answer) => answer.text()));
        expect(answers.map((answer) => answer.status)).toEqual([404, 404]);
        expect(bodies[0]).toBe(bodies[1]);
        expect(JSON.parse(bodies[0]!)).toEqual({ error: "not_found" });
      }
      expect(await kit.exchangeRow(theirs.id)).toMatchObject({ document_id: theirs.documentId, to_amount_minor: "900000" });
      expect((await kit.myExchanges(driver.cookie)).exchanges.map((item) => item.id)).not.toContain(theirs.id);
      expect((await kit.movementsOf(driver.cookie)).map((movement) => movement.exchangeId)).not.toContain(theirs.id);
      // No parameter of a request is a way round: the routes take no driver.
      await kit.refused(await get(app, `/api/me/exchanges?driverId=${colleague.id}`, driver.cookie), 400, "bad_request");
      // Not even once it is cancelled (a cancelled exchange of one's own would answer 200).
      await kit.ok(await kit.cancelExchange(colleague.cookie, theirs.id, theirs.documentId));
      await kit.refused(await kit.cancelExchange(driver.cookie, theirs.id, theirs.documentId), 404, "not_found");
    });

    it("the admin, always: after the trip is confirmed too; the owner reads and does not change", async () => {
      const onRoad = await kit.newDriver(company, "Подтверждён");
      const trip = await kit.newTrip(company, onRoad.id);
      const body = await kit.exchange(onRoad);
      await kit.closeTrip(trip.id);
      await kit.confirmTrip(trip.id);

      const edit = { documentId: uuid(), docDate: TODAY, fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "940000" };
      await kit.refused(await putJson(app, `/api/exchanges/${body.id}`, edit, company.owner), 403, "forbidden");
      await kit.refused(await postJson(app, `/api/exchanges/${body.id}/cancel`, undefined, company.owner), 403, "forbidden");

      const corrected = await kit.ok<{ exchange: Exchange }>(await putJson(app, `/api/exchanges/${body.id}`, edit, company.admin));
      // The exchange stays in its trip and with its driver: 9 400.00 RUB are 98.95, so 1.05 lost by that trip.
      expect(corrected.exchange).toMatchObject({ id: body.id, documentId: edit.documentId, driver: { id: onRoad.id }, trip: { id: trip.id }, toAmountMinor: "940000", fxUsdMinor: "105" });
      expect(await kit.tripTotals(company, trip.id)).toMatchObject({ fxUsdMinor: "105" });
      expect((await kit.documentOf(edit.documentId))!.created_by).toBe(company.adminUserId);
      // The admin names the document he saw, when he wants to: a stale one is refused.
      await kit.refused(await putJson(app, `/api/exchanges/${body.id}`, { ...edit, documentId: uuid(), toAmountMinor: "1", currentDocumentId: body.documentId }, company.admin), 409, "changed");
      await kit.refused(await postJson(app, `/api/exchanges/${body.id}/cancel`, { currentDocumentId: body.documentId }, company.admin), 409, "changed");

      const cancelled = await kit.ok<{ exchange: Exchange }>(await postJson(app, `/api/exchanges/${body.id}/cancel`, undefined, company.admin));
      expect(cancelled.exchange.hiddenAt).not.toBeNull();
      expect(await kit.tripTotals(company, trip.id)).toMatchObject({ fxUsdMinor: "0" });
      await kit.refused(await putJson(app, `/api/exchanges/${uuid()}`, edit, company.admin), 404, "not_found");
    });

    it("the owner never: while the trip is on the road, after it is closed, and for an exchange outside a trip; the office and a driver have no way in at all", async () => {
      const onRoad = await kit.newDriver(company, "В пути меняет");
      const trip = await kit.newTrip(company, onRoad.id);
      const inTrip = await kit.exchange(onRoad);
      const atBase = await kit.newDriver(company, "На базе меняет");
      const outside = await kit.exchange(atBase);
      const edit = (toAmountMinor: string) => ({ documentId: uuid(), docDate: TODAY, fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor });

      const refusedToAll = async () => {
        for (const made of [inTrip, outside]) {
          await kit.refused(await putJson(app, `/api/exchanges/${made.id}`, edit("1"), company.owner), 403, "forbidden");
          await kit.refused(await postJson(app, `/api/exchanges/${made.id}/cancel`, undefined, company.owner), 403, "forbidden");
          await kit.refused(await postJson(app, `/api/exchanges/${made.id}/cancel`, { currentDocumentId: made.documentId }, company.owner), 403, "forbidden");
          for (const cookie of [company.office, colleague.cookie]) {
            await kit.refused(await putJson(app, `/api/exchanges/${made.id}`, edit("1"), cookie), 403, "forbidden");
            await kit.refused(await postJson(app, `/api/exchanges/${made.id}/cancel`, undefined, cookie), 403, "forbidden");
          }
          // The owner has no way through the driver's own routes either.
          await kit.refused(await kit.putExchange(company.owner, made.id, kit.exchangeEdit(made, { toAmountMinor: "1" })), 403, "forbidden");
          await kit.refused(await kit.cancelExchange(company.owner, made.id, made.documentId), 403, "forbidden");
        }
        // An exchange that is not there is refused him the same way: the route is not his.
        await kit.refused(await putJson(app, `/api/exchanges/${uuid()}`, edit("1"), company.owner), 403, "forbidden");
      };

      // On the road: the driver corrects his own, the owner does not; and he reads both.
      await refusedToAll();
      expect(await kit.exchangeRow(inTrip.id)).toMatchObject({ document_id: inTrip.documentId, to_amount_minor: "900000" });
      const own = kit.exchangeEdit(inTrip, { toAmountMinor: "905000" });
      await kit.ok(await kit.putExchange(onRoad.cookie, inTrip.id, own));
      expect((await kit.exchanges(company.owner, `?tripId=${trip.id}`)).exchanges).toMatchObject([{ id: inTrip.id, documentId: own.documentId, toAmountMinor: "905000" }]);
      expect((await kit.exchanges(company.owner, `?driverId=${atBase.id}`)).exchanges).toMatchObject([{ id: outside.id }]);

      // The driver closed the trip: he may not any more; the owner still may not; the admin may.
      await kit.closeTrip(trip.id);
      await kit.refused(await kit.putExchange(onRoad.cookie, inTrip.id, kit.exchangeEdit({ ...inTrip, documentId: own.documentId }, { toAmountMinor: "906000" })), 409, "locked");
      await refusedToAll();
      expect(await kit.exchangeRow(inTrip.id)).toMatchObject({ document_id: own.documentId, to_amount_minor: "905000" });
      expect(await kit.exchangeRow(outside.id)).toMatchObject({ document_id: outside.documentId, to_amount_minor: "900000" });
      const byAdmin = edit("910000");
      await kit.ok(await putJson(app, `/api/exchanges/${inTrip.id}`, byAdmin, company.admin));
      await kit.ok(await postJson(app, `/api/exchanges/${outside.id}/cancel`, undefined, company.admin));
      expect(await kit.exchangeRow(inTrip.id)).toMatchObject({ document_id: byAdmin.documentId, to_amount_minor: "910000" });
    });

    it("the lists of the owner: by driver, by trip, page by page, and nothing of another company", async () => {
      const lister = await kit.newDriver(company, "Много");
      const made = [];
      for (let index = 0; index < 5; index++) made.push(await kit.exchange(lister, { toAmountMinor: String(900000 + index * 1000) }));

      const first = await kit.exchanges(company.owner, `?driverId=${lister.id}&limit=2`);
      expect(first.exchanges.map((item) => item.id)).toEqual([made[4]!.id, made[3]!.id]);
      expect(first.totals.count).toBe(5);
      const second = await kit.exchanges(company.owner, `?driverId=${lister.id}&limit=2&before=${first.nextBefore}`);
      expect(second.exchanges.map((item) => item.id)).toEqual([made[2]!.id, made[1]!.id]);
      const third = await kit.exchanges(company.owner, `?driverId=${lister.id}&limit=2&before=${second.nextBefore}`);
      expect(third.exchanges.map((item) => item.id)).toEqual([made[0]!.id]);
      expect(third.nextBefore).toBeNull();
      // The driver's own list pages the same way.
      const mine = await kit.myExchanges(lister.cookie, "?limit=3");
      expect(mine.exchanges.map((item) => item.id)).toEqual([made[4]!.id, made[3]!.id, made[2]!.id]);
      expect((await kit.myExchanges(lister.cookie, `?limit=3&before=${mine.nextBefore}`)).exchanges.map((item) => item.id)).toEqual([made[1]!.id, made[0]!.id]);

      await kit.refused(await get(app, "/api/exchanges?limit=500", company.owner), 400, "bad_request");
      await kit.refused(await get(app, "/api/exchanges?before=2026-02-30:1", company.owner), 400, "bad_request");
      await kit.refused(await get(app, "/api/exchanges?clientId=1", company.owner), 400, "bad_request");

      // Another company: its admin sees none of these, and changes none of them.
      const stranger = await kit.newCompany("Stranger");
      expect((await kit.exchanges(stranger.owner)).exchanges).toEqual([]);
      expect((await kit.exchanges(stranger.owner, `?driverId=${lister.id}`)).exchanges).toEqual([]);
      const edit = { documentId: uuid(), docDate: TODAY, fromCurrency: "USD", fromAmountMinor: "1", toCurrency: "RUB", toAmountMinor: "1000" };
      await kit.refused(await putJson(app, `/api/exchanges/${made[0]!.id}`, edit, stranger.admin), 404, "not_found");
      await kit.refused(await postJson(app, `/api/exchanges/${made[0]!.id}/cancel`, undefined, stranger.admin), 404, "not_found");
      expect((await kit.exchangeRow(made[0]!.id))!.document_id).toBe(made[0]!.documentId);
    });
  });
});
