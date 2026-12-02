import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, type AdvanceBody, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import type { ExchangeBody, ExpenseBody } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Who may do what at the end of a trip. Two things are held here: who corrects the entries of a trip in each of its
 * states (docs/spec.md, section 10: the driver while it is on the road, after that only the admin), and who is let
 * into the routes of the closing and of the salaries at all.
 */
describe("closing a trip: who may do what", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Rights");
  });

  afterAll(async () => {
    await app?.close();
  });

  const onRoad = async (of: Company = company) => {
    const driver = await kit.newDriver(of, `Водитель ${++names}`);
    const trip = await kit.tripOnRoad(of, driver);
    return { driver, trip };
  };
  const documents = (of: Company = company) => kit.count("documents WHERE company_id = $1", [of.id]);

  describe("the entries of a trip, in every state of it and for every role", () => {
    const STATES = ["in_transit", "closed_by_driver", "confirmed"] as const;
    const ROLES = ["owner", "admin", "driver", "office"] as const;
    const KINDS = ["load", "desk expense", "driver expense", "exchange", "advance"] as const;
    type State = (typeof STATES)[number];
    type Role = (typeof ROLES)[number];
    type Kind = (typeof KINDS)[number];
    type Outcome = "done" | "forbidden" | "wrong_status" | "locked";

    /**
     * The rule, said once more apart from the server. A load, an expense of the cash desk and an advance are the
     * owner's and the admin's: the owner while the trip is on the road, the admin always. What the driver himself
     * entered (an expense from his wallet, an exchange) is his while the trip is on the road, the admin's always, and
     * never the owner's. The office has no hand in any of it.
     */
    const expected = (kind: Kind, role: Role, state: State): Outcome => {
      const open = state === "in_transit";
      if (role === "office") return "forbidden";
      if (kind === "driver expense" || kind === "exchange") {
        if (role === "driver") return open ? "done" : "locked";
        return role === "admin" ? "done" : "forbidden";
      }
      if (role === "driver") return "forbidden";
      return role === "admin" || open ? "done" : "wrong_status";
    };

    type Entries = {
      load: { id: string; put: (amountMinor: string) => object };
      desk: { expenseId: string; documentId: string; put: (amountMinor: string) => object & { id: string } };
      spent: ExpenseBody;
      exchanged: ExchangeBody;
      advance: AdvanceBody;
    };

    /** One of each kind of entry on a trip that is on the road: a load, an expense of the desk, the driver's expense and exchange, an advance that waits. */
    const entriesOf = async (driver: Driver, tripId: number): Promise<Entries> => {
      const [food, tolls] = [await kit.categoryId(company, "Питание"), await kit.categoryId(company, "Платные дороги")];
      const loadId = await kit.newLoad(company, tripId, { amountMinor: "100000" });
      const load = (await app.query<{ client_id: number; from_city_id: number; to_city_id: number }>("SELECT client_id::int, from_city_id::int, to_city_id::int FROM loads WHERE id = $1", [loadId]))[0]!;
      const desk = { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: tolls, scope: "trip", tripId, currency: "USD", amountMinor: "5000" };
      await kit.ok(await postJson(app, "/api/cash/expenses", desk, company.owner), 201);
      return {
        load: { id: loadId, put: (amountMinor) => ({ documentId: uuid(), clientId: load.client_id, fromCityId: load.from_city_id, toCityId: load.to_city_id, loadDate: TODAY, currency: "USD", amountMinor }) },
        desk: { expenseId: desk.expenseId, documentId: desk.id, put: (amountMinor) => ({ id: uuid(), docDate: TODAY, categoryId: tolls, scope: "trip", tripId, currency: "USD", amountMinor }) },
        spent: await kit.spend(driver, food, { amountMinor: "1000" }),
        exchanged: await kit.exchange(driver, { fromAmountMinor: "1000", toAmountMinor: "90000" }),
        advance: await kit.issue(company, driver.id, { tripId, amountMinor: "7000" }),
      };
    };

    for (const state of STATES) {
      it(`a trip that is ${state}: who corrects and who cancels a load, an expense of the desk, the driver's expense and exchange, and an advance`, async () => {
        const { driver, trip } = await onRoad();
        const food = await kit.categoryId(company, "Питание");
        const cookies: Record<Role, string> = { owner: company.owner, admin: company.admin, driver: driver.cookie, office: company.office };
        // A set of entries for each role to try its hand at, all recorded while the trip is on the road.
        const sets = {} as Record<Role, Entries>;
        for (const role of ROLES) sets[role] = await entriesOf(driver, trip.id);
        if (state !== "in_transit") await kit.ok(await kit.closeMine(driver.cookie));
        // Advances that wait do not stop the confirmation.
        if (state === "confirmed") await kit.confirmed(company, trip.id, { salaryMinor: "0" });
        expect((await kit.tripRow(trip.id)).status).toBe(state);

        /** What a role asks for, for each kind: a correction of the amount, then a cancellation. The driver asks through his own routes where he has them. */
        const attempts = (role: Role, entries: Entries): Record<Kind, { correct: () => Promise<Response>; cancel: (documentId: string) => Promise<Response>; documentId: string; amount: () => Promise<string>; cancelled: () => Promise<boolean> }> => {
          const cookie = cookies[role];
          const hidden = async (documentId: string) => (await kit.documentOf(documentId))!.hidden;
          const own = role === "driver";
          const deskPut = entries.desk.put("5500");
          const spentPut = { id: uuid(), docDate: TODAY, categoryId: food, scope: "trip", tripId: trip.id, currency: "USD", amountMinor: "1100" };
          const spentEdit = kit.expenseEdit(entries.spent, { amountMinor: "1100" });
          const exchangeEdit = kit.exchangeEdit(entries.exchanged, { toAmountMinor: "91000" });
          const { currentDocumentId: _shown, ...exchangePut } = exchangeEdit;
          const advanceEdit = kit.advanceEdit(entries.advance, { amountMinor: "7700" });
          const loadPut = entries.load.put("110000") as { documentId: string };
          const pointer = async (table: string, column: string, id: string) => (await app.query<{ id: string }>(`SELECT ${column} AS id FROM ${table} WHERE id = $1`, [id]))[0]!.id;
          return {
            load: {
              correct: () => putJson(app, `/api/loads/${entries.load.id}`, loadPut, cookie),
              cancel: () => postJson(app, `/api/loads/${entries.load.id}/cancel`, undefined, cookie),
              documentId: loadPut.documentId,
              amount: async () => (await app.query<{ amount: string }>("SELECT amount_minor::text AS amount FROM loads WHERE id = $1", [entries.load.id]))[0]!.amount,
              cancelled: async () => hidden(await pointer("loads", "accrual_document_id", entries.load.id)),
            },
            "desk expense": {
              correct: () => putJson(app, `/api/cash/expenses/${entries.desk.expenseId}`, deskPut, cookie),
              cancel: (documentId) => postJson(app, `/api/cash/documents/${documentId}/cancel`, undefined, cookie),
              documentId: deskPut.id,
              amount: async () => (await kit.expenseRow(entries.desk.expenseId))!.amount_minor,
              cancelled: async () => hidden((await kit.expenseRow(entries.desk.expenseId))!.document_id),
            },
            "driver expense": {
              correct: () => (own ? kit.putExpense(cookie, entries.spent.id, spentEdit) : putJson(app, `/api/cash/expenses/${entries.spent.id}`, spentPut, cookie)),
              cancel: (documentId) => (own ? kit.cancelExpense(cookie, entries.spent.id, documentId) : postJson(app, `/api/cash/documents/${documentId}/cancel`, undefined, cookie)),
              documentId: own ? spentEdit.documentId : spentPut.id,
              amount: async () => (await kit.expenseRow(entries.spent.id))!.amount_minor,
              cancelled: async () => hidden((await kit.expenseRow(entries.spent.id))!.document_id),
            },
            exchange: {
              correct: () => (own ? kit.putExchange(cookie, entries.exchanged.id, exchangeEdit) : putJson(app, `/api/exchanges/${entries.exchanged.id}`, exchangePut, cookie)),
              cancel: (documentId) => (own ? kit.cancelExchange(cookie, entries.exchanged.id, documentId) : postJson(app, `/api/exchanges/${entries.exchanged.id}/cancel`, undefined, cookie)),
              documentId: exchangeEdit.documentId,
              amount: async () => (await kit.exchangeRow(entries.exchanged.id))!.to_amount_minor,
              cancelled: async () => hidden((await kit.exchangeRow(entries.exchanged.id))!.document_id),
            },
            advance: {
              correct: () => kit.putAdvance(cookie, entries.advance.id, advanceEdit),
              cancel: () => kit.cancelAdvance(cookie, entries.advance.id),
              documentId: advanceEdit.documentId,
              amount: async () => (await kit.rowOf(entries.advance.id))!.amount_minor,
              cancelled: async () => hidden((await kit.rowOf(entries.advance.id))!.issue_document_id),
            },
          };
        };
        const STARTED: Record<Kind, [string, string]> = { load: ["100000", "110000"], "desk expense": ["5000", "5500"], "driver expense": ["1000", "1100"], exchange: ["90000", "91000"], advance: ["7000", "7700"] };
        const CURRENT: Record<Kind, (entries: Entries) => string> = {
          load: () => "",
          "desk expense": (entries) => entries.desk.documentId,
          "driver expense": (entries) => entries.spent.documentId,
          exchange: (entries) => entries.exchanged.documentId,
          advance: (entries) => entries.advance.documentId,
        };
        const answers = (outcome: Outcome): [number, string | undefined] => (outcome === "done" ? [200, undefined] : outcome === "forbidden" ? [403, "forbidden"] : [409, outcome]);

        for (const role of ROLES) {
          const tries = attempts(role, sets[role]);
          for (const kind of KINDS) {
            const outcome = expected(kind, role, state);
            const where = `${kind}, by the ${role}, the trip ${state}`;
            const [status, error] = answers(outcome);
            const [was, becomes] = STARTED[kind];

            // The correction of the amount.
            let before = await documents();
            const corrected = await tries[kind].correct();
            expect((await corrected.json()).error, `correcting: ${where}`).toBe(error);
            expect(corrected.status, `correcting: ${where}`).toBe(status);
            expect(await tries[kind].amount(), `corrected: ${where}`).toBe(outcome === "done" ? becomes : was);
            // A correction is a reversal and a new document; a refusal writes nothing.
            expect((await documents()) - before, `documents after correcting: ${where}`).toBe(outcome === "done" ? 2 : 0);

            // The cancellation, of the document the entry points at now.
            before = await documents();
            const cancelled = await tries[kind].cancel(outcome === "done" ? tries[kind].documentId : CURRENT[kind](sets[role]));
            expect((await cancelled.json()).error, `cancelling: ${where}`).toBe(error);
            expect(cancelled.status, `cancelling: ${where}`).toBe(status);
            expect(await tries[kind].cancelled(), `cancelled: ${where}`).toBe(outcome === "done");
            expect((await documents()) - before, `documents after cancelling: ${where}`).toBe(outcome === "done" ? 1 : 0);
          }
        }

        // And who adds a new one: a load and an expense of the desk by the same rule; the driver's forms need a trip on the road.
        for (const role of ROLES) {
          const [status, error] = answers(expected("load", role, state));
          const added = await postJson(app, `/api/trips/${trip.id}/loads`, { id: uuid(), ...(sets[role].load.put("3000") as object) }, cookies[role]);
          expect((await added.json()).error, `adding a load: ${role}, ${state}`).toBe(error);
          expect(added.status).toBe(status === 200 ? 201 : status);
          const spent = await postJson(app, "/api/cash/expenses", { ...sets[role].desk.put("400"), expenseId: uuid() }, cookies[role]);
          expect((await spent.json()).error, `adding an expense of the desk: ${role}, ${state}`).toBe(error);
          expect(spent.status).toBe(status === 200 ? 201 : status);
        }
        const own = await kit.postExpense(driver.cookie, kit.expenseBody(food));
        expect(own.status).toBe(state === "in_transit" ? 201 : 409);
        if (state !== "in_transit") expect(await own.json()).toEqual({ error: "no_trip" });
        // A new advance names a trip that is open, whoever hands it out.
        for (const cookie of [company.owner, company.admin]) {
          const issued = await kit.postAdvance(cookie, kit.advanceBody(driver.id, { tripId: trip.id }));
          expect(issued.status, `a new advance, ${state}`).toBe(state === "in_transit" ? 201 : 409);
          if (state !== "in_transit") expect(await issued.json()).toEqual({ error: "wrong_status" });
        }

        // The figures of the trip are what the journal says after all of it, whatever its state.
        expect(await kit.journalSum(company.id)).toBe("0");
        await kit.checkInvariant(company.id);
        const page = await kit.page(company, trip.id);
        const income = page.loads.reduce((sum, load) => sum + BigInt(load.amountMinor), 0n);
        expect(page.totals.incomeUsdMinor).toBe(income.toString());
        expect(page.totals.expensesUsdMinor).toBe(page.expenses.reduce((sum, expense) => sum + BigInt(expense.usdMinor), 0n).toString());
      });
    }

    it("nobody but its driver uses the driver's own routes on an entry, in any state of the trip", async () => {
      const { driver, trip } = await onRoad();
      const colleague = await kit.newDriver(company, "Коллега");
      const food = await kit.categoryId(company, "Питание");
      const spent = await kit.spend(driver, food);
      const exchanged = await kit.exchange(driver);
      for (const state of STATES) {
        if (state === "closed_by_driver") await kit.ok(await kit.closeMine(driver.cookie));
        if (state === "confirmed") await kit.confirmed(company, trip.id);
        for (const cookie of [company.owner, company.admin, company.office]) {
          await kit.refused(await kit.putExpense(cookie, spent.id, kit.expenseEdit(spent, { amountMinor: "1" })), 403, "forbidden");
          await kit.refused(await kit.cancelExpense(cookie, spent.id, spent.documentId), 403, "forbidden");
          await kit.refused(await kit.putExchange(cookie, exchanged.id, kit.exchangeEdit(exchanged, { toAmountMinor: "1" })), 403, "forbidden");
          await kit.refused(await kit.cancelExchange(cookie, exchanged.id, exchanged.documentId), 403, "forbidden");
        }
        // Another driver's entry is no entry at all, whatever the state.
        await kit.refused(await kit.putExpense(colleague.cookie, spent.id, kit.expenseEdit(spent, { amountMinor: "1" })), 404, "not_found");
        await kit.refused(await kit.cancelExchange(colleague.cookie, exchanged.id, exchanged.documentId), 404, "not_found");
      }
      expect(await kit.expenseRow(spent.id)).toMatchObject({ document_id: spent.documentId, amount_minor: "1000" });
      expect(await kit.exchangeRow(exchanged.id)).toMatchObject({ document_id: exchanged.documentId });
    });

    it("an advance of a closed trip: the owner may not move it to another trip either, and taking a confirmation back stays the admin's", async () => {
      const { driver, trip } = await onRoad();
      const waiting = await kit.issue(company, driver.id, { tripId: trip.id, amountMinor: "3000" });
      const confirmed = await kit.issued(company, driver, { tripId: trip.id, amountMinor: "4000" });
      await kit.ok(await kit.closeMine(driver.cookie));
      const next = await kit.tripOnRoad(company, driver);

      // Off the closed trip, onto the open one, or to no trip: all change an entry of the closed trip.
      await kit.refused(await kit.putAdvance(company.owner, waiting.id, kit.advanceEdit(waiting, { tripId: next.id })), 409, "wrong_status");
      await kit.refused(await kit.putAdvance(company.owner, waiting.id, kit.advanceEdit(waiting, { tripId: null })), 409, "wrong_status");
      // The cash desk cancels the issue of an advance by the same rule.
      await kit.refused(await postJson(app, `/api/cash/documents/${waiting.documentId}/cancel`, undefined, company.owner), 409, "wrong_status");
      expect(await kit.rowOf(waiting.id)).toMatchObject({ trip_id: trip.id, issue_document_id: waiting.documentId });
      // The admin moves it to the trip the driver is on now, and the owner may then cancel it there.
      await kit.ok(await kit.putAdvance(company.admin, waiting.id, kit.advanceEdit(waiting, { tripId: next.id })));
      expect((await kit.rowOf(waiting.id))!.trip_id).toBe(next.id);
      await kit.ok(await kit.cancelAdvance(company.owner, waiting.id));
      // Onto a closed trip nobody moves an advance, the admin included: money for a trip that is over is money for no trip.
      const other = await kit.issue(company, driver.id, { tripId: next.id, amountMinor: "100" });
      await kit.refused(await kit.putAdvance(company.admin, other.id, kit.advanceEdit(other, { tripId: trip.id })), 409, "wrong_status");
      // A confirmed advance is as it was: nobody corrects it, and only the admin takes the confirmation back.
      await kit.refused(await kit.cancelAdvance(company.admin, confirmed.id), 409, "confirmed");
      await kit.refused(await kit.unconfirm(company.owner, confirmed.id), 403, "forbidden");
      await kit.ok(await kit.unconfirm(company.admin, confirmed.id));
      await kit.refused(await kit.cancelAdvance(company.owner, confirmed.id), 409, "wrong_status");
      await kit.ok(await kit.cancelAdvance(company.admin, confirmed.id));
      await kit.checkInvariant(company.id);
    });
  });

  describe("who is let into the routes", () => {
    it("the driver's own (/api/me/trip/close, /api/me/trips, /api/me/salary) are a driver's alone: the owner, the admin and the office get 403", async () => {
      const { driver, trip } = await onRoad();
      for (const cookie of [company.owner, company.admin, company.office]) {
        await kit.refused(await kit.closeMine(cookie), 403, "forbidden");
        await kit.refused(await get(app, "/api/me/trips", cookie), 403, "forbidden");
        await kit.refused(await get(app, `/api/me/trips/${trip.id}`, cookie), 403, "forbidden");
        await kit.refused(await get(app, "/api/me/salary", cookie), 403, "forbidden");
      }
      expect((await kit.tripRow(trip.id)).status).toBe("in_transit");
      // Nobody at all: 401.
      await kit.refused(await kit.closeMine(undefined), 401, "unauthorized");
      await kit.refused(await get(app, "/api/me/trips"), 401, "unauthorized");
      await kit.refused(await get(app, "/api/me/salary"), 401, "unauthorized");
      // A driver nobody has linked a card to: 409 no_driver_card from each.
      const cardless = await kit.member(company.id, "driver", "Без карточки");
      await kit.refused(await kit.closeMine(cardless.cookie), 409, "no_driver_card");
      await kit.refused(await get(app, "/api/me/trips", cardless.cookie), 409, "no_driver_card");
      await kit.refused(await get(app, `/api/me/trips/${trip.id}`, cardless.cookie), 409, "no_driver_card");
      await kit.refused(await get(app, "/api/me/salary", cardless.cookie), 409, "no_driver_card");
      // And the driver himself.
      expect((await kit.myTrips(driver.cookie)).map((item) => item.id)).toEqual([trip.id]);
      expect((await kit.ok<{ trip: { id: number } }>(await get(app, `/api/me/trips/${trip.id}`, driver.cookie))).trip.id).toBe(trip.id);
    });

    it("a driver does not close or read another driver's trip: there is no way to name it, and by its id it answers as one that does not exist", async () => {
      const { driver: colleague, trip: theirs } = await onRoad();
      const idle = await kit.newDriver(company, "Без рейса");
      const food = await kit.categoryId(company, "Питание");
      await kit.spend(colleague, food, { amountMinor: "4200" });

      // He has no trip on the road: closing closes nothing, and the colleague's trip is where it was.
      await kit.refused(await kit.closeMine(idle.cookie, 101_500), 409, "no_trip");
      await kit.refused(await postJson(app, "/api/me/trip/close", { odometerEndKm: 101_500, tripId: theirs.id }, idle.cookie), 400, "bad_request");
      await kit.refused(await postJson(app, `/api/me/trip/close?tripId=${theirs.id}`, { odometerEndKm: 101_500 }, idle.cookie), 409, "no_trip");
      // The routes of the owner are closed to him.
      await kit.refused(await kit.closeFor(idle.cookie, theirs.id), 403, "forbidden");
      await kit.refused(await kit.confirmTripAs(idle.cookie, theirs.id), 403, "forbidden");
      await kit.refused(await get(app, `/api/trips/${theirs.id}`, idle.cookie), 403, "forbidden");
      expect(await kit.tripRow(theirs.id)).toMatchObject({ status: "in_transit", closed: false });

      // By its id among his own trips: the colleague's, and one nobody has, are one and the same answer.
      const answers = [await get(app, `/api/me/trips/${theirs.id}`, idle.cookie), await get(app, "/api/me/trips/999999999", idle.cookie)];
      const bodies = await Promise.all(answers.map((answer) => answer.text()));
      expect(answers.map((answer) => answer.status)).toEqual([404, 404]);
      expect(bodies[0]).toBe(bodies[1]);
      expect(JSON.parse(bodies[0]!)).toEqual({ error: "not_found" });
      // His lists are his own, and no parameter of a request makes them another's.
      expect(await kit.myTrips(idle.cookie)).toEqual([]);
      await kit.refused(await get(app, `/api/me/trips?driverId=${colleague.id}`, idle.cookie), 400, "bad_request");
      await kit.refused(await get(app, `/api/me/salary?driverId=${colleague.id}`, idle.cookie), 400, "bad_request");
      await kit.refused(await get(app, "/api/me/trips?limit=101", idle.cookie), 400, "bad_request");

      // The same once the colleague's trip is closed and confirmed, with a salary accrued and paid.
      await kit.ok(await kit.closeMine(colleague.cookie));
      await kit.confirmed(company, theirs.id);
      await kit.payout(company, colleague.id, { amountMinor: "10000" });
      expect((await get(app, `/api/me/trips/${theirs.id}`, idle.cookie)).status).toBe(404);
      expect(await kit.mySalary(idle.cookie)).toEqual({ today: TODAY, salary: { accruedUsdMinor: "0", paidUsdMinor: "0", payableUsdMinor: "0" }, entries: [], nextBefore: null });
      expect((await kit.mySalary(colleague.cookie)).salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "10000", payableUsdMinor: "20000" });
      // What a driver reads of his own trip says nothing of what it earned.
      await kit.newLoad(company, (await kit.tripOnRoad(company, idle)).id, { amountMinor: "999900" });
      const own = (await kit.myTrips(idle.cookie))[0]!;
      expect(Object.keys(own).sort()).toEqual(["closedAt", "confirmedAt", "exchangesCount", "expensesCount", "expensesUsdMinor", "id", "number", "odometerEndKm", "odometerStartKm", "salaryMinor", "startedOn", "status", "truckPlate"]);
      expect(JSON.stringify(own)).not.toContain("9999");
    });

    it("the routes of the owner and the admin: a driver and the office get 403 from every one, and the correction of a salary is the admin's alone", async () => {
      const { driver, trip } = await onRoad();
      await kit.issued(company, driver, { amountMinor: "5000" });
      const calls: Array<(cookie: string) => Promise<Response>> = [
        (cookie) => kit.closeFor(cookie, trip.id),
        (cookie) => kit.confirmTripAs(cookie, trip.id),
        (cookie) => kit.putSalary(cookie, trip.id, "1"),
        (cookie) => get(app, "/api/drivers/salaries", cookie),
        (cookie) => get(app, `/api/drivers/${driver.id}/salary`, cookie),
        (cookie) => kit.postPayout(cookie, driver.id, kit.payBody()),
        (cookie) => kit.postOffset(cookie, driver.id, kit.payBody()),
        (cookie) => kit.cancelOffset(cookie, driver.id, uuid()),
      ];
      const before = await documents();
      for (const cookie of [driver.cookie, company.office]) for (const call of calls) await kit.refused(await call(cookie), 403, "forbidden");
      await kit.refused(await kit.putSalary(company.owner, trip.id, "1"), 403, "forbidden");
      for (const call of calls) await kit.refused(await call("safar_session=not-a-session"), 401, "unauthorized");
      expect(await documents()).toBe(before);
      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "in_transit", salary_minor: "30000" });
    });

    it("a request that changes something from another site is refused, whoever is signed in", async () => {
      const { driver, trip } = await onRoad();
      const evil = { origin: "https://evil.example" };

      await kit.refused(await postJson(app, "/api/me/trip/close", { odometerEndKm: 101_500 }, driver.cookie, evil), 403, "forbidden");
      await kit.refused(await postJson(app, `/api/trips/${trip.id}/close`, { odometerEndKm: 101_500 }, company.owner, evil), 403, "forbidden");
      expect((await kit.tripRow(trip.id)).status).toBe("in_transit");
      await kit.ok(await kit.closeMine(driver.cookie));
      await kit.refused(await postJson(app, `/api/trips/${trip.id}/confirm`, kit.confirmBody(), company.owner, evil), 403, "forbidden");
      expect((await kit.tripRow(trip.id)).status).toBe("closed_by_driver");
      await kit.confirmed(company, trip.id);
      await kit.refused(await putJson(app, `/api/trips/${trip.id}/salary`, { salaryMinor: "1", documentId: uuid() }, company.admin, evil), 403, "forbidden");
      await kit.refused(await postJson(app, `/api/drivers/${driver.id}/salary/payouts`, kit.payBody(), company.owner, evil), 403, "forbidden");
      await kit.refused(await postJson(app, `/api/drivers/${driver.id}/salary/offsets`, kit.payBody(), company.owner, evil), 403, "forbidden");
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" });
      // From the app's own pages it goes through.
      expect((await postJson(app, `/api/drivers/${driver.id}/salary/payouts`, kit.payBody(), company.owner, { origin: app.baseUrl })).status).toBe(201);
    });
  });

  describe("two companies", () => {
    it("the trips, the drivers and the salaries of one are not there for the admin, the owner or a driver of the other", async () => {
      const rival = await kit.newCompany("Rival");
      const rivalDriver = await kit.newDriver(rival, "Чужой");
      const moving = await onRoad();
      const closed = await onRoad();
      await kit.ok(await kit.closeMine(closed.driver.cookie));
      const done = await onRoad();
      await kit.ok(await kit.closeMine(done.driver.cookie));
      await kit.confirmed(company, done.trip.id);
      await kit.issued(company, done.driver, { amountMinor: "5000" });
      const offset = await kit.offset(company, done.driver.id, { amountMinor: "1000" });
      const everything = async () => ({
        trips: await app.query("SELECT id, status, salary_minor, salary_document_id, odometer_end_km FROM trips WHERE company_id = $1 ORDER BY id", [company.id]),
        documents: await app.query("SELECT id, hidden_at FROM documents WHERE company_id = $1 ORDER BY seq", [company.id]),
        outbox: await kit.count("outbox_messages WHERE company_id = $1", [company.id]),
      });
      const before = await everything();
      const rivalDocuments = await documents(rival);

      for (const cookie of [rival.admin, rival.owner]) {
        await kit.refused(await kit.closeFor(cookie, moving.trip.id), 404, "not_found");
        await kit.refused(await kit.confirmTripAs(cookie, closed.trip.id), 404, "not_found");
        await kit.refused(await get(app, `/api/trips/${done.trip.id}`, cookie), 404, "not_found");
        await kit.refused(await get(app, `/api/drivers/${done.driver.id}/salary`, cookie), 404, "not_found");
        await kit.refused(await kit.postPayout(cookie, done.driver.id, kit.payBody()), 404, "not_found");
        await kit.refused(await kit.postOffset(cookie, done.driver.id, kit.payBody()), 404, "not_found");
        await kit.refused(await kit.cancelOffset(cookie, done.driver.id, offset.documentId), 404, "not_found");
        // Its own driver, and a document of the other company: no offset of his.
        await kit.refused(await kit.cancelOffset(cookie, rivalDriver.id, offset.documentId), 404, "not_found");
        // The list of its own salaries has its own drivers alone.
        expect((await kit.salaries(rival, cookie)).drivers.map((item) => item.driver.id)).toEqual([rivalDriver.id]);
      }
      await kit.refused(await kit.putSalary(rival.admin, done.trip.id, "1"), 404, "not_found");
      await kit.refused(await postJson(app, `/api/cash/documents/${offset.documentId}/cancel`, undefined, rival.admin), 404, "not_found");
      // A driver of the other company: a trip of this one is none of his, and his closing closes none of them.
      expect((await get(app, `/api/me/trips/${moving.trip.id}`, rivalDriver.cookie)).status).toBe(404);
      await kit.refused(await kit.closeMine(rivalDriver.cookie), 409, "no_trip");
      expect(await kit.myTrips(rivalDriver.cookie)).toEqual([]);
      // An id of a document of this company is taken for the other one too, and says nothing more.
      const rivalTrip = await kit.tripOnRoad(rival, rivalDriver);
      await kit.ok(await kit.closeMine(rivalDriver.cookie));
      await kit.refused(await kit.confirmTripAs(rival.owner, rivalTrip.id, kit.confirmBody({ salaryDocumentId: offset.documentId })), 409, "id_conflict");
      await kit.refused(await kit.postPayout(rival.owner, rivalDriver.id, kit.payBody({ documentId: offset.documentId, amountMinor: "1000" })), 409, "id_conflict");

      expect(await everything()).toEqual(before);
      expect(await documents(rival)).toBe(rivalDocuments);
      // Each company's own confirmation works, and each journal has its own lines.
      await kit.confirmed(rival, rivalTrip.id);
      expect(await kit.salaryOf(rival, rivalDriver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" });
      expect(await kit.salaryOf(company, done.driver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "1000", payableUsdMinor: "29000" });
      expect(await kit.journalSum(rival.id)).toBe("0");
      expect(await kit.journalSum(company.id)).toBe("0");
    });
  });
});
