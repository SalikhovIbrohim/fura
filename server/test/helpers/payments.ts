import { expect } from "vitest";
import { get, postJson, putJson, signInAs } from "./http.js";
import { uuid } from "./journal.js";
import type { TestApp } from "./test-app.js";

/** What the tests of payments and debts share: a company with everything a payment needs, the calls of the API, and the invariant. */

export type Named = { id: number; nameRu: string; nameUz: string };
export type Load = {
  id: string;
  tripId: number;
  documentId: string;
  client: { id: number; name: string };
  loadDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  paidMinor: string;
  paymentStatus: "unpaid" | "partial" | "paid";
  hiddenAt: string | null;
};
export type Payment = {
  id: string;
  documentId: string;
  docDate: string;
  client: { id: number; name: string };
  incomeType: Named;
  receivedCurrency: string;
  receivedAmountMinor: string;
  settledCurrency: string;
  settledAmountMinor: string;
  usdMinor: string;
  fxUsdMinor: string;
  allocatedMinor: string;
  unallocatedMinor: string;
  allocations: Array<{ loadId: string; amountMinor: string }>;
  hiddenAt: string | null;
};
export type DebtLoad = {
  id: string;
  kind: "trip" | "opening";
  trip: { id: number; number: number } | null;
  fromCity: Named | null;
  toCity: Named | null;
  loadDate: string;
  currency: string;
  amountMinor: string;
  paidMinor: string;
  remainderMinor: string;
  days: number;
  overdue: boolean;
};
export type Figures = { currency: string; accruedMinor: string; paidMinor: string; balanceMinor: string; usdMinor: string; unallocatedMinor: string };
export type Debt = Figures & { client: { id: number; name: string }; unpaidLoads: number; oldestUnpaidDate: string | null; oldestDays: number | null; overdue: boolean };
export type Debts = {
  today: string;
  closedThrough: string | null;
  dueDays: number;
  debts: Debt[];
  totals: { owedUsdMinor: string; prepaidUsdMinor: string; usdMinor: string; currencies: Array<{ currency: string; balanceMinor: string; usdMinor: string }> };
};
export type ClientDebt = {
  today: string;
  closedThrough: string | null;
  dueDays: number;
  client: { id: number; name: string; isActive: boolean };
  currencies: Array<Figures & { loads: DebtLoad[]; payments: Payment[] }>;
};
export type PaymentPage = { today: string; closedThrough: string | null; dueDays: number; payment: Payment; loads: Array<DebtLoad & { allocatedMinor: string }> };

export type LoadBody = { id: string; documentId: string; clientId: number; fromCityId: number; toCityId: number; loadDate: string; currency: string; amountMinor: string };
export type PaymentBody = {
  id: string;
  documentId: string;
  clientId: number;
  incomeTypeId: number;
  docDate: string;
  receivedCurrency: string;
  receivedAmountMinor: string;
  settledCurrency?: string;
  settledAmountMinor?: string;
};

export type Company = {
  id: number;
  admin: string;
  owner: string;
  driver: string;
  office: string;
  ownerUserId: number;
  clients: number[];
  cities: number[];
  incomeTypes: number[];
};

/** Noon in Tashkent on Thursday the 26th of November 2026. */
export const NOON = new Date("2026-11-26T07:00:00Z");
export const TODAY = "2026-11-26";

/** The rates the tests count by unless they say their own: [currency, day, units per dollar]. */
export const RATES: ReadonlyArray<readonly [string, string, string]> = [
  ["UZS", "2026-10-01", "12000"],
  ["UZS", "2026-11-26", "12500"],
  ["RUB", "2026-10-01", "100"],
];

let nextTelegramId = 81_000;
let plates = 0;

export function paymentsKit(app: TestApp) {
  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
  const rate = (companyId: number, currency: string, day: string, unitsPerUsd: string) =>
    app.query(
      "INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, $2, $3, $4, 'manual') ON CONFLICT (company_id, currency_code, day) DO UPDATE SET units_per_usd = EXCLUDED.units_per_usd",
      [companyId, currency, day, unitsPerUsd],
    );
  const newClient = (companyId: number, name: string) => idOf("INSERT INTO clients (company_id, name) VALUES ($1, $2) RETURNING id", [companyId, name]);

  /** A company with a member of every role signed in, three clients, two cities, its two income types and rates. */
  const newCompany = async (name: string, rates: ReadonlyArray<readonly [string, string, string]> = RATES): Promise<Company> => {
    const id = (await app.admin.createCompany(`${name} ${nextTelegramId}`)).id;
    const member = async (role: "admin" | "owner" | "driver" | "office", memberName: string) => {
      const telegramId = nextTelegramId++;
      const added = await app.admin.addMember(id, telegramId, memberName, role);
      return { userId: added.userId, cookie: await signInAs(app, telegramId) };
    };
    const [admin, owner, driver, office] = [await member("admin", "Админ"), await member("owner", "Владелец"), await member("driver", "Водитель"), await member("office", "Офис")];
    for (const [currency, day, units] of rates) await rate(id, currency, day, units);
    const city = (ru: string, uz: string) => idOf("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, $2, $3) RETURNING id", [id, ru, uz]);
    const incomeTypes = await app.query<{ id: string }>("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id", [id]);
    return {
      id,
      admin: admin.cookie,
      owner: owner.cookie,
      driver: driver.cookie,
      office: office.cookie,
      ownerUserId: owner.userId,
      clients: [await newClient(id, "Клиент Один"), await newClient(id, "Клиент Два"), await newClient(id, "Клиент Три")],
      cities: [await city("Ташкент", "Toshkent"), await city("Москва", "Moskva")],
      incomeTypes: incomeTypes.map((row) => Number(row.id)),
    };
  };

  const ok = async <Body>(response: Response, status = 200): Promise<Body> => {
    const body = await response.json();
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    expect(response.status).toBe(status);
    return body;
  };
  const refused = async (response: Response, status: number, error: string) => {
    expect(await response.json()).toEqual({ error });
    expect(response.status).toBe(status);
  };

  /** A trip on the road, on a truck and with a driver of its own. */
  const startedTrip = async (company: Company): Promise<number> => {
    const truck = await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [company.id, `70 P ${String(++plates).padStart(4, "0")} PP`]);
    const driver = await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, $2) RETURNING id", [company.id, `Водитель ${plates}`]);
    const created = await ok<{ trip: { id: number } }>(await postJson(app, "/api/trips", { truckId: truck, driverId: driver }, company.owner), 201);
    await ok(await postJson(app, `/api/trips/${created.trip.id}/start`, {}, company.owner));
    return created.trip.id;
  };

  /** A load of 1 000.00 dollars for the first client, today, unless said otherwise. */
  const loadBody = (company: Company, changes: Partial<LoadBody> = {}): LoadBody => ({
    id: uuid(),
    documentId: uuid(),
    clientId: company.clients[0]!,
    fromCityId: company.cities[0]!,
    toCityId: company.cities[1]!,
    loadDate: TODAY,
    currency: "USD",
    amountMinor: "100000",
    ...changes,
  });
  const postLoad = (cookie: string | undefined, tripId: number, body: object) => postJson(app, `/api/trips/${tripId}/loads`, body, cookie);
  const putLoad = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/loads/${id}`, body, cookie);
  const cancelLoad = (cookie: string | undefined, id: string) => postJson(app, `/api/loads/${id}/cancel`, undefined, cookie);
  /** The body of a correction of a load: the same fields without the id of the load, with the id of a new document. */
  const loadEdit = (body: LoadBody, changes: Partial<LoadBody> = {}) => {
    const { id: _load, ...rest } = { ...body, documentId: uuid(), ...changes };
    return rest;
  };
  const addLoad = async (company: Company, tripId: number, changes: Partial<LoadBody> = {}): Promise<LoadBody> => {
    const body = loadBody(company, changes);
    await ok(await postLoad(company.owner, tripId, body), 201);
    return body;
  };
  const loadsOf = async (company: Company, tripId: number): Promise<Load[]> => (await ok<{ loads: Load[] }>(await get(app, `/api/trips/${tripId}`, company.owner))).loads;
  /** What is paid of the loads named, in their order: [status, paid]. */
  const paidOf = async (company: Company, tripId: number, ...bodies: LoadBody[]): Promise<Array<[string, string]>> => {
    const loads = await loadsOf(company, tripId);
    return bodies.map((body) => {
      const load = loads.find((item) => item.id === body.id);
      return load ? [load.paymentStatus, load.paidMinor] : ["cancelled", "0"];
    });
  };

  /** A payment of 1 000.00 dollars from the first client, today, in cash, unless said otherwise. */
  const paymentBody = (company: Company, changes: Partial<PaymentBody> = {}): PaymentBody => ({
    id: uuid(),
    documentId: uuid(),
    clientId: company.clients[0]!,
    incomeTypeId: company.incomeTypes[0]!,
    docDate: TODAY,
    receivedCurrency: "USD",
    receivedAmountMinor: "100000",
    ...changes,
  });
  const postPayment = (cookie: string | undefined, body: object) => postJson(app, "/api/payments", body, cookie);
  const putPayment = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/payments/${id}`, body, cookie);
  const cancelPayment = (cookie: string | undefined, id: string) => postJson(app, `/api/payments/${id}/cancel`, undefined, cookie);
  const putAllocations = (cookie: string | undefined, id: string, allocations: Array<{ loadId: string; amountMinor: string }>) => putJson(app, `/api/payments/${id}/allocations`, { allocations }, cookie);
  /** The body of a correction of a payment: the same fields without the id of the payment, with the id of a new document. */
  const paymentEdit = (body: PaymentBody, changes: Partial<PaymentBody> = {}) => {
    const { id: _payment, ...rest } = { ...body, documentId: uuid(), ...changes };
    return rest;
  };
  const pay = async (company: Company, changes: Partial<PaymentBody> = {}): Promise<PaymentBody> => {
    const body = paymentBody(company, changes);
    await ok(await postPayment(company.owner, body), 201);
    return body;
  };
  const paymentOf = async (company: Company, id: string): Promise<Payment> => (await ok<PaymentPage>(await get(app, `/api/payments/${id}`, company.owner))).payment;
  /** What a payment holds: its pairs as [load, amount] in the order of the loads given, and what is left of it. */
  const heldBy = async (company: Company, payment: PaymentBody, ...bodies: LoadBody[]): Promise<{ pairs: string[]; unallocated: string }> => {
    const page = await paymentOf(company, payment.id);
    const held = new Map(page.allocations.map((allocation) => [allocation.loadId, allocation.amountMinor]));
    return { pairs: bodies.map((body) => held.get(body.id) ?? "0"), unallocated: page.unallocatedMinor };
  };

  const debts = async (company: Company, query = ""): Promise<Debts> => ok(await get(app, `/api/clients/debts${query}`, company.owner));
  const debtOf = async (company: Company, clientId: number): Promise<ClientDebt> => ok(await get(app, `/api/clients/${clientId}/debt`, company.owner));
  /** The line of the list of debts for a client and a currency, or undefined. */
  const debtLine = async (company: Company, clientId: number, currency = "USD"): Promise<Debt | undefined> => (await debts(company)).debts.find((debt) => debt.client.id === clientId && debt.currency === currency);

  /** The debt of a client out of the journal: [amount, US cents] per currency. */
  const receivable = async (companyId: number, clientId: number): Promise<Record<string, [string, string]>> => {
    const rows = await app.query<{ currency: string; amount: string; usd: string }>(
      "SELECT currency_code AS currency, sum(amount_minor)::text AS amount, sum(usd_minor)::text AS usd FROM entry_lines WHERE company_id = $1 AND account = 'client_receivable' AND client_id = $2 GROUP BY currency_code",
      [companyId, clientId],
    );
    return Object.fromEntries(rows.map((row) => [row.currency, [row.amount, row.usd]]));
  };

  const linesOf = (documentId: string) =>
    app.query<{ account: string; currency: string; amount: string; rate: string; usd: string; client: number | null; load: string | null }>(
      `SELECT account, currency_code AS currency, amount_minor::text AS amount, units_per_usd::text AS rate, usd_minor::text AS usd, client_id::int AS client, load_id AS load
         FROM entry_lines WHERE document_id = $1 ORDER BY id`,
      [documentId],
    );

  /** Whatever a company holds, in rows: for "nothing was written". */
  const everything = async (companyId: number) => ({
    loads: await app.query("SELECT * FROM loads WHERE company_id = $1 ORDER BY id", [companyId]),
    payments: await app.query("SELECT * FROM payments WHERE company_id = $1 ORDER BY id", [companyId]),
    allocations: await app.query("SELECT payment_id, load_id, client_id, currency_code, amount_minor FROM payment_allocations WHERE company_id = $1 ORDER BY payment_id, load_id", [companyId]),
    documents: await app.query("SELECT id, kind, hidden_at, replaced_by_document_id FROM documents WHERE company_id = $1 ORDER BY seq", [companyId]),
    lines: (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM entry_lines WHERE company_id = $1", [companyId]))[0]!.n,
    outbox: (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM outbox_messages WHERE company_id = $1", [companyId]))[0]!.n,
    audit: (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1", [companyId]))[0]!.n,
  });

  /**
   * The invariant of the allocations, for every client and currency of a company: what is left unpaid of the loads
   * that stand, minus what is left unallocated of the payments that stand, is the debt of the client in the journal.
   * And: the journal sums to zero, no allocation that counts exceeds its load or its payment, and none joins two
   * clients or two currencies.
   */
  const checkInvariant = async (companyId: number): Promise<void> => {
    const sides = await app.query<{ client_id: string; currency: string; unpaid: string; unallocated: string; balance: string }>(
      `WITH load_side AS (
         SELECT l.client_id, l.currency_code AS currency,
                sum(l.amount_minor - COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.load_id = l.id), 0)) AS unpaid
           FROM live_loads l WHERE l.company_id = $1 GROUP BY 1, 2),
       payment_side AS (
         SELECT p.client_id, p.settled_currency AS currency,
                sum(p.settled_amount_minor - COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.payment_id = p.id), 0)) AS unallocated
           FROM live_payments p WHERE p.company_id = $1 GROUP BY 1, 2),
       journal AS (
         SELECT client_id, currency_code AS currency, sum(amount_minor) AS balance
           FROM entry_lines WHERE company_id = $1 AND account = 'client_receivable' GROUP BY 1, 2)
       SELECT client_id, currency, COALESCE(unpaid, 0)::text AS unpaid, COALESCE(unallocated, 0)::text AS unallocated, COALESCE(balance, 0)::text AS balance
         FROM load_side FULL JOIN payment_side USING (client_id, currency) FULL JOIN journal USING (client_id, currency)
        ORDER BY client_id, currency`,
      [companyId],
    );
    for (const side of sides) {
      expect(BigInt(side.unpaid) - BigInt(side.unallocated), `client ${side.client_id} in ${side.currency}: unpaid ${side.unpaid}, unallocated ${side.unallocated}`).toBe(BigInt(side.balance));
    }
    expect(await app.query("SELECT sum(usd_minor)::text AS total FROM entry_lines WHERE company_id = $1", [companyId])).toEqual([{ total: sides.length === 0 ? null : "0" }]);
    expect(await app.query("SELECT d.id FROM documents d WHERE d.company_id = $1 AND (SELECT sum(l.usd_minor) FROM entry_lines l WHERE l.document_id = d.id) <> 0", [companyId])).toEqual([]);
    expect(
      await app.query(
        `SELECT l.id FROM live_loads l
          WHERE l.company_id = $1 AND l.amount_minor < COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.load_id = l.id), 0)`,
        [companyId],
      ),
    ).toEqual([]);
    expect(
      await app.query(
        `SELECT p.id FROM live_payments p
          WHERE p.company_id = $1 AND p.settled_amount_minor < COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.payment_id = p.id), 0)`,
        [companyId],
      ),
    ).toEqual([]);
    expect(
      await app.query(
        `SELECT a.payment_id, a.load_id FROM payment_allocations a
           JOIN payments p ON p.id = a.payment_id JOIN loads l ON l.id = a.load_id
          WHERE a.company_id = $1 AND (p.client_id <> l.client_id OR p.settled_currency <> l.currency_code OR p.company_id <> l.company_id OR a.client_id <> p.client_id OR a.currency_code <> l.currency_code)`,
        [companyId],
      ),
    ).toEqual([]);
  };

  return {
    idOf,
    rate,
    newClient,
    newCompany,
    ok,
    refused,
    startedTrip,
    loadBody,
    postLoad,
    putLoad,
    cancelLoad,
    loadEdit,
    addLoad,
    loadsOf,
    paidOf,
    paymentBody,
    postPayment,
    putPayment,
    cancelPayment,
    putAllocations,
    paymentEdit,
    pay,
    paymentOf,
    heldBy,
    debts,
    debtOf,
    debtLine,
    receivable,
    linesOf,
    everything,
    checkInvariant,
  };
}
