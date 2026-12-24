import { advancesKit, TODAY, type Company, type Driver, type Movement } from "./advances.js";
import { get, patchJson, postJson, putJson } from "./http.js";
import { uuid } from "./journal.js";
import type { TestApp } from "./test-app.js";

/** What the tests of driver expenses and exchanges share, on top of the kit of advances: the calls of the API and what the journal says. */

export type Named = { id: number; nameRu: string; nameUz: string };
export type Fuel = { litersMilli: string; odometerKm: number };
export type Category = Named & { parent: Named | null; systemCode: string | null };

export type MyExpense = {
  id: string;
  documentId: string;
  docDate: string;
  category: Category;
  scope: "trip" | "truck" | "company";
  trip: { id: number; number: number } | null;
  truckPlate: string | null;
  loadId: string | null;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  proofStatus: "not_required" | "waiting" | "received";
  fuel: Fuel | null;
  hasFuelFields: boolean;
  hasLoadField: boolean;
  editable: boolean;
  cancelled: boolean;
};

export type Expense = {
  id: string;
  documentId: string;
  docDate: string;
  category: Category;
  paidFrom: "cash" | "wallet";
  driver: { id: number; name: string } | null;
  scope: "trip" | "truck" | "company";
  trip: { id: number; number: number } | null;
  truck: { id: number; plate: string } | null;
  loadId: string | null;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  proofStatus: "not_required" | "waiting" | "received";
  fuel: Fuel | null;
  createdAt: string;
  createdBy: string | null;
  hiddenAt: string | null;
};

export type Rate = { base: string; quote: string; actual: string; reference: string };

export type MyExchange = {
  id: string;
  documentId: string;
  docDate: string;
  trip: { id: number; number: number } | null;
  fromCurrency: string;
  fromAmountMinor: string;
  toCurrency: string;
  toAmountMinor: string;
  rate: Rate;
  editable: boolean;
  cancelled: boolean;
};

export type Exchange = {
  id: string;
  documentId: string;
  docDate: string;
  driver: { id: number; name: string };
  trip: { id: number; number: number } | null;
  fromCurrency: string;
  fromAmountMinor: string;
  toCurrency: string;
  toAmountMinor: string;
  fromUsdMinor: string;
  toUsdMinor: string;
  fxUsdMinor: string;
  rate: Rate;
  createdAt: string;
  createdBy: string | null;
  hiddenAt: string | null;
};

export type Totals = { incomeUsdMinor: string; expensesUsdMinor: string; salaryUsdMinor: string; fxUsdMinor: string; profitUsdMinor: string };
export type TripDetail = { trip: { id: number; number: number; status: string; odometerStartKm: number | null; totals: Totals }; loads: Array<{ id: string }>; expenses: Expense[]; exchanges: Exchange[]; totals: Totals };

export type OptionCategory = Named & { scope: "trip" | "truck" | "company"; proof: string; hasFuelFields: boolean; hasLoadField: boolean };
export type Options = {
  today: string;
  earliestDate: string;
  trip: { id: number; number: number; truckPlate: string; startedOn: string; odometerStartKm: number | null; loads: Array<{ id: string; client: string; fromCity: { nameRu: string; nameUz: string }; toCity: { nameRu: string; nameUz: string } }> } | null;
  categories: Array<(OptionCategory & { subcategories: [] }) | (Named & { subcategories: OptionCategory[] })>;
  currencies: Array<{ code: string; minorExponent: number; nameRu: string; nameUz: string }>;
  rates: { day: string; rates: Array<{ currency: string; unitsPerUsd: string | null }> };
};

export type ExpenseBody = { id: string; documentId: string; categoryId: number; docDate: string; currency: string; amountMinor: string; litersMilli?: string; odometerKm?: number; loadId?: string | null };
export type ExchangeBody = { id: string; documentId: string; docDate: string; fromCurrency: string; fromAmountMinor: string; toCurrency: string; toAmountMinor: string };

/** What the admin sets on a category, as the API takes it. */
export type CategorySettings = Partial<{ allowDriver: boolean; allowOwner: boolean; scopeTrip: boolean; scopeTruck: boolean; scopeCompany: boolean; proof: string; hasFuelFields: boolean; hasLoadField: boolean; driverMode: string; countries: string[]; noteRequired: boolean; parentId: number }>;

export type Line = { account: string; currency: string; amount: string; rate: string; usd: string; driver: number | null; trip: number | null; truck: number | null; load: string | null; category: number | null };

/**
 * An amount of a currency in US cents at a rate, by the rule of the data model, worked out apart from the server:
 * divided exactly, rounded half away from zero. The rate is a decimal text; the currency has two digits after the point.
 */
export function cents(amountMinor: bigint, rate: string): bigint {
  const [whole, fraction = ""] = rate.split(".");
  const scaled = BigInt(whole + fraction);
  const numerator = (amountMinor < 0n ? -amountMinor : amountMinor) * 100n * 10n ** BigInt(fraction.length);
  const denominator = scaled * 100n;
  const rounded = (2n * numerator + denominator) / (2n * denominator);
  return amountMinor < 0n ? -rounded : rounded;
}

let names = 0;

export function spendingKit(app: TestApp) {
  const kit = advancesKit(app);
  const { ok } = kit;

  /** The id of a category of the starting set, by its Russian name. */
  const categoryId = async (company: Company, nameRu: string): Promise<number> =>
    Number((await app.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = $2", [company.id, nameRu]))[0]!.id);

  /** A new category (or, with `parentId`, a subcategory), made by the admin as the app makes it. */
  const newCategory = async (company: Company, settings: CategorySettings = {}, name = `Категория ${++names}`): Promise<number> =>
    (await ok<{ category: { id: number } }>(await postJson(app, "/api/expense-categories", { nameRu: name, nameUz: `Toifa ${names}`, ...settings }, company.admin), 201)).category.id;
  const patchCategory = (company: Company, id: number, change: object) => patchJson(app, `/api/expense-categories/${id}`, change, company.admin);

  /** An expense of 10.00 dollars, today, in the category, unless said otherwise. */
  const expenseBody = (category: number, changes: Partial<ExpenseBody> = {}): ExpenseBody => ({ id: uuid(), documentId: uuid(), categoryId: category, docDate: TODAY, currency: "USD", amountMinor: "1000", ...changes });
  const postExpense = (cookie: string | undefined, body: object) => postJson(app, "/api/me/expenses", body, cookie);
  /** The driver's correction: the fields of the expense with the id of a new document, and the document his form showed. */
  const expenseEdit = (body: ExpenseBody, changes: Partial<ExpenseBody> & { currentDocumentId?: string } = {}) => {
    const { id: _id, ...fields } = body;
    return { ...fields, documentId: uuid(), currentDocumentId: body.documentId, ...changes };
  };
  const putExpense = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/me/expenses/${id}`, body, cookie);
  const cancelExpense = (cookie: string | undefined, id: string, currentDocumentId: string) => postJson(app, `/api/me/expenses/${id}/cancel`, { currentDocumentId }, cookie);
  const spend = async (driver: Driver, category: number, changes: Partial<ExpenseBody> = {}): Promise<ExpenseBody> => {
    const body = expenseBody(category, changes);
    await ok(await postExpense(driver.cookie, body), 201);
    return body;
  };
  const myExpenses = async (cookie: string, query = ""): Promise<{ today: string; expenses: MyExpense[]; nextBefore: string | null }> => ok(await get(app, `/api/me/expenses${query}`, cookie));
  const expenses = async (cookie: string, query = ""): Promise<{ expenses: Expense[]; nextBefore: string | null; totals: { count: number; usdMinor: string } }> => ok(await get(app, `/api/expenses${query}`, cookie));
  const options = async (cookie: string, query = ""): Promise<Options> => ok(await get(app, `/api/me/expense-options${query}`, cookie));

  /** An exchange of 100.00 dollars for 9 000.00 roubles, today, unless said otherwise. */
  const exchangeBody = (changes: Partial<ExchangeBody> = {}): ExchangeBody => ({ id: uuid(), documentId: uuid(), docDate: TODAY, fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "900000", ...changes });
  const postExchange = (cookie: string | undefined, body: object) => postJson(app, "/api/me/exchanges", body, cookie);
  const exchangeEdit = (body: ExchangeBody, changes: Partial<ExchangeBody> & { currentDocumentId?: string } = {}) => {
    const { id: _id, ...fields } = body;
    return { ...fields, documentId: uuid(), currentDocumentId: body.documentId, ...changes };
  };
  const putExchange = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/me/exchanges/${id}`, body, cookie);
  const cancelExchange = (cookie: string | undefined, id: string, currentDocumentId: string) => postJson(app, `/api/me/exchanges/${id}/cancel`, { currentDocumentId }, cookie);
  const exchange = async (driver: Driver, changes: Partial<ExchangeBody> = {}): Promise<ExchangeBody> => {
    const body = exchangeBody(changes);
    await ok(await postExchange(driver.cookie, body), 201);
    return body;
  };
  const myExchanges = async (cookie: string, query = ""): Promise<{ today: string; exchanges: MyExchange[]; nextBefore: string | null }> => ok(await get(app, `/api/me/exchanges${query}`, cookie));
  const exchanges = async (cookie: string, query = ""): Promise<{ exchanges: Exchange[]; nextBefore: string | null; totals: { count: number; fxUsdMinor: string } }> => ok(await get(app, `/api/exchanges${query}`, cookie));

  const tripDetail = async (company: Company, tripId: number, cookie = company.owner): Promise<TripDetail> => ok(await get(app, `/api/trips/${tripId}`, cookie));
  const tripTotals = async (company: Company, tripId: number): Promise<Totals> => (await tripDetail(company, tripId)).totals;

  /** The trip as its driver closed it, and as the owner confirmed it, written straight into the row: the bare state, with no salary accrued and no wallet revalued (the routes are in closing.ts, and helpers/closing.ts calls them). */
  const closeTrip = (tripId: number) => app.query("UPDATE trips SET status = 'closed_by_driver', closed_at = now() WHERE id = $1", [tripId]);
  const confirmTrip = (tripId: number) => app.query("UPDATE trips SET status = 'confirmed', confirmed_at = now() WHERE id = $1", [tripId]);

  /** The lines of a document with every dimension, in the order they were posted. */
  const fullLines = (documentId: string) =>
    app.query<Line>(
      `SELECT account, currency_code AS currency, amount_minor::text AS amount, units_per_usd::text AS rate, usd_minor::text AS usd,
              driver_id::int AS driver, trip_id::int AS trip, truck_id::int AS truck, load_id AS load, category_id::int AS category
         FROM entry_lines WHERE document_id = $1 ORDER BY id`,
      [documentId],
    );
  const expenseRow = async (id: string) =>
    (
      await app.query<{ document_id: string; doc_kind: string; category_id: number; paid_from: string; driver_id: number | null; scope: string; trip_id: number | null; truck_id: number | null; load_id: string | null; amount_minor: string; currency_code: string; proof_status: string }>(
        `SELECT document_id, doc_kind, category_id::int AS category_id, paid_from, driver_id::int AS driver_id, scope, trip_id::int AS trip_id, truck_id::int AS truck_id, load_id,
                amount_minor::text AS amount_minor, currency_code, proof_status
           FROM expenses WHERE id = $1`,
        [id],
      )
    )[0];
  const fuelRow = async (expenseId: string) => (await app.query<{ liters_milli: string; odometer_km: number }>("SELECT liters_milli::text AS liters_milli, odometer_km FROM fuel_details WHERE expense_id = $1", [expenseId]))[0];
  const exchangeRow = async (id: string) =>
    (
      await app.query<{ document_id: string; driver_id: number; trip_id: number | null; from_currency: string; from_amount_minor: string; to_currency: string; to_amount_minor: string }>(
        "SELECT document_id, driver_id::int AS driver_id, trip_id::int AS trip_id, from_currency, from_amount_minor::text AS from_amount_minor, to_currency, to_amount_minor::text AS to_amount_minor FROM exchanges WHERE id = $1",
        [id],
      )
    )[0];

  /** A load of 1 000.00 dollars on a trip, with a client and two cities of its own, added by the owner. Answers its id. */
  const newLoad = async (company: Company, tripId: number, changes: { currency?: string; amountMinor?: string; loadDate?: string } = {}): Promise<string> => {
    const n = ++names;
    const one = async (sql: string, params: unknown[]): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
    const clientId = await one("INSERT INTO clients (company_id, name) VALUES ($1, $2) RETURNING id", [company.id, `Клиент ${n}`]);
    const from = await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, $2, $3) RETURNING id", [company.id, `Откуда ${n}`, `Qayerdan ${n}`]);
    const to = await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, $2, $3) RETURNING id", [company.id, `Куда ${n}`, `Qayerga ${n}`]);
    const body = { id: uuid(), documentId: uuid(), clientId, fromCityId: from, toCityId: to, loadDate: changes.loadDate ?? TODAY, currency: changes.currency ?? "USD", amountMinor: changes.amountMinor ?? "100000" };
    await ok(await postJson(app, `/api/trips/${tripId}/loads`, body, company.owner), 201);
    return body.id;
  };

  /** What the wallet movements of a driver say, as [kind, currency, amount] in the order of the list (newest first). */
  const movementsOf = async (cookie: string): Promise<Movement[]> => (await kit.myWallet(cookie, "?limit=200")).movements;

  return {
    ...kit,
    categoryId,
    newCategory,
    patchCategory,
    expenseBody,
    expenseEdit,
    postExpense,
    putExpense,
    cancelExpense,
    spend,
    myExpenses,
    expenses,
    options,
    exchangeBody,
    exchangeEdit,
    postExchange,
    putExchange,
    cancelExchange,
    exchange,
    myExchanges,
    exchanges,
    tripDetail,
    tripTotals,
    closeTrip,
    confirmTrip,
    fullLines,
    expenseRow,
    fuelRow,
    exchangeRow,
    newLoad,
    movementsOf,
  };
}
