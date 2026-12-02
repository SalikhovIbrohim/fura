import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The end of a trip under requests that come at the same moment: a double tap on "confirm", two people confirming at
 * once, the driver closing while he records an expense, the owner confirming while the driver closes. Whatever the
 * order the database gives them, the salary is accrued once, the wallet is revalued once, and every balance is what
 * the entries that stand add up to.
 *
 * The wallets here hold 10 000 000.00 soums received on the 20th at 12 500 (800.00), so the confirmation has something
 * to revalue: at today's 12 800 they are worth 781.25.
 */
describe("closing a trip: requests at the same moment", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let names = 0;
  const ROUNDS = 20;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Races");
  });

  afterAll(async () => {
    await app?.close();
  });

  /** A driver on the road who holds 10 000 000.00 soums carried at 800.00. */
  const onRoad = async (): Promise<{ driver: Driver; trip: { id: number; truckId: number } }> => {
    const driver = await kit.newDriver(company, `Гонка ${++names}`);
    const trip = await kit.tripOnRoad(company, driver);
    await kit.issued(company, driver, { docDate: "2026-11-20", currency: "UZS", amountMinor: "1000000000" });
    return { driver, trip };
  };
  const revaluationsOf = async (driverId: number): Promise<number> =>
    kit.count("(SELECT DISTINCT d.id FROM documents d JOIN entry_lines l ON l.document_id = d.id WHERE d.kind = 'revaluation' AND l.driver_id = $1) AS found", [driverId]);
  /** The wallet as the journal carries it is the wallet at the rate of the day. */
  const expectRevalued = async (driverId: number, where: string) => {
    const wallet = (await kit.driverPage(company, driverId)).wallet;
    expect(wallet.carryingUsdMinor, where).toBe(wallet.netUsdMinor);
    for (const balance of wallet.balances) expect(balance.usdMinor, `${where}, ${balance.currency}`).toBe(balance.todayUsdMinor);
  };
  const statusOf = async (response: Response): Promise<[number, string | undefined]> => [response.status, (await response.json()).error];

  it(`${ROUNDS} rounds of two confirmations at once, with the same ids and with other ids: one accrual, one revaluation`, { timeout: 120_000 }, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { driver, trip } = await onRoad();
      await kit.ok(await kit.closeMine(driver.cookie));
      const first = kit.confirmBody();
      // A double tap sends the same request twice; two people at two phones send two.
      const sameIds = round % 2 === 0;
      const second = sameIds ? first : kit.confirmBody();

      const answers = await Promise.all([kit.confirmTripAs(company.owner, trip.id, first), kit.confirmTripAs(sameIds ? company.owner : company.admin, trip.id, second)]);
      const outcomes = await Promise.all(answers.map(statusOf));

      const where = `round ${round}, ${sameIds ? "the same ids" : "other ids"}`;
      if (sameIds) expect(outcomes, where).toEqual([[200, undefined], [200, undefined]]);
      else expect([...outcomes].sort(([a], [b]) => a - b), where).toEqual([[200, undefined], [409, "already_confirmed"]]);
      const winner = sameIds || outcomes[0]![0] === 200 ? first : second;
      expect(await kit.tripRow(trip.id), where).toMatchObject({ status: "confirmed", salary_minor: "30000", salary_document_id: winner.salaryDocumentId });
      expect(await kit.tripDocuments(trip.id, "salary_accrual"), where).toEqual([winner.salaryDocumentId]);
      expect(await revaluationsOf(driver.id), where).toBe(1);
      expect(await kit.salaryOf(company, driver.id), where).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id), where).toEqual({ UZS: ["1000000000", "78125"] });
    }
    expect(await kit.journalSum(company.id)).toBe("0");
  });

  it(`${ROUNDS} rounds of two trips of one driver confirmed at once: the wallet is revalued once, to the rate of the day`, { timeout: 120_000 }, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      // He closed one trip, left on another and closed that too; the owner confirms both in one go.
      const { driver, trip } = await onRoad();
      await kit.ok(await kit.closeMine(driver.cookie));
      const next = await kit.tripOnRoad(company, driver, { salaryMinor: "20000" });
      await kit.ok(await kit.closeMine(driver.cookie));

      const answers = await Promise.all([kit.confirmTripAs(company.owner, trip.id), kit.confirmTripAs(company.admin, next.id)]);

      const where = `round ${round}`;
      expect(await Promise.all(answers.map(statusOf)), where).toEqual([[200, undefined], [200, undefined]]);
      // Left to themselves the two would both read the wallet at 800.00 and both take 18.75 off it.
      expect(await revaluationsOf(driver.id), where).toBe(1);
      expect(await kit.totals(company.id, "driver_wallet", driver.id), where).toEqual({ UZS: ["1000000000", "78125"] });
      expect(await kit.salaryOf(company, driver.id), where).toEqual({ accruedUsdMinor: "50000", paidUsdMinor: "0", payableUsdMinor: "50000" });
      await expectRevalued(driver.id, where);
    }
    expect(await kit.journalSum(company.id)).toBe("0");
  });

  it(`${ROUNDS} rounds of the driver closing while he records an expense: the expense is of the trip, or the trip was closed first and took none`, { timeout: 120_000 }, async () => {
    const food = await kit.categoryId(company, "Питание");
    let inTrip = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const { driver, trip } = await onRoad();
      // 1 280 000.00 soums: 100.00 at today's rate.
      const body = kit.expenseBody(food, { currency: "UZS", amountMinor: "128000000" });
      // By turns the one and the other is sent first.
      const [closed, spent] = round % 2 === 0 ? await Promise.all([kit.closeMine(driver.cookie), kit.postExpense(driver.cookie, body)]) : (await Promise.all([kit.postExpense(driver.cookie, body), kit.closeMine(driver.cookie)])).reverse();

      const where = `round ${round}`;
      expect(await statusOf(closed!), where).toEqual([200, undefined]);
      const [status, error] = await statusOf(spent!);
      expect(await kit.tripRow(trip.id), where).toMatchObject({ status: "closed_by_driver", closed_by: driver.userId });
      if (status === 201) {
        // Recorded before the closing: it is an expense of this trip, and the closing waited for it.
        inTrip++;
        expect(await kit.expenseRow(body.id), where).toMatchObject({ trip_id: trip.id, truck_id: trip.truckId, scope: "trip" });
        expect((await kit.tripTotals(company, trip.id)).expensesUsdMinor, where).toBe("10000");
      } else {
        // The trip was closed first: food needs a trip on the road, and there is none.
        expect([status, error], where).toEqual([409, "no_trip"]);
        expect(await kit.expenseRow(body.id), where).toBeUndefined();
        expect(await kit.count("documents WHERE id = $1", [body.documentId]), where).toBe(0);
        expect((await kit.tripTotals(company, trip.id)).expensesUsdMinor, where).toBe("0");
      }
      // Either way the trip takes nothing from him any more.
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(food)), 409, "no_trip");
      expect((await kit.myTrips(driver.cookie))[0], where).toMatchObject({ id: trip.id, status: "closed_by_driver", expensesCount: status === 201 ? 1 : 0, expensesUsdMinor: status === 201 ? "10000" : "0" });
    }
    expect(await kit.journalSum(company.id)).toBe("0");
    await kit.checkInvariant(company.id);
    // Both orders did happen, or the test raced nothing.
    expect(inTrip, "the expense got in before the closing at least once").toBeGreaterThan(0);
  });

  it(`${ROUNDS} rounds of the owner confirming and the driver spending while the trip is being closed: every balance is what stands`, { timeout: 180_000 }, async () => {
    const [food, other] = [await kit.categoryId(company, "Питание"), await kit.categoryId(company, "Другое")];
    const seen = { confirmed: 0, tooEarly: 0, inTrip: 0, elsewhere: 0, refused: 0 };
    for (let round = 0; round < ROUNDS; round++) {
      const { driver, trip } = await onRoad();
      // Food is of a trip alone; "other" also has a place without one (the company), where it goes once the trip is closed.
      const category = round % 2 === 0 ? food : other;
      const body = kit.expenseBody(category, { currency: "UZS", amountMinor: "128000000" });
      const confirm = kit.confirmBody();

      const [closed, spent, confirmed] = await Promise.all([kit.closeMine(driver.cookie), kit.postExpense(driver.cookie, body), kit.confirmTripAs(company.owner, trip.id, confirm)]);

      const where = `round ${round}`;
      expect(await statusOf(closed), where).toEqual([200, undefined]);
      const [spentStatus, spentError] = await statusOf(spent);
      const [confirmStatus, confirmError] = await statusOf(confirmed);
      // The confirmation either found the trip closed, or came before the closing and was told so.
      if (confirmStatus === 200) seen.confirmed++;
      else {
        expect([confirmStatus, confirmError], where).toEqual([409, "wrong_status"]);
        seen.tooEarly++;
      }
      const row = await kit.tripRow(trip.id);
      expect(row.status, where).toBe(confirmStatus === 200 ? "confirmed" : "closed_by_driver");
      expect(await kit.tripDocuments(trip.id, "salary_accrual"), where).toEqual(confirmStatus === 200 ? [confirm.salaryDocumentId] : []);
      expect(row.salary_document_id, where).toBe(confirmStatus === 200 ? confirm.salaryDocumentId : null);

      // The expense is of the trip only if it was recorded before the closing; after it, it has no trip.
      const expense = await kit.expenseRow(body.id);
      if (spentStatus === 201) {
        if (expense!.trip_id === trip.id) seen.inTrip++;
        else {
          expect(category, where).toBe(other);
          expect(expense, where).toMatchObject({ trip_id: null, truck_id: null, scope: "company" });
          seen.elsewhere++;
        }
      } else {
        expect([spentStatus, spentError, category], where).toEqual([409, "no_trip", food]);
        expect(expense, where).toBeUndefined();
        seen.refused++;
      }
      const ofTrip = expense?.trip_id === trip.id;
      expect((await kit.tripTotals(company, trip.id)).expensesUsdMinor, where).toBe(ofTrip ? "10000" : "0");
      // The wallet: 10 000 000.00 soums, less the 1 280 000.00 he spent when the expense was taken.
      const held = spentStatus === 201 ? "872000000" : "1000000000";
      expect((await kit.totals(company.id, "driver_wallet", driver.id)).UZS![0], where).toBe(held);

      // Whichever way it went, a confirmation now (or the one that was) leaves the wallet at the rate of the day,
      // revalued once: 8 720 000.00 soums are 681.25, 10 000 000.00 are 781.25.
      if (confirmStatus !== 200) await kit.ok(await kit.confirmTripAs(company.owner, trip.id, confirm));
      expect(await kit.totals(company.id, "driver_wallet", driver.id), where).toEqual({ UZS: [held, spentStatus === 201 ? "68125" : "78125"] });
      expect(await revaluationsOf(driver.id), where).toBe(1);
      await expectRevalued(driver.id, where);
      expect(await kit.salaryOf(company, driver.id), where).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" });
      expect((await kit.tripRow(trip.id)).status, where).toBe("confirmed");
    }
    expect(await kit.journalSum(company.id)).toBe("0");
    await kit.checkInvariant(company.id);
    expect(seen.confirmed + seen.tooEarly).toBe(ROUNDS);
    expect(seen.inTrip + seen.elsewhere + seen.refused).toBe(ROUNDS);
  });

  it(`${ROUNDS} rounds of a payout, an offset and a correction of the salary at once: the payable is what they add up to`, { timeout: 120_000 }, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { driver, trip } = await onRoad();
      await kit.ok(await kit.closeMine(driver.cookie));
      await kit.confirmed(company, trip.id);

      const answers = await Promise.all([
        kit.postPayout(company.owner, driver.id, kit.payBody({ amountMinor: "10000" })),
        kit.postOffset(company.owner, driver.id, kit.payBody({ currency: "UZS", amountMinor: "128000000" })),
        kit.putSalary(company.admin, trip.id, "45000"),
      ]);

      const where = `round ${round}`;
      expect(answers.map((answer) => answer.status), where).toEqual([201, 201, 200]);
      // 450.00 accrued, 100.00 paid from the desk, 100.00 offset with soums.
      expect(await kit.salaryOf(company, driver.id), where).toEqual({ accruedUsdMinor: "45000", paidUsdMinor: "20000", payableUsdMinor: "25000" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id), where).toEqual({ UZS: ["872000000", "68125"] });
      expect((await kit.tripDocuments(trip.id, "salary_accrual")).length, where).toBe(1);
    }
    expect(await kit.journalSum(company.id)).toBe("0");
  });
});
