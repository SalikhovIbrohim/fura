import type { Country, Currency, ExpenseScope, MoneyRequest, MyCoupon, OptionCategory, OptionGroup, PaymentRequest, Wallet, WalletMovement } from "./api";
import { formatAmount } from "./cash";
import type { Lang, TextKey } from "./i18n";
import type { Queued } from "./outbox";
import { localName } from "./reference";
import { parseOdometer } from "./trips";

/**
 * What the driver's screens work out, kept apart from the screens so it can be tested: how money and numbers read in
 * large print, what the lists of a form offer in the country he is in, what a request of his waits for, how the
 * operations of his wallet are laid out by day, and what an entry kept in the phone changes before it is sent.
 */

/** The signs that stand beside an amount; a currency without one is said by its code. The sum of Uzbekistan is a word, in the language of the screen. */
const SIGNS: Record<string, string> = { USD: "$", KZT: "₸", RUB: "₽", BYN: "Br" };
export const currencySign = (code: string, lang: Lang): string => (code === "UZS" ? (lang === "uz" ? "soʻm" : "сум") : (SIGNS[code] ?? code));

/** An amount as he reads it: "500 $", "118 000 ₸", "412.50 ₽": the zeros after the point that say nothing are left out. */
export function shortMoney(minor: string, exponent: number, currency: string, lang: Lang): string {
  return `${formatAmount(minor, exponent).replace(/\.0+$/, "")}\u{A0}${currencySign(currency, lang)}`;
}

/** Cents as whole dollars, for the figures that need no cents: the wallet as a whole, the salary. */
export function wholeDollars(minor: string): string {
  const cents = BigInt(minor);
  const rounded = (cents < 0n ? cents - 50n : cents + 50n) / 100n;
  return `${formatAmount(String(rounded), 0)}\u{A0}$`;
}

/** The words of the buttons the currencies are picked with; a currency the app has no short word for is its code. */
const CURRENCY_BUTTON = { USD: "currency.short.USD", KZT: "currency.short.KZT", RUB: "currency.short.RUB", UZS: "currency.short.UZS", BYN: "currency.short.BYN" } as const satisfies Record<string, TextKey>;
export const currencyButton = (code: string): TextKey | null => (Object.hasOwn(CURRENCY_BUTTON, code) ? CURRENCY_BUTTON[code as keyof typeof CURRENCY_BUTTON] : null);

/** The order the buttons stand in: the money of the road from home outwards, the dollar last; any other after them. */
const BUTTON_ORDER = ["UZS", "KZT", "RUB", "BYN", "USD"];
export const inButtonOrder = (codes: readonly string[]): string[] => [...BUTTON_ORDER.filter((code) => codes.includes(code)), ...codes.filter((code) => !BUTTON_ORDER.includes(code))];

/** Whether his rate is further than a tenth from the rate of the day: the same tenth the server asks about. */
export const isFarRate = (his: number, ofTheDay: number): boolean => his > 0 && ofTheDay > 0 && Math.abs(his / ofTheDay - 1) > 0.1;

/** The money of a country, when the company uses it: what a form starts with there. */
const LOCAL_MONEY: Record<Country, string> = { uz: "UZS", kz: "KZT", ru: "RUB", by: "BYN", cn: "USD" };
export const localMoney = (country: Country, codes: readonly string[]): string => (codes.includes(LOCAL_MONEY[country]) ? LOCAL_MONEY[country] : codes.includes("USD") ? "USD" : (codes[0] ?? ""));

/**
 * A number as it is typed, its thousands apart: "415870" reads "415 870", "1500,5" reads "1 500,5". What is no number
 * stays as typed: the form says what is wrong with it.
 */
export function groupTyped(text: string): string {
  const compact = text.replace(/\s+/g, "");
  const match = /^(\d+)([.,]\d*)?$/.exec(compact);
  if (!match) return text;
  return `${match[1]!.replace(/\B(?=(\d{3})+(?!\d))/g, "\u{A0}")}${match[2] ?? ""}`;
}

/** Whole kilometres or litres as they read: "415 870". */
export const grouped = (value: number): string => formatAmount(String(value), 0);

/**
 * Whether the reading being typed is below the last one. While he types, a number with fewer digits is only not
 * finished yet; once he has pressed the button (`tried`) it is a mistake.
 */
export function odometerLow(text: string, previous: number, tried: boolean): boolean {
  const km = parseOdometer(text);
  return typeof km === "number" && km > 0 && km < previous && (tried || String(km).length >= String(previous).length);
}

/** A line of the list "what for": a category an entry goes to, named with its heading when it stands under one. */
export type Leaf = OptionCategory & { label: string };

/** The lines a list offers in a country: a category with no countries is offered everywhere. `keepId` is the one an entry being corrected has. */
export function leavesIn(groups: readonly OptionGroup[], country: Country | null, lang: Lang, keepId: number | null = null): Leaf[] {
  const leaves: Leaf[] = [];
  for (const group of groups) {
    if (group.subcategories.length === 0) {
      if ("scope" in group) leaves.push({ ...group, label: localName(group, lang) });
      continue;
    }
    for (const sub of group.subcategories) leaves.push({ ...sub, label: `${localName(group, lang)} · ${localName(sub, lang)}` });
  }
  return leaves.filter((leaf) => country === null || leaf.id === keepId || leaf.countries.length === 0 || leaf.countries.includes(country));
}

/** Whether an expense of this kind is of the trip: a load is asked for only then. */
export const asksLoad = (leaf: Pick<OptionCategory, "hasLoadField"> & { scope: ExpenseScope }): boolean => leaf.hasLoadField && leaf.scope === "trip";

/**
 * What a request for payment waits for: the owner's word, the money that is on its way to the driver, or the driver
 * himself, who pays and says so. "refused" stays until he hides it.
 */
export function paymentState(request: Pick<PaymentRequest, "id" | "status">, money: ReadonlyArray<Pick<MoneyRequest, "paymentRequestId" | "state">>): "owner" | "money" | "pay" | "refused" | "over" {
  if (request.status === "pending") return "owner";
  if (request.status === "rejected") return "refused";
  if (request.status !== "approved") return "over";
  return money.some((item) => item.paymentRequestId === request.id && ["pending", "approved", "issued", "denied"].includes(item.state)) ? "money" : "pay";
}

/** Money he asked for that is still on its way, and money that will not come: two lists of the wallet. */
export const moneyOnTheWay = (request: Pick<MoneyRequest, "state">): boolean => request.state === "pending" || request.state === "approved";
export const moneyNotCome = (request: Pick<MoneyRequest, "state">): boolean => ["denied", "withdrawn", "rejected", "cancelled", "ended"].includes(request.state);

/** A row of the operations: an exchange is one row made of its two movements. */
export type OperationRow = { key: string; movement: WalletMovement; other: WalletMovement | null };
export type OperationDay = { day: string; rows: OperationRow[] };

/** The operations under a heading for every day, as they came (newest first); the two sides of an exchange in one row, the one he gave first. */
export function operationDays(movements: readonly WalletMovement[]): OperationDay[] {
  const days: OperationDay[] = [];
  const exchanges = new Map<string, OperationRow>();
  for (const movement of movements) {
    const key = movement.exchangeId === null ? null : `${movement.exchangeId}:${movement.documentId}`;
    const known = key === null ? undefined : exchanges.get(key);
    if (known) {
      const gave = [known.movement, movement].find((side) => side.amountMinor.startsWith("-")) ?? known.movement;
      known.other = gave === known.movement ? movement : known.movement;
      known.movement = gave;
      continue;
    }
    const row: OperationRow = { key: `${movement.documentId}:${movement.currency}`, movement, other: null };
    if (key !== null) exchanges.set(key, row);
    const last = days.at(-1);
    if (last?.day === movement.docDate) last.rows.push(row);
    else days.push({ day: movement.docDate, rows: [row] });
  }
  return days;
}

/** How soon a coupon expires: "today" is its last day, "tomorrow" the day before it; a date otherwise. */
export function couponTerm(validUntil: string, today: string): "today" | "tomorrow" | "later" {
  if (validUntil <= today) return "today";
  const [year, month, day] = today.split("-").map(Number);
  return validUntil === new Date(Date.UTC(year!, month! - 1, day! + 1)).toISOString().slice(0, 10) ? "tomorrow" : "later";
}

/** How many whole coupons litres make, rounded up, and the litres of them. Null when nothing is asked for. */
export function wholeCoupons(litersMilli: string | null, sizeMilli: string): { count: number; litersMilli: string } | null {
  const size = BigInt(sizeMilli);
  if (litersMilli === null || size <= 0n) return null;
  const count = (BigInt(litersMilli) + size - 1n) / size;
  return count > 0n ? { count: Number(count), litersMilli: String(count * size) } : null;
}

/** One coupon more or one less than what is typed; never less than one. */
export function stepCoupons(litersMilli: string | null, sizeMilli: string, by: 1 | -1): string {
  const size = BigInt(sizeMilli);
  const now = litersMilli === null ? 0n : BigInt(litersMilli);
  const next = by === 1 ? (now / size + 1n) * size : ((now + size - 1n) / size - 1n) * size;
  return String(next < size ? size : next);
}

export const sumLiters = (coupons: ReadonlyArray<Pick<MyCoupon, "litersMilli">>): string => String(coupons.reduce((sum, coupon) => sum + BigInt(coupon.litersMilli), 0n));

/** The largest odometer the driver has said: on the server, or in what waits in the phone. */
export const lastReading = (onServer: number, queued: readonly Queued[]): number => Math.max(onServer, ...queued.filter((item) => item.refused === null).map((item) => (typeof item.body.odometerKm === "number" ? item.body.odometerKm : 0)));

/** What he holds in a currency, less what waits in the phone to be sent. */
export function heldWith(wallet: Pick<Wallet, "balances">, queued: readonly Queued[], currency: string): string {
  let held = BigInt(wallet.balances.find((balance) => balance.currency === currency)?.amountMinor ?? "0");
  for (const { kind, body, money, refused } of queued) {
    if (refused !== null) continue;
    if ((kind === "expense" || kind === "paid") && money?.currency === currency) held -= BigInt(money.amountMinor);
    if (kind === "exchange" && body.fromCurrency === currency) held -= BigInt(String(body.fromAmountMinor));
    if (kind === "exchange" && body.toCurrency === currency) held += BigInt(String(body.toAmountMinor));
  }
  return String(held);
}

/** The currencies he can give in an exchange: those he holds; all of them when he holds nothing. */
export function givableCurrencies(codes: readonly string[], held: (code: string) => string): string[] {
  const has = codes.filter((code) => BigInt(held(code)) > 0n);
  return has.length > 0 ? has : [...codes];
}

export const exponentIn = (currencies: ReadonlyArray<Pick<Currency, "code" | "minorExponent">>, code: string): number => currencies.find((item) => item.code === code)?.minorExponent ?? 2;
