import { TODAY, type Company, type Driver, type Wallet } from "./advances.js";
import { get, patchJson, postJson, putJson } from "./http.js";
import { uuid } from "./journal.js";
import { spendingKit, type Expense, type Totals } from "./spending.js";
import type { TestApp } from "./test-app.js";

/** What the tests of the closing of trips and of salaries share, on top of the kit of expenses and exchanges: the calls of the API and what the tables say. */

export type Trip = {
  id: number;
  number: number;
  status: "created" | "in_transit" | "closed_by_driver" | "confirmed";
  truck: { id: number; plate: string };
  driver: { id: number; name: string };
  salaryMinor: string;
  odometerStartKm: number | null;
  odometerEndKm: number | null;
  startedOn: string | null;
  closedAt: string | null;
  confirmedAt: string | null;
  totals: Totals;
};
export type TripAdvance = { id: string; documentId: string; docDate: string; currency: string; amountMinor: string; usdMinor: string; issuedBy: string | null };
export type Closing = {
  closedBy: string | null;
  confirmedBy: string | null;
  waitingProof: { count: number; expenses: Expense[] };
  pendingAdvances: TripAdvance[];
  wallet: Wallet;
  salaryMinor: string;
  salaryDocumentId: string | null;
};
export type TripPage = { trip: Trip; loads: Array<{ id: string; documentId: string; amountMinor: string }>; expenses: Expense[]; totals: Totals; closing: Closing; today: string; closedThrough: string | null };
export type Confirmed = { trip: Trip; salaryDocumentId: string | null; revaluationDocumentId: string | null };
export type ConfirmBody = { salaryDocumentId: string; revaluationDocumentId: string; salaryMinor?: string };
export type Salary = { accruedUsdMinor: string; paidUsdMinor: string; payableUsdMinor: string };
export type SalaryEntry = {
  documentId: string;
  kind: "salary_accrual" | "salary_payout" | "salary_offset";
  docDate: string;
  usdMinor: string;
  currency: string | null;
  amountMinor: string | null;
  trip: { id: number; number: number; truckPlate: string } | null;
  createdAt: string;
  createdBy: string | null;
};
export type SalaryPage = { today: string; closedThrough: string | null; driver: { id: number; name: string; isActive: boolean }; salary: Salary; entries: SalaryEntry[]; nextBefore: string | null };
export type Salaries = { today: string; closedThrough: string | null; drivers: Array<{ driver: { id: number; name: string; isActive: boolean }; salary: Salary }>; totals: { payableUsdMinor: string } };
export type MySalary = { today: string; salary: Salary; entries: SalaryEntry[]; nextBefore: string | null };
export type MyTrip = {
  id: number;
  number: number;
  truckPlate: string;
  status: Trip["status"];
  startedOn: string | null;
  closedAt: string | null;
  confirmedAt: string | null;
  odometerStartKm: number | null;
  odometerEndKm: number | null;
  salaryMinor: string | null;
  expensesCount: number;
  expensesUsdMinor: string;
  exchangesCount: number;
};
export type PayBody = { documentId: string; docDate: string; currency: string; amountMinor: string };
export type Paid = { entry: SalaryEntry; salary: Salary };

export function closingKit(app: TestApp) {
  const kit = spendingKit(app);
  const { ok } = kit;

  /** A trip of a driver on a truck of its own, on the road, with a salary and the odometer at its start. */
  const tripOnRoad = async (company: Company, driver: Pick<Driver, "id">, options: { salaryMinor?: string; odometerStartKm?: number | null } = {}) => {
    const trip = await kit.newTrip(company, driver.id);
    const change: Record<string, unknown> = { salaryMinor: options.salaryMinor ?? "30000" };
    if (options.odometerStartKm !== null) change.odometerStartKm = options.odometerStartKm ?? 100_000;
    await ok(await patchJson(app, `/api/trips/${trip.id}`, change, company.owner));
    return trip;
  };

  /** The driver closes the trip he is on the road with. */
  const closeMine = (cookie: string | undefined, odometerEndKm: unknown = 101_500) => postJson(app, "/api/me/trip/close", { odometerEndKm }, cookie);
  /** The owner or the admin closes a trip for its driver. */
  const closeFor = (cookie: string | undefined, tripId: number, odometerEndKm: unknown = 101_500) => postJson(app, `/api/trips/${tripId}/close`, { odometerEndKm }, cookie);
  const confirmBody = (changes: Partial<ConfirmBody> = {}): ConfirmBody => ({ salaryDocumentId: uuid(), revaluationDocumentId: uuid(), ...changes });
  const confirmTripAs = (cookie: string | undefined, tripId: number, body: object = confirmBody()) => postJson(app, `/api/trips/${tripId}/confirm`, body, cookie);
  /** The owner confirms a trip its driver has closed; answers the ids the request named and the answer. */
  const confirmed = async (company: Company, tripId: number, changes: Partial<ConfirmBody> = {}): Promise<{ body: ConfirmBody; answer: Confirmed }> => {
    const body = confirmBody(changes);
    return { body, answer: await ok<Confirmed>(await confirmTripAs(company.owner, tripId, body)) };
  };
  const putSalary = (cookie: string | undefined, tripId: number, salaryMinor: string, documentId: string = uuid()) => putJson(app, `/api/trips/${tripId}/salary`, { salaryMinor, documentId }, cookie);

  const page = async (company: Company, tripId: number, cookie = company.owner): Promise<TripPage> => ok(await get(app, `/api/trips/${tripId}`, cookie));

  const payBody = (changes: Partial<PayBody> = {}): PayBody => ({ documentId: uuid(), docDate: TODAY, currency: "USD", amountMinor: "10000", ...changes });
  const postPayout = (cookie: string | undefined, driverId: number, body: object) => postJson(app, `/api/drivers/${driverId}/salary/payouts`, body, cookie);
  const postOffset = (cookie: string | undefined, driverId: number, body: object) => postJson(app, `/api/drivers/${driverId}/salary/offsets`, body, cookie);
  const cancelOffset = (cookie: string | undefined, driverId: number, documentId: string) => postJson(app, `/api/drivers/${driverId}/salary/offsets/${documentId}/cancel`, undefined, cookie);
  const payout = async (company: Company, driverId: number, changes: Partial<PayBody> = {}): Promise<PayBody & Paid> => {
    const body = payBody(changes);
    return { ...body, ...(await ok<Paid>(await postPayout(company.owner, driverId, body), 201)) };
  };
  const offset = async (company: Company, driverId: number, changes: Partial<PayBody> = {}): Promise<PayBody & Paid> => {
    const body = payBody(changes);
    return { ...body, ...(await ok<Paid>(await postOffset(company.owner, driverId, body), 201)) };
  };
  const salaries = async (company: Company, cookie = company.owner): Promise<Salaries> => ok(await get(app, "/api/drivers/salaries", cookie));
  const salaryPage = async (company: Company, driverId: number, query = "", cookie = company.owner): Promise<SalaryPage> => ok(await get(app, `/api/drivers/${driverId}/salary${query}`, cookie));
  const salaryOf = async (company: Company, driverId: number): Promise<Salary> => (await salaryPage(company, driverId)).salary;
  const mySalary = async (cookie: string, query = ""): Promise<MySalary> => ok(await get(app, `/api/me/salary${query}`, cookie));
  const myTrips = async (cookie: string, query = ""): Promise<MyTrip[]> => (await ok<{ trips: MyTrip[] }>(await get(app, `/api/me/trips${query}`, cookie))).trips;

  /** The row of a trip as the table has it. */
  const tripRow = async (id: number) =>
    (
      await app.query<{ status: string; salary_minor: string; salary_document_id: string | null; salary_kind: string | null; odometer_end_km: number | null; closed: boolean; closed_by: number | null; confirmed: boolean; confirmed_by: number | null }>(
        `SELECT status, salary_minor::text AS salary_minor, salary_document_id, salary_kind, odometer_end_km, closed_at IS NOT NULL AS closed, closed_by::int AS closed_by,
                confirmed_at IS NOT NULL AS confirmed, confirmed_by::int AS confirmed_by
           FROM trips WHERE id = $1`,
        [id],
      )
    )[0]!;

  /** The documents of a kind that stand and are about a trip, oldest first. */
  const tripDocuments = async (tripId: number, kind: string): Promise<string[]> => (await app.query<{ id: string }>("SELECT id FROM documents WHERE trip_id = $1 AND kind = $2 AND hidden_at IS NULL ORDER BY seq", [tripId, kind])).map((row) => row.id);
  /** The revaluations of a company, oldest first. */
  const revaluations = async (companyId: number): Promise<string[]> => (await app.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND kind = 'revaluation' ORDER BY seq", [companyId])).map((row) => row.id);
  /** What the journal sums to, in US cents: nothing, when every document balances. */
  const journalSum = async (companyId: number): Promise<string> => (await app.query<{ usd: string }>("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1", [companyId]))[0]!.usd;
  /** The sum of an account over the lines that name a trip (or, with null, that name none), in US cents. */
  const accountUsd = async (companyId: number, account: string, tripId?: number | null): Promise<string> =>
    (
      await app.query<{ usd: string }>(
        `SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines
          WHERE company_id = $1 AND account = $2 AND ($3::boolean OR trip_id IS NOT DISTINCT FROM $4::bigint)`,
        [companyId, account, tripId === undefined, tripId ?? null],
      )
    )[0]!.usd;
  /** The rows of the queue of the mirrors about a trip itself: [channel, event]. */
  const tripOutbox = (tripId: number) => app.query<{ channel: string; event: string; created_by: number | null }>("SELECT channel, event, created_by::int AS created_by FROM outbox_messages WHERE trip_id = $1 ORDER BY channel", [tripId]);

  return {
    ...kit,
    tripOnRoad,
    closeMine,
    closeFor,
    confirmBody,
    confirmTripAs,
    confirmed,
    putSalary,
    page,
    payBody,
    postPayout,
    postOffset,
    cancelOffset,
    payout,
    offset,
    salaries,
    salaryPage,
    salaryOf,
    mySalary,
    myTrips,
    tripRow,
    tripDocuments,
    revaluations,
    journalSum,
    accountUsd,
    tripOutbox,
  };
}
