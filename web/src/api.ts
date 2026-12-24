import type { History, HistoryEntity } from "./history";
import type { Lang, TextKey } from "./i18n";

/** The calls of the server's API, as the contract of the first ticket gives them. Errors carry a machine code. */

export const ROLES = ["admin", "owner", "driver", "office"] as const;
export type Role = (typeof ROLES)[number];

export type Me = {
  user: { id: number; name: string; lang: Lang };
  company: { id: number; name: string; appName: string };
  role: Role;
  /** An admin (and an admin who is trying another role) moves between the roles in the settings. */
  canSwitchRole: boolean;
};

export type Config = { botUsername: string | null; devLogin: boolean };

/** `telegramId` is a string: a Telegram id may be larger than a JavaScript number holds exactly. */
export type Member = { userId: number; telegramId: string; name: string; role: Role; isActive: boolean };

export type InviteStatus = "pending" | "used" | "revoked" | "expired";

/**
 * An invite: a personal one-time link that lets a person into the company under this name and role. The links (the
 * one that opens the app inside Telegram, the one for a browser) are there only while it is pending, and either is
 * null when the server does not know the bot or its own address.
 */
export type Invite = {
  id: number;
  name: string;
  role: Role;
  status: InviteStatus;
  createdAt: string;
  expiresAt: string;
  telegramLink: string | null;
  webLink: string | null;
  /** The driver's card it is the link of: whoever signs in by it is that driver. */
  driverId: number | null;
};

export const TRAILER_TYPES = ["tent", "ref"] as const;
export type TrailerType = (typeof TRAILER_TYPES)[number];

/** The rows of the reference lists. Every row has `isActive`: nothing is deleted, a row not used any more is switched off. */
export type TruckDetails = {
  tankLiters: number | null;
  make: string | null;
  year: number | null;
  normL100km: number | null;
  /** The tank of the refrigerator, on a refrigerated trailer. */
  fridgeTankLiters: number | null;
  /** The last day the paper is good for. */
  insuranceUntil: string | null;
  inspectionUntil: string | null;
};
export type Truck = { id: number; plate: string; trailerType: TrailerType; isActive: boolean } & TruckDetails;

/**
 * A driver's card. `defaultSalaryMinor` is US cents. `userId` is the member (a Telegram account with the role
 * "driver") who signs in as this driver, `userName` the name of that member; both null while there is none.
 */
export type Driver = {
  id: number;
  name: string;
  phone: string | null;
  defaultSalaryMinor: number;
  userId: number | null;
  userName: string | null;
  isActive: boolean;
};
export type Client = { id: number; name: string; phone: string | null; isActive: boolean };
/** A row named in both languages: a city, an income type. */
export type NamedPair = { id: number; nameRu: string; nameUz: string; isActive: boolean };
export type City = NamedPair;
export type IncomeType = NamedPair;

export const PROOFS = ["none", "photo", "photo_or_video"] as const;
export type Proof = (typeof PROOFS)[number];

/** What the admin sets on an expense category: who picks it, what an expense of it is tied to, the proof, the extra fields. */
export type CategorySettings = {
  allowDriver: boolean;
  allowOwner: boolean;
  scopeTrip: boolean;
  scopeTruck: boolean;
  scopeCompany: boolean;
  proof: Proof;
  hasFuelFields: boolean;
  hasLoadField: boolean;
  /** How a driver enters it (docs/spec.md, section 17): from his own money, by a request to the owner, as a debt to an intermediary. */
  driverMode: DriverMode;
  /** Where a driver is offered it (nothing: everywhere), and whether he must say what for. */
  countries: Country[];
  noteRequired: boolean;
};

export const COUNTRIES = ["uz", "kz", "ru", "by", "cn"] as const;
export type Country = (typeof COUNTRIES)[number];

export const DRIVER_MODES = ["wallet", "request", "supplier"] as const;
export type DriverMode = (typeof DRIVER_MODES)[number];

/** A category, or a subcategory (`parentId` says of which). `systemCode` marks the two the app itself uses. */
export type Category = CategorySettings & {
  id: number;
  parentId: number | null;
  nameRu: string;
  nameUz: string;
  systemCode: "salary" | "other" | "expired_coupons" | "shortage" | "fuel_shortage" | null;
  isActive: boolean;
};
export type CategoryNode = Category & { subcategories: Category[] };

/** A currency of the company. The dollar is the one everything is valued in. */
export type Currency = { code: string; minorExponent: number; nameRu: string; nameUz: string; isActive: boolean };

/**
 * The reference rate of a currency in force on a day: units of the currency per US dollar, a decimal string with
 * eight digits after the point (never a number: see rates.ts). `day` is the day the rate is of, the day asked for or
 * the nearest earlier one that has a rate; `source` says whether it is the central bank's or was set by hand. The
 * three are null while the currency has no rate that early.
 */
export type Rate = { currency: string; unitsPerUsd: string | null; day: string | null; source: "cbu" | "manual" | null };

/** The rates of a day. `stale`: the bank's rates have not been read for a day and a half, or never. */
export type Rates = { day: string; stale: boolean; lastFetchedAt: string | null; rates: Rate[] };

/** The kinds of documents the cash desk writes; a "reversal" is the document that cancelled one of them. */
export const CASH_KINDS = ["opening_balance", "owner_contribution", "owner_withdrawal", "cash_expense"] as const;
export type CashKind = (typeof CASH_KINDS)[number];
/**
 * What the list of the desk shows: its own operations, the payments of clients, which bring money into it, and what
 * moves between the desk and the drivers: the issue of an advance, the return of money from a wallet, and a salary
 * paid from the desk.
 */
export type CashListedKind = CashKind | "coupon_purchase" | "tank_arrival" | "supplier_payment" | "truck_paper" | "client_payment" | "advance_issue" | "wallet_return" | "salary_payout" | "diesel_sale";
/**
 * What the routes of one document answer with (a correction, a cancellation, the history): what the desk lists, and
 * an expense a driver paid from his wallet, which is corrected through the same routes and is never in the list.
 */
export type OperationKind = CashListedKind | "driver_expense";

/**
 * The cash desk in one currency. Amounts are decimal strings of minor units (tiyin, kopecks, cents), never numbers:
 * see cash.ts. `usdMinor` is what the journal carries the balance at in US cents (each operation at the reference
 * rate of its day), `negative` marks a balance below zero, `hasMovements` a currency money ever moved in.
 */
export type CashBalance = { currency: string; amountMinor: string; usdMinor: string; negative: boolean; hasMovements: boolean };

/** The balances of the desk, with the server's "today" (the last day an operation may carry) and the day the periods are closed through. */
export type Cash = { today: string; closedThrough: string | null; balances: CashBalance[]; totalUsdMinor: string };

type CategoryName = { id: number; nameRu: string; nameUz: string };

/**
 * An operation of the cash desk. `amountMinor` and `usdMinor` are what it did to the desk, signed: plus for money
 * in, minus for money out (a reversal carries the opposite of what it cancels). `expenseId` is there on the current
 * document of an expense (the one that can be corrected); `hiddenAt` on a cancelled or corrected document,
 * `replacedBy` on a corrected one, `reverses` on a reversal. `createdBy` and `hiddenBy` are names; null is the system.
 * A payment of a client names the client; `paymentId` is the payment whose current document this is, and the amount
 * is what came into the desk, in the currency it came in. The issue of an advance and a return from a wallet name the
 * driver; `advanceId` is the advance whose current document of issue this is. An expense a driver paid from his wallet
 * (kind "driver_expense") names the driver too, and its amount is what it did to his wallet.
 */
export type CashOperation = {
  id: string;
  seq: string;
  kind: OperationKind | "reversal";
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  expenseId: string | null;
  scope: "trip" | "truck" | "company" | null;
  category: (CategoryName & { parent: CategoryName | null }) | null;
  truck: { id: number; plate: string } | null;
  /** The trip of an expense on a trip, by the number people know it by; the truck is then the truck of that trip. */
  trip: { id: number; number: number } | null;
  /** The load a dispatcher's commission belongs to. */
  loadId: string | null;
  paymentId: string | null;
  client: { id: number; name: string } | null;
  advanceId: string | null;
  driver: { id: number; name: string } | null;
  note: string | null;
  /** Whose desk it went through: null is the owner's. In the list of the operations only. */
  desk?: DeskRef | null;
  createdBy: string | null;
  createdAt: string;
  hiddenAt: string | null;
  hiddenBy: string | null;
  replacedBy: string | null;
  reverses: { id: string; kind: OperationKind } | null;
};

/** A page of operations, newest first; `nextBefore` asks for the page after it, null when there is none. */
export type CashOperations = { operations: CashOperation[]; nextBefore: string | null };

/** What the money forms send. `id` is the UUID the form made when it opened: sent twice, recorded once. */
/** `note`: the comment of a dividend, a contribution or an expense; an opening balance has none. */
export type CashMoneyInput = { id: string; docDate: string; currency: string; amountMinor: string; note?: string };
/**
 * An expense of the desk. Tied to a trip it names the trip alone (the truck is the trip's own), and a load of that
 * trip when its category asks for one; tied to a truck, the truck; tied to the company, nothing.
 */
export type CashExpenseInput = CashMoneyInput & { categoryId: number; scope: "trip" | "truck" | "company"; truckId: number | null; tripId: number | null; loadId: string | null };
/** The correction of an expense a driver paid may say its litres and odometer, when its category asks for them. */
export type ExpenseCorrection = CashExpenseInput & { litersMilli?: string; odometerKm?: number };

export const TRIP_STATUSES = ["created", "in_transit", "closed_by_driver", "confirmed"] as const;
export type TripStatus = (typeof TRIP_STATUSES)[number];

/**
 * The figures of a trip, US cents out of the journal: what its loads accrued, what was spent on it (the salary
 * apart), the salary accrued, what the driver's exchanges lost, and the profit (income minus the other three).
 */
export type TripTotals = { incomeUsdMinor: string; expensesUsdMinor: string; salaryUsdMinor: string; fxUsdMinor: string; profitUsdMinor: string };

/** A trip: a round of a truck with a driver. `salaryMinor` is the driver's pay for it in US cents, a decimal string. */
export type Trip = {
  id: number;
  number: number;
  status: TripStatus;
  truck: { id: number; plate: string };
  driver: { id: number; name: string };
  salaryMinor: string;
  odometerStartKm: number | null;
  odometerEndKm: number | null;
  startedOn: string | null;
  closedAt: string | null;
  confirmedAt: string | null;
  createdAt: string;
  loadsCount: number;
  totals: TripTotals;
  /** The towns of its loads in the order of the road, each once in a row. */
  route: Array<{ nameRu: string; nameUz: string }>;
  /** On the road without a mark for more than a day: for how many days. */
  quietDays: number | null;
  /** What a trip its driver has closed waits for: him to correct the odometer, his money to be settled, the word of the owner. */
  waits: "odometer" | "difference" | "rest" | "confirm" | null;
};

/**
 * A page of trips, newest first; `nextBefore` asks for the page after it; `nextNumber` is what a new trip would be
 * numbered, null when the numbers have run up to the largest a trip may have (the person then picks a free one).
 */
/** `counts`: how many trips there are in each state. */
export type Trips = { trips: Trip[]; nextBefore: string | null; nextNumber: number | null; counts: Partial<Record<TripStatus, number>>; today: string };

type CityName = { id: number; nameRu: string; nameUz: string };

/**
 * A load: one haul for one client inside a trip. `documentId` is its current accrual, `usdMinor` what it is worth in
 * US cents at the reference rate of its day. `paidMinor` is what the payments of the client have closed of it, in its
 * currency; `paymentStatus` says the same in a word.
 */
export type Load = {
  id: string;
  tripId: number;
  documentId: string;
  client: { id: number; name: string };
  fromCity: CityName;
  toCity: CityName;
  loadDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  paidMinor: string;
  paymentStatus: PaymentStatus;
  hiddenAt: string | null;
  /** Who found the load, his commission in US cents ("0": none) and whether it is paid. */
  dispatcher: { id: number; name: string; phone: string | null; feeMinor: string; paid: boolean } | null;
};

export const PAYMENT_STATUSES = ["unpaid", "partial", "paid"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PROOF_STATUSES = ["not_required", "waiting", "received"] as const;
export type ProofStatus = (typeof PROOF_STATUSES)[number];
export type ExpenseScope = "trip" | "truck" | "company";

/** The litres of a fuel expense, in thousandths as a decimal string ("45500" is 45.5 litres), and the odometer in kilometres. */
export type Fuel = { litersMilli: string; odometerKm: number };

/**
 * An expense that stands, from the cash desk or from a driver's wallet. `documentId` is its current document,
 * `usdMinor` what it is worth in US cents at the reference rate of its day. `paidFrom` says whose money it was, and
 * `driver` whose wallet. `proofStatus` is "waiting" while its category asks for a proof that has not come; `fuel` is
 * there when its category asks for litres and an odometer.
 */
export type Expense = {
  id: string;
  documentId: string;
  docDate: string;
  category: CategoryName & { parent: CategoryName | null; systemCode: "salary" | "other" | null };
  paidFrom: "cash" | "wallet";
  driver: { id: number; name: string } | null;
  scope: ExpenseScope;
  trip: { id: number; number: number } | null;
  truck: { id: number; plate: string } | null;
  loadId: string | null;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  proofStatus: ProofStatus;
  /** How many files were sent as its proof. */
  proofCount: number;
  fuel: Fuel | null;
  createdAt: string;
  createdBy: string | null;
  hiddenAt: string | null;
};

/** An expense of a trip that stands. */
export type TripExpense = Expense;

/** A page of expenses, newest first; `totals` are those of every expense the filter picks, not of the page alone. */
export type Expenses = { today: string; closedThrough: string | null; expenses: Expense[]; nextBefore: string | null; totals: { count: number; usdMinor: string } };

/**
 * The rate of an exchange: "1 `base` = `actual` `quote`" as its two amounts make it, beside "1 `base` = `reference`
 * `quote`" by the reference rates of its day. Decimal strings with four digits after the point.
 */
export type ExchangeRate = { base: string; quote: string; actual: string; reference: string };

/**
 * An exchange a driver made in his wallet. `fromUsdMinor` and `toUsdMinor` are what he gave and got in US cents at the
 * reference rates of that day; `fxUsdMinor` is what the exchange lost against them (above zero) or gained (below): a
 * cost of `trip`, or of the company when he was not on the road.
 */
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
  rate: ExchangeRate;
  createdAt: string;
  createdBy: string | null;
  hiddenAt: string | null;
};

export type Exchanges = { today: string; closedThrough: string | null; exchanges: Exchange[]; nextBefore: string | null; totals: { count: number; fxUsdMinor: string } };

/** What a form of an exchange sends. `documentId` is the id of the document the request writes: a new one for every correction. */
export type ExchangeInput = { documentId: string; docDate: string; fromCurrency: string; fromAmountMinor: string; toCurrency: string; toAmountMinor: string; checked?: boolean };

/** An advance tied to a trip that its driver has not confirmed: money that left the cash desk and is not in his wallet yet. */
export type TripAdvance = { id: string; documentId: string; docDate: string; currency: string; amountMinor: string; usdMinor: string; issuedBy: string | null };

/**
 * What the owner looks at before he confirms a trip, and what the page says of its closing afterwards. `closedBy` and
 * `confirmedBy` are names (null: nobody yet, or the system). `waitingProof` are the expenses of the trip that still
 * wait for their proof, `pendingAdvances` the advances tied to it that the driver has not confirmed: neither stops
 * the confirmation. `wallet` is the wallet of the driver as it is now. `salaryMinor` is what the confirmation will
 * accrue (what it accrued, afterwards), in US cents; `salaryDocumentId` the accrual, null before and for no salary.
 */
export type TripClosing = {
  closedBy: string | null;
  confirmedBy: string | null;
  waitingProof: { count: number; expenses: Expense[] };
  pendingAdvances: TripAdvance[];
  wallet: Wallet;
  salaryMinor: string;
  salaryDocumentId: string | null;
};

/** The page of a trip, with the server's "today" and the day the periods are closed through, for its forms. */
export type TripDetail = {
  trip: Trip;
  loads: Load[];
  expenses: TripExpense[];
  exchanges: Exchange[];
  /** Diesel out of the tank of the company or by coupons: a cost of the trip that nobody paid for on it. */
  stockFuel: { id: string; kind: "coupon" | "tank"; day: string; litersMilli: string; usdMinor: string }[];
  totals: TripTotals;
  closing: TripClosing;
  today: string;
  closedThrough: string | null;
  phone: string | null;
  trailerType: TrailerType;
  marks: Mark[];
  lastOdometerKm: number;
  /** The reading the owner sent back to the driver, while he has not corrected it. */
  odometerRejected: "start" | "end" | null;
  /** What the trip still owes to intermediaries and dispatchers, US cents: not among its expenses until it is paid. */
  owedUsdMinor: string;
  given: TripMoney[];
};

/** Money of a trip on its way to the driver, or already with him. */
export type TripMoney = { id: string; kind: "advance" | "request"; state: "asked" | "agreed" | "given" | "denied" | "received"; day: string; currency: string; amountMinor: string; person: string | null };

/** `odometerEndKm` is corrected by the admin alone, on a trip its driver has closed and the owner has not confirmed yet. */
export type TripInput = { truckId: number; driverId: number; number?: number; salaryMinor?: string; odometerStartKm?: number | null; odometerEndKm?: number };

/**
 * The salary of a driver, US cents out of the journal: what was accrued, what was paid from the cash desk or offset
 * with his wallet, and what is left to pay. Below zero it is what the driver owes the company.
 */
export type Salary = { accruedUsdMinor: string; paidUsdMinor: string; payableUsdMinor: string };

export type SalaryKind = "salary_accrual" | "salary_payout" | "salary_offset" | "wallet_difference";

/**
 * An entry of a salary: an accrual for a trip, a payout from the cash desk, an offset with the wallet. `usdMinor` is
 * what it did to the salary to pay, signed (plus for an accrual, minus for a payment); `currency` and `amountMinor`
 * are the money that left the desk or the wallet (null on an accrual).
 */
export type SalaryEntry = {
  documentId: string;
  kind: SalaryKind;
  docDate: string;
  usdMinor: string;
  currency: string | null;
  amountMinor: string | null;
  trip: { id: number; number: number; truckPlate: string } | null;
  createdAt: string;
  createdBy: string | null;
  /** On the answer to a payout or an offset sent again after it was cancelled; the lists hold only what stands. */
  cancelled: boolean;
};

/** Every driver with his salary; the total is what is left to pay to all of them together. */
export type DriverSalaries = { today: string; closedThrough: string | null; drivers: Array<{ driver: { id: number; name: string; isActive: boolean }; salary: Salary }>; totals: { payableUsdMinor: string } };

/** The salary of a driver with its entries, newest first. */
export type DriverSalaryPage = { today: string; closedThrough: string | null; driver: { id: number; name: string; isActive: boolean }; salary: Salary; entries: SalaryEntry[]; nextBefore: string | null };

/** What the forms of a payout and of an offset send. `documentId` is made by the form: sent twice, recorded once. */
export type SalaryPaymentInput = { documentId: string; docDate: string; currency: string; amountMinor: string };
/** What the form of a load sends. `documentId` is the id of the accrual the request writes: a new one for every correction. */
export type DispatcherInput = { name?: string; phone?: string; feeMinor?: string };
/** The towns are named as they were typed: one of the list, or a new one the server adds to it. `dispatcher`: null, nobody found the load. */
export type LoadInput = { documentId: string; fromCity: string; toCity: string; loadDate: string; currency: string; amountMinor: string; dispatcher: DispatcherInput | null };
/** The client of a new load: one of the list, or the name of a new one. */
export type NewLoad = LoadInput & { id: string } & ({ clientId: number } | { clientName: string });
/** Money for the road: from the desk of who writes it (then the id of the document that takes it), or handed out by the staff. */
export type RoadMoney = { id: string; currency: string; amountMinor: string } & ({ from: "desk"; documentId: string } | { from: "staff" });

/**
 * A payment of a client. What came into the cash desk (`received...`) and how much of the debt it closed, in which
 * currency (`settled...`: the same, unless the debt is in another currency). `usdMinor` is what came in US cents,
 * `fxUsdMinor` the exchange difference of a payment in another currency (a loss above zero). `allocations` say which
 * loads it closed, `unallocatedMinor` what of it closed none yet: a prepayment. `hiddenAt` is filled on a cancelled one.
 */
export type Payment = {
  id: string;
  documentId: string;
  docDate: string;
  client: { id: number; name: string };
  incomeType: CityName;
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

/**
 * A load on the pages of debts: of a trip (with its number and route), or a debt of the day the books began (kind
 * "opening": no trip, no route). `remainderMinor` is what is left unpaid, `days` how long the client has owed it.
 */
export type DebtLoad = {
  id: string;
  kind: "trip" | "opening";
  trip: { id: number; number: number } | null;
  fromCity: CityName | null;
  toCity: CityName | null;
  loadDate: string;
  currency: string;
  amountMinor: string;
  paidMinor: string;
  remainderMinor: string;
  days: number;
  overdue: boolean;
};

/**
 * What a client owes in one currency: `balanceMinor` above zero is a debt, below zero money paid ahead; `usdMinor` is
 * what the journal carries it at in US cents; `unallocatedMinor` is what of the payments closed no load yet.
 */
export type DebtFigures = { currency: string; accruedMinor: string; paidMinor: string; balanceMinor: string; usdMinor: string; unallocatedMinor: string };

/** A line of the list of debts: a client and a currency. */
export type Debt = DebtFigures & { client: { id: number; name: string }; unpaidLoads: number; oldestUnpaidDate: string | null; oldestDays: number | null; overdue: boolean };

/** What the pages of debts need besides the figures: the server's "today", the day the periods are closed through, the days a client has to pay. */
type DebtSettings = { today: string; closedThrough: string | null; dueDays: number };

export type Debts = DebtSettings & {
  debts: Debt[];
  totals: { owedUsdMinor: string; prepaidUsdMinor: string; usdMinor: string; currencies: Array<{ currency: string; balanceMinor: string; usdMinor: string }> };
};

/** The page of a client: by currency, the loads that are not paid in full and the payments that stand. */
export type ClientDebt = DebtSettings & {
  client: { id: number; name: string; isActive: boolean };
  currencies: Array<DebtFigures & { loads: DebtLoad[]; payments: Payment[] }>;
};

/** A payment with the loads it may be allocated to by hand; `allocatedMinor` of a load is what this payment holds of it. */
export type PaymentPage = DebtSettings & { payment: Payment; loads: Array<DebtLoad & { allocatedMinor: string }> };

/** What the form of a payment sends. `documentId` is the id of the document the request writes: a new one for every correction. */
export type PaymentInput = {
  documentId: string;
  clientId: number;
  incomeTypeId: number;
  docDate: string;
  receivedCurrency: string;
  receivedAmountMinor: string;
  settledCurrency?: string;
  settledAmountMinor?: string;
};

export const ADVANCE_STATUSES = ["pending", "confirmed", "cancelled"] as const;
export type AdvanceStatus = (typeof ADVANCE_STATUSES)[number];

/**
 * An advance: money handed to a driver under report. "pending" until the driver confirms in the app that he received
 * it (only then is it in his wallet), "confirmed" after, "cancelled" when the issue was reversed. `documentId` is its
 * current document of issue, `docDate` the day of it, `usdMinor` what it is worth in US cents at the rate of that day.
 * `issuedBy` and `confirmedBy` are names; null is the system.
 */
export type Advance = {
  id: string;
  documentId: string;
  driver: { id: number; name: string };
  trip: { id: number; number: number } | null;
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  status: AdvanceStatus;
  issuedAt: string;
  issuedBy: string | null;
  confirmedAt: string | null;
  confirmedBy: string | null;
  cancelledAt: string | null;
};

/** What the form of an advance sends. `documentId` is the id of the document the request writes: a new one for every correction. `tripId` null: no trip. */
export type AdvanceInput = { documentId: string; driverId: number; tripId: number | null; docDate: string; currency: string; amountMinor: string };

/**
 * A wallet in one currency: what the driver holds (`amountMinor`), what the journal carries it at in US cents
 * (`usdMinor`), what it is worth at today's reference rate (`todayUsdMinor`); `negative` marks a balance below zero.
 */
export type WalletBalance = { currency: string; amountMinor: string; usdMinor: string; todayUsdMinor: string; negative: boolean };

/**
 * The wallet of a driver. `pending` is what was issued and waits for his confirmation, by currency. `netUsdMinor` is
 * what the wallet is worth in US cents at today's rates (a figure for the screen), `carryingUsdMinor` what the journal
 * carries it at, `pendingUsdMinor` the same of what waits. `overdrawn`: the wallet as a whole is below zero, the
 * company owes the driver.
 */
export type Wallet = {
  balances: WalletBalance[];
  pending: Array<{ currency: string; amountMinor: string; usdMinor: string }>;
  netUsdMinor: string;
  carryingUsdMinor: string;
  pendingUsdMinor: string;
  overdrawn: boolean;
};

/**
 * A movement of a wallet. `amountMinor` and `usdMinor` are what it did to the wallet, signed: plus for money in, minus
 * for money out. `kind` is the kind of the document of the journal: "advance_confirm" (an advance received),
 * "wallet_return" (money handed back to the cash desk), and whatever the later sections bring (an expense, an exchange).
 */
export type WalletMovement = {
  documentId: string;
  kind: string;
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  trip: { id: number; number: number } | null;
  /** The form that made the movement: an expense (with its category), or an exchange (it makes two movements). */
  expenseId: string | null;
  category: { nameRu: string; nameUz: string; parent: { nameRu: string; nameUz: string } | null } | null;
  exchangeId: string | null;
  createdAt: string;
  createdBy: string | null;
};

/** A driver on the pages of the wallets: the card, whether a Telegram account signs in as him, his trip on the road. */
export type WalletDriver = { id: number; name: string; isActive: boolean; hasAccount: boolean; canConfirm: boolean; trip: { id: number; number: number } | null };

/** Every driver with the money on his hands, with the server's "today" and the day the periods are closed through. */
export type DriverWallets = {
  today: string;
  closedThrough: string | null;
  drivers: Array<{ driver: WalletDriver; wallet: Wallet }>;
  totals: { netUsdMinor: string; pendingUsdMinor: string };
};

/** The page of a driver: the wallet, the advances that wait for his confirmation, what moved in the wallet (newest first). */
export type DriverWalletPage = {
  today: string;
  closedThrough: string | null;
  driver: WalletDriver;
  wallet: Wallet;
  advances: Advance[];
  movements: WalletMovement[];
  nextBefore: string | null;
};

/**
 * An advance as its driver sees it: `issuedOn` is the day of the issue, `issuedBy` the name of who handed it out.
 * `issueDocumentId` is its current document of issue: the confirmation sends it back, so the driver confirms the
 * amount he was shown and not what a correction has made of the advance since.
 */
export type MyAdvance = {
  id: string;
  issueDocumentId: string;
  currency: string;
  amountMinor: string;
  status: AdvanceStatus;
  issuedOn: string;
  issuedAt: string;
  issuedBy: string | null;
  confirmedAt: string | null;
  tripNumber: number | null;
  /** He said "I have not received it": the money still waits, and he may say "received" when he has it. */
  denied: boolean;
};

/** The driver's own wallet: what he holds, what waits for his confirmation, what moved. */
export type MyWallet = { today: string; wallet: Wallet; advances: MyAdvance[]; movements: WalletMovement[]; nextBefore: string | null };

/** The driver's trip on the road as his screens show it. `odometerStartKm` is null until somebody has entered it. */
export type MyTrip = { id: number; number: number; truckPlate: string; startedOn: string; odometerStartKm: number | null };

/** Who the signed-in driver is, and the trip he is on the road with, when there is one. */
/** `nextTrip`: the trip opened for him when he closed the last one, waiting for him to leave Tashkent (null while he is on the road). */
/** What a driver who is back does next with the money (docs/spec.md, section 25). `money`: amounts above zero. */
export type DriverStep = { step: "give" | "paid" | "receive" | "decision" | "done"; money: Money[]; less: boolean; person: string | null };
export type MyDriver = { settlement?: DriverStep | null; today: string; driver: { id: number; name: string }; trip: MyTrip | null; nextTrip?: { id: number; number: number; truckPlate: string; previousOdometerKm: number } | null };

/**
 * A trip in the driver's own list: where it stands, the odometer, the salary accrued for it once it is confirmed
 * (US cents; null before), and what he himself recorded on it. Nothing of what the trip earned.
 */
export type MyTripSummary = {
  id: number;
  number: number;
  truckPlate: string;
  status: TripStatus;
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

/** The driver's own salary: the figures, and the entries behind them, newest first. */
export type MySalary = { today: string; salary: Salary; entries: SalaryEntry[]; nextBefore: string | null };

/**
 * A category the driver may pick now. `scope` is where the server will put an expense of it (his trip, the truck of
 * his trip, or the company): the form only says it. `proof` is what it will ask for afterwards.
 */
export type OptionCategory = { id: number; nameRu: string; nameUz: string; scope: ExpenseScope; proof: Proof; hasFuelFields: boolean; hasLoadField: boolean; countries: Country[]; noteRequired: boolean };
/** A line of the first list of the driver's form: a category to pick, or a heading with the subcategories to pick under it. */
export type OptionGroup = (OptionCategory & { subcategories: [] }) | { id: number; nameRu: string; nameUz: string; subcategories: OptionCategory[] };
/** A load of the driver's trip, by its route and client: what a dispatcher's commission is picked by. */
export type OptionLoad = { id: string; client: string; fromCity: { nameRu: string; nameUz: string }; toCity: { nameRu: string; nameUz: string } };

/**
 * What the driver's forms offer: the categories with a place now, the currencies in use, his trip with its loads, the
 * days an entry may carry (`earliestDate` to `today`), and the reference rates of `rates.day`.
 */
export type ExpenseOptions = {
  today: string;
  earliestDate: string;
  trip: (MyTrip & { loads: OptionLoad[] }) | null;
  categories: OptionGroup[];
  currencies: Array<{ code: string; minorExponent: number; nameRu: string; nameUz: string }>;
  rates: { day: string; rates: Array<{ currency: string; unitsPerUsd: string | null }> };
};

/**
 * An expense as its driver sees it. `documentId` is its current document: a correction and a cancellation send it
 * back, so he changes what he was shown. `editable`: he may still correct or cancel it.
 */
export type MyExpense = {
  id: string;
  documentId: string;
  docDate: string;
  category: Expense["category"];
  scope: ExpenseScope;
  trip: { id: number; number: number } | null;
  truckPlate: string | null;
  loadId: string | null;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  proofStatus: ProofStatus;
  /** What its category asks for as a proof, how many files he has sent, and whether the bot has reached him about it. */
  proof: Proof;
  proofCount: number;
  botPrompted: boolean;
  fuel: Fuel | null;
  hasFuelFields: boolean;
  hasLoadField: boolean;
  /** Where he was and what he wrote about it. */
  country: Country | null;
  note: string | null;
  noteRequired: boolean;
  editable: boolean;
  cancelled: boolean;
};

/** What the driver's form of an expense sends. The place is not in it: the server decides where the expense goes. */
export type MyExpenseInput = { documentId: string; categoryId: number; docDate: string; currency: string; amountMinor: string; litersMilli?: string; odometerKm?: number; loadId?: string | null; country?: Country; note?: string; checked?: boolean };

/** An exchange as its driver sees it. */
export type MyExchange = {
  id: string;
  documentId: string;
  docDate: string;
  trip: { id: number; number: number } | null;
  fromCurrency: string;
  fromAmountMinor: string;
  toCurrency: string;
  toAmountMinor: string;
  rate: ExchangeRate;
  editable: boolean;
  cancelled: boolean;
};

/** What the Telegram Login Widget hands to the page; sent to the server as it is, the server checks `hash`. */
export type TelegramWidgetUser = {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
  auth_date: number;
  hash: string;
};

/** The server said no (`code` is its machine code), or could not be reached (`code` "network", `status` 0). */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    /** What the server asks to look at once more (code "check"): machine words, each with a text of its own. */
    readonly checks: readonly string[] = [],
  ) {
    super(code);
    this.name = "ApiError";
  }
}

const STATUS_CODES: Record<number, string> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found" };

/** The machine code of a failed answer: the one in its body, or (a proxy's page, an empty body) one by its status. */
export function errorCodeOf(status: number, body: unknown): string {
  if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" && body.error !== "") return body.error;
  return STATUS_CODES[status] ?? "unknown";
}

const checksOf = (body: unknown): string[] =>
  typeof body === "object" && body !== null && "checks" in body && Array.isArray(body.checks) ? body.checks.filter((item): item is string => typeof item === "string") : [];

const ERROR_TEXT = {
  bad_signature: "error.bad_signature",
  expired: "error.expired",
  no_access: "error.no_access",
  unauthorized: "error.unauthorized",
  forbidden: "error.forbidden",
  bad_request: "error.bad_request",
  not_found: "error.not_found",
  already_member: "error.already_member",
  last_admin: "error.last_admin",
  invite_invalid: "error.invite_invalid",
  invite_expired: "error.invite_expired",
  invite_revoked: "error.invite_revoked",
  invite_used: "error.invite_used",
  duplicate: "error.duplicate",
  confirm_first: "error.confirm_first",
  fee_paid: "error.fee_paid",
  fee_too_large: "error.fee_too_large",
  no_fee_category: "error.no_fee_category",
  not_a_driver: "error.not_a_driver",
  already_linked: "error.already_linked",
  driver_card_linked: "error.driver_card_linked",
  card_of_admin: "error.card_of_admin",
  driver_on_trip: "error.driver_on_trip",
  driver_has_money: "error.driver_has_money",
  driver_has_salary: "error.driver_has_salary",
  truck_on_trip: "error.truck_on_trip",
  has_debt: "error.has_debt",
  too_deep: "error.too_deep",
  system_category: "error.system_category",
  system_parent: "error.system_parent",
  bank_unavailable: "error.bank_unavailable",
  no_rate: "error.no_rate",
  period_closed: "error.period_closed",
  future_date: "error.future_date",
  id_conflict: "error.id_conflict",
  already_hidden: "error.already_hidden",
  category_not_allowed: "error.category_not_allowed",
  inactive: "error.inactive",
  wrong_status: "error.wrong_status",
  wallet_not_settled: "error.wallet_not_settled",
  difference_waits: "error.difference_waits",
  wallet_changed: "error.wallet_changed",
  nothing_to_settle: "error.nothing_to_settle",
  advance_pending: "error.advance_pending",
  settled: "error.settled",
  trip_in_use: "error.trip_in_use",
  truck_busy: "error.truck_busy",
  driver_busy: "error.driver_busy",
  number_taken: "error.number_taken",
  client_fixed: "error.client_fixed",
  load_cancelled: "error.load_cancelled",
  load_in_use: "error.load_in_use",
  number_limit: "error.number_limit",
  load_mismatch: "error.load_mismatch",
  allocation_exceeds_load: "error.allocation_exceeds_load",
  allocation_exceeds_payment: "error.allocation_exceeds_payment",
  confirmed: "error.confirmed",
  not_confirmed: "error.not_confirmed",
  advance_cancelled: "error.advance_cancelled",
  advance_changed: "error.advance_changed",
  trip_mismatch: "error.trip_mismatch",
  no_driver_card: "error.no_driver_card",
  no_trip: "error.no_trip",
  truck_no_trip: "error.truck_no_trip",
  not_enough: "error.not_enough",
  advance_waits: "error.advance_waits",
  claim_exists: "error.claim_exists",
  claim_pending: "error.claim_pending",
  not_office: "error.not_office",
  desk_exists: "error.desk_exists",
  already_decided: "error.already_decided",
  locked: "error.locked",
  changed: "error.changed",
  date_too_early: "error.date_too_early",
  already_set: "error.already_set",
  fuel_required: "error.fuel_required",
  already_confirmed: "error.already_confirmed",
  odometer_start_missing: "error.odometer_start_missing",
  odometer_below_start: "error.odometer_below_start",
  telegram_unavailable: "error.telegram_unavailable",
  bot_not_started: "error.bot_not_started",
  proof_not_required: "error.proof_not_required",
  too_large_to_show: "error.too_large_to_show",
  unsupported_media_type: "error.unsupported_media_type",
  payload_too_large: "error.payload_too_large",
  file_used: "error.file_used",
  bad_sheet_id: "error.bad_sheet_id",
  opening_in_use: "error.opening_in_use",
  stale: "error.stale",
  not_due: "error.not_due",
  month_due: "error.month_due",
  already_closed: "error.already_closed",
  bad_period: "error.bad_period",
  paper_date: "error.paper_date",
  period_too_long: "error.period_too_long",
  report_too_large: "error.report_too_large",
  check: "error.check",
  odometer_below: "error.odometer_below",
  odometer_above: "error.odometer_above",
  not_at_base: "error.not_at_base",
  note_required: "error.note_required",
  last_base: "error.last_base",
  coupon_used: "error.coupon_used",
  coupon_expired: "error.coupon_expired",
  no_fuel_category: "error.no_fuel_category",
  already_loaded: "error.already_loaded",
  not_enough_coupons: "error.not_enough_coupons",
  tank_short: "error.tank_short",
  tank_empty: "error.tank_empty",
  tank_spent: "error.tank_spent",
  tank_paid: "error.tank_paid",
  tank_started: "error.tank_started",
  // Said by the app itself: what waits in the phone has not reached the server (outbox.ts).
  not_sent: "error.not_sent",
  network: "error.network",
} as const satisfies Record<string, TextKey>;

/** The key of the dictionary for a machine code (or for whatever was thrown); a code the app does not know is "unknown". */
export function errorTextKey(error: unknown): TextKey {
  const code = error instanceof ApiError ? error.code : typeof error === "string" ? error : "";
  return Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code as keyof typeof ERROR_TEXT] : "error.unknown";
}

const INVITE_ERRORS = ["invite_invalid", "invite_expired", "invite_revoked", "invite_used"] as const;

/**
 * For a sign-in that failed: the text of what is wrong with the invite link the person came by, or null when the
 * failure is about something else. Such a person is not at fault and nothing is broken: they need a new link.
 */
export function inviteErrorKey(error: unknown): TextKey | null {
  const code = INVITE_ERRORS.find((item) => isApiError(error, item));
  return code === undefined ? null : ERROR_TEXT[code];
}

export const isApiError = (error: unknown, code: string): boolean => error instanceof ApiError && error.code === code;

/** Whether the request never came to the server, or nobody there could answer it: it may be sent again as it is. */
export const isUnreachable = (error: unknown): boolean => error instanceof ApiError && (error.status === 0 || error.status >= 502);

/** How long an answer is waited for: on a road the connection may hang without breaking. */
const ANSWER_MS = 25_000;

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      // An older WebView has no such clock: it waits as long as the phone does.
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ANSWER_MS) : undefined,
    });
  } catch {
    throw new ApiError("network", 0);
  }
  if (response.status === 204) return undefined as T;
  const parsed: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(errorCodeOf(response.status, parsed), response.status, checksOf(parsed));
  if (parsed === null) throw new ApiError("unknown", response.status);
  return parsed as T;
}

export const fetchConfig = () => request<Config>("GET", "/api/config");
export const fetchMe = () => request<Me>("GET", "/api/me");
export const switchRole = (role: Role) => request<Me>("POST", "/api/me/role", { role });
export const saveLang = (lang: Lang) => request<Me>("PATCH", "/api/me", { lang });

/** The body of a sign-in, with the code of the invite link the person came by, when there is one. */
export function withInvite<Body extends object>(body: Body, invite: string | null): Body & { invite?: string } {
  return invite === null ? body : { ...body, invite };
}

export const signInWithTelegram = (initData: string, invite: string | null = null) =>
  request<Me>("POST", "/api/auth/telegram", withInvite({ initData }, invite));
export const signInWithWidget = (user: TelegramWidgetUser, invite: string | null = null) =>
  request<Me>("POST", "/api/auth/telegram-widget", withInvite(user, invite));
export const signInDev = (telegramId: number, invite: string | null = null) =>
  request<Me>("POST", "/api/auth/dev", withInvite({ telegramId }, invite));
export const signOut = () => request<void>("POST", "/api/auth/logout");

export const fetchMembers = () => request<{ members: Member[] }>("GET", "/api/members").then((answer) => answer.members);
export const addMember = (input: { telegramId: string; name: string; role: Role }) =>
  request<{ member: Member }>("POST", "/api/members", input).then((answer) => answer.member);
export const changeMember = (userId: number, change: { name?: string; role?: Role; isActive?: boolean }) =>
  request<{ member: Member }>("PATCH", `/api/members/${userId}`, change).then((answer) => answer.member);

export const fetchInvites = () => request<{ invites: Invite[] }>("GET", "/api/invites").then((answer) => answer.invites);
export const createInvite = (input: { name: string; role: Role }) =>
  request<{ invite: Invite }>("POST", "/api/invites", input).then((answer) => answer.invite);
export const revokeInvite = (id: number) => request<{ invite: Invite }>("POST", `/api/invites/${id}/revoke`).then((answer) => answer.invite);

/** The link of a driver's card. The sign-in the card had, if any, ends at once. */
export const makeDriverLink = (driverId: number) => request<{ invite: Invite }>("POST", `/api/drivers/${driverId}/link`).then((answer) => answer.invite);

/** The lists of the admin, counted (rows in use), the day the books begin, and what others have to finish before the month closes. */
export type AdminOverview = {
  lists: { people: number; withoutLogin: number; trucks: number; points: number; clients: number; suppliers: number; categories: number };
  startedOn: string | null;
  todo: { trips: number; requests: number; transfers: number; receipts: number };
};
export const fetchAdminOverview = () => request<AdminOverview>("GET", "/api/admin/overview");

/** The calls of a plain reference list: read it, add a row, change a row (its fields, or switch it off and on). */
export type ListApi<Item, Input> = {
  fetch: () => Promise<Item[]>;
  add: (input: Input) => Promise<Item>;
  change: (id: number, change: Partial<Input> & { isActive?: boolean }) => Promise<Item>;
};

function listApi<Item, Input>(path: string, plural: string, singular: string): ListApi<Item, Input> {
  return {
    fetch: () => request<Record<string, Item[]>>("GET", path).then((answer) => answer[plural] ?? []),
    add: (input) => request<Record<string, Item>>("POST", path, input).then((answer) => answer[singular]!),
    change: (id, change) => request<Record<string, Item>>("PATCH", `${path}/${id}`, change).then((answer) => answer[singular]!),
  };
}

export type TruckInput = { plate: string; trailerType: TrailerType } & TruckDetails;
/** `phone` null is no phone; `userId` null is no Telegram account. */
export type DriverInput = { name: string; phone: string | null; defaultSalaryMinor: number; userId?: number | null };
export type ClientInput = { name: string; phone: string | null };
export type NamedPairInput = { nameRu: string; nameUz: string };

export const trucksApi = listApi<Truck, TruckInput>("/api/trucks", "trucks", "truck");
export const driversApi = listApi<Driver, DriverInput>("/api/drivers", "drivers", "driver");
export const clientsApi = listApi<Client, ClientInput>("/api/clients", "clients", "client");
export type Supplier = Client;
export const suppliersApi = listApi<Supplier, ClientInput>("/api/suppliers", "suppliers", "supplier");
export const citiesApi = listApi<City, NamedPairInput>("/api/cities", "cities", "city");
export const incomeTypesApi = listApi<IncomeType, NamedPairInput>("/api/income-types", "incomeTypes", "incomeType");

export type CategoryInput = CategorySettings & { nameRu: string; nameUz: string };

export const fetchCategories = () => request<{ categories: CategoryNode[] }>("GET", "/api/expense-categories").then((answer) => answer.categories);
/** A new category, or with `parentId` a subcategory of that category. */
export const addCategory = (input: CategoryInput & { parentId?: number }) =>
  request<{ category: Category }>("POST", "/api/expense-categories", input).then((answer) => answer.category);
export const changeCategory = (id: number, change: Partial<CategoryInput> & { isActive?: boolean }) =>
  request<{ category: Category }>("PATCH", `/api/expense-categories/${id}`, change).then((answer) => answer.category);

export const fetchCurrencies = () => request<{ currencies: Currency[] }>("GET", "/api/currencies").then((answer) => answer.currencies);

/** The rates in force on a day; without a day, on today as the server counts it. */
export const fetchRates = (day?: string) => request<Rates>("GET", day === undefined ? "/api/rates" : `/api/rates?day=${encodeURIComponent(day)}`);
/** Sets the rate of a currency on a day by hand. `unitsPerUsd` is a decimal string, as `parseRate` gives it. */
export const setRate = (input: { currency: string; day: string; unitsPerUsd: string }) => request<{ rate: Rate }>("PUT", "/api/rates", input).then((answer) => answer.rate);
/** Puts the central bank's rate of that day back in place of the one set by hand. */
export const resetRate = (input: { currency: string; day: string }) => request<{ rate: Rate }>("POST", "/api/rates/reset", input).then((answer) => answer.rate);
/** Reads today's rates from the central bank now; answers with the rates of today. */
export const refreshRates = () => request<Rates>("POST", "/api/rates/refresh");

const CASH_PATHS = { opening_balance: "opening", owner_contribution: "contributions", owner_withdrawal: "withdrawals" } as const;

export const fetchCash = () => request<Cash>("GET", "/api/cash");
/** A page of the operations: with `hidden`, the cancelled and corrected ones and their reversals too; `before` is `nextBefore` of the page before. */
export const fetchCashOperations = (options: { hidden?: boolean; before?: string | null; limit?: number; desk?: "main" | number } = {}) => {
  const query = new URLSearchParams();
  if (options.hidden) query.set("hidden", "1");
  if (options.desk !== undefined) query.set("desk", String(options.desk));
  if (options.before) query.set("before", options.before);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  const text = query.toString();
  return request<CashOperations>("GET", text === "" ? "/api/cash/operations" : `/api/cash/operations?${text}`);
};
/** The opening balance, a contribution or a withdrawal. */
export const addCashMoney = (kind: Exclude<CashKind, "cash_expense">, input: CashMoneyInput) =>
  request<{ operation: CashOperation }>("POST", `/api/cash/${CASH_PATHS[kind]}`, input).then((answer) => answer.operation);
/** An expense from the desk; `expenseId` is the id of the expense itself, which stays when the expense is corrected. */
export const addCashExpense = (input: CashExpenseInput & { expenseId: string }) =>
  request<{ operation: CashOperation }>("POST", "/api/cash/expenses", input).then((answer) => answer.operation);
/** Corrects an expense: `input.id` is the id of the new document the correction writes. */
export const changeCashExpense = (expenseId: string, input: ExpenseCorrection) =>
  request<{ operation: CashOperation }>("PUT", `/api/cash/expenses/${expenseId}`, input).then((answer) => answer.operation);
export const cancelCashDocument = (id: string) => request<{ operation: CashOperation }>("POST", `/api/cash/documents/${id}/cancel`).then((answer) => answer.operation);
/** The versions of an operation, oldest first. */
export const fetchCashHistory = (id: string) => request<{ versions: CashOperation[] }>("GET", `/api/cash/documents/${id}/history`).then((answer) => answer.versions);

// ---------------------------------------------------------------------------------------------------------------
// The closing of the month (the admin's)

type Party = { id: number; name: string };

/**
 * A balance a month-end run looks at: the cash desk, the wallet of a driver or the debt of a client, in one currency
 * other than the dollar. `amountMinor` is what it holds, `usdMinor` what the journal carries it at (US cents),
 * `unitsPerUsd` the rate it is brought to, `targetUsdMinor` what it is then worth and `differenceUsdMinor` the
 * target minus what is carried (above zero: a gain). The rate and what follows from it are null while the rate of
 * the day is missing. On a line of a document that was written, the amount and the two values are null: it says the
 * difference alone.
 */
export type MonthEndLine = {
  kind: "cash" | "wallet" | "debt";
  driver: Party | null;
  client: Party | null;
  currency: string;
  amountMinor: string | null;
  usdMinor: string | null;
  unitsPerUsd: string | null;
  targetUsdMinor: string | null;
  differenceUsdMinor: string | null;
};

/** A revaluation as the screen of the closing shows it. `createdBy` null: the server wrote it by itself. */
export type MonthEndDocument = { id: string; docDate: string; valueDate: string; createdAt: string; createdBy: string | null; lines: MonthEndLine[]; totalUsdMinor: string };

/**
 * Where the periods of the company stand. `next` is the month that is closed next (null while the company has no
 * documents): its last day, the day the server closes it by itself (after the days of grace), whether it has ended
 * (`due`), whether the admin may close it now (`canRun`), why the server has not closed a month that has ended
 * (`waitsFor`: "grace" is the days in which what belongs to the month is still entered), the
 * currencies that lack a rate of the day, and what the run would write. `last` is the last closing.
 */
export type MonthEndStatus = {
  today: string;
  closedThrough: string | null;
  auto: boolean;
  /** How many whole days after the last day of a month the server waits before it closes it by itself. */
  graceDays: number;
  next: {
    day: string;
    /** The day the server closes it by itself: the day after the days of grace. */
    autoFrom: string;
    due: boolean;
    canRun: boolean;
    waitsFor: "grace" | "no_rate" | "admin" | "auto_off" | null;
    missingRates: string[];
    preview: { asOf: string; provisional: boolean; lines: MonthEndLine[]; totalUsdMinor: string };
  } | null;
  last: { day: string; closedAt: string | null; closedBy: string | null; byItself: boolean; document: MonthEndDocument | null; repeats: MonthEndDocument[] } | null;
  canRepeat: boolean;
};

/**
 * Today as the server counts it, the day the periods are closed through (null: nothing is closed yet), and the month
 * that is closed next (null: the company has no documents): its last day, whether it has ended, and the day the
 * server closes it by itself (`autoCloseOn`, counted by the server; null when it will not: the admin closes it).
 */
export type Period = { today: string; closedThrough: string | null; next: { day: string; due: boolean; autoCloseOn: string | null } | null };

export const fetchMonthEnd = () => request<MonthEndStatus>("GET", "/api/month-end");
/** Closes the month that ends on `day`: the one the screen showed as next. */
export const runMonthEnd = (day: string) => request<{ outcome: { status: "closed"; day: string; documentId: string | null }; status: MonthEndStatus }>("POST", "/api/month-end/run", { day });
/** Revalues the last closed day again, after its rate was corrected. `documentId` null: nothing differed. */
export const repeatMonthEnd = (id: string, day: string) => request<{ documentId: string | null; status: MonthEndStatus }>("POST", "/api/month-end/repeat", { id, day });
export const fetchPeriod = () => request<Period>("GET", "/api/period");

// ---------------------------------------------------------------------------------------------------------------
// The opening balances of the launch day (the admin's)

/**
 * An opening balance as the launch screen lists it: the document, its day, what it holds and what that was worth
 * in US cents on that day. `inUse`: an operation was made with the balance since, so it is corrected no more.
 */
export type OpeningCash = { documentId: string; docDate: string; currency: string; amountMinor: string; usdMinor: string; inUse: boolean; createdAt: string; createdBy: string | null };
export type OpeningWallet = OpeningCash & { driver: Party };
/** `id` is the debt itself (it stays when the debt is corrected); `loadDate` the day it arose; `paidMinor` what the client has paid of it. */
export type OpeningDebt = OpeningCash & { id: string; client: Party; loadDate: string; paidMinor: string };
export type OpeningTotal = { usdMinor: string; currencies: Array<{ currency: string; amountMinor: string; usdMinor: string }> };
export type OpeningOverview = {
  today: string;
  closedThrough: string | null;
  /** The day of the earliest opening balance that stands; null while there is none. */
  launchDate: string | null;
  cash: OpeningCash[];
  wallets: OpeningWallet[];
  debts: OpeningDebt[];
  totals: { cash: OpeningTotal; wallets: OpeningTotal; debts: OpeningTotal; usdMinor: string };
};
type OpeningMoney = { docDate: string; currency: string; amountMinor: string };

export const fetchOpening = () => request<OpeningOverview>("GET", "/api/opening");
/** `input.id` is the id of the document, made by the form. The opening balance of the desk is `addCashMoney("opening_balance", ...)`. */
export const addOpeningWallet = (input: OpeningMoney & { id: string; driverId: number }) => request<{ wallet: OpeningWallet }>("POST", "/api/opening/wallets", input).then((answer) => answer.wallet);
/** Corrects an opening balance: `id` is its current document, `input.documentId` the document the correction writes. */
export const changeOpeningWallet = (id: string, input: OpeningMoney & { documentId: string; driverId: number }) => request<{ wallet: OpeningWallet }>("PUT", `/api/opening/wallets/${id}`, input).then((answer) => answer.wallet);
export const cancelOpeningWallet = (id: string) => request<{ cancelled: true }>("POST", `/api/opening/wallets/${id}/cancel`);
export const changeOpeningCash = (id: string, input: OpeningMoney & { documentId: string }) => request<{ cash: OpeningCash }>("PUT", `/api/opening/cash/${id}`, input).then((answer) => answer.cash);
export const cancelOpeningCash = (id: string) => request<{ cancelled: true }>("POST", `/api/opening/cash/${id}/cancel`);
export const addOpeningDebt = (input: OpeningMoney & { id: string; documentId: string; clientId: number; loadDate: string }) => request<{ debt: OpeningDebt }>("POST", "/api/opening/debts", input).then((answer) => answer.debt);
/** `id` is the debt; the client of a debt is not changed. */
export const changeOpeningDebt = (id: string, input: OpeningMoney & { documentId: string; loadDate: string }) => request<{ debt: OpeningDebt }>("PUT", `/api/opening/debts/${id}`, input).then((answer) => answer.debt);
export const cancelOpeningDebt = (id: string) => request<{ cancelled: true }>("POST", `/api/opening/debts/${id}/cancel`);

/** A page of trips: of one status or several, `before` is `nextBefore` of the page before. */
export const fetchTrips = (options: { status?: readonly TripStatus[]; before?: string | null; limit?: number } = {}) => {
  const query = new URLSearchParams();
  if (options.status && options.status.length > 0) query.set("status", options.status.join(","));
  if (options.before) query.set("before", options.before);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  const text = query.toString();
  return request<Trips>("GET", text === "" ? "/api/trips" : `/api/trips?${text}`);
};
export const fetchTrip = (id: number) => request<TripDetail>("GET", `/api/trips/${id}`);
export const createTrip = (input: TripInput) => request<{ trip: Trip }>("POST", "/api/trips", input).then((answer) => answer.trip);
export const changeTrip = (id: number, change: Partial<TripInput>) => request<{ trip: Trip }>("PATCH", `/api/trips/${id}`, change).then((answer) => answer.trip);
/** Sends a created trip on its way, on the day given. */
export const startTrip = (id: number, input: { startedOn?: string; odometerStartKm?: number }) => request<{ trip: Trip }>("POST", `/api/trips/${id}/start`, input).then((answer) => answer.trip);
/** The owner or the admin closes a trip for its driver, with the odometer at its end. */
export const closeTrip = (id: number, odometerEndKm: number) => request<{ trip: Trip }>("POST", `/api/trips/${id}/close`, { odometerEndKm }).then((answer) => answer.trip);
/**
 * Confirms a trip its driver has closed: the salary is accrued and the wallet of the driver revalued. The two ids are
 * made once for the page: pressed twice, confirmed once. `salaryMinor`, when given, replaces the salary of the trip.
 */
export const confirmTrip = (id: number, input: { salaryDocumentId: string; revaluationDocumentId: string; salaryMinor?: string }) =>
  request<{ trip: Trip; salaryDocumentId: string | null; revaluationDocumentId: string | null }>("POST", `/api/trips/${id}/confirm`, input).then((answer) => answer.trip);
/** The admin corrects the salary of a confirmed trip; `documentId` is the id of the accrual the correction writes. */
export const correctTripSalary = (id: number, input: { salaryMinor: string; documentId: string }) => request<{ trip: Trip }>("PUT", `/api/trips/${id}/salary`, input).then((answer) => answer.trip);
/** The truck, the driver, the first load and the money for the road on one form. Sent twice, put together once. */
export const buildTrip = (input: { truckId: number; driverId: number; load: NewLoad; advances: RoadMoney[] }) => request<{ trip: Trip }>("POST", "/api/trips/build", input).then((answer) => answer.trip);
/** A trip put together by mistake is taken apart, before the departure. */
export const unbuildTrip = (id: number) => request<{ trip: Trip }>("POST", `/api/trips/${id}/unbuild`).then((answer) => answer.trip);
export const giveForRoad = (tripId: number, advances: RoadMoney[]) => request<{ trip: Trip }>("POST", `/api/trips/${tripId}/advances`, { advances }).then((answer) => answer.trip);
/** A new load of a trip; `id` is the id of the load itself, which stays when the load is corrected. */
export const addLoad = (tripId: number, input: NewLoad) => request<{ load: Load }>("POST", `/api/trips/${tripId}/loads`, input).then((answer) => answer.load);
export const changeLoad = (id: string, input: LoadInput & { clientId: number }) => request<{ load: Load }>("PUT", `/api/loads/${id}`, input).then((answer) => answer.load);
export const cancelLoad = (id: string) => request<{ load: Load }>("POST", `/api/loads/${id}/cancel`).then((answer) => answer.load);

/** Who owes how much and for how long: of one currency, or the overdue alone, when asked. */
export const fetchDebts = (options: { currency?: string; overdue?: boolean } = {}) => {
  const query = new URLSearchParams();
  if (options.currency) query.set("currency", options.currency);
  if (options.overdue) query.set("overdue", "1");
  const text = query.toString();
  return request<Debts>("GET", text === "" ? "/api/clients/debts" : `/api/clients/debts?${text}`);
};
export const fetchClientDebt = (clientId: number) => request<ClientDebt>("GET", `/api/clients/${clientId}/debt`);
/** A payment with the loads it may go to; with `paid`, the loads other payments have paid in full as well. */
export const fetchPayment = (id: string, options: { paid?: boolean } = {}) => request<PaymentPage>("GET", options.paid ? `/api/payments/${id}?paid=1` : `/api/payments/${id}`);
/** A new payment; `id` is the id of the payment itself, which stays when the payment is corrected. */
export const addPayment = (input: PaymentInput & { id: string }) => request<{ payment: Payment }>("POST", "/api/payments", input).then((answer) => answer.payment);
export const changePayment = (id: string, input: PaymentInput) => request<{ payment: Payment }>("PUT", `/api/payments/${id}`, input).then((answer) => answer.payment);
export const cancelPayment = (id: string) => request<{ payment: Payment }>("POST", `/api/payments/${id}/cancel`).then((answer) => answer.payment);
/** Puts a payment on exactly these loads; none at all gives it back to the automatic allocation. */
export const allocatePayment = (id: string, allocations: Array<{ loadId: string; amountMinor: string }>) =>
  request<{ payment: Payment }>("PUT", `/api/payments/${id}/allocations`, { allocations }).then((answer) => answer.payment);

/** Every driver with the money on his hands. */
export const fetchDriverWallets = () => request<DriverWallets>("GET", "/api/drivers/wallets");
/** The page of a driver; `before` is `nextBefore` of the page of movements before. */
export const fetchDriverWallet = (driverId: number, options: { before?: string | null } = {}) =>
  request<DriverWalletPage>("GET", options.before ? `/api/drivers/${driverId}/wallet?before=${encodeURIComponent(options.before)}` : `/api/drivers/${driverId}/wallet`);
/** The advances of a driver that he has confirmed, newest first. */
export const fetchConfirmedAdvances = (driverId: number) => request<{ advances: Advance[] }>("GET", `/api/advances?driverId=${driverId}&status=confirmed&limit=20`).then((answer) => answer.advances);
/** A new advance; `id` is the id of the advance itself, which stays when the advance is corrected. */
export const issueAdvance = (input: AdvanceInput & { id: string }) => request<{ advance: Advance }>("POST", "/api/advances", input).then((answer) => answer.advance);
export const changeAdvance = (id: string, input: AdvanceInput) => request<{ advance: Advance }>("PUT", `/api/advances/${id}`, input).then((answer) => answer.advance);
export const cancelAdvance = (id: string) => request<{ advance: Advance }>("POST", `/api/advances/${id}/cancel`).then((answer) => answer.advance);
/** The admin takes a confirmation back: the advance waits for the driver again. */
export const unconfirmAdvance = (id: string) => request<{ advance: Advance }>("POST", `/api/advances/${id}/unconfirm`).then((answer) => answer.advance);
/** The driver handed money back to the cash desk. `documentId` is made by the form: sent twice, recorded once. */
export const recordWalletReturn = (driverId: number, input: { documentId: string; docDate: string; currency: string; amountMinor: string }) =>
  request<{ movement: WalletMovement }>("POST", `/api/drivers/${driverId}/returns`, input).then((answer) => answer.movement);

/** Every driver with what is accrued, paid and left of his salary. */
export const fetchDriverSalaries = () => request<DriverSalaries>("GET", "/api/drivers/salaries");
/** The salary of a driver; `before` is `nextBefore` of the page of entries before. */
export const fetchDriverSalary = (driverId: number, options: { before?: string | null } = {}) =>
  request<DriverSalaryPage>("GET", options.before ? `/api/drivers/${driverId}/salary?before=${encodeURIComponent(options.before)}` : `/api/drivers/${driverId}/salary`);
/** A salary paid from the cash desk. */
export const paySalary = (driverId: number, input: SalaryPaymentInput) => request<{ entry: SalaryEntry; salary: Salary }>("POST", `/api/drivers/${driverId}/salary/payouts`, input);
/** A salary offset with what the driver holds in his wallet. */
export const offsetSalary = (driverId: number, input: SalaryPaymentInput) => request<{ entry: SalaryEntry; salary: Salary }>("POST", `/api/drivers/${driverId}/salary/offsets`, input);
export const cancelSalaryOffset = (driverId: number, documentId: string) => request<{ salary: Salary }>("POST", `/api/drivers/${driverId}/salary/offsets/${documentId}/cancel`);

/** The driver's own: who he is, his wallet, and the confirmation that he received an advance. */
export const fetchMyDriver = () => request<MyDriver>("GET", "/api/me/driver");
export const fetchMyWallet = (options: { before?: string | null } = {}) => request<MyWallet>("GET", options.before ? `/api/me/wallet?before=${encodeURIComponent(options.before)}` : "/api/me/wallet");
/**
 * `documentId` is made once for the advance on the screen: pressed twice, confirmed once. `issueDocumentId` is the
 * issue the card shows: an advance corrected since is refused with `advance_changed` and read again.
 */
export const confirmMyAdvance = (id: string, documentId: string, issueDocumentId: string) =>
  request<{ advance: MyAdvance }>("POST", `/api/me/advances/${id}/confirm`, { documentId, issueDocumentId }).then((answer) => answer.advance);

/** What the driver's forms of an expense and of an exchange offer; with a day, the reference rates of that day. */
export const fetchExpenseOptions = (day?: string) => request<ExpenseOptions>("GET", day === undefined ? "/api/me/expense-options" : `/api/me/expense-options?day=${encodeURIComponent(day)}`);
/** The driver's own expenses that stand, newest first. */
export const fetchMyExpenses = () => request<{ today: string; expenses: MyExpense[]; nextBefore: string | null }>("GET", "/api/me/expenses?limit=200").then((answer) => answer.expenses);
/** `currentDocumentId` is the document the form showed: an expense corrected since is refused with `changed`. */
export const changeMyExpense = (id: string, input: MyExpenseInput & { currentDocumentId: string }) => request<{ expense: MyExpense }>("PUT", `/api/me/expenses/${id}`, input).then((answer) => answer.expense);
export const cancelMyExpense = (id: string, currentDocumentId: string) => request<{ expense: MyExpense }>("POST", `/api/me/expenses/${id}/cancel`, { currentDocumentId }).then((answer) => answer.expense);
/** The driver's own exchanges that stand, newest first. */
export const fetchMyExchanges = () => request<{ today: string; exchanges: MyExchange[]; nextBefore: string | null }>("GET", "/api/me/exchanges?limit=200").then((answer) => answer.exchanges);
export const changeMyExchange = (id: string, input: ExchangeInput & { currentDocumentId: string }) => request<{ exchange: MyExchange }>("PUT", `/api/me/exchanges/${id}`, input).then((answer) => answer.exchange);
export const cancelMyExchange = (id: string, currentDocumentId: string) => request<{ exchange: MyExchange }>("POST", `/api/me/exchanges/${id}/cancel`, { currentDocumentId }).then((answer) => answer.exchange);
/** The driver closes the trip he is on the road with, with the odometer at its end. */
export const closeMyTrip = (input: { odometerEndKm: number; noLocation?: boolean; checked?: boolean }) => request<{ trip: MyTripSummary }>("POST", "/api/me/trip/close", input).then((answer) => answer.trip);
/** The driver's own trips, newest first. */
export const fetchMyTrips = () => request<{ today: string; trips: MyTripSummary[] }>("GET", "/api/me/trips?limit=10").then((answer) => answer.trips);
/** The driver's own salary. */
export const fetchMySalary = () => request<MySalary>("GET", "/api/me/salary?limit=10");
/** The odometer at the start of the trip the driver is on the road with, while nobody has entered it. */
export const startMyTrip = (odometerStartKm: number, place?: Place) => request<{ trip: MyTrip }>("POST", "/api/me/trip/start", { odometerStartKm, ...(place && { place }) }).then((answer) => answer.trip);
export const setMyOdometer = (odometerStartKm: number) => request<{ trip: MyTrip }>("PATCH", "/api/me/trip", { odometerStartKm }).then((answer) => answer.trip);

/** The expenses that stand, for the owner and the admin: of a driver, of a trip, or (the admin alone) those that wait in "other". */
export const fetchExpenses = (filter: { driverId?: number; tripId?: number; paidFrom?: "cash" | "wallet"; other?: boolean; before?: string | null; limit?: number } = {}) => {
  const query = new URLSearchParams();
  if (filter.driverId !== undefined) query.set("driverId", String(filter.driverId));
  if (filter.tripId !== undefined) query.set("tripId", String(filter.tripId));
  if (filter.paidFrom) query.set("paidFrom", filter.paidFrom);
  if (filter.other) query.set("other", "1");
  if (filter.before) query.set("before", filter.before);
  if (filter.limit !== undefined) query.set("limit", String(filter.limit));
  const text = query.toString();
  return request<Expenses>("GET", text === "" ? "/api/expenses" : `/api/expenses?${text}`);
};
/** The exchanges that stand, for the owner and the admin: of a driver, or of a trip. */
export const fetchExchanges = (filter: { driverId?: number; tripId?: number; before?: string | null; limit?: number } = {}) => {
  const query = new URLSearchParams();
  if (filter.driverId !== undefined) query.set("driverId", String(filter.driverId));
  if (filter.tripId !== undefined) query.set("tripId", String(filter.tripId));
  if (filter.before) query.set("before", filter.before);
  if (filter.limit !== undefined) query.set("limit", String(filter.limit));
  const text = query.toString();
  return request<Exchanges>("GET", text === "" ? "/api/exchanges" : `/api/exchanges?${text}`);
};
/** The admin corrects an exchange; `currentDocumentId` is the document the form showed. */
export const changeExchange = (id: string, input: ExchangeInput & { currentDocumentId: string }) => request<{ exchange: Exchange }>("PUT", `/api/exchanges/${id}`, input).then((answer) => answer.exchange);
export const cancelExchange = (id: string, currentDocumentId: string) => request<{ exchange: Exchange }>("POST", `/api/exchanges/${id}/cancel`, { currentDocumentId }).then((answer) => answer.exchange);

// ---------------------------------------------------------------------------------------------------------------
// Proofs of expenses

export type AttachmentKind = "photo" | "video" | "video_note";

/**
 * A file sent as the proof of an expense. `source`: sent to the bot in the chat, or picked in the form of the
 * expense (which may be an old picture from the gallery). `tooLarge`: above the 20 MB a bot may download, so the app
 * cannot show it.
 */
export type Attachment = { id: number; kind: AttachmentKind; source: "chat" | "form"; sizeBytes: number | null; durationSeconds: number | null; createdAt: string; sentBy: string | null; tooLarge: boolean };

/** What waits for a proof from the driver, oldest first, and what the bot can do (`link` is null when the server does not know its name). */
export type MyProofs = { bot: BotInfo; waiting: MyExpense[] };

/**
 * The bot as a driver is told of it: whether the installation has one, the link to its chat, and whether Telegram
 * delivers to this installation what people send it (`webhookIsOurs`). While it does not, the bot takes no files, and
 * the app must not send a driver to it as if it did.
 */
export type BotInfo = { configured: boolean; link: string | null; webhookIsOurs: boolean };

/**
 * Whether the bot can take proofs, for the admin: the installation has a bot (`configured`), Telegram delivers its
 * updates here (`webhookIsOurs`), and why the server could not tell (`lastError`, a machine code, or null).
 */
export type TelegramStatus = { configured: boolean; webhookIsOurs: boolean; lastError: string | null };

export const fetchTelegramStatus = () => request<TelegramStatus>("GET", "/api/telegram/status");

export const fetchMyProofs = () => request<MyProofs>("GET", "/api/me/proofs");

/** The files of an expense: for the owner and the admin, or (`mine`) for the driver who paid it. */
export const fetchAttachments = (expenseId: string, mine = false) => request<{ attachments: Attachment[] }>("GET", `${mine ? "/api/me" : "/api"}/expenses/${expenseId}/attachments`).then((answer) => answer.attachments);

/**
 * The bytes of a file, through the server (the browser never talks to Telegram), as an address of this page's own to
 * show it by. Whoever shows it gives the address back with `URL.revokeObjectURL` when it is not needed any more.
 */
export async function fetchAttachmentFile(id: number, mine = false): Promise<{ url: string; type: string }> {
  let response: Response;
  try {
    response = await fetch(`${mine ? "/api/me" : "/api"}/attachments/${id}/file`, { credentials: "same-origin" });
  } catch {
    throw new ApiError("network", 0);
  }
  if (!response.ok) throw new ApiError(errorCodeOf(response.status, await response.json().catch(() => null)), response.status);
  const blob = await response.blob();
  return { url: URL.createObjectURL(blob), type: blob.type };
}

/** A photo picked in the form of an expense: the file itself is the body. The server passes it to Telegram and records it as a proof. */
export async function uploadExpensePhoto(expenseId: string, file: Blob): Promise<{ expense: MyExpense; attachments: Attachment[] }> {
  let response: Response;
  try {
    response = await fetch(`/api/me/expenses/${expenseId}/photo`, { method: "POST", credentials: "same-origin", headers: { Accept: "application/json", "Content-Type": "application/octet-stream" }, body: file });
  } catch {
    throw new ApiError("network", 0);
  }
  const parsed: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(errorCodeOf(response.status, parsed), response.status);
  return parsed as { expense: MyExpense; attachments: Attachment[] };
}

/** The admin records an expense a driver forgot, on a trip of his: from his wallet, as his own form would. */
export const addForgottenExpense = (tripId: number, input: MyExpenseInput & { id: string }) => request<{ expense: Expense }>("POST", `/api/trips/${tripId}/driver-expenses`, input).then((answer) => answer.expense);

// ---------------------------------------------------------------------------------------------------------------
// Mirrors and notifications

export type MirrorChannel = "telegram" | "sheets";

/**
 * The queue of a channel as the admin is shown it: when it last sent something, how many events wait, were given up
 * or were skipped (and since when), what holds it up now (`problem`: a machine code, or null), and the oldest failure.
 */
export type QueueStatus = {
  lastSuccessAt: string | null;
  pending: number;
  failed: number;
  skipped: number;
  skippedSince: string | null;
  problem: string | null;
  oldestFailure: { at: string; code: string; status: "pending" | "failed" } | null;
};

/**
 * The two mirrors and the notifications of the company. A channel is `configured` when everything it needs is there:
 * for Telegram the bot of the installation and a group bound with /bind; for the sheet the key of a Google service
 * account on the server and a spreadsheet named here (shared with `serviceAccountEmail` as an editor).
 * `notifications.notStarted` are the owners the bot cannot write to until they start it.
 */
export type MirrorsStatus = {
  telegram: QueueStatus & { configured: boolean; botConfigured: boolean; groupBound: boolean; topics: boolean };
  sheets: QueueStatus & { configured: boolean; keyConfigured: boolean; sheetNamed: boolean; serviceAccountEmail: string | null };
  notifications: { pending: number; failed: number; lastSuccessAt: string | null; notStarted: string[] };
};

/** What the admin sets for the company: the language of the mirrors, the Google sheet, the days a client has to pay a load. */
export type CompanySettings = { lang: Lang; googleSheetId: string | null; paymentDueDays: number; roundTrips: boolean; appName: string };

export const fetchMirrorsStatus = () => request<MirrorsStatus>("GET", "/api/mirrors/status");
/** The rows of a channel that were given up are tried again. Answers how many. */
export const retryMirror = (channel: MirrorChannel | "notifications") => request<{ requeued: number }>("POST", "/api/mirrors/retry", { channel }).then((answer) => answer.requeued);
/** The skipped events of a channel written on the day `since` or later are sent after all. Answers how many. */
export const sendSkipped = (channel: MirrorChannel, since: string) => request<{ requeued: number }>("POST", "/api/mirrors/send-skipped", { channel, since }).then((answer) => answer.requeued);
export const fetchCompanySettings = () => request<{ settings: CompanySettings }>("GET", "/api/company-settings").then((answer) => answer.settings);
/** `googleSheetId` may be the id of the spreadsheet or its whole address; null takes the sheet away. `skipped`: the events of before that were not sent to a sheet just named. */
export const saveCompanySettings = (change: Partial<CompanySettings>) => request<{ settings: CompanySettings; skipped: number }>("PATCH", "/api/company-settings", change);

/** Which of the three notifications an owner wants; `botLink` is the chat with the bot, which he must have started to be written to (null when the server does not know the bot's name). */
export type NotificationSettings = { tripClosed: boolean; walletOverdrawn: boolean; paymentOverdue: boolean };
export type MyNotifications = { settings: NotificationSettings; botLink: string | null };

export const fetchNotificationSettings = () => request<MyNotifications>("GET", "/api/notifications/settings");
export const saveNotificationSettings = (settings: NotificationSettings) => request<MyNotifications>("PUT", "/api/notifications/settings", settings);

// ---------------------------------------------------------------------------------------------------------------
// History

/** The history of an entry: for the owner and the admin any entry, for a driver (`mine`) his own expense or exchange. */
export const fetchHistory = (entity: HistoryEntity, id: string | number, mine = false) => request<History>("GET", `${mine ? "/api/me" : "/api"}/history/${entity}/${id}`);

// ---------------------------------------------------------------------------------------------------------------
// The reports of the owner and the admin

/** The five reports, by the names the server knows them by. */
export const REPORTS = ["summary", "trucks", "trips", "expenses", "debts"] as const;
export type ReportName = (typeof REPORTS)[number];

/** The days a report is of, both inside. */
export type ReportPeriod = { from: string; to: string };

/** An amount in a currency with what the journal carries it at in US cents; both decimal strings, signed. */
export type ReportMoney = { currency: string; amountMinor: string; usdMinor: string };

/** The profit of a span of days, in US cents: what came in, what was spent on the trucks and on the company, the exchange differences. */
export type PeriodProfit = ReportPeriod & {
  incomeUsdMinor: string;
  truckExpensesUsdMinor: string;
  companyExpensesUsdMinor: string;
  tripFxUsdMinor: string;
  companyFxUsdMinor: string;
  profitUsdMinor: string;
};

/**
 * The summary, as of today: the desk by currency, what every driver holds (and what waits for his confirmation), what
 * every client owes or paid ahead, the profit of this month and of the one before, and the day the months are closed
 * through. `totalUsdMinor` is the desk, the wallets, the advances on the way and the debts together.
 */
export type SummaryReport = {
  today: string;
  period: { closedThrough: string | null };
  cash: { balances: ReportMoney[]; usdMinor: string };
  drivers: {
    rows: Array<{ driver: { id: number; name: string }; balances: ReportMoney[]; usdMinor: string; pending: ReportMoney[]; pendingUsdMinor: string }>;
    usdMinor: string;
    pendingUsdMinor: string;
  };
  debts: { rows: Array<{ client: { id: number; name: string }; balances: ReportMoney[]; usdMinor: string }>; owedUsdMinor: string; prepaidUsdMinor: string; usdMinor: string };
  profit: { month: PeriodProfit; previous: PeriodProfit };
  totalUsdMinor: string;
};

/** What a truck made in a period, in US cents. `truckExpensesUsdMinor` is what was spent on it outside its trips. */
export type TruckFigures = {
  incomeUsdMinor: string;
  tripExpensesUsdMinor: string;
  salaryUsdMinor: string;
  fxUsdMinor: string;
  truckExpensesUsdMinor: string;
  profitUsdMinor: string;
};

/** The profit of the trucks; with the company's own block (its expenses, its exchange difference) it is the profit of the company. */
export type TrucksReport = ReportPeriod & {
  trucks: Array<{ truck: { id: number; plate: string; isActive: boolean } } & TruckFigures>;
  totals: TruckFigures;
  company: { expensesUsdMinor: string; fxUsdMinor: string };
  profitUsdMinor: string;
};

export type TripFigures = { incomeUsdMinor: string; expensesUsdMinor: string; salaryUsdMinor: string; fxUsdMinor: string; profitUsdMinor: string };

/** A trip in a period: what the operations dated in the period make of it. */
export type ReportTrip = { trip: { id: number; number: number; startedOn: string | null }; truck: { id: number; plate: string }; driver: { id: number; name: string } } & TripFigures;

export type TripsReport = ReportPeriod & { trips: ReportTrip[]; totals: TripFigures };

/**
 * A line under a trip: a load, an expense, the salary, or an exchange of the driver (its line is the difference it
 * made). `correctionOf` is the day of an entry of an earlier period this line takes back (its amounts are turned).
 */
export type TripRow = {
  tripId: number;
  tripNumber: number;
  date: string;
  kind: "load" | "expense" | "salary" | "exchange";
  correctionOf: string | null;
  category: { nameRu: string; nameUz: string; parent: { nameRu: string; nameUz: string } | null } | null;
  paidBy: { id: number; name: string } | null;
  load: { client: string; fromCity: { nameRu: string; nameUz: string } | null; toCity: { nameRu: string; nameUz: string } | null } | null;
  exchange: { fromCurrency: string; fromAmountMinor: string; toCurrency: string; toAmountMinor: string } | null;
  currency: string;
  amountMinor: string;
  incomeUsdMinor: string;
  expenseUsdMinor: string;
};

export type TripRowsReport = ReportPeriod & { trip: ReportTrip; rows: TripRow[] };

/** A sum of expenses: in US cents, and by currency as it was paid. */
export type ExpenseSums = { usdMinor: string; amounts: ReportMoney[] };

/** The expenses by category. A subcategory with `category` null is what was spent on the category itself. */
export type ExpensesReport = ReportPeriod & {
  truck: { id: number; plate: string } | null;
  driver: { id: number; name: string } | null;
  categories: Array<
    { category: { id: number; nameRu: string; nameUz: string; systemCode: "salary" | "other" | null } } & ExpenseSums & { subcategories: Array<{ category: { id: number; nameRu: string; nameUz: string } | null } & ExpenseSums> }
  >;
  totals: ExpenseSums;
};

/** What a client owes in one currency: accrued, paid, left; what of it is unpaid loads and how old they are. */
export type ReportDebtRow = {
  currency: string;
  accruedMinor: string;
  paidMinor: string;
  balanceMinor: string;
  usdMinor: string;
  unpaidMinor: string;
  prepaidMinor: string;
  unpaidLoads: number;
  oldestUnpaidDate: string | null;
  oldestDays: number | null;
  aging: { upTo30Minor: string; upTo60Minor: string; upTo90Minor: string; olderMinor: string };
  overdueMinor: string;
  overdue: boolean;
};

export type DebtsReport = {
  today: string;
  dueDays: number;
  clients: Array<{ client: { id: number; name: string }; usdMinor: string; rows: ReportDebtRow[] }>;
  totals: { owedUsdMinor: string; prepaidUsdMinor: string; usdMinor: string; currencies: Array<{ currency: string; balanceMinor: string; usdMinor: string }> };
};

/** What narrows the report of the expenses: a truck, and the driver whose wallet paid. */
export type ExpensesFilter = { truckId?: number; driverId?: number };

const periodQuery = (period: ReportPeriod, filter: ExpensesFilter = {}): string => {
  const query = new URLSearchParams({ from: period.from, to: period.to });
  if (filter.truckId !== undefined) query.set("truckId", String(filter.truckId));
  if (filter.driverId !== undefined) query.set("driverId", String(filter.driverId));
  return query.toString();
};

export const fetchSummaryReport = () => request<SummaryReport>("GET", "/api/reports/summary");
export const fetchTrucksReport = (period: ReportPeriod) => request<TrucksReport>("GET", `/api/reports/trucks?${periodQuery(period)}`);
export const fetchTripsReport = (period: ReportPeriod) => request<TripsReport>("GET", `/api/reports/trips?${periodQuery(period)}`);
/** A trip of the report opened: its lines of the period. */
export const fetchTripRows = (tripId: number, period: ReportPeriod) => request<TripRowsReport>("GET", `/api/reports/trips/${tripId}?${periodQuery(period)}`);
export const fetchExpensesReport = (period: ReportPeriod, filter: ExpensesFilter = {}) => request<ExpensesReport>("GET", `/api/reports/expenses?${periodQuery(period, filter)}`);
export const fetchDebtsReport = () => request<DebtsReport>("GET", "/api/reports/debts");

/** What a file of a report is asked with: the report, its period where it has one, the filters of the expenses, the language of the file. */
export type ExportRequest = { report: ReportName; from?: string; to?: string; truckId?: number; driverId?: number; lang: Lang };

/**
 * A link to the file of a report that needs no session cookie, good for ten minutes: `url` is a path of this server.
 * Asked for before every download, so that Telegram's own downloader (which has no cookie) can fetch the file.
 */
export type ExportLink = { url: string; fileName: string; expiresAt: string };
export const createExportLink = (body: ExportRequest) => request<ExportLink>("POST", "/api/reports/export-links", body);

// ---------------------------------------------------------------------------------------------------------------
// Requests for payment (docs/spec.md, section 17): the driver asks for the fuel or the crossing, the owner pays.

export type RequestStatus = "pending" | "approved" | "rejected" | "cancelled" | "paid";
export type PaymentRequest = {
  id: string;
  status: RequestStatus;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string };
  category: { id: number; nameRu: string; nameUz: string };
  /** The intermediary a record is owed to; null on an ordinary request. */
  supplier: { id: number; name: string } | null;
  currency: string;
  amountMinor: string;
  litersMilli: string | null;
  odometerKm: number | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  expenseId: string | null;
};
export type RequestOptions = { trip: { id: number; number: number; truckPlate: string } | null; categories: OptionGroup[]; supplierCategories: OptionGroup[]; suppliers: { id: number; name: string }[] };
export type RequestInput = { id: string; categoryId: number; supplierId?: number; currency: string; amountMinor: string; litersMilli?: string; odometerKm?: number; checked?: boolean };
export type PayInput = { documentId: string; expenseId: string; docDate: string; currency?: string; amountMinor?: string };

export const fetchRequestOptions = () => request<RequestOptions>("GET", "/api/me/request-options");
export const fetchMyRequests = () => request<{ requests: PaymentRequest[] }>("GET", "/api/me/payment-requests").then((answer) => answer.requests);
export const cancelMyRequest = (id: string) => request<{ request: PaymentRequest }>("POST", `/api/me/payment-requests/${encodeURIComponent(id)}/cancel`).then((answer) => answer.request);
/** Without a status: the requests that wait for the owner (pending and approved). */
export const fetchPaymentRequests = (status?: RequestStatus) =>
  request<{ requests: PaymentRequest[] }>("GET", status === undefined ? "/api/payment-requests" : `/api/payment-requests?status=${status}`).then((answer) => answer.requests);
export const decidePaymentRequest = (id: string, decision: "approve" | "reject") => request<{ request: PaymentRequest }>("POST", `/api/payment-requests/${encodeURIComponent(id)}/${decision}`).then((answer) => answer.request);

/** The debts to one intermediary: what the drivers wrote down and nobody has paid yet. */
export type SupplierDebt = { supplier: { id: number; name: string }; totals: { currency: string; amountMinor: string }[]; records: PaymentRequest[]; tank: { id: string; day: string; litersMilli: string; currency: string; amountMinor: string }[] };
export const fetchSupplierDebts = () => request<{ debts: SupplierDebt[] }>("GET", "/api/supplier-debts").then((answer) => answer.debts);
export const paySupplier = (supplierId: number, input: { docDate: string; items: { requestId: string; documentId: string; expenseId: string }[]; tank: { moveId: string; documentId: string }[] }) =>
  request<{ requests: PaymentRequest[] }>("POST", `/api/suppliers/${supplierId}/pay`, input).then((answer) => answer.requests);

// The sale of diesel (docs/spec.md, section 17): the owner sold what was drained from a truck.
export type DieselSaleInput = { id: string; saleId: string; docDate: string; truckId: number; litersMilli: string; currency: string; amountMinor: string };
export const sellDiesel = (input: DieselSaleInput) => request<{ operation: CashOperation }>("POST", "/api/diesel-sales", input).then((answer) => answer.operation);
export type DieselReport = ReportPeriod & { trucks: { truck: { id: number; plate: string }; litersMilli: string; incomeUsdMinor: string }[]; litersMilli: string; incomeUsdMinor: string };
export const fetchDieselReport = (period: ReportPeriod) => request<DieselReport>("GET", `/api/reports/diesel?${periodQuery(period)}`);

// ---------------------------------------------------------------------------------------------------------------
// Cash desks (docs/spec.md, section 17): the owner's desk and the desks of the office.

export type DeskMoney = { currency: string; amountMinor: string };
export type DeskRef = { id: number; name: string };
/** A transfer between the owner's desk (null) and a desk of the office; it counts once the receiver confirms it. */
export type DeskTransfer = { id: string; from: DeskRef | null; to: DeskRef | null; currency: string; amountMinor: string; status: "pending" | "confirmed" | "cancelled"; createdAt: string; createdBy: string | null; decidedAt: string | null };
/** Every desk with its part of the total in dollars, as the journal carries it: the parts add up to the total. */
export type DesksOverview = { totalUsdMinor: string; main: DeskMoney[]; mainUsdMinor: string; desks: Array<DeskRef & { userId: number; member: string; isActive: boolean; balances: DeskMoney[]; usdMinor: string }>; transfers: DeskTransfer[] };
/** The desk of the office member who asks; `desk` null while the admin has given him none. */
export type OfficeDesk = { desk: DeskRef | null; today: string; balances: DeskMoney[]; transfers: DeskTransfer[]; operations: CashOperation[] };
export type OfficeOptions = {
  desk: DeskRef;
  today: string;
  clients: DeskRef[];
  trucks: DeskRef[];
  incomeTypes: Array<{ id: number; nameRu: string; nameUz: string }>;
  drivers: Array<DeskRef & { trip: { id: number; number: number; truckPlate: string } | null }>;
  trips: Array<{ id: number; number: number; truckPlate: string; driver: string }>;
  categories: Array<{ id: number; nameRu: string; nameUz: string; scopeTrip: boolean; scopeTruck: boolean; scopeCompany: boolean }>;
};
export const fetchDesks = () => request<DesksOverview>("GET", "/api/desks");
/** The last transfers a desk received or sent, once they were received. */
export const fetchDeskTransfers = (desk: "main" | number) => request<{ transfers: DeskTransfer[] }>("GET", `/api/desk-transfers?desk=${desk}`).then((answer) => answer.transfers);
export const addDesk = (input: { name: string; userId: number }) => request<{ desk: DeskRef }>("POST", "/api/desks", input).then((answer) => answer.desk);
export const changeDesk = (id: number, input: { name?: string; isActive?: boolean }) => request<{ desk: DeskRef }>("PATCH", `/api/desks/${id}`, input).then((answer) => answer.desk);
export const fetchOfficeDesk = () => request<OfficeDesk>("GET", "/api/office/desk");
export const fetchOfficeOptions = () => request<OfficeOptions>("GET", "/api/office/options");
/** Without `toDeskId`: from the desk of the office member who asks to the owner's desk. */
export const sendDeskTransfer = (input: { id: string; toDeskId?: number; currency: string; amountMinor: string }) => request<{ transfer: DeskTransfer }>("POST", "/api/desk-transfers", input).then((answer) => answer.transfer);
export const decideDeskTransfer = (id: string, decision: "confirm" | "cancel") => request<{ transfer: DeskTransfer }>("POST", `/api/desk-transfers/${encodeURIComponent(id)}/${decision}`).then((answer) => answer.transfer);

// Money a driver says he received (docs/spec.md, section 19).
export type ClaimStatus = "pending" | "confirmed" | "rejected" | "cancelled";
/** `desk` null is the owner. */
export type AdvanceClaim = {
  id: string;
  status: ClaimStatus;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string } | null;
  desk: { id: number; name: string } | null;
  currency: string;
  amountMinor: string;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  advanceId: string | null;
};
export type ClaimToDecide = AdvanceClaim & { mine: boolean; deskHoldsMinor: string; similar: { id: string; docDate: string; status: "pending" | "confirmed" }[] };
export const fetchClaimsToDecide = () => request<{ claims: ClaimToDecide[] }>("GET", "/api/advance-claims").then((answer) => answer.claims);
export const confirmClaim = (id: string, input: { advanceId: string; issueDocumentId: string; confirmDocumentId: string }) =>
  request<{ claim: AdvanceClaim }>("POST", `/api/advance-claims/${encodeURIComponent(id)}/confirm`, input).then((answer) => answer.claim);
export const rejectClaim = (id: string) => request<{ claim: AdvanceClaim }>("POST", `/api/advance-claims/${encodeURIComponent(id)}/reject`).then((answer) => answer.claim);

// ---------------------------------------------------------------------------------------------------------------
// The road of a driver (docs/spec.md, section 21): points, marks, the odometer

/** A place on the map as the phone tells it. */
export type Place = { lat: number; lng: number; accuracyM?: number };
export type MarkedPoint = { id: number; name: string; country: Country; isBase: boolean };
/** A mark of the way: where (null: the end of a trip that was closed without a place), the point it fell in, the odometer, when. */
export type Mark = { id: string; kind: "start" | "road" | "end"; lat: number | null; lng: number | null; point: MarkedPoint | null; odometerKm: number; happenedAt: string };
export type WayStop = { name: string; city: boolean; done: boolean; percent: number; leftKm: number; mark: { odometerKm: number; happenedAt: string } | null };
/** The way as a line of stops; `toBase`: everything is delivered, the way home. */
export type Way = { stops: WayStop[]; from: string; to: string; toBase: boolean; percent: number; drivenKm: number; leftKm: number; next: { name: string; leftKm: number } | null };
/** A reading of the odometer the owner sent back. */
export type ReadingToFix = { tripId: number; number: number; which: "start" | "end"; odometerKm: number; notBelowKm: number };
export type MyRoad = {
  trip: (MyTrip & { tankLiters: number | null }) | null;
  marks: Mark[];
  lastOdometerKm: number;
  country: Country;
  hasBase: boolean;
  atBase: boolean;
  way: Way | null;
  route: string[];
  toFix: ReadingToFix[];
};

export const fetchMyRoad = () => request<MyRoad>("GET", "/api/me/road");
export const findMyPlace = (place: Place) => request<{ point: { name: string; isBase: boolean } | null }>("POST", "/api/me/place", place).then((answer) => answer.point);
export const correctMyOdometer = (tripId: number, odometerKm: number) => request<{ road: MyRoad }>("POST", `/api/me/trips/${tripId}/odometer`, { odometerKm }).then((answer) => answer.road);

/** A point of the admin's map. */
export type Point = { id: number; name: string; country: Country; lat: number; lng: number; radiusKm: number; isBase: boolean; isActive: boolean };
export type PointInput = Omit<Point, "id" | "isActive">;
export const pointsApi = listApi<Point, PointInput>("/api/points", "points", "point");

/** A departure whose odometer waits for the owner's word. */
export type OdometerToConfirm = { tripId: number; number: number; truckPlate: string; driver: string; odometerKm: number; previousKm: number | null; departedAt: string };
export const fetchOdometers = () => request<{ odometers: OdometerToConfirm[] }>("GET", "/api/odometers").then((answer) => answer.odometers);
export const confirmOdometer = (tripId: number) => request<{ confirmed: true }>("POST", `/api/trips/${tripId}/odometer/confirm`);
export const rejectOdometer = (tripId: number, which: "start" | "end") => request<{ rejected: string }>("POST", `/api/trips/${tripId}/odometer/reject`, { which });

// ---------------------------------------------------------------------------------------------------------------
// Money a driver asks for (docs/spec.md, section 20)

/** Where a request for money stands; from "issued" on it is told by what has become of the advance. */
export type MoneyRequestState = "pending" | "approved" | "issued" | "denied" | "received" | "withdrawn" | "rejected" | "cancelled" | "ended";
export type MoneyRequest = {
  id: string;
  state: MoneyRequestState;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string };
  country: Country | null;
  category: { id: number; nameRu: string; nameUz: string } | null;
  /** The diesel or the crossing whose missing money this is. */
  paymentRequestId: string | null;
  currency: string;
  amountMinor: string;
  note: string | null;
  createdAt: string;
  decidedAt: string | null;
  issuedBy: string | null;
  advanceId: string | null;
};
export type MoneyRequestInput = { id: string; country: Country; categoryId: number; currency: string; amountMinor: string; note?: string; checked?: boolean };

export const fetchMyMoneyRequests = () => request<{ requests: MoneyRequest[] }>("GET", "/api/me/money-requests").then((answer) => answer.requests);
export const cancelMyMoneyRequest = (id: string) => request<{ request: MoneyRequest }>("POST", `/api/me/money-requests/${id}/cancel`);
export const denyMyAdvance = (id: string) => request<unknown>("POST", `/api/me/advances/${id}/deny`);
export const fetchMoneyRequests = () => request<{ requests: MoneyRequest[] }>("GET", "/api/money-requests").then((answer) => answer.requests);
export const decideMoneyRequest = (id: string, step: "approve" | "reject") => request<{ request: MoneyRequest }>("POST", `/api/money-requests/${id}/${step}`);
export const issueMoneyRequest = (id: string, input: { advanceId: string; documentId: string }) => request<{ request: MoneyRequest }>("POST", `/api/money-requests/${id}/issue`, input);

/** "I paid": the expense of what the owner agreed to, from the driver's own wallet. */
export const payMyRequest = (id: string, input: { documentId: string; expenseId: string; amountMinor: string; litersMilli?: string; checked?: boolean }) =>
  request<{ request: PaymentRequest; expense: MyExpense }>("POST", `/api/me/payment-requests/${id}/pay`, input).then((answer) => answer.expense);

// ---------------------------------------------------------------------------------------------------------------
// Diesel by coupons (docs/spec.md, section 23)

/** A coupon in the driver's hands. Its code is what the QR says: never shown as text, never kept on the phone by the app. */
export type MyCoupon = { id: number; litersMilli: string; validUntil: string; code: string; isNew: boolean };
export type HeldCoupons = { count: number; litersMilli: string; nearestUntil: string | null };
export type CouponRequest = {
  id: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  byOwner: boolean;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string };
  litersMilli: string;
  couponCount: number | null;
  createdAt: string;
  decidedAt: string | null;
};
export type CouponFill = {
  id: string;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string };
  couponCount: number;
  litersMilli: string;
  usdMinor: string;
  odometerKm: number;
  happenedAt: string;
  cancelledAt: string | null;
};
export type MyCouponRequests = {
  today: string;
  trip: { id: number; number: number; truckPlate: string } | null;
  couponLitersMilli: string;
  quickLitersMilli: string[];
  suggestedLitersMilli: string;
  tankLiters: number | null;
  lastOdometerKm: number;
  held: HeldCoupons;
  requests: CouponRequest[];
  fills: CouponFill[];
};

export const fetchMyCoupons = () => request<{ today: string; coupons: MyCoupon[] }>("GET", "/api/me/coupons");
export const couponsSeen = () => request<{ seen: number }>("POST", "/api/me/coupons/seen");
export const fetchMyCouponRequests = () => request<MyCouponRequests>("GET", "/api/me/coupon-requests");
export const cancelMyCouponRequest = (id: string) => request<{ request: CouponRequest }>("POST", `/api/me/coupon-requests/${id}/cancel`);
export const cancelMyFill = (id: string) => request<{ fill: CouponFill }>("POST", `/api/me/coupon-fills/${id}/cancel`);

/** A request for coupons as the owner sees it: how many coupons he lacks for it, and what the driver holds already. */
export type CouponRequestToDecide = CouponRequest & { missing: number; held: HeldCoupons; tankLiters: number | null; aboveTanks: boolean };
export type CouponPurchase = {
  id: string;
  boughtOn: string;
  validUntil: string;
  expired: boolean;
  litersMilli: string;
  couponCount: number;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  desk: { id: number; name: string } | null;
  createdBy: string | null;
  createdAt: string;
  free: number;
  withDrivers: number;
  used: number;
  expiredCount: number;
};
export type CouponPurchaseInput = { id: string; codes: string[]; amountMinor: string; currency: string; litersMilli?: string; validUntil?: string; checked?: boolean };

export const fetchCouponRequests = () => request<{ requests: CouponRequestToDecide[]; couponLitersMilli: string; freeCount: number; freeLitersMilli: string }>("GET", "/api/coupon-requests");
export const decideCouponRequest = (id: string, step: "approve" | "reject") => request<{ request: CouponRequest }>("POST", `/api/coupon-requests/${id}/${step}`);
export const checkCouponCodes = (codes: string[]) => request<{ fresh: number; known: number }>("POST", "/api/coupon-purchases/check-codes", { codes });
export const fetchCouponPurchases = () => request<{ purchases: CouponPurchase[] }>("GET", "/api/coupon-purchases?limit=20").then((answer) => answer.purchases);
export const buyCoupons = (input: CouponPurchaseInput) => request<{ purchase: CouponPurchase }>("POST", "/api/coupon-purchases", input).then((answer) => answer.purchase);
export const changeCouponPurchase = (id: string, validUntil: string) => request<{ purchase: CouponPurchase }>("PATCH", `/api/coupon-purchases/${id}`, { validUntil }).then((answer) => answer.purchase);

// ---------------------------------------------------------------------------------------------------------------
// The settlement with a driver (docs/spec.md, section 25)

export type Money = { currency: string; amountMinor: string };
type SettlementParty = { driver: { id: number; name: string }; trip: { id: number; number: number } | null };
/** A driver who is back: his money is taken, or he is paid what he spent of his own (`topUps`: all of it in one currency). */
export type SettlementTask = SettlementParty & { kind: "take" | "topup"; wallet: Money[]; money: Money[]; topUps: Money[] };
export type SettlementDifference = SettlementParty & { settlementId: string; wallet: Money[]; money: Money[]; less: boolean };
export type TakenSettlement = SettlementParty & { id: string; received: Money[]; takenAt: string; takenBy: string | null; mine: boolean };
export type SettlementBoard = { rates: { currency: string; unitsPerUsd: string }[]; tasks: SettlementTask[]; differences: SettlementDifference[]; taken: TakenSettlement[] };

export const fetchSettlements = () => request<SettlementBoard>("GET", "/api/settlements");
/** Without `received` he brought exactly what was due. `wallet` is what the screen showed. */
export const takeSettlement = (input: { id: string; driverId: number; wallet: Money[]; received?: Money[] }) => request<SettlementBoard>("POST", "/api/settlements", input);
export const topUpDriver = (input: { id: string; documentId: string; driverId: number; wallet: Money[] } & Money) => request<SettlementBoard>("POST", "/api/settlements/top-ups", input);
export const decideDifference = (id: string, input: { decision: "trip" | "salary"; wallet: Money[] }) => request<SettlementBoard>("POST", `/api/settlements/${id}/decide`, input);
export const cancelSettlement = (id: string) => request<SettlementBoard>("POST", `/api/settlements/${id}/cancel`);

// ---------------------------------------------------------------------------------------------------------------
// The first screen of the owner and the card of a truck (docs/spec.md, section 27)

export type TruckState = "go" | "ready" | "idle";
export type Paper = "insurance" | "inspection";
/** What an owner has to do. Each opens the place where it is done and is gone once it is. */
export type Todo =
  | { kind: "confirm"; count: number; about: ("money" | "diesel" | "shortage" | "odometer" | "desks")[] }
  | { kind: "denied"; driver: { id: number; name: string } }
  | { kind: "confirmTrip"; tripId: number; plate: string }
  | { kind: "buildTrip"; tripId: number | null; truckId: number; plate: string; going: boolean; days: number | null }
  | {
      kind: "call";
      reason: "quiet" | "coupons";
      days: number | null;
      litersMilli: string | null;
      until: string | null;
      tripId: number;
      plate: string;
      driver: { id: number; name: string; phone: string | null };
      /** His last mark; `point` is the name of the known point it was made at. */
      mark: { at: string; point: string | null } | null;
    }
  | { kind: "paper"; paper: Paper; truckId: number; plate: string; until: string; daysLeft: number }
  | { kind: "coupons"; litersMilli: string; until: string }
  | { kind: "tank"; litersMilli: string };
export type CallTodo = Extract<Todo, { kind: "call" }>;

/** Every amount is US cents by the accounts; what the company owes is below zero. */
export type Overview = {
  today: string;
  /** Six months, the current one last. */
  profit: { month: string; profitUsdMinor: string }[];
  trucks: { id: number; plate: string; state: TruckState; days: number | null }[];
  todo: Todo[];
  money: {
    cashUsdMinor: string;
    driversUsdMinor: string;
    clientsUsdMinor: string;
    pendingUsdMinor: string;
    couponsUsdMinor: string;
    tankUsdMinor: string;
    papersUsdMinor: string;
    suppliersUsdMinor: string;
    salariesUsdMinor: string;
    prepaidUsdMinor: string;
  };
  repairUsdMinor: string;
};
export const fetchOverview = () => request<Overview>("GET", "/api/overview");
/** How many matters wait for the owner in the sections of the bar. */
export type Attention = { cash: number; trips: number };
export const fetchAttention = () => request<Attention>("GET", "/api/attention");
export const markCalled = (tripId: number) => request<{ called: boolean }>("POST", `/api/trips/${tripId}/called`);

export type TruckCard = {
  truck: Truck;
  state: TruckState;
  odometerKm: number | null;
  driving: { id: number; number: number; driver: string } | null;
  next: { id: number; number: number; loads: number } | null;
  trips: { id: number; number: number; driver: string; startedOn: string | null; closedOn: string | null; km: number | null; profitUsdMinor: string }[];
  expenses: { id: string; nameRu: string; nameUz: string; docDate: string; currency: string; amountMinor: string }[];
};
export const fetchTruckCard = (id: number) => request<TruckCard>("GET", `/api/trucks/${id}/card`);
export const renewPaper = (truckId: number, input: { id: string; kind: Paper; until: string; checked: boolean; day?: string; currency?: string; amountMinor?: string }) => request<TruckCard>("POST", `/api/trucks/${truckId}/papers`, input);

export type RepairsReport = ReportPeriod & {
  usdMinor: string;
  trucks: { truck: { id: number; plate: string } | null; usdMinor: string }[];
  records: { id: string; docDate: string; nameRu: string; nameUz: string; plate: string | null; trip: number | null; currency: string; amountMinor: string; usdMinor: string }[];
};
export const fetchRepairs = (period: ReportPeriod) => request<RepairsReport>("GET", `/api/reports/repairs?${periodQuery(period)}`);

// ---------------------------------------------------------------------------------------------------------------
// The tank of the company (docs/spec.md, section 30)

/** The litres and the cents are signed: into the tank is plus. */
export type TankMove = {
  id: string;
  kind: "opening" | "arrival" | "fill" | "measure";
  day: string;
  litersMilli: string;
  usdMinor: string;
  truck: { id: number; plate: string } | null;
  trip: { id: number; number: number; driver: string; status: string } | null;
  supplier: { id: number; name: string } | null;
  amount: { currency: string; amountMinor: string } | null;
  onCredit: boolean;
  paidOn: string | null;
  bookLitersMilli: string | null;
  createdBy: string | null;
  cancelledAt: string | null;
};
export type Tank = {
  today: string;
  closedThrough: string | null;
  litersMilli: string;
  usdMinor: string;
  low: boolean;
  used: boolean;
  uzsPerUsd: string | null;
  moves: TankMove[];
  trucks: { id: number; plate: string; trips: { id: number; number: number; driver: string; status: string }[] }[];
  suppliers: { id: number; name: string }[];
};
type TankSum = { id: string; day: string; litersMilli: string; currency: string; amountMinor: string };
const writeTank = (path: string, body?: object) => request<{ move: TankMove }>("POST", `/api/tank/${path}`, body).then((answer) => answer.move);
export const fetchTank = () => request<Tank>("GET", "/api/tank");
export const tankPhotoUrl = (id: string) => `/api/tank/moves/${id}/photo`;
export const addTankOpening = (input: TankSum) => writeTank("opening", input);
export const addTankArrival = (input: TankSum & { supplierId?: number; supplierName?: string; onCredit: boolean; checked: boolean }) => writeTank("arrivals", input);
export const addTankFill = (input: { id: string; day: string; truckId: number; tripId: number | null; litersMilli: string; photo: string; checked: boolean }) => writeTank("fills", input);
export const addTankMeasure = (input: { id: string; litersMilli: string; checked: boolean }) => writeTank("measures", input);
export const cancelTankMove = (id: string) => writeTank(`moves/${id}/cancel`);
