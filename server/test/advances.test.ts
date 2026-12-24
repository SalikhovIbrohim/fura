import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, advancesKit, noonOf, type Advance, type Company, type Driver, type Movement, type MyAdvance } from "./helpers/advances.js";
import { get, patchJson, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const NIL = "00000000-0000-0000-0000-000000000000";

type Operation = {
  id: string;
  kind: string;
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  advanceId: string | null;
  driver: { id: number; name: string } | null;
  hiddenAt: string | null;
  replacedBy: string | null;
  reverses: { id: string; kind: string } | null;
};

describe("advances and the driver's wallet", () => {
  let app: TestApp;
  let kit: ReturnType<typeof advancesKit>;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = advancesKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  const operations = async (company: Company, query = ""): Promise<Operation[]> => (await kit.ok<{ operations: Operation[] }>(await get(app, `/api/cash/operations${query}`, company.owner))).operations;

  describe("the worked example of the data model: an advance that is not in dollars", () => {
    it("10 000 000.00 soums issued at 12 500 and confirmed three days later at 12 800: the wallet has them at 800.00, and nothing is left on the way", async () => {
      const company = await kit.newCompany("Example", [
        ["UZS", "2026-11-23", "12500"],
        ["UZS", "2026-11-26", "12800"],
      ]);
      const driver = await kit.newDriver(company, "Сардор");

      app.setNow(noonOf("2026-11-23"));
      const body = await kit.issue(company, driver.id, { docDate: "2026-11-23", currency: "UZS", amountMinor: "1000000000" });
      expect(await kit.linesOf(body.documentId)).toEqual([
        { account: "advance_pending", currency: "UZS", amount: "1000000000", rate: "12500.00000000", usd: "80000", driver: driver.id },
        { account: "cash", currency: "UZS", amount: "-1000000000", rate: "12500.00000000", usd: "-80000", driver: null },
      ]);
      // Issued, and not in the wallet yet.
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ UZS: ["1000000000", "80000"] });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({});

      // Three days later the driver confirms; the rate of the day is 12 800 by now.
      app.setNow(NOON);
      const confirmId = uuid();
      const confirmed = await kit.ok<{ advance: MyAdvance }>(await kit.confirm(driver.cookie, body.id, confirmId), 201);
      expect(confirmed.advance).toMatchObject({ id: body.id, status: "confirmed", currency: "UZS", amountMinor: "1000000000", issuedOn: "2026-11-23" });

      // Both lines carry the rate and the cents of the issue, not 12 800 and 781.25.
      expect(await kit.linesOf(confirmId)).toEqual([
        { account: "driver_wallet", currency: "UZS", amount: "1000000000", rate: "12500.00000000", usd: "80000", driver: driver.id },
        { account: "advance_pending", currency: "UZS", amount: "-1000000000", rate: "12500.00000000", usd: "-80000", driver: driver.id },
      ]);
      expect(await kit.documentOf(confirmId)).toMatchObject({ kind: "advance_confirm", doc_date: TODAY, value_date: "2026-11-23", hidden: false, created_by: driver.userId });

      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["1000000000", "80000"] });
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ UZS: ["0", "0"] });
      expect(await kit.totals(company.id, "cash")).toEqual({ UZS: ["-1000000000", "-80000"] });

      // The wallet as the API shows it: carried at 800.00, worth 781.25 at the rate of today.
      const page = await kit.driverPage(company, driver.id);
      expect(page.wallet).toEqual({
        balances: [{ currency: "UZS", amountMinor: "1000000000", usdMinor: "80000", todayUsdMinor: "78125", negative: false }],
        pending: [],
        netUsdMinor: "78125",
        carryingUsdMinor: "80000",
        pendingUsdMinor: "0",
        overdrawn: false,
      });
      expect(page.advances).toEqual([]);
      await kit.checkInvariant(company.id);
    });

    it("an amount that does not divide evenly is moved with the very cents of the issue, whatever the rate of the day would have made of it", async () => {
      const company = await kit.newCompany("Uneven", [
        ["UZS", "2026-11-23", "12650.5"],
        ["UZS", "2026-11-26", "12651.5"],
        ["RUB", "2026-11-23", "95.37"],
        ["RUB", "2026-11-26", "91.02"],
      ]);
      const driver = await kit.newDriver(company, "Неровный");
      app.setNow(noonOf("2026-11-23"));
      // 1 234 567.89 soums at 12 650.5 are 97.5904...; 33.33 roubles at 95.37 are 0.3494...
      const soums = await kit.issue(company, driver.id, { docDate: "2026-11-23", currency: "UZS", amountMinor: "123456789" });
      const roubles = await kit.issue(company, driver.id, { docDate: "2026-11-23", currency: "RUB", amountMinor: "3333" });
      app.setNow(NOON);
      const [first, second] = [uuid(), uuid()];
      await kit.ok(await kit.confirm(driver.cookie, soums.id, first), 201);
      await kit.ok(await kit.confirm(driver.cookie, roubles.id, second), 201);

      expect((await kit.linesOf(first)).map((line) => [line.account, line.amount, line.rate, line.usd])).toEqual([
        ["driver_wallet", "123456789", "12650.50000000", "9759"],
        ["advance_pending", "-123456789", "12650.50000000", "-9759"],
      ]);
      expect((await kit.linesOf(second)).map((line) => [line.account, line.amount, line.rate, line.usd])).toEqual([
        ["driver_wallet", "3333", "95.37000000", "35"],
        ["advance_pending", "-3333", "95.37000000", "-35"],
      ]);
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ RUB: ["0", "0"], UZS: ["0", "0"] });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["3333", "35"], UZS: ["123456789", "9759"] });
      // At today's rates the same money is 97.58 and 0.37: a figure for the screen, not of the journal.
      expect((await kit.driverPage(company, driver.id)).wallet).toMatchObject({ netUsdMinor: String(9758 + 37), carryingUsdMinor: String(9759 + 35) });
      await kit.checkInvariant(company.id);
    });
  });

  describe("issuing", () => {
    let company: Company;
    let driver: Driver;

    beforeAll(async () => {
      company = await kit.newCompany("Issue");
      driver = await kit.newDriver(company, "Азиз");
    });

    it("records the advance, takes the money out of the cash desk, and leaves it waiting for the driver", async () => {
      const body = kit.advanceBody(driver.id, { amountMinor: "70000" });
      const before = (await kit.totals(company.id, "cash")).USD?.[0] ?? "0";

      const answer = await kit.ok<{ advance: Advance }>(await kit.postAdvance(company.owner, body), 201);

      expect(answer.advance).toEqual({
        id: body.id,
        documentId: body.documentId,
        driver: { id: driver.id, name: "Азиз" },
        trip: null,
        docDate: TODAY,
        currency: "USD",
        amountMinor: "70000",
        usdMinor: "70000",
        status: "pending",
        deniedAt: null,
        issuedAt: NOON.toISOString(),
        issuedBy: "Владелец",
        confirmedAt: null,
        confirmedBy: null,
        cancelledAt: null,
      });
      expect(await kit.documentOf(body.documentId)).toMatchObject({ kind: "advance_issue", doc_date: TODAY, trip_id: null, truck_id: null, hidden: false, created_by: company.ownerUserId });
      expect(await kit.rowOf(body.id)).toEqual({ driver_id: driver.id, trip_id: null, amount_minor: "70000", currency_code: "USD", issue_document_id: body.documentId, confirm_document_id: null, confirmed: false, confirmed_by: null });
      expect(BigInt((await kit.totals(company.id, "cash")).USD![0]) - BigInt(before)).toBe(-70000n);
      // The mirrors are told of it, as of every document.
      expect(await app.query("SELECT channel, event FROM outbox_messages WHERE document_id = $1 ORDER BY channel", [body.documentId])).toEqual([
        { channel: "sheets", event: "created" },
        { channel: "telegram", event: "created" },
      ]);
      // The driver sees it waiting, with who handed it out; his wallet does not have it yet.
      const mine = await kit.myWallet(driver.cookie);
      expect(mine.advances.find((advance) => advance.id === body.id)).toEqual({ id: body.id, issueDocumentId: body.documentId, currency: "USD", amountMinor: "70000", status: "pending", issuedOn: TODAY, issuedAt: NOON.toISOString(), issuedBy: "Владелец", confirmedAt: null, denied: false, tripNumber: null });
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
    });

    it("is listed by the cash desk with the driver's name, as money that went out", async () => {
      const body = await kit.issue(company, driver.id, { currency: "UZS", amountMinor: "640000000" });
      const listed = (await operations(company)).find((operation) => operation.id === body.documentId);
      expect(listed).toMatchObject({ kind: "advance_issue", docDate: TODAY, currency: "UZS", amountMinor: "-640000000", usdMinor: "-50000", advanceId: body.id, driver: { id: driver.id, name: "Азиз" } });
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
    });

    it("ties the advance to the trip the driver is on the road with when no trip is named, and to no trip when that is said", async () => {
      const roadDriver = await kit.newDriver(company, "В пути");
      const trip = await kit.newTrip(company, roadDriver.id);

      const auto = await kit.issue(company, roadDriver.id);
      expect((await kit.advanceOf(company, auto.id))!.trip).toEqual({ id: trip.id, number: trip.number });
      expect(await kit.documentOf(auto.documentId)).toMatchObject({ trip_id: trip.id, truck_id: trip.truckId });
      expect((await kit.rowOf(auto.id))!.trip_id).toBe(trip.id);

      const none = await kit.issue(company, roadDriver.id, { tripId: null });
      expect((await kit.advanceOf(company, none.id))!.trip).toBeNull();
      expect(await kit.documentOf(none.documentId)).toMatchObject({ trip_id: null, truck_id: null });

      // The driver sees the number of the trip, and his trip on the road.
      expect((await kit.myWallet(roadDriver.cookie)).advances.map((advance) => [advance.id, advance.tripNumber])).toEqual([
        [auto.id, trip.number],
        [none.id, null],
      ]);
      expect(await kit.myDriver(roadDriver.cookie)).toEqual({ today: TODAY, settlement: null, driver: { id: roadDriver.id, name: "В пути" }, trip: { id: trip.id, number: trip.number, truckPlate: trip.plate, startedOn: TODAY, odometerStartKm: null }, nextTrip: null });
    });

    it("takes a trip of the driver that is created or on the road, and no other", async () => {
      const first = await kit.newDriver(company, "Первый");
      const second = await kit.newDriver(company, "Второй");
      const created = await kit.newTrip(company, first.id, false);
      const others = await kit.newTrip(company, second.id);

      const named = await kit.issue(company, first.id, { tripId: created.id });
      expect((await kit.advanceOf(company, named.id))!.trip).toEqual({ id: created.id, number: created.number });
      // No trip on the road: an advance that names none has none.
      expect((await kit.advanceOf(company, (await kit.issue(company, first.id)).id))!.trip).toBeNull();

      // A trip of another driver, a trip that is closed, a trip that is not there.
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(first.id, { tripId: others.id })), 409, "trip_mismatch");
      await app.query("UPDATE trips SET status = 'in_transit', started_on = '2026-11-20' WHERE id = $1", [created.id]);
      await app.query("UPDATE trips SET status = 'closed_by_driver', closed_at = now() WHERE id = $1", [created.id]);
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(first.id, { tripId: created.id })), 409, "wrong_status");
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(first.id, { tripId: 999_999_999 })), 404, "not_found");
      expect(await kit.count("advances WHERE driver_id = $1", [first.id])).toBe(2);
    });

    it("keeps the trip of a created trip's driver: once an advance names it, the trip cannot be given to another driver", async () => {
      const first = await kit.newDriver(company, "Держит рейс");
      const second = await kit.newDriver(company, "Запасной");
      const trip = await kit.newTrip(company, first.id, false);
      await kit.issue(company, first.id, { tripId: trip.id });

      await kit.refused(await patchJson(app, `/api/trips/${trip.id}`, { driverId: second.id }, company.owner), 409, "trip_in_use");
    });

    it("refuses a driver that is switched off, is not there, or is another company's", async () => {
      const other = await kit.newCompany("Other issue");
      const foreign = await kit.newCard(other, "Чужой");
      const off = await kit.newCard(company, "Выключен");
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [off]);

      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(off)), 409, "inactive");
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(999_999_999)), 404, "not_found");
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(foreign)), 404, "not_found");
      expect(await kit.count("advances WHERE driver_id IN ($1, $2)", [off, foreign])).toBe(0);
    });

    it("refuses a currency that is switched off or unknown, a day that is not, a day ahead, and a currency without a rate", async () => {
      const bare = await kit.newCompany("Bare", []);
      const bareDriver = await kit.newCard(bare, "Без курса");
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'KZT'", [company.id]);

      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(driver.id, { currency: "KZT" })), 409, "inactive");
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(driver.id, { currency: "XXX" })), 400, "bad_request");
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(driver.id, { docDate: "2026-02-30" })), 400, "bad_request");
      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(driver.id, { docDate: "2026-11-27" })), 409, "future_date");
      await kit.refused(await kit.postAdvance(bare.owner, kit.advanceBody(bareDriver, { currency: "UZS" })), 409, "no_rate");
    });

    it("refuses what is no advance: no amount, an amount of nothing or below, a number, the nil id, a field nobody asked for", async () => {
      const good = kit.advanceBody(driver.id);
      const { amountMinor: _amount, ...withoutAmount } = good;
      const bad: object[] = [
        withoutAmount,
        { ...good, amountMinor: "0" },
        { ...good, amountMinor: "-5" },
        { ...good, amountMinor: 50000 },
        { ...good, amountMinor: "1.5" },
        { ...good, id: NIL },
        { ...good, documentId: NIL },
        { ...good, driverId: "1" },
        { ...good, tripId: "1" },
        { ...good, note: "на дорогу" },
      ];
      for (const body of bad) await kit.refused(await kit.postAdvance(company.owner, body), 400, "bad_request");
      expect(await kit.count("advances WHERE id = $1", [good.id])).toBe(0);
    });

    it("sent twice is recorded once; the same id with another content is refused and changes nothing", async () => {
      const body = kit.advanceBody(driver.id, { amountMinor: "12300" });
      const first = await kit.ok<{ advance: Advance }>(await kit.postAdvance(company.owner, body), 201);
      const second = await kit.ok<{ advance: Advance }>(await kit.postAdvance(company.owner, body), 200);

      expect(second.advance).toEqual(first.advance);
      expect(await kit.count("documents WHERE id = $1", [body.documentId])).toBe(1);
      expect(await kit.count("advances WHERE id = $1", [body.id])).toBe(1);

      // Another amount under the same ids; another advance on the same document; the same advance on another document.
      await kit.refused(await kit.postAdvance(company.owner, { ...body, amountMinor: "99900" }), 409, "id_conflict");
      await kit.refused(await kit.postAdvance(company.owner, { ...body, id: uuid() }), 409, "id_conflict");
      await kit.refused(await kit.postAdvance(company.owner, { ...body, documentId: uuid() }), 409, "id_conflict");
      // And nobody of another company learns anything from the ids.
      const other = await kit.newCompany("Other ids");
      const theirs = await kit.newCard(other, "Их водитель");
      await kit.refused(await kit.postAdvance(other.owner, { ...body, driverId: theirs }), 409, "id_conflict");
      expect((await kit.advanceOf(company, body.id))!.amountMinor).toBe("12300");
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
    });

    it("sent again after the driver's trip has started is still the same advance, without a trip", async () => {
      const late = await kit.newDriver(company, "Поздний");
      const body = kit.advanceBody(late.id);
      await kit.ok(await kit.postAdvance(company.owner, body), 201);
      await kit.newTrip(company, late.id);

      const again = await kit.ok<{ advance: Advance }>(await kit.postAdvance(company.owner, body), 200);
      expect(again.advance.trip).toBeNull();
    });

    it("sent six times at the same moment is one advance", async () => {
      const body = kit.advanceBody(driver.id, { amountMinor: "4400" });
      const answers = await Promise.all(Array.from({ length: 6 }, () => kit.postAdvance(company.owner, body)));

      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
      expect(await kit.count("advances WHERE id = $1", [body.id])).toBe(1);
      expect(await kit.count("entry_lines WHERE document_id = $1", [body.documentId])).toBe(2);
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
      await kit.checkInvariant(company.id);
    });
  });

  describe("correcting an advance that is not confirmed", () => {
    let company: Company;
    let driver: Driver;
    let second: Driver;

    beforeAll(async () => {
      company = await kit.newCompany("Correct");
      driver = await kit.newDriver(company, "Бахтиёр");
      second = await kit.newDriver(company, "Другой");
    });

    it("reverses the issue, writes a new one, and the advance says what the correction says", async () => {
      const trip = await kit.newTrip(company, second.id, false);
      const body = await kit.issue(company, driver.id, { amountMinor: "50000" });
      const edit = kit.advanceEdit(body, { driverId: second.id, tripId: trip.id, docDate: "2026-11-25", currency: "UZS", amountMinor: "625000000" });

      const answer = await kit.ok<{ advance: Advance }>(await kit.putAdvance(company.owner, body.id, edit));

      expect(answer.advance).toMatchObject({ id: body.id, documentId: edit.documentId, driver: { id: second.id }, trip: { id: trip.id }, docDate: "2026-11-25", currency: "UZS", amountMinor: "625000000", usdMinor: "50000", status: "pending" });
      expect(await kit.documentOf(body.documentId)).toMatchObject({ hidden: true, replaced_by: edit.documentId });
      expect(await kit.documentOf(edit.documentId)).toMatchObject({ kind: "advance_issue", doc_date: "2026-11-25", trip_id: trip.id, truck_id: trip.truckId, hidden: false });
      expect(await kit.rowOf(body.id)).toMatchObject({ driver_id: second.id, trip_id: trip.id, amount_minor: "625000000", currency_code: "UZS", issue_document_id: edit.documentId, confirm_document_id: null });
      // Nothing waits for the first driver any more; the second has it, at the rate of the new day (12 500).
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ USD: ["0", "0"] });
      expect(await kit.totals(company.id, "advance_pending", second.id)).toEqual({ UZS: ["625000000", "50000"] });
      expect((await kit.myWallet(driver.cookie)).advances).toEqual([]);
      expect((await kit.myWallet(second.cookie)).advances.map((advance) => advance.id)).toEqual([body.id]);
      // The history keeps what it said, and who changed it.
      const history = await app.query<{ user_id: number; before: { driver_id: number; amount_minor: number }; after: { driver_id: number; amount_minor: number } }>(
        "SELECT user_id::int AS user_id, before, after FROM audit_log WHERE table_name = 'advances' AND row_id = $1 AND before IS NOT NULL ORDER BY id",
        [body.id],
      );
      expect(history.map((entry) => [entry.user_id, entry.before.driver_id, entry.before.amount_minor, entry.after.driver_id, entry.after.amount_minor])).toEqual([[company.ownerUserId, driver.id, 50000, second.id, 625000000]]);
      // And the versions are in the history of the cash desk.
      const versions = await kit.ok<{ versions: Operation[] }>(await get(app, `/api/cash/documents/${edit.documentId}/history`, company.owner));
      expect(versions.versions.map((version) => [version.id, version.amountMinor, version.driver?.id, version.advanceId])).toEqual([
        [body.documentId, "-50000", driver.id, null],
        [edit.documentId, "-625000000", second.id, body.id],
      ]);
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
      await kit.checkInvariant(company.id);
    });

    it("writes nothing when nothing was changed, and the same correction sent twice is one correction", async () => {
      const body = await kit.issue(company, driver.id, { amountMinor: "30000" });
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);

      const same = await kit.ok<{ advance: Advance }>(await kit.putAdvance(company.owner, body.id, kit.advanceEdit(body)));
      expect(same.advance.documentId).toBe(body.documentId);
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);

      const edit = kit.advanceEdit(body, { amountMinor: "35000" });
      const first = await kit.ok<{ advance: Advance }>(await kit.putAdvance(company.owner, body.id, edit));
      const again = await kit.ok<{ advance: Advance }>(await kit.putAdvance(company.owner, body.id, edit));
      expect(again.advance).toEqual(first.advance);
      // A reversal and a new issue, once.
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents + 2);
      // The same id of a document with another content is another request.
      await kit.refused(await kit.putAdvance(company.owner, body.id, { ...edit, amountMinor: "36000" }), 409, "id_conflict");
      // An id that is taken by another document is no id for a correction.
      await kit.refused(await kit.putAdvance(company.owner, body.id, { ...edit, documentId: body.documentId, amountMinor: "37000" }), 409, "id_conflict");
      expect((await kit.advanceOf(company, body.id))!.amountMinor).toBe("35000");
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
    });

    it("asks again only for what the correction changes: the amount of an advance of a driver switched off since can still be corrected", async () => {
      const leaving = await kit.newCard(company, "Уходит");
      const body = await kit.issue(company, leaving, { amountMinor: "20000" });
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [leaving]);

      await kit.ok(await kit.putAdvance(company.owner, body.id, kit.advanceEdit(body, { amountMinor: "25000" })));
      // But it is not moved to a driver that is switched off, or to a trip of another driver.
      const off = await kit.newCard(company, "Выключен");
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [off]);
      const trip = await kit.newTrip(company, second.id, false);
      await kit.refused(await kit.putAdvance(company.owner, body.id, kit.advanceEdit(body, { driverId: off })), 409, "inactive");
      await kit.refused(await kit.putAdvance(company.owner, body.id, kit.advanceEdit(body, { tripId: trip.id })), 409, "trip_mismatch");
      expect((await kit.advanceOf(company, body.id))!).toMatchObject({ amountMinor: "25000", driver: { id: leaving }, trip: null });
    });

    it("is refused for an advance that is confirmed, cancelled, not there, or another company's", async () => {
      const other = await kit.newCompany("Other correct");
      const confirmed = await kit.issued(company, driver, { amountMinor: "11000" });
      const cancelled = await kit.issue(company, driver.id, { amountMinor: "12000" });
      await kit.ok(await kit.cancelAdvance(company.owner, cancelled.id));

      await kit.refused(await kit.putAdvance(company.owner, confirmed.id, kit.advanceEdit(confirmed, { amountMinor: "1" })), 409, "confirmed");
      await kit.refused(await kit.putAdvance(company.owner, cancelled.id, kit.advanceEdit(cancelled, { amountMinor: "1" })), 409, "already_hidden");
      await kit.refused(await kit.putAdvance(company.owner, uuid(), kit.advanceEdit(cancelled)), 404, "not_found");
      await kit.refused(await kit.putAdvance(other.owner, confirmed.id, kit.advanceEdit(confirmed, { amountMinor: "1" })), 404, "not_found");
      expect((await kit.advanceOf(company, confirmed.id))!.amountMinor).toBe("11000");
    });
  });

  describe("cancelling", () => {
    let company: Company;
    let driver: Driver;

    beforeAll(async () => {
      company = await kit.newCompany("Cancel");
      driver = await kit.newDriver(company, "Вали");
    });

    it("reverses the issue: the money is back in the cash desk and nothing waits for the driver", async () => {
      const body = await kit.issue(company, driver.id, { currency: "RUB", amountMinor: "3000000" });
      expect(await kit.totals(company.id, "cash")).toEqual({ RUB: ["-3000000", "-31579"] });

      const answer = await kit.ok<{ advance: Advance }>(await kit.cancelAdvance(company.owner, body.id));

      expect(answer.advance).toMatchObject({ id: body.id, status: "cancelled", cancelledAt: NOON.toISOString() });
      expect(await kit.totals(company.id, "cash")).toEqual({ RUB: ["0", "0"] });
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ RUB: ["0", "0"] });
      expect((await kit.myWallet(driver.cookie)).advances).toEqual([]);
      // It is out of the list of those that stand, and among the cancelled ones.
      expect((await kit.advances(company)).advances.map((advance) => advance.id)).not.toContain(body.id);
      expect((await kit.advances(company, "?status=cancelled")).advances.map((advance) => advance.id)).toContain(body.id);
      // A second cancellation finds it cancelled.
      await kit.refused(await kit.cancelAdvance(company.owner, body.id), 409, "already_hidden");
      await kit.refused(await kit.cancelAdvance(company.owner, uuid()), 404, "not_found");
      await kit.checkInvariant(company.id);
    });

    it("from the list of the cash desk follows the same rule: a waiting advance is cancelled, a confirmed one is not", async () => {
      const waiting = await kit.issue(company, driver.id, { amountMinor: "8000" });
      const confirmed = await kit.issued(company, driver, { amountMinor: "9000" });
      const cancel = (documentId: string) => postJson(app, `/api/cash/documents/${documentId}/cancel`, undefined, company.owner);

      const answer = await kit.ok<{ operation: Operation }>(await cancel(waiting.documentId));
      expect(answer.operation).toMatchObject({ id: waiting.documentId, kind: "advance_issue" });
      expect(answer.operation.hiddenAt).not.toBeNull();
      expect((await kit.advanceOf(company, waiting.id))!.status).toBe("cancelled");

      await kit.refused(await cancel(confirmed.documentId), 409, "confirmed");
      expect((await kit.advanceOf(company, confirmed.id))!.status).toBe("confirmed");
      // A confirmation is not an operation of the cash desk at all.
      await kit.refused(await cancel(confirmed.confirmId), 404, "not_found");
      expect(await kit.documentOf(confirmed.confirmId)).toMatchObject({ hidden: false });
    });

    it("of an earlier version of a corrected advance, from the list of the cash desk, cancels nothing", async () => {
      const body = await kit.issue(company, driver.id, { amountMinor: "6000" });
      const edit = kit.advanceEdit(body, { amountMinor: "6500" });
      await kit.ok(await kit.putAdvance(company.owner, body.id, edit));

      await kit.refused(await postJson(app, `/api/cash/documents/${body.documentId}/cancel`, undefined, company.owner), 409, "already_hidden");
      expect((await kit.advanceOf(company, body.id))!).toMatchObject({ status: "pending", amountMinor: "6500" });
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
    });
  });

  describe("the driver's confirmation", () => {
    let company: Company;
    let driver: Driver;

    beforeAll(async () => {
      company = await kit.newCompany("Confirm");
      driver = await kit.newDriver(company, "Гайрат");
    });

    it("puts the advance into the wallet, in the driver's name, and is shown to both sides", async () => {
      const body = await kit.issue(company, driver.id, { amountMinor: "45000" });
      const confirmId = uuid();
      const later = new Date(NOON.getTime() + 5 * 60 * 1000);
      app.setNow(later);

      const answer = await kit.ok<{ advance: MyAdvance }>(await kit.confirm(driver.cookie, body.id, confirmId), 201);
      app.setNow(NOON);

      expect(answer.advance).toEqual({ id: body.id, issueDocumentId: body.documentId, currency: "USD", amountMinor: "45000", status: "confirmed", issuedOn: TODAY, issuedAt: NOON.toISOString(), issuedBy: "Владелец", confirmedAt: later.toISOString(), denied: false, tripNumber: null });
      expect(await kit.rowOf(body.id)).toMatchObject({ confirm_document_id: confirmId, confirmed: true, confirmed_by: driver.userId });
      expect(await kit.advanceOf(company, body.id)).toMatchObject({ status: "confirmed", confirmedAt: later.toISOString(), confirmedBy: "Гайрат" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ USD: ["45000", "45000"] });
      // The wallet, and what moved in it, on both screens.
      const mine = await kit.myWallet(driver.cookie);
      expect(mine.wallet).toEqual({ balances: [{ currency: "USD", amountMinor: "45000", usdMinor: "45000", todayUsdMinor: "45000", negative: false }], pending: [], netUsdMinor: "45000", carryingUsdMinor: "45000", pendingUsdMinor: "0", overdrawn: false });
      expect(mine.advances).toEqual([]);
      const movement: Movement = { documentId: confirmId, kind: "advance_confirm", docDate: TODAY, currency: "USD", amountMinor: "45000", usdMinor: "45000", trip: null, expenseId: null, category: null, exchangeId: null, createdAt: later.toISOString(), createdBy: "Гайрат" };
      expect(mine.movements).toEqual([movement]);
      expect((await kit.driverPage(company, driver.id)).movements).toEqual([movement]);
      // The mirrors hear of the confirmation too.
      expect(await kit.count("outbox_messages WHERE document_id = $1 AND event = 'created'", [confirmId])).toBe(2);
      await kit.checkInvariant(company.id);
    });

    it("twice, with the same document or another, is one confirmation: the second answers what stands", async () => {
      const body = await kit.issue(company, driver.id, { amountMinor: "1000" });
      const confirmId = uuid();
      const first = await kit.ok<{ advance: MyAdvance }>(await kit.confirm(driver.cookie, body.id, confirmId), 201);

      const same = await kit.ok<{ advance: MyAdvance }>(await kit.confirm(driver.cookie, body.id, confirmId), 200);
      const other = await kit.ok<{ advance: MyAdvance }>(await kit.confirm(driver.cookie, body.id, uuid()), 200);

      expect(same.advance).toEqual(first.advance);
      expect(other.advance).toEqual(first.advance);
      expect((await kit.rowOf(body.id))!.confirm_document_id).toBe(confirmId);
      expect(await kit.count("documents d JOIN entry_lines l ON l.document_id = d.id WHERE d.kind = 'advance_confirm' AND l.account = 'driver_wallet' AND l.amount_minor = 1000 AND d.company_id = $1", [company.id])).toBe(1);
    });

    it("after a cancellation is refused, and a cancellation or a correction after a confirmation is refused", async () => {
      const cancelled = await kit.issue(company, driver.id, { amountMinor: "2000" });
      await kit.ok(await kit.cancelAdvance(company.owner, cancelled.id));
      const wallet = await kit.totals(company.id, "driver_wallet", driver.id);

      await kit.refused(await kit.confirm(driver.cookie, cancelled.id), 409, "advance_cancelled");
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual(wallet);

      const confirmed = await kit.issued(company, driver, { amountMinor: "3000" });
      await kit.refused(await kit.cancelAdvance(company.owner, confirmed.id), 409, "confirmed");
      await kit.refused(await kit.cancelAdvance(company.admin, confirmed.id), 409, "confirmed");
      await kit.refused(await kit.putAdvance(company.owner, confirmed.id, kit.advanceEdit(confirmed, { amountMinor: "3500" })), 409, "confirmed");
      expect(await kit.documentOf(confirmed.documentId)).toMatchObject({ hidden: false });
      await kit.checkInvariant(company.id);
    });

    it("is of the issue the driver was shown: an advance corrected behind a card that is still on his screen is not confirmed until he has seen it", async () => {
      // The owner hands out 500.00, and the driver opens his wallet: the card says 500.00.
      const body = await kit.issue(company, driver.id, { amountMinor: "50000" });
      const [card] = (await kit.myWallet(driver.cookie)).advances.filter((advance) => advance.id === body.id);
      expect(card).toMatchObject({ amountMinor: "50000", issueDocumentId: body.documentId });
      // The owner corrects it to 5 000.00 while the card is on the screen, and the driver presses "received" on what he sees.
      const edit = kit.advanceEdit(body, { amountMinor: "500000" });
      await kit.ok(await kit.putAdvance(company.owner, body.id, edit));
      const wallet = await kit.totals(company.id, "driver_wallet", driver.id);
      const confirmId = uuid();

      await kit.refused(await kit.confirm(driver.cookie, body.id, confirmId, card!.issueDocumentId), 409, "advance_changed");

      // Nothing was confirmed: no document, the wallet as it was, the 5 000.00 still waiting for his word.
      expect(await kit.documentOf(confirmId)).toBeUndefined();
      expect(await kit.rowOf(body.id)).toMatchObject({ amount_minor: "500000", confirmed: false, confirm_document_id: null });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual(wallet);
      // An id that is no issue of this advance at all confirms nothing either.
      await kit.refused(await kit.confirm(driver.cookie, body.id, uuid(), uuid()), 409, "advance_changed");
      // The screen read again shows what the advance says now, and that is what he confirms.
      const [fresh] = (await kit.myWallet(driver.cookie)).advances.filter((advance) => advance.id === body.id);
      expect(fresh).toMatchObject({ amountMinor: "500000", issueDocumentId: edit.documentId });
      const confirmed = await kit.ok<{ advance: MyAdvance }>(await kit.confirm(driver.cookie, body.id, confirmId, fresh!.issueDocumentId), 201);
      expect(confirmed.advance).toMatchObject({ status: "confirmed", amountMinor: "500000" });
      // Once it is confirmed the old card answers what stands, as any repeat does: nothing more is written.
      await kit.ok(await kit.confirm(driver.cookie, body.id, uuid(), card!.issueDocumentId), 200);
      expect(await kit.count("documents WHERE company_id = $1 AND kind = 'advance_confirm' AND id = $2", [company.id, confirmId])).toBe(1);
      await kit.checkInvariant(company.id);
      // Out of the way of the tests that follow.
      await kit.ok(await kit.unconfirm(company.admin, body.id));
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
    });

    it("needs an id of a document that is free, and is no advance when the id in the path is not one", async () => {
      const body = await kit.issue(company, driver.id, { amountMinor: "2500" });

      await kit.refused(await kit.confirm(driver.cookie, body.id, body.documentId), 409, "id_conflict");
      await kit.refused(await postJson(app, `/api/me/advances/${body.id}/confirm`, {}, driver.cookie), 400, "bad_request");
      await kit.refused(await postJson(app, `/api/me/advances/${body.id}/confirm`, { documentId: NIL, issueDocumentId: body.documentId }, driver.cookie), 400, "bad_request");
      await kit.refused(await postJson(app, `/api/me/advances/${body.id}/confirm`, { documentId: uuid(), issueDocumentId: body.documentId, driverId: driver.id }, driver.cookie), 400, "bad_request");
      // Nor without the issue the driver was shown: a confirmation says what it confirms.
      await kit.refused(await postJson(app, `/api/me/advances/${body.id}/confirm`, { documentId: uuid() }, driver.cookie), 400, "bad_request");
      await kit.refused(await postJson(app, `/api/me/advances/${body.id}/confirm`, { documentId: uuid(), issueDocumentId: NIL }, driver.cookie), 400, "bad_request");
      await kit.refused(await kit.confirm(driver.cookie, "not-an-id"), 400, "bad_request");
      await kit.refused(await kit.confirm(driver.cookie, uuid()), 404, "not_found");
      expect((await kit.rowOf(body.id))!.confirmed).toBe(false);
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
    });

    it("is taken back by the admin alone: the advance waits again, can be cancelled, and the old confirmation never comes back", async () => {
      const company = await kit.newCompany("Unconfirm");
      const driver = await kit.newDriver(company, "Дилшод");
      const body = await kit.issued(company, driver, { currency: "UZS", amountMinor: "256000000" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["256000000", "20000"] });

      await kit.refused(await kit.unconfirm(company.owner, body.id), 403, "forbidden");
      const answer = await kit.ok<{ advance: Advance }>(await kit.unconfirm(company.admin, body.id));

      expect(answer.advance).toMatchObject({ id: body.id, status: "pending", confirmedAt: null, confirmedBy: null });
      expect(await kit.rowOf(body.id)).toMatchObject({ confirm_document_id: null, confirmed: false, confirmed_by: null });
      expect(await kit.documentOf(body.confirmId)).toMatchObject({ hidden: true });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["0", "0"] });
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ UZS: ["256000000", "20000"] });
      expect((await kit.myWallet(driver.cookie)).advances.map((advance) => advance.id)).toEqual([body.id]);
      expect((await kit.myWallet(driver.cookie)).movements).toEqual([]);
      // Who took it back is in the history.
      expect(await app.query("SELECT user_id::int AS user_id FROM audit_log WHERE table_name = 'advances' AND row_id = $1 AND (before ->> 'confirm_document_id') IS NOT NULL AND (after ->> 'confirm_document_id') IS NULL", [body.id])).toEqual([{ user_id: company.adminUserId }]);
      await kit.refused(await kit.unconfirm(company.admin, body.id), 409, "not_confirmed");
      await kit.refused(await kit.unconfirm(company.admin, uuid()), 404, "not_found");

      // The driver's app sends the old confirmation again: its id is taken, by a document that was reversed.
      await kit.refused(await kit.confirm(driver.cookie, body.id, body.confirmId), 409, "id_conflict");
      expect((await kit.rowOf(body.id))!.confirmed).toBe(false);
      // A new one is a new confirmation; taken back again, the mistaken issue is cancelled.
      const again = uuid();
      await kit.ok(await kit.confirm(driver.cookie, body.id, again), 201);
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["256000000", "20000"] });
      await kit.ok(await kit.unconfirm(company.admin, body.id));
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));

      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["0", "0"] });
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ UZS: ["0", "0"] });
      expect(await kit.totals(company.id, "cash")).toEqual({ UZS: ["0", "0"] });
      await kit.refused(await kit.confirm(driver.cookie, body.id), 409, "advance_cancelled");
      await kit.checkInvariant(company.id);
    });

    it("is taken back whatever the wallet holds: money that is spent already leaves the wallet below zero", async () => {
      const company = await kit.newCompany("Unconfirm below zero");
      const driver = await kit.newDriver(company, "Минус");
      const body = await kit.issued(company, driver, { amountMinor: "50000" });
      await kit.giveBack(company, driver.id, { amountMinor: "30000" });

      await kit.ok(await kit.unconfirm(company.admin, body.id));

      expect((await kit.driverPage(company, driver.id)).wallet).toEqual({
        balances: [{ currency: "USD", amountMinor: "-30000", usdMinor: "-30000", todayUsdMinor: "-30000", negative: true }],
        pending: [{ currency: "USD", amountMinor: "50000", usdMinor: "50000" }],
        netUsdMinor: "-30000",
        carryingUsdMinor: "-30000",
        pendingUsdMinor: "50000",
        overdrawn: true,
      });
      await kit.checkInvariant(company.id);
    });
  });

  describe("at the same moment", () => {
    let company: Company;
    let driver: Driver;

    beforeAll(async () => {
      company = await kit.newCompany("Races");
      driver = await kit.newDriver(company, "Быстрый");
    });

    it("a confirmation and a cancellation of one advance, twenty times: exactly one of the two happens, and the books agree with it", async () => {
      const outcomes = new Set<string>();
      for (let round = 0; round < 20; round++) {
        const body = await kit.issue(company, driver.id, { currency: round % 2 === 0 ? "USD" : "UZS", amountMinor: String(100000 + round) });
        const confirmId = uuid();
        const wallet = await kit.totals(company.id, "driver_wallet", driver.id);
        const cash = await kit.totals(company.id, "cash");

        // The cancellation starts a moment later in some rounds, so that now one of the two gets there first, now the other.
        const [confirmed, cancelled] = await Promise.all([kit.confirm(driver.cookie, body.id, confirmId), new Promise((resolve) => setTimeout(resolve, round % 4)).then(() => kit.cancelAdvance(company.owner, body.id))]);

        const row = (await kit.rowOf(body.id))!;
        const issue = (await kit.documentOf(body.documentId))!;
        if (confirmed.status === 201) {
          outcomes.add("confirmed");
          await kit.refused(cancelled, 409, "confirmed");
          expect(row).toMatchObject({ confirm_document_id: confirmId, confirmed: true });
          expect(issue.hidden).toBe(false);
          expect(await kit.documentOf(confirmId)).toMatchObject({ kind: "advance_confirm", hidden: false });
          // The cash desk is where the issue left it; the wallet has the advance.
          expect(await kit.totals(company.id, "cash")).toEqual(cash);
          expect(await kit.totals(company.id, "driver_wallet", driver.id)).not.toEqual(wallet);
        } else {
          outcomes.add("cancelled");
          await kit.refused(confirmed, 409, "advance_cancelled");
          expect(cancelled.status).toBe(200);
          expect(row).toMatchObject({ confirm_document_id: null, confirmed: false });
          expect(issue.hidden).toBe(true);
          // No confirmation was written, and the wallet is what it was.
          expect(await kit.documentOf(confirmId)).toBeUndefined();
          expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual(wallet);
        }
        await kit.checkInvariant(company.id);
      }
      // Which of the two wins is for the moment to say (both do, over twenty rounds, on any machine this ran on).
      expect([...outcomes].every((outcome) => outcome === "confirmed" || outcome === "cancelled")).toBe(true);
      // Nothing waits: every advance of these rounds went one way or the other.
      expect(Object.values(await kit.totals(company.id, "advance_pending", driver.id)).every(([amount, usd]) => amount === "0" && usd === "0")).toBe(true);
    });

    it("two confirmations of one advance, with two documents, twenty times: one is written, the other answers it", async () => {
      for (let round = 0; round < 20; round++) {
        const body = await kit.issue(company, driver.id, { amountMinor: String(7000 + round) });
        const ids = [uuid(), uuid()];
        const before = BigInt((await kit.totals(company.id, "driver_wallet", driver.id)).USD?.[0] ?? "0");

        const answers = await Promise.all(ids.map((id) => kit.confirm(driver.cookie, body.id, id)));

        expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201]);
        const bodies = (await Promise.all(answers.map((answer) => answer.json()))) as Array<{ advance: MyAdvance }>;
        expect(bodies[0]!.advance).toEqual(bodies[1]!.advance);
        const written = ids[answers.findIndex((answer) => answer.status === 201)]!;
        expect((await kit.rowOf(body.id))!.confirm_document_id).toBe(written);
        expect(await kit.count("documents WHERE id = ANY($1::uuid[])", [ids])).toBe(1);
        expect(BigInt((await kit.totals(company.id, "driver_wallet", driver.id)).USD![0]) - before).toBe(BigInt(7000 + round));
      }
      await kit.checkInvariant(company.id);
    });

    it("a confirmation and a correction of one advance, twenty times: the driver confirms what he was shown or nothing, never the corrected amount unseen", async () => {
      const outcomes = new Set<string>();
      for (let round = 0; round < 20; round++) {
        const body = await kit.issue(company, driver.id, { amountMinor: "20000" });
        const edit = kit.advanceEdit(body, { amountMinor: "21000" });
        const confirmId = uuid();

        // The correction starts a moment later in some rounds, so that now one of the two gets there first, now the other.
        const [confirmed, corrected] = await Promise.all([kit.confirm(driver.cookie, body.id, confirmId, body.documentId), new Promise((resolve) => setTimeout(resolve, round % 4)).then(() => kit.putAdvance(company.owner, body.id, edit))]);

        if (confirmed.status === 201) {
          // The confirmation got there first: it is of the 200.00 the driver was shown, and the correction is stopped.
          outcomes.add("confirmed");
          await kit.refused(corrected, 409, "confirmed");
          const [wallet] = await kit.linesOf(confirmId);
          expect(wallet).toMatchObject({ account: "driver_wallet", amount: "20000" });
          expect((await kit.rowOf(body.id))!).toMatchObject({ amount_minor: "20000", issue_document_id: body.documentId, confirm_document_id: confirmId });
          expect(await kit.documentOf(edit.documentId)).toBeUndefined();
        } else {
          // The correction got there first: the 210.00 nobody has shown the driver are not confirmed by a press on 200.00.
          outcomes.add("corrected");
          await kit.refused(confirmed, 409, "advance_changed");
          expect(corrected.status).toBe(200);
          expect((await kit.rowOf(body.id))!).toMatchObject({ amount_minor: "21000", issue_document_id: edit.documentId, confirm_document_id: null, confirmed: false });
          expect(await kit.documentOf(confirmId)).toBeUndefined();
        }
        await kit.checkInvariant(company.id);
      }
      expect([...outcomes].every((outcome) => outcome === "confirmed" || outcome === "corrected")).toBe(true);
    });
  });

  describe("a return to the cash desk", () => {
    let company: Company;
    let driver: Driver;

    beforeAll(async () => {
      company = await kit.newCompany("Return");
      driver = await kit.newDriver(company, "Жасур");
    });

    it("takes the money out of the wallet and into the cash desk, at the reference rate of its day", async () => {
      // 10 000 000.00 soums issued on the 20th at 12 500 (800.00), confirmed today.
      app.setNow(noonOf("2026-11-20"));
      const advance = await kit.issue(company, driver.id, { docDate: "2026-11-20", currency: "UZS", amountMinor: "1000000000" });
      app.setNow(NOON);
      await kit.ok(await kit.confirm(driver.cookie, advance.id), 201);

      // 4 000 000.00 of them come back today, when the rate is 12 800: 312.50.
      const body = kit.returnBody({ currency: "UZS", amountMinor: "400000000" });
      const answer = await kit.ok<{ movement: Movement }>(await kit.postReturn(company.owner, driver.id, body), 201);

      expect(answer.movement).toEqual({ documentId: body.documentId, kind: "wallet_return", docDate: TODAY, currency: "UZS", amountMinor: "-400000000", usdMinor: "-31250", trip: null, expenseId: null, category: null, exchangeId: null, createdAt: NOON.toISOString(), createdBy: "Владелец" });
      expect(await kit.linesOf(body.documentId)).toEqual([
        { account: "cash", currency: "UZS", amount: "400000000", rate: "12800.00000000", usd: "31250", driver: null },
        { account: "driver_wallet", currency: "UZS", amount: "-400000000", rate: "12800.00000000", usd: "-31250", driver: driver.id },
      ]);
      expect(await kit.documentOf(body.documentId)).toMatchObject({ kind: "wallet_return", doc_date: TODAY, trip_id: null });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["600000000", "48750"] });
      expect(await kit.totals(company.id, "cash")).toEqual({ UZS: ["-600000000", "-48750"] });
      // The driver sees it among what moved in his wallet, the newest first.
      expect((await kit.myWallet(driver.cookie)).movements.map((movement) => [movement.kind, movement.amountMinor])).toEqual([
        ["wallet_return", "-400000000"],
        ["advance_confirm", "1000000000"],
      ]);
      // The cash desk lists it as money that came in, with the driver.
      expect((await operations(company)).find((operation) => operation.id === body.documentId)).toMatchObject({ kind: "wallet_return", amountMinor: "400000000", usdMinor: "31250", advanceId: null, driver: { id: driver.id, name: "Жасур" } });

      // Sent twice it is one return; the same id for another amount or another driver is refused.
      expect((await kit.ok<{ movement: Movement }>(await kit.postReturn(company.owner, driver.id, body), 200)).movement).toEqual(answer.movement);
      await kit.refused(await kit.postReturn(company.owner, driver.id, { ...body, amountMinor: "1" }), 409, "id_conflict");
      const other = await kit.newCard(company, "Не он");
      await kit.refused(await kit.postReturn(company.owner, other, body), 409, "id_conflict");
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["600000000", "48750"] });
      await kit.checkInvariant(company.id);
    });

    it("is cancelled from the list of the cash desk, and the wallet has the money again", async () => {
      const fresh = await kit.newDriver(company, "Отмена возврата");
      await kit.issued(company, fresh, { amountMinor: "40000" });
      const body = await kit.giveBack(company, fresh.id, { amountMinor: "15000" });
      expect(await kit.totals(company.id, "driver_wallet", fresh.id)).toEqual({ USD: ["25000", "25000"] });

      await kit.ok(await postJson(app, `/api/cash/documents/${body.documentId}/cancel`, undefined, company.owner));

      expect(await kit.totals(company.id, "driver_wallet", fresh.id)).toEqual({ USD: ["40000", "40000"] });
      expect((await kit.myWallet(fresh.cookie)).movements.map((movement) => movement.kind)).toEqual(["advance_confirm"]);
      await kit.refused(await postJson(app, `/api/cash/documents/${body.documentId}/cancel`, undefined, company.owner), 409, "already_hidden");
    });

    it("is taken from any driver of the company, in use or not, whatever his wallet holds; and from no driver of another", async () => {
      const other = await kit.newCompany("Other return");
      const foreign = await kit.newCard(other, "Чужой");
      const left = await kit.newCard(company, "Ушёл");
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [left]);

      // Nothing in the wallet: it goes below zero, and that is shown, not refused.
      await kit.giveBack(company, left, { amountMinor: "5000" });
      expect((await kit.driverPage(company, left)).wallet).toMatchObject({ balances: [{ currency: "USD", amountMinor: "-5000", negative: true }], netUsdMinor: "-5000", overdrawn: true });

      await kit.refused(await kit.postReturn(company.owner, foreign, kit.returnBody()), 404, "not_found");
      await kit.refused(await kit.postReturn(company.owner, 999_999_999, kit.returnBody()), 404, "not_found");
      await kit.refused(await kit.postReturn(company.owner, left, kit.returnBody({ docDate: "2026-11-27" })), 409, "future_date");
      await kit.refused(await kit.postReturn(company.owner, left, kit.returnBody({ amountMinor: "0" })), 400, "bad_request");
      await kit.refused(await kit.postReturn(company.owner, left, { ...kit.returnBody(), driverId: left }), 400, "bad_request");
      expect(await kit.totals(other.id, "driver_wallet", foreign)).toEqual({});
    });
  });

  describe("the arithmetic of a wallet", () => {
    it("over advances and returns in three currencies is what a hand calculation says, below zero included", async () => {
      const company = await kit.newCompany("Arithmetic");
      const driver = await kit.newDriver(company, "Счётный");

      // The 20th: three advances. 500.00 dollars; 10 000 000.00 soums at 12 500 (800.00); 30 000.00 roubles at 100 (300.00).
      app.setNow(noonOf("2026-11-20"));
      const dollars = await kit.issue(company, driver.id, { docDate: "2026-11-20", currency: "USD", amountMinor: "50000" });
      const soums = await kit.issue(company, driver.id, { docDate: "2026-11-20", currency: "UZS", amountMinor: "1000000000" });
      const roubles = await kit.issue(company, driver.id, { docDate: "2026-11-20", currency: "RUB", amountMinor: "3000000" });
      // The 22nd: the driver confirms the dollars and the soums; the roubles wait.
      app.setNow(noonOf("2026-11-22"));
      await kit.ok(await kit.confirm(driver.cookie, dollars.id), 201);
      await kit.ok(await kit.confirm(driver.cookie, soums.id), 201);
      // The same day 2 000 000.00 soums come back, at 12 500: 160.00.
      await kit.giveBack(company, driver.id, { docDate: "2026-11-22", currency: "UZS", amountMinor: "200000000" });
      // Today: 600.00 dollars come back (100.00 more than he had), and 1 000.00 roubles he never had, at 95: 10.53.
      app.setNow(NOON);
      await kit.giveBack(company, driver.id, { currency: "USD", amountMinor: "60000" });
      await kit.giveBack(company, driver.id, { currency: "RUB", amountMinor: "100000" });

      // By hand. Dollars: 500.00 - 600.00 = -100.00. Soums: 10 000 000.00 - 2 000 000.00 = 8 000 000.00, carried at
      // 800.00 - 160.00 = 640.00 and worth 8 000 000 / 12 800 = 625.00 today. Roubles: -1 000.00, carried at -10.53
      // and worth -10.53 today. Waiting: 30 000.00 roubles at 300.00.
      const expected = {
        balances: [
          { currency: "USD", amountMinor: "-10000", usdMinor: "-10000", todayUsdMinor: "-10000", negative: true },
          { currency: "RUB", amountMinor: "-100000", usdMinor: "-1053", todayUsdMinor: "-1053", negative: true },
          { currency: "UZS", amountMinor: "800000000", usdMinor: "64000", todayUsdMinor: "62500", negative: false },
        ],
        pending: [{ currency: "RUB", amountMinor: "3000000", usdMinor: "30000" }],
        // -100.00 - 10.53 + 625.00 at today's rates; -100.00 - 10.53 + 640.00 as the journal carries it.
        netUsdMinor: "51447",
        carryingUsdMinor: "52947",
        pendingUsdMinor: "30000",
        overdrawn: false,
      };
      expect((await kit.driverPage(company, driver.id)).wallet).toEqual(expected);
      expect((await kit.myWallet(driver.cookie)).wallet).toEqual(expected);
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["-100000", "-1053"], USD: ["-10000", "-10000"], UZS: ["800000000", "64000"] });
      // The cash desk: -500.00 + 600.00 dollars; -10 000 000.00 + 2 000 000.00 soums (-800.00 + 160.00); -30 000.00 +
      // 1 000.00 roubles (-300.00 + 10.53).
      expect(await kit.totals(company.id, "cash")).toEqual({ RUB: ["-2900000", "-28947"], USD: ["10000", "10000"], UZS: ["-800000000", "-64000"] });

      // The list of the owner says the same of him.
      const listed = (await kit.wallets(company)).drivers.find((item) => item.driver.id === driver.id)!;
      expect(listed).toEqual({ driver: { id: driver.id, name: "Счётный", isActive: true, hasAccount: true, canConfirm: true, trip: null }, wallet: expected });

      // All the soums come back today, at 12 800: 625.00. The currency is not held any more, though the journal still
      // carries 640.00 - 625.00 = 15.00 on it until the wallet is revalued; and the wallet as a whole is below zero.
      await kit.giveBack(company, driver.id, { currency: "UZS", amountMinor: "800000000" });
      const after = (await kit.driverPage(company, driver.id)).wallet;
      expect(after).toEqual({
        balances: [
          { currency: "USD", amountMinor: "-10000", usdMinor: "-10000", todayUsdMinor: "-10000", negative: true },
          { currency: "RUB", amountMinor: "-100000", usdMinor: "-1053", todayUsdMinor: "-1053", negative: true },
        ],
        pending: [{ currency: "RUB", amountMinor: "3000000", usdMinor: "30000" }],
        netUsdMinor: "-11053",
        carryingUsdMinor: "-9553",
        pendingUsdMinor: "30000",
        overdrawn: true,
      });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["-100000", "-1053"], USD: ["-10000", "-10000"], UZS: ["0", "1500"] });
      const totals = (await kit.wallets(company)).totals;
      expect(totals).toEqual({ netUsdMinor: "-11053", pendingUsdMinor: "30000" });
      await kit.checkInvariant(company.id);
    });

    it("values the wallet at the rate in force today, which may be of an earlier day, and at the rate set today once there is one", async () => {
      const company = await kit.newCompany("Today", [["UZS", "2026-11-20", "12500"]]);
      const driver = await kit.newDriver(company, "Сегодня");
      await kit.issued(company, driver, { currency: "UZS", amountMinor: "1250000000" });

      // No rate of today: the rate of the 20th is in force, and the two figures agree.
      expect((await kit.driverPage(company, driver.id)).wallet).toMatchObject({ netUsdMinor: "100000", carryingUsdMinor: "100000" });
      // The admin sets today's rate: the wallet is worth less, the journal carries it as before.
      await kit.rate(company.id, "UZS", TODAY, "13000");
      expect((await kit.driverPage(company, driver.id)).wallet).toMatchObject({ netUsdMinor: "96154", carryingUsdMinor: "100000", balances: [{ currency: "UZS", usdMinor: "100000", todayUsdMinor: "96154" }] });
      expect(await kit.count("documents WHERE company_id = $1 AND kind = 'revaluation'", [company.id])).toBe(0);
    });
  });

  describe("a closed period", () => {
    it("takes no issue and no return dated in it", async () => {
      const company = await kit.newCompany("Closed");
      const driver = await kit.newDriver(company, "Закрыт");
      await app.query("UPDATE company_settings SET closed_through = '2026-10-31' WHERE company_id = $1", [company.id]);

      await kit.refused(await kit.postAdvance(company.owner, kit.advanceBody(driver.id, { docDate: "2026-10-31" })), 409, "period_closed");
      await kit.refused(await kit.postReturn(company.owner, driver.id, kit.returnBody({ docDate: "2026-10-15" })), 409, "period_closed");
      await kit.ok(await kit.postAdvance(company.owner, kit.advanceBody(driver.id, { docDate: "2026-11-01" })), 201);
      expect(await kit.count("advances WHERE company_id = $1", [company.id])).toBe(1);
      expect((await kit.wallets(company)).closedThrough).toBe("2026-10-31");
    });

    it("an advance issued before the closing date is confirmed on today's date and still moves at the value it was issued at", async () => {
      const company = await kit.newCompany("Closed confirm");
      const driver = await kit.newDriver(company, "До закрытия");
      // The 20th of October, at 12 000: 6 000 000.00 soums are 500.00 dollars.
      app.setNow(noonOf("2026-10-20"));
      const body = await kit.issue(company, driver.id, { docDate: "2026-10-20", currency: "UZS", amountMinor: "600000000" });
      app.setNow(NOON);
      await app.query("UPDATE company_settings SET closed_through = '2026-10-31' WHERE company_id = $1", [company.id]);

      const confirmId = uuid();
      await kit.ok(await kit.confirm(driver.cookie, body.id, confirmId), 201);

      expect(await kit.documentOf(confirmId)).toMatchObject({ kind: "advance_confirm", doc_date: TODAY, value_date: "2026-10-20" });
      expect((await kit.linesOf(confirmId)).map((line) => [line.account, line.amount, line.rate, line.usd])).toEqual([
        ["driver_wallet", "600000000", "12000.00000000", "50000"],
        ["advance_pending", "-600000000", "12000.00000000", "-50000"],
      ]);
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ UZS: ["0", "0"] });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["600000000", "50000"] });
      // Nothing of the closed month has changed: its only document is the issue.
      expect(await app.query("SELECT kind FROM documents WHERE company_id = $1 AND doc_date <= '2026-10-31'", [company.id])).toEqual([{ kind: "advance_issue" }]);

      // Taken back by the admin, the reversal is dated today too; then the issue of the closed month is cancelled, on today's date.
      await kit.ok(await kit.unconfirm(company.admin, body.id));
      await kit.ok(await kit.cancelAdvance(company.owner, body.id));
      expect(await app.query("SELECT kind, to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE company_id = $1 ORDER BY seq", [company.id])).toEqual([
        { kind: "advance_issue", day: "2026-10-20" },
        { kind: "advance_confirm", day: TODAY },
        { kind: "reversal", day: TODAY },
        { kind: "reversal", day: TODAY },
      ]);
      expect(await kit.totals(company.id, "cash")).toEqual({ UZS: ["0", "0"] });
      await kit.checkInvariant(company.id);
    });

    it("an advance of a closed period is corrected on today's date at the rates of its day, and keeps its day", async () => {
      const company = await kit.newCompany("Closed correct");
      const driver = await kit.newDriver(company, "Правка");
      app.setNow(noonOf("2026-10-20"));
      const body = await kit.issue(company, driver.id, { docDate: "2026-10-20", currency: "UZS", amountMinor: "600000000" });
      app.setNow(NOON);
      await app.query("UPDATE company_settings SET closed_through = '2026-10-31' WHERE company_id = $1", [company.id]);

      // Another day is refused; the same day with another amount lands on today, valued at 12 000.
      await kit.refused(await kit.putAdvance(company.owner, body.id, kit.advanceEdit(body, { docDate: "2026-11-10", amountMinor: "720000000" })), 409, "period_closed");
      const edit = kit.advanceEdit(body, { amountMinor: "720000000" });
      const answer = await kit.ok<{ advance: Advance }>(await kit.putAdvance(company.owner, body.id, edit));

      expect(answer.advance).toMatchObject({ docDate: TODAY, amountMinor: "720000000", usdMinor: "60000" });
      expect(await kit.documentOf(edit.documentId)).toMatchObject({ doc_date: TODAY, value_date: "2026-10-20" });
      // The driver confirms the corrected advance: 600.00 dollars, as issued.
      const confirmId = uuid();
      await kit.ok(await kit.confirm(driver.cookie, body.id, confirmId), 201);
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["720000000", "60000"] });
      expect(await kit.totals(company.id, "advance_pending", driver.id)).toEqual({ UZS: ["0", "0"] });
      await kit.checkInvariant(company.id);
    });
  });

  describe("the lists", () => {
    let company: Company;
    let first: Driver;
    let second: Driver;
    let bodies: { waiting: string; confirmed: string; cancelled: string; others: string };

    beforeAll(async () => {
      company = await kit.newCompany("Lists");
      first = await kit.newDriver(company, "Алишер");
      second = await kit.newDriver(company, "Бобур");
      app.setNow(noonOf("2026-11-24"));
      const confirmed = await kit.issued(company, first, { docDate: "2026-11-24", amountMinor: "10000" });
      app.setNow(noonOf("2026-11-25"));
      const cancelled = await kit.issue(company, first.id, { docDate: "2026-11-25", amountMinor: "20000" });
      await kit.ok(await kit.cancelAdvance(company.owner, cancelled.id));
      const others = await kit.issue(company, second.id, { docDate: "2026-11-25", currency: "UZS", amountMinor: "128000000" });
      app.setNow(NOON);
      const waiting = await kit.issue(company, first.id, { amountMinor: "30000" });
      bodies = { waiting: waiting.id, confirmed: confirmed.id, cancelled: cancelled.id, others: others.id };
    });

    it("of advances: those that stand, newest first; by driver, by status, and page by page", async () => {
      const ids = async (query = "") => (await kit.advances(company, query)).advances.map((advance) => advance.id);

      expect(await ids()).toEqual([bodies.waiting, bodies.others, bodies.confirmed]);
      expect(await ids(`?driverId=${first.id}`)).toEqual([bodies.waiting, bodies.confirmed]);
      expect(await ids("?status=pending")).toEqual([bodies.waiting, bodies.others]);
      expect(await ids("?status=confirmed")).toEqual([bodies.confirmed]);
      expect(await ids("?status=cancelled")).toEqual([bodies.cancelled]);
      expect(await ids(`?status=pending&driverId=${second.id}`)).toEqual([bodies.others]);

      const page = await kit.advances(company, "?limit=2");
      expect(page.advances.map((advance) => advance.id)).toEqual([bodies.waiting, bodies.others]);
      expect(page.nextBefore).toMatch(/^2026-11-25:\d+$/);
      const next = await kit.advances(company, `?limit=2&before=${page.nextBefore}`);
      expect(next).toMatchObject({ advances: [{ id: bodies.confirmed }], nextBefore: null });

      for (const query of ["?status=all", "?driverId=abc", "?limit=0", "?limit=201", "?before=yesterday", "?before=2026-02-30:5", "?company=1"]) {
        await kit.refused(await get(app, `/api/advances${query}`, company.owner), 400, "bad_request");
      }
    });

    it("of wallets: every driver in use with what he holds and what waits for him, and the totals", async () => {
      const off = await kit.newCard(company, "Выключен и пуст");
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [off]);
      const idle = await kit.newCard(company, "Ничего нет");
      const trip = await kit.newTrip(company, second.id);

      const list = await kit.wallets(company);

      expect(list).toMatchObject({ today: TODAY, closedThrough: null });
      expect(list.drivers.map((item) => [item.driver.name, item.driver.hasAccount, item.driver.trip?.id ?? null, item.wallet.netUsdMinor, item.wallet.pendingUsdMinor])).toEqual([
        ["Алишер", true, null, "10000", "30000"],
        // 1 280 000.00 soums issued on the 25th, at the rate in force that day (12 500): 102.40.
        ["Бобур", true, trip.id, "0", "10240"],
        ["Ничего нет", false, null, "0", "0"],
      ]);
      expect(list.drivers.map((item) => item.driver.id)).not.toContain(off);
      expect(list.drivers.find((item) => item.driver.id === idle)!.wallet).toEqual({ balances: [], pending: [], netUsdMinor: "0", carryingUsdMinor: "0", pendingUsdMinor: "0", overdrawn: false });
      expect(list.totals).toEqual({ netUsdMinor: "10000", pendingUsdMinor: "40240" });

      // A card that is switched off stays in the list while it holds something.
      await kit.giveBack(company, off, { amountMinor: "700" });
      expect((await kit.wallets(company)).drivers.find((item) => item.driver.id === off)).toMatchObject({ driver: { isActive: false }, wallet: { netUsdMinor: "-700", overdrawn: true } });
    });

    it("of a driver's page: the wallet, the advances that wait, and the movements page by page", async () => {
      const page = await kit.driverPage(company, first.id);
      expect(page).toMatchObject({ today: TODAY, closedThrough: null, driver: { id: first.id, name: "Алишер", isActive: true, hasAccount: true, trip: null } });
      expect(page.advances.map((advance) => [advance.id, advance.status])).toEqual([[bodies.waiting, "pending"]]);
      expect(page.movements.map((movement) => [movement.kind, movement.amountMinor])).toEqual([["advance_confirm", "10000"]]);

      // Three returns today: four movements, read two at a time.
      const returns = [await kit.giveBack(company, first.id, { amountMinor: "100" }), await kit.giveBack(company, first.id, { amountMinor: "200" }), await kit.giveBack(company, first.id, { amountMinor: "300" })];
      const head = await kit.driverPage(company, first.id, "?limit=2");
      expect(head.movements.map((movement) => movement.documentId)).toEqual([returns[2]!.documentId, returns[1]!.documentId]);
      expect(head.nextBefore).toMatch(/^2026-11-26:\d+:\d+$/);
      const tail = await kit.driverPage(company, first.id, `?limit=2&before=${head.nextBefore}`);
      expect(tail.movements.map((movement) => [movement.kind, movement.amountMinor])).toEqual([
        ["wallet_return", "-100"],
        ["advance_confirm", "10000"],
      ]);
      expect(tail.nextBefore).toBeNull();
      // The driver reads the same pages of his own.
      const mine = await kit.myWallet(first.cookie, `?limit=2&before=${head.nextBefore}`);
      expect(mine.movements).toEqual(tail.movements);

      await kit.refused(await get(app, "/api/drivers/999999999/wallet", company.owner), 404, "not_found");
      for (const query of ["?limit=0", "?limit=201", "?before=2026-11-26:5", "?before=2026-02-30:5:5", "?driverId=1"]) {
        await kit.refused(await get(app, `/api/drivers/${first.id}/wallet${query}`, company.owner), 400, "bad_request");
        await kit.refused(await get(app, `/api/me/wallet${query}`, first.cookie), 400, "bad_request");
      }
    });
  });

  describe("two companies", () => {
    it("neither reads, corrects, cancels or takes back the other's advances, nor reads its wallets", async () => {
      const ours = await kit.newCompany("Ours");
      const theirs = await kit.newCompany("Theirs");
      const driver = await kit.newDriver(ours, "Наш");
      const waiting = await kit.issue(ours, driver.id, { amountMinor: "10000" });
      const confirmed = await kit.issued(ours, driver, { amountMinor: "20000" });
      const journal = await kit.count("entry_lines WHERE company_id = $1", [ours.id]);

      expect((await kit.advances(theirs)).advances).toEqual([]);
      expect((await kit.advances(theirs, `?driverId=${driver.id}`)).advances).toEqual([]);
      expect((await kit.wallets(theirs)).drivers).toEqual([]);
      for (const cookie of [theirs.owner, theirs.admin]) {
        await kit.refused(await get(app, `/api/drivers/${driver.id}/wallet`, cookie), 404, "not_found");
        await kit.refused(await kit.putAdvance(cookie, waiting.id, kit.advanceEdit(waiting, { amountMinor: "1" })), 404, "not_found");
        await kit.refused(await kit.cancelAdvance(cookie, waiting.id), 404, "not_found");
        await kit.refused(await postJson(app, `/api/cash/documents/${waiting.documentId}/cancel`, undefined, cookie), 404, "not_found");
        await kit.refused(await kit.postReturn(cookie, driver.id, kit.returnBody()), 404, "not_found");
      }
      await kit.refused(await kit.unconfirm(theirs.admin, confirmed.id), 404, "not_found");
      // An advance of ours to a driver of theirs, or on a trip of theirs.
      const foreign = await kit.newDriver(theirs, "Их");
      const trip = await kit.newTrip(theirs, foreign.id);
      await kit.refused(await kit.postAdvance(ours.owner, kit.advanceBody(foreign.id)), 404, "not_found");
      await kit.refused(await kit.postAdvance(ours.owner, kit.advanceBody(driver.id, { tripId: trip.id })), 404, "not_found");

      expect(await kit.count("entry_lines WHERE company_id = $1", [ours.id])).toBe(journal);
      expect((await kit.advanceOf(ours, waiting.id))!.status).toBe("pending");
      expect((await kit.advanceOf(ours, confirmed.id))!.status).toBe("confirmed");
      await kit.checkInvariant(ours.id);
    });
  });
});
