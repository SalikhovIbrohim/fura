import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { ADVANCE_CONSTRAINTS, advanceOf, confirmAdvance, pendingAdvances, type Advance } from "./advances.js";
import { CLOSING_CONSTRAINTS, DRIVER_CLOSE_BODY, MY_TRIPS_PAGE_MAX, SALARY_PAGE_MAX, SALARY_QUERY, closeOwnTrip, driverTrip, driverTrips, salaryEntries, salaryOf, type DriverCloseBody } from "./closing.js";
import { businessDay, daysBefore, isDay } from "./days.js";
import { EXCHANGE_CONSTRAINTS, EXCHANGE_CREATE_BODY, EXCHANGE_EDIT_BODY, EXCHANGES_PAGE_MAX, cancelExchange, correctExchange, driverExchanges, recordExchange, toMyExchange, type ExchangeCreateBody, type ExchangeEditBody } from "./exchanges.js";
import {
  BEFORE_PATTERN,
  EXPENSE_CONSTRAINTS,
  EXPENSES_PAGE_MAX,
  LITERS,
  ODOMETER,
  cancelDriverExpense,
  correctDriverExpense,
  driverCategories,
  driverExpenses,
  driverLoads,
  earliestDriverDay,
  recordDriverExpense,
  toMyExpense,
  tripInTransit,
  type DriverExpenseBody,
  type DriverExpenseEdit,
  type DriverTrip,
  type MyExpense,
} from "./expenses.js";
import { expensesWhere } from "./expense-view.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, journalRefusal, requireActive } from "./forms.js";
import type { Acting } from "./journal.js";
import { note } from "./notify.js";
import { effectiveRates } from "./rates.js";
import { COUNTRIES, NOTE } from "./notes.js";
import type { Proofs } from "./proofs.js";
import { REQUEST_CONSTRAINTS, payOwnRequest, type DriverPayBody } from "./requests.js";
import { PLACE, markDeparture, previousEnd, type Place } from "./road.js";
import { ID, ID_PARAMS, Refusal, badRequest, change, notFound } from "./reference.js";
import { driverStep } from "./settlements.js";
import { MOVEMENTS_BEFORE_PATTERN, MOVEMENTS_PAGE_MAX, requireDriver, sessionDriver, walletMovements, walletOf, type SessionDriver } from "./wallet.js";

/**
 * The driver's own routes, all under /api/me: who he is and where he is going, what he holds, the confirmation that
 * he received an advance, the expenses he pays from his wallet and the exchanges he makes in it, and the odometer of
 * his trip at its start. See docs/spec.md, sections 3, 6 and 7.
 *
 * This is the one place where the role with the fewest rights reads money, so every route here goes the same way:
 * `authenticate`, then `requireDriver` (nobody but a driver: the owner and the admin have their own routes, in
 * advances.ts), then `sessionDriver` (wallet.ts), which finds the driver's card by the membership of the session. No
 * route takes a driver from its path, its query or its body: what a driver may see and do is what belongs to that one
 * card. A driver without a card gets 409 `no_driver_card` from every route. An advance of another driver, of another
 * company, or one that does not exist at all, is one and the same 404.
 *
 * A driver sees of an advance what concerns him: the amount, the day, who handed it out, whether he has confirmed it.
 * He records no return of money himself: the owner does, when the money is in the cash desk.
 *
 * An expense and an exchange are his own to record, and to correct and cancel while his trip is on the road (the
 * rules are in expenses.ts and exchanges.ts; this file only finds the driver and answers). Another driver's expense
 * or exchange, one of another company and one that does not exist are one and the same 404, as an advance is. Of his
 * trip he sees the number, the truck and its loads by their route and client: no income, no profit, no debts.
 *
 * He closes his trip himself, with the odometer at its end (closing.ts has the rule); from then on his forms of that
 * trip are locked, and the owner confirms it. Of his trips he reads a list of his own (where each stands, the salary
 * accrued for it once it is confirmed, what he himself spent on it), and of his salary what was accrued, what was
 * paid and what is left.
 */

// `documentId` is the id of the confirmation the request writes; `issueDocumentId` the document of issue the driver was shown.
const CONFIRM_BODY = { type: "object", required: ["documentId", "issueDocumentId"], additionalProperties: false, properties: { documentId: UUID, issueDocumentId: UUID } } as const;
const ADVANCE_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const FORM_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const EXPENSE_PROPERTIES = { documentId: UUID, categoryId: ID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT, litersMilli: LITERS, odometerKm: ODOMETER, loadId: { anyOf: [UUID, { type: "null" }] }, country: { type: "string", enum: COUNTRIES }, note: NOTE, checked: { type: "boolean" } } as const;
const EXPENSE_REQUIRED = ["documentId", "categoryId", "docDate", "currency", "amountMinor"];
// No driver in either: the driver is the one of the session. `id` is the id of the expense, which stays when it is corrected.
const EXPENSE_CREATE_BODY = { type: "object", required: ["id", ...EXPENSE_REQUIRED], additionalProperties: false, properties: { id: UUID, ...EXPENSE_PROPERTIES } } as const;
// `currentDocumentId` is the document the form showed: the driver changes what he saw.
const EXPENSE_EDIT_BODY = { type: "object", required: [...EXPENSE_REQUIRED, "currentDocumentId"], additionalProperties: false, properties: { ...EXPENSE_PROPERTIES, currentDocumentId: UUID } } as const;
const PAY_BODY = { type: "object", required: ["documentId", "expenseId", "amountMinor"], additionalProperties: false, properties: { documentId: UUID, expenseId: UUID, amountMinor: AMOUNT, litersMilli: LITERS, checked: { type: "boolean" } } } as const;
const CANCEL_BODY = { type: "object", required: ["currentDocumentId"], additionalProperties: false, properties: { currentDocumentId: UUID } } as const;
const FORMS_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: { tripId: { type: "string", pattern: "^[1-9][0-9]{0,15}$" }, limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" }, before: { type: "string", pattern: BEFORE_PATTERN } },
} as const;
const OPTIONS_QUERY = { type: "object", additionalProperties: false, properties: { day: DAY } } as const;
const TRIP_BODY = { type: "object", required: ["odometerStartKm"], additionalProperties: false, properties: { odometerStartKm: ODOMETER } } as const;
const START_BODY = { ...TRIP_BODY, properties: { odometerStartKm: ODOMETER, place: PLACE } } as const;
const TRIPS_QUERY = { type: "object", additionalProperties: false, properties: { limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" } } } as const;
type FormsQuery = { tripId?: string; limit?: string; before?: string };

/** The driver's trip on the road as his screens show it: no money, no client, only where he is going and on what. */
export type MyTrip = { id: number; number: number; truckPlate: string; startedOn: string; odometerStartKm: number | null };
const myTrip = (trip: DriverTrip): MyTrip => ({ id: Number(trip.id), number: trip.number, truckPlate: trip.plate, startedOn: trip.startedOn, odometerStartKm: trip.odometerStartKm });

const WALLET_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: { limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" }, before: { type: "string", pattern: MOVEMENTS_BEFORE_PATTERN } },
} as const;

/**
 * An advance as its driver sees it. `issuedOn` is the day of the issue, `issuedAt` the moment it was first recorded,
 * `issuedBy` the name of who handed it out; `trip` the number of the trip it was handed out for. `issueDocumentId` is
 * its current document of issue: the confirmation sends it back, so the driver confirms what he was shown and not
 * what a correction has made of the advance since.
 */
export type MyAdvance = {
  id: string;
  issueDocumentId: string;
  currency: string;
  amountMinor: string;
  status: Advance["status"];
  issuedOn: string;
  issuedAt: string;
  issuedBy: string | null;
  confirmedAt: string | null;
  /** He has said that he did not receive it. */
  denied: boolean;
  tripNumber: number | null;
};

const mine = (advance: Advance): MyAdvance => ({
  id: advance.id,
  issueDocumentId: advance.documentId,
  currency: advance.currency,
  amountMinor: advance.amountMinor,
  status: advance.status,
  issuedOn: advance.docDate,
  issuedAt: advance.issuedAt,
  issuedBy: advance.issuedBy,
  confirmedAt: advance.confirmedAt,
  denied: advance.deniedAt !== null,
  tripNumber: advance.trip?.number ?? null,
});

const CONSTRAINTS: Record<string, Refusal> = {
  ...DOCUMENT_CONSTRAINTS,
  ...ADVANCE_CONSTRAINTS,
  ...EXPENSE_CONSTRAINTS,
  ...EXCHANGE_CONSTRAINTS,
  // An odometer at the start above the one the trip was closed with: not a reading of this trip.
  trips_odometer_check: badRequest(),
};
/** The same for the closing of his trip, where the reading that does not fit is the one at the end. */
const CLOSE_CONSTRAINTS: Record<string, Refusal> = { ...CONSTRAINTS, ...CLOSING_CONSTRAINTS };
const START_CONSTRAINTS: Record<string, Refusal> = { ...CONSTRAINTS, trips_truck_in_transit_key: conflict("truck_busy"), trips_driver_in_transit_key: conflict("driver_busy") };

/** The trip opened for a driver that waits for him to leave (docs/spec.md, section 17), or null. */
async function createdTrip(db: pg.Pool, companyId: string, driverId: string): Promise<{ id: number; number: number; truckPlate: string; previousOdometerKm: number } | null> {
  const found = await db.query<{ id: string; number: number; plate: string }>(
    `SELECT t.id, t.number, k.plate FROM trips t JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
      WHERE t.company_id = $1 AND t.driver_id = $2 AND t.status = 'created' ORDER BY t.number LIMIT 1`,
    [companyId, driverId],
  );
  const row = found.rows[0];
  // What the truck came back with from its trip before: the form shows it beside the field.
  return row ? { id: Number(row.id), number: row.number, truckPlate: row.plate, previousOdometerKm: await previousEnd(db, companyId, row.id) } : null;
}

export type DriverRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string; proofs: Proofs };

/** The routes of the signed-in driver. Every query here is bound to the company of the session and to the driver's own card. */
export async function registerDriver(app: FastifyInstance, options: DriverRoutesOptions) {
  const { pool, now, timeZone, proofs } = options;
  const drivers = { onRequest: [app.authenticate, requireDriver] };

  /**
   * An expense that was just written, as its driver is answered: when it waits for a proof the bot has first been
   * asked to tell him so (after the transaction, never inside it), and the answer says whether the bot reached him.
   */
  const afterWrite = async (request: FastifyRequest, expense: MyExpense): Promise<MyExpense> => {
    if (expense.proofStatus !== "waiting" || expense.botPrompted || expense.cancelled) return expense;
    await proofs.prompt(request.auth!.company.id, expense.id);
    const [row] = await expensesWhere(pool, request.auth!.company.id, "e.id = $2", [expense.id]);
    return row ? toMyExpense(row, businessDay(now(), timeZone)) : expense;
  };

  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });

  /** The driver of the session, for a route that only reads; null when its refusal (403, 409) was sent as the answer. */
  const driverOf = async (request: FastifyRequest, reply: FastifyReply): Promise<SessionDriver | null> => {
    try {
      return await sessionDriver(pool, request.auth);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      await reply.code(error.status).send({ error: error.code });
      return null;
    }
  };

  // Who the driver is and where he is going: the card, and the trip he is on the road with, when there is one.
  app.get("/api/me/driver", drivers, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const trip = await tripInTransit(pool, companyId, driver.id);
    const today = businessDay(now(), timeZone);
    const back = await pool.query("SELECT 1 FROM trips WHERE company_id = $1 AND driver_id = $2 AND status = 'closed_by_driver' LIMIT 1", [companyId, driver.id]);
    return {
      today,
      // He is back from a trip that waits for its confirmation: what he does next with the money (settlements.ts).
      settlement: back.rowCount === 0 ? null : await driverStep(pool, companyId, driver.id, today),
      driver: { id: Number(driver.id), name: driver.name },
      // With the odometer at its start: the wallet asks for it while it is not there.
      trip: trip ? myTrip(trip) : null,
      // The trip that waits for him to leave Tashkent (docs/spec.md, section 17), while he has none on the road.
      nextTrip: trip ? null : await createdTrip(pool, companyId, driver.id),
    };
  });

  // What the driver holds, by currency, and what it is worth in dollars today; what was handed to him and waits for
  // his confirmation (oldest first); what moved in the wallet (newest first; `before` asks for the page after).
  app.get<{ Querystring: { limit?: string; before?: string } }>("/api/me/wallet", { ...drivers, schema: { querystring: WALLET_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if ((limit !== undefined && limit > MOVEMENTS_PAGE_MAX) || (request.query.before !== undefined && !isDay(request.query.before.slice(0, 10)))) return reply.code(400).send({ error: "bad_request" });
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const today = businessDay(now(), timeZone);
    return {
      today,
      wallet: await walletOf(pool, companyId, today, driver.id),
      advances: (await pendingAdvances(pool, companyId, driver.id)).map(mine),
      ...(await walletMovements(pool, companyId, driver.id, { limit, before: request.query.before })),
    };
  });

  // "I received it": the advance goes from "issued, not confirmed" into the wallet. Asked a second time, with the
  // same id of a document or another, it writes nothing and answers the advance as it stands. The driver confirms
  // the issue he was shown: an advance corrected since is 409 `advance_changed`, and he reads it again first.
  app.post<{ Params: { id: string }; Body: { documentId: string; issueDocumentId: string } }>("/api/me/advances/:id/confirm", { ...drivers, schema: { params: ADVANCE_PARAMS, body: CONFIRM_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const result = await change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          // The driver of the session, held until the confirmation is written: an unlinking of the card or a closing
          // of the access that runs beside this request waits for it, and one that got there first is seen here.
          const driver = await sessionDriver(client, request.auth, { lock: true });
          const confirmed = await confirmAdvance(client, acting(request), driver.id, id, request.body.documentId, request.body.issueDocumentId);
          const advance = await advanceOf(client, companyId, id);
          if (!advance) throw notFound();
          return { confirmed, advance: mine(advance) };
        } catch (error) {
          throw journalRefusal(error);
        }
      },
      CONSTRAINTS,
    );
    if (reply.sent || !result) return reply;
    return reply.code(result.confirmed ? 201 : 200).send({ advance: result.advance });
  });
  /** A change as the driver of the session, in one transaction whose history names him; a refusal becomes `{"error": code}`. */
  const act = <Result>(request: FastifyRequest, reply: FastifyReply, work: (client: pg.PoolClient, driver: SessionDriver) => Promise<Result>, constraints: Record<string, Refusal> = CONSTRAINTS) =>
    change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          // The driver of the session, held until the change is written: an unlinking of the card or a closing of
          // the access that runs beside this request waits for it, and one that got there first is seen here.
          return await work(client, await sessionDriver(client, request.auth, { lock: true }));
        } catch (error) {
          throw journalRefusal(error);
        }
      },
      constraints,
    );

  /** The page of a list a query asks for; null when the reply (400) was sent. */
  const pageOf = async (request: FastifyRequest<{ Querystring: FormsQuery }>, reply: FastifyReply, max: number): Promise<{ tripId?: string; limit?: number; before?: string } | null> => {
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if ((limit !== undefined && limit > max) || (request.query.before !== undefined && !isDay(request.query.before.slice(0, 10)))) {
      await reply.code(400).send({ error: "bad_request" });
      return null;
    }
    return { tripId: request.query.tripId, limit, before: request.query.before };
  };

  // -------------------------------------------------------------------------------------------------------------
  // Expenses

  // What the forms of an expense and of an exchange offer: the categories he may pick now, each with where an
  // expense of it would go (the server decides that; the form only says it), the currencies in use, his trip on the
  // road with its loads, the days he may date an entry, and the reference rates of a day (today unless asked): the
  // form of an exchange shows the rate of the day beside the one his two amounts make.
  app.get<{ Querystring: { day?: string } }>("/api/me/expense-options", { ...drivers, schema: { querystring: OPTIONS_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const today = businessDay(now(), timeZone);
    const day = request.query.day ?? today;
    if (!isDay(day) || day > today) return reply.code(400).send({ error: "bad_request" });
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const trip = await tripInTransit(pool, companyId, driver.id);
    const settings = await pool.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
    const closedThrough = settings.rows[0]?.closed_through ?? null;
    const earliest = earliestDriverDay(trip, today);
    // The first day of the open period, when that is later.
    const opened = closedThrough === null ? earliest : daysBefore(closedThrough, -1);
    const currencies = await pool.query<{ code: string; minor_exponent: number; name_ru: string; name_uz: string }>(
      `SELECT c.code, c.minor_exponent, c.name_ru, c.name_uz
         FROM company_currencies cc JOIN currencies c ON c.code = cc.currency_code
        WHERE cc.company_id = $1 AND cc.is_active
        ORDER BY (c.code = 'USD') DESC, c.code`,
      [companyId],
    );
    return {
      today,
      earliestDate: opened > earliest ? opened : earliest,
      trip: trip ? { ...myTrip(trip), loads: await driverLoads(pool, companyId, trip.id) } : null,
      categories: await driverCategories(pool, companyId, trip),
      currencies: currencies.rows.map((row) => ({ code: row.code, minorExponent: row.minor_exponent, nameRu: row.name_ru, nameUz: row.name_uz })),
      rates: { day, rates: (await effectiveRates(pool, companyId, day)).map((rate) => ({ currency: rate.currency, unitsPerUsd: rate.unitsPerUsd })) },
    };
  });

  // His own expenses that stand, newest first: of one trip, or all of them.
  app.get<{ Querystring: FormsQuery }>("/api/me/expenses", { ...drivers, schema: { querystring: FORMS_QUERY } }, async (request, reply) => {
    const page = await pageOf(request, reply, EXPENSES_PAGE_MAX);
    if (!page) return reply;
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const today = businessDay(now(), timeZone);
    return { today, ...(await driverExpenses(pool, request.auth!.company.id, driver.id, today, page)) };
  });

  // "I spent": the expense lands in his trip by itself. Asked a second time with the same ids it writes nothing.
  app.post<{ Body: DriverExpenseBody }>("/api/me/expenses", { ...drivers, schema: { body: EXPENSE_CREATE_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client, driver) => recordDriverExpense(client, acting(request), driver.id, request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ expense: await afterWrite(request, result.expense) });
  });

  // He corrects his own expense, while he may (409 `locked` after), and only what his form showed (409 `changed`).
  app.put<{ Params: { id: string }; Body: DriverExpenseEdit }>("/api/me/expenses/:id", { ...drivers, schema: { params: FORM_PARAMS, body: EXPENSE_EDIT_BODY } }, async (request, reply) => {
    const expense = await act(request, reply, (client, driver) => correctDriverExpense(client, acting(request), driver.id, request.params.id, request.body));
    if (reply.sent || !expense) return reply;
    return { expense: await afterWrite(request, expense) };
  });

  app.post<{ Params: { id: string }; Body: { currentDocumentId: string } }>("/api/me/expenses/:id/cancel", { ...drivers, schema: { params: FORM_PARAMS, body: CANCEL_BODY } }, async (request, reply) => {
    const expense = await act(request, reply, (client, driver) => cancelDriverExpense(client, acting(request), driver.id, request.params.id, request.body.currentDocumentId));
    if (reply.sent) return reply;
    return { expense };
  });

  // "I paid" (docs/spec.md, section 20): what the owner has agreed to is paid by the driver from his wallet, with what
  // he really paid and poured. An ordinary expense of the trip; cancelled, the request waits to be paid again.
  app.post<{ Params: { id: string }; Body: DriverPayBody }>("/api/me/payment-requests/:id/pay", { ...drivers, schema: { params: FORM_PARAMS, body: PAY_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client, driver) => payOwnRequest(client, acting(request), driver.id, request.params.id, request.body), { ...CONSTRAINTS, ...REQUEST_CONSTRAINTS });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ request: result.request, expense: await afterWrite(request, result.expense) });
  });

  // -------------------------------------------------------------------------------------------------------------
  // Exchanges

  // His own exchanges that stand, newest first: of one trip, or all of them.
  app.get<{ Querystring: FormsQuery }>("/api/me/exchanges", { ...drivers, schema: { querystring: FORMS_QUERY } }, async (request, reply) => {
    const page = await pageOf(request, reply, EXCHANGES_PAGE_MAX);
    if (!page) return reply;
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const today = businessDay(now(), timeZone);
    return { today, ...(await driverExchanges(pool, request.auth!.company.id, driver.id, today, page)) };
  });

  // "I gave this much and got this much": the rate follows by itself, and what it lost against the reference rate
  // is a cost of the trip he is on the road with.
  app.post<{ Body: ExchangeCreateBody }>("/api/me/exchanges", { ...drivers, schema: { body: EXCHANGE_CREATE_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client, driver) => recordExchange(client, acting(request), driver.id, request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ exchange: result.exchange });
  });

  app.put<{ Params: { id: string }; Body: ExchangeEditBody }>("/api/me/exchanges/:id", { ...drivers, schema: { params: FORM_PARAMS, body: EXCHANGE_EDIT_BODY } }, async (request, reply) => {
    const exchange = await act(request, reply, async (client, driver) => toMyExchange(await correctExchange(client, acting(request), { driverId: driver.id }, request.params.id, request.body), businessDay(now(), timeZone)));
    if (reply.sent) return reply;
    return { exchange };
  });

  app.post<{ Params: { id: string }; Body: { currentDocumentId: string } }>("/api/me/exchanges/:id/cancel", { ...drivers, schema: { params: FORM_PARAMS, body: CANCEL_BODY } }, async (request, reply) => {
    const exchange = await act(request, reply, async (client, driver) => toMyExchange(await cancelExchange(client, acting(request), { driverId: driver.id }, request.params.id, request.body.currentDocumentId), businessDay(now(), timeZone)));
    if (reply.sent) return reply;
    return { exchange };
  });

  // -------------------------------------------------------------------------------------------------------------
  // The trip

  // The odometer at the start of the trip he is on the road with, while nobody has entered it: the owner may have
  // left it empty when he sent the trip on its way. Entered once; the owner and the admin correct it afterwards (the
  // odometer at the end is asked when the trip is closed).
  app.patch<{ Body: { odometerStartKm: number } }>("/api/me/trip", { ...drivers, schema: { body: TRIP_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const trip = await act(request, reply, async (client, driver) => {
      // The row of the trip, locked: two entries at once go one after the other.
      const found = await client.query<{ id: string; odometer_start_km: number | null }>("SELECT id, odometer_start_km FROM trips WHERE company_id = $1 AND driver_id = $2 AND status = 'in_transit' FOR UPDATE", [companyId, driver.id]);
      const current = found.rows[0];
      if (!current) throw conflict("no_trip");
      // The same reading sent again is no news; another one is not his to overwrite.
      if (current.odometer_start_km !== null && current.odometer_start_km !== request.body.odometerStartKm) throw conflict("already_set");
      if (current.odometer_start_km === null) await client.query("UPDATE trips SET odometer_start_km = $3 WHERE company_id = $1 AND id = $2", [companyId, current.id, request.body.odometerStartKm]);
      return myTrip((await tripInTransit(client, companyId, driver.id))!);
    });
    if (reply.sent) return reply;
    return { trip };
  });

  // "I left Tashkent" (docs/spec.md, section 17): the trip opened for him when he closed the last one goes on the
  // road today, with the odometer he reads now (not below the one the truck came back with: 409 `odometer_below`),
  // and the first mark of the trip is made where he stands, when the phone says where. 409 `no_trip` when none waits for him; `truck_busy` / `driver_busy`
  // when the truck or he is on the road already (the unique indexes say it).
  app.post<{ Body: { odometerStartKm: number; place?: Place } }>("/api/me/trip/start", { ...drivers, schema: { body: START_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const trip = await act(
      request,
      reply,
      async (client, driver) => {
        const found = await client.query<{ id: string; truck_id: string }>(
          "SELECT id, truck_id FROM trips WHERE company_id = $1 AND driver_id = $2 AND status = 'created' ORDER BY number LIMIT 1 FOR UPDATE",
          [companyId, driver.id],
        );
        const next = found.rows[0];
        if (!next) throw conflict("no_trip");
        await requireActive(client, "trucks", companyId, next.truck_id);
        await client.query("UPDATE trips SET status = 'in_transit', started_on = $3::date, odometer_start_km = $4 WHERE company_id = $1 AND id = $2", [
          companyId,
          next.id,
          businessDay(now(), timeZone),
          request.body.odometerStartKm,
        ]);
        await markDeparture(client, acting(request), { id: next.id, truckId: next.truck_id }, driver.id, request.body.odometerStartKm, request.body.place ?? null);
        await note(client, acting(request), "odometer_check", { tripId: next.id });
        return myTrip((await tripInTransit(client, companyId, driver.id))!);
      },
      START_CONSTRAINTS,
    );
    if (reply.sent) return reply;
    return { trip };
  });

  // "Close the trip": the trip he is on the road with, with the odometer at its end (not below the one at its
  // start, which must be there: 409 `odometer_start_missing`, and he enters it first). From here on his forms of the
  // trip are locked and the owner confirms it; he can be sent on a new trip at once. Asked a second time there is no
  // trip on the road to close: 409 `no_trip`, and the app reads his trips again.
  app.post<{ Body: DriverCloseBody }>("/api/me/trip/close", { ...drivers, schema: { body: DRIVER_CLOSE_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const trip = await act(
      request,
      reply,
      async (client, driver) => {
        const tripId = await closeOwnTrip(client, acting(request), driver.id, request.body);
        return (await driverTrip(client, companyId, driver.id, tripId))!;
      },
      CLOSE_CONSTRAINTS,
    );
    if (reply.sent) return reply;
    return { trip };
  });

  // His own trips, newest first: where each stands, the salary accrued for it once it is confirmed, what he himself
  // spent on it. Never what a trip earned.
  app.get<{ Querystring: { limit?: string } }>("/api/me/trips", { ...drivers, schema: { querystring: TRIPS_QUERY } }, async (request, reply) => {
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if (limit !== undefined && limit > MY_TRIPS_PAGE_MAX) return reply.code(400).send({ error: "bad_request" });
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    return { today: businessDay(now(), timeZone), trips: await driverTrips(pool, request.auth!.company.id, driver.id, limit) };
  });

  // One trip of his own, by its id. Another driver's trip, one of another company and one that does not exist are
  // one and the same 404: a driver learns nothing about what is not his.
  app.get<{ Params: { id: string } }>("/api/me/trips/:id", { ...drivers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const trip = await driverTrip(pool, request.auth!.company.id, driver.id, request.params.id);
    if (!trip) return reply.code(404).send({ error: "not_found" });
    return { today: businessDay(now(), timeZone), trip };
  });

  // His salary: what was accrued (by trip, once each is confirmed), what was paid from the cash desk or offset with
  // his wallet, and what is left to pay (below zero: what he owes). The entries newest first; `before` asks for the page after.
  app.get<{ Querystring: { limit?: string; before?: string } }>("/api/me/salary", { ...drivers, schema: { querystring: SALARY_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if ((limit !== undefined && limit > SALARY_PAGE_MAX) || (request.query.before !== undefined && !isDay(request.query.before.slice(0, 10)))) return reply.code(400).send({ error: "bad_request" });
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    return { today: businessDay(now(), timeZone), salary: await salaryOf(pool, companyId, driver.id), ...(await salaryEntries(pool, companyId, driver.id, { limit, before: request.query.before })) };
  });
}
