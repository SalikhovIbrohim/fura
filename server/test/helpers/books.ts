/**
 * Books kept by hand, apart from the server: what a careful bookkeeper would write down for every operation a test
 * posts through the HTTP API, with arithmetic of its own, and what the five reports of the owner must then say.
 * Nothing here reads the database or calls a function of the server, and nothing is shared with helpers/reports.ts:
 * a rule misread on both sides of the server (in the report and in an SQL of its test) is not misread here.
 *
 * The rules, as docs/data-model.md and docs/spec.md give them:
 *   * a document is lines that sum to nothing in US cents; a debit is plus, a credit minus;
 *   * an amount of a currency is worth its amount divided by the reference rate of the day that values the document,
 *     rounded half away from zero; a line may be the remainder of its document instead (`balancing`);
 *   * a cancellation is the same lines with the signs turned, dated the day of the original while that day is in an
 *     open period and today otherwise; a correction is a cancellation and a new document, dated and valued by the
 *     rule of "Закрытый месяц";
 *   * a revaluation brings what a balance is carried at to its amount at the rate of a day, against the exchange
 *     difference of the company;
 *   * payments close loads oldest first, and only add to what is closed already.
 */

export type Account = "cash" | "advance_pending" | "driver_wallet" | "client_receivable" | "driver_payable" | "income" | "expense" | "fx_difference" | "owner_equity";
export type Dims = { truck?: number; trip?: number; driver?: number; client?: number; category?: number };
export type Line = Dims & { account: Account; cur: string; amt?: bigint; rate?: string; usd?: bigint; balancing?: boolean };
export type Entry = Dims & { doc: string; kind: string; date: string; account: Account; cur: string; amt: bigint; usd: bigint };
export type Doc = { id: string; seq: number; kind: string; date: string; valueDate: string; entries: Entry[]; reversedBy: string | null; reverses: string | null };

export type Period = { from: string; to: string };

const abs = (value: bigint): bigint => (value < 0n ? -value : value);

/** An amount of minor units at a rate (units per dollar, a decimal text), in US cents: divided exactly, half away from zero. */
export function centsAt(amount: bigint, rate: string): bigint {
  const [whole, fraction = ""] = rate.split(".");
  const numerator = abs(amount) * 10n ** BigInt(fraction.length);
  const denominator = BigInt(`${whole}${fraction}`);
  const quotient = numerator / denominator;
  const rounded = (numerator - quotient * denominator) * 2n >= denominator ? quotient + 1n : quotient;
  return amount < 0n ? -rounded : rounded;
}

export const dayPlus = (day: string, days: number): string => {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date! + days)).toISOString().slice(0, 10);
};
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

type Load = { id: string; client: number; cur: string; amt: bigint; loadDate: string; live: boolean };
type Payment = { id: string; client: number; cur: string; amt: bigint; doc: string; live: boolean };
type Allocation = { payment: string; load: string; amt: bigint };

export class Books {
  today = "";
  closedThrough: string | null = null;
  dueDays = 30;
  readonly docs = new Map<string, Doc>();
  readonly entries: Entry[] = [];
  private readonly rates = new Map<string, string>();
  private seq = 0;
  readonly loads = new Map<string, Load>();
  readonly payments = new Map<string, Payment>();
  allocations: Allocation[] = [];
  /** The category that is the salary, and which category is under which. */
  salaryCategory = 0;
  readonly parentOf = new Map<number, number | null>();

  setRate(cur: string, day: string, rate: string): void {
    this.rates.set(`${cur}:${day}`, rate);
  }

  /** The rate of a day itself, or undefined. */
  rateOfDay(cur: string, day: string): string | undefined {
    return this.rates.get(`${cur}:${day}`);
  }

  /** The rate in force on a day: of that day or of the nearest earlier one. */
  rateOn(cur: string, day: string): string {
    for (let at = day, back = 0; back < 800; at = dayPlus(at, -1), back += 1) {
      const rate = this.rates.get(`${cur}:${at}`);
      if (rate !== undefined) return rate;
    }
    throw new Error(`no rate of ${cur} on ${day}`);
  }

  private closed(day: string): boolean {
    return this.closedThrough !== null && day <= this.closedThrough;
  }

  post(id: string, kind: string, date: string, lines: Line[], valueDate: string = date, reverses: string | null = null): Doc {
    if (this.docs.has(id)) throw new Error(`document ${id} twice`);
    if (this.closed(date)) throw new Error(`a document dated ${date} in a closed period`);
    const doc: Doc = { id, seq: (this.seq += 1), kind, date, valueDate, entries: [], reversedBy: null, reverses };
    let total = 0n;
    let balancing: Entry | null = null;
    for (const line of lines) {
      const { account, cur, amt, rate, usd, balancing: rest, ...dims } = line;
      const entry: Entry = { ...dims, doc: id, kind, date, account, cur, amt: amt ?? 0n, usd: 0n };
      if (rest) {
        balancing = entry;
      } else {
        entry.usd = usd ?? (cur === "USD" ? entry.amt : centsAt(entry.amt, rate ?? this.rateOn(cur, valueDate)));
        total += entry.usd;
      }
      doc.entries.push(entry);
    }
    if (balancing !== null) {
      balancing.usd = -total;
      if (balancing.cur === "USD") balancing.amt = -total;
      // Nothing remains: the line is not written.
      if (balancing.usd === 0n) doc.entries.splice(doc.entries.indexOf(balancing), 1);
      total = 0n;
    }
    if (total !== 0n) throw new Error(`document ${kind} of ${date} does not balance: ${total}`);
    this.docs.set(id, doc);
    this.entries.push(...doc.entries);
    return doc;
  }

  /** A document that may be none: a revaluation with nothing to correct. */
  postIfAny(id: string, kind: string, date: string, lines: Line[], valueDate: string = date): Doc | null {
    return lines.length === 0 ? null : this.post(id, kind, date, lines, valueDate);
  }

  reverse(id: string, reversalId = `reversal of ${id}`): Doc {
    const original = this.docs.get(id);
    if (!original) throw new Error(`no document ${id}`);
    if (original.reversedBy !== null) throw new Error(`document ${id} reversed twice`);
    const date = this.closed(original.date) ? this.today : original.date;
    const doc: Doc = { id: reversalId, seq: (this.seq += 1), kind: original.kind, date, valueDate: original.valueDate, entries: [], reversedBy: null, reverses: id };
    doc.entries = original.entries.map((entry) => ({ ...entry, doc: reversalId, date, amt: -entry.amt, usd: -entry.usd }));
    original.reversedBy = reversalId;
    this.docs.set(reversalId, doc);
    this.entries.push(...doc.entries);
    return doc;
  }

  /** The two days of a correction of `id` that asks for the day `docDate`. */
  correctionDays(id: string, docDate: string): { date: string; valueDate: string } {
    const original = this.docs.get(id)!;
    const fromClosed = this.closed(original.date);
    return { date: fromClosed ? this.today : docDate, valueDate: fromClosed || docDate === original.date ? original.valueDate : docDate };
  }

  replace(id: string, newId: string, docDate: string, lines: Line[]): Doc {
    const original = this.docs.get(id)!;
    const days = this.correctionDays(id, docDate);
    this.reverse(id);
    return this.post(newId, original.kind, days.date, lines, days.valueDate);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Sums

  sum(where: (entry: Entry) => boolean, field: "usd" | "amt" = "usd"): bigint {
    let total = 0n;
    for (const entry of this.entries) if (where(entry)) total += entry[field];
    return total;
  }

  /** The balance of an account of a holder in a currency by the documents dated `through` or earlier: [amount, US cents]. */
  balance(account: Account, cur: string, party: Dims = {}, through?: string, more: (entry: Entry) => boolean = () => false): [bigint, bigint] {
    const mine = (entry: Entry): boolean =>
      entry.account === account &&
      entry.cur === cur &&
      (party.driver === undefined || entry.driver === party.driver) &&
      (party.client === undefined || entry.client === party.client) &&
      (through === undefined || entry.date <= through || more(entry));
    return [this.sum(mine, "amt"), this.sum(mine, "usd")];
  }

  /** Every holder of a balance that is not in dollars: the desk, the wallets, the debts. */
  private foreignBalances(): Array<{ account: Account; cur: string; party: Dims; key: string }> {
    const found = new Map<string, { account: Account; cur: string; party: Dims; key: string }>();
    for (const entry of this.entries) {
      if (entry.cur === "USD") continue;
      if (entry.account !== "cash" && entry.account !== "driver_wallet" && entry.account !== "client_receivable") continue;
      const party: Dims = entry.account === "driver_wallet" ? { driver: entry.driver! } : entry.account === "client_receivable" ? { client: entry.client! } : {};
      const key = `${entry.account}:${party.driver ?? party.client ?? ""}:${entry.cur}`;
      found.set(key, { account: entry.account, cur: entry.cur, party, key });
    }
    return [...found.values()];
  }

  /** The line that brings a balance, as it stands through `through`, to its amount at `rate`; null when it is there already. */
  private revaluationLine(account: Account, cur: string, party: Dims, through: string, rate: () => string, more?: (entry: Entry) => boolean): Line | null {
    const [amount, carried] = this.balance(account, cur, party, through, more);
    const target = amount === 0n ? 0n : centsAt(amount, rate());
    return target === carried ? null : { account, cur, amt: 0n, usd: target - carried, ...party };
  }

  private withFx(lines: Line[]): Line[] {
    return lines.length === 0 ? [] : [...lines, { account: "fx_difference", cur: "USD", balancing: true }];
  }

  /** The debt of a client in a currency revalued on a day, before a payment of it: at the rate in force on that day. */
  revalueDebt(id: string, client: number, cur: string, day: string): Doc | null {
    if (cur === "USD") return null;
    const line = this.revaluationLine("client_receivable", cur, { client }, day, () => this.rateOn(cur, day));
    return this.postIfAny(id, "revaluation", day, this.withFx(line === null ? [] : [line]));
  }

  /** The latest revaluation of a balance dated after `day`, or null. */
  private laterRevaluation(account: Account, cur: string, party: Dims, day: string): string | null {
    let latest: string | null = null;
    for (const entry of this.entries) {
      if (entry.kind !== "revaluation" || entry.account !== account || entry.cur !== cur || entry.date <= day) continue;
      if ((party.driver ?? undefined) !== entry.driver || (party.client ?? undefined) !== entry.client) continue;
      if (latest === null || entry.date > latest) latest = entry.date;
    }
    return latest;
  }

  /** After a payment dated before a revaluation of the same debt: that revaluation counted again, on its own day. */
  revalueDebtAfter(id: string, client: number, cur: string, day: string): Doc | null {
    if (cur === "USD") return null;
    const later = this.laterRevaluation("client_receivable", cur, { client }, day);
    return later === null ? null : this.revalueDebt(id, client, cur, later);
  }

  /** The wallet of a driver revalued on a day (the confirmation of his trip). */
  revalueWallet(id: string, driver: number, day: string): Doc | null {
    const lines: Line[] = [];
    for (const balance of this.foreignBalances()) {
      if (balance.account !== "driver_wallet" || balance.party.driver !== driver) continue;
      const line = this.revaluationLine("driver_wallet", balance.cur, balance.party, day, () => this.rateOn(balance.cur, day));
      if (line !== null) lines.push(line);
    }
    return this.postIfAny(id, "revaluation", day, this.withFx(lines));
  }

  /**
   * The month that ends on `day` is closed: every balance that is not in dollars is brought to the rate of that very
   * day; a balance this changed that was revalued after `day` already is revalued once more on the latest such day.
   */
  closeMonth(day: string): void {
    const lines: Line[] = [];
    const changed: Array<{ account: Account; cur: string; party: Dims; key: string }> = [];
    for (const balance of this.foreignBalances()) {
      const line = this.revaluationLine(balance.account, balance.cur, balance.party, day, () => {
        const rate = this.rateOfDay(balance.cur, day);
        if (rate === undefined) throw new Error(`no rate of ${balance.cur} on ${day} itself`);
        return rate;
      });
      if (line !== null) {
        lines.push(line);
        changed.push(balance);
      }
    }
    this.postIfAny(`month-end ${day}`, "revaluation", day, this.withFx(lines));
    const byDay = new Map<string, typeof changed>();
    for (const balance of changed) {
      const later = this.laterRevaluation(balance.account, balance.cur, balance.party, day);
      if (later !== null) byDay.set(later, [...(byDay.get(later) ?? []), balance]);
    }
    for (const later of [...byDay.keys()].sort()) {
      const again: Line[] = [];
      for (const balance of byDay.get(later)!) {
        const line = this.revaluationLine(balance.account, balance.cur, balance.party, later, () => this.rateOn(balance.cur, later));
        if (line !== null) again.push(line);
      }
      this.postIfAny(`month-end ${day} follow-up ${later}`, "revaluation", later, this.withFx(again));
    }
    this.closedThrough = day;
  }

  /**
   * The closed day revalued again after its rate was corrected: a document of today, valued on `day`. A balance an
   * ordinary revaluation has touched since is left out.
   */
  repeatMonthEnd(id: string, day: string): Doc | null {
    const lines: Line[] = [];
    const valuedBy = (entry: Entry): boolean => entry.kind === "revaluation" && this.docs.get(entry.doc)!.valueDate <= day;
    for (const balance of this.foreignBalances()) {
      const touched = this.entries.some(
        (entry) => entry.kind === "revaluation" && entry.account === balance.account && entry.cur === balance.cur && entry.driver === balance.party.driver && entry.client === balance.party.client && entry.date > day && this.docs.get(entry.doc)!.valueDate > day,
      );
      if (touched) continue;
      const line = this.revaluationLine(balance.account, balance.cur, balance.party, day, () => this.rateOfDay(balance.cur, day)!, valuedBy);
      if (line !== null) lines.push(line);
    }
    return this.postIfAny(id, "revaluation", this.today, this.withFx(lines), day);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Which payment closed which load

  private paymentOrder = (a: Payment, b: Payment): number => {
    const [first, second] = [this.docs.get(a.doc)!, this.docs.get(b.doc)!];
    return first.date < second.date ? -1 : first.date > second.date ? 1 : first.seq - second.seq;
  };
  private loadOrder = (a: Load, b: Load): number => (a.loadDate < b.loadDate ? -1 : a.loadDate > b.loadDate ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  private liveAllocations(): Allocation[] {
    return this.allocations.filter((row) => this.loads.get(row.load)!.live && this.payments.get(row.payment)!.live);
  }
  paidOfLoad(load: string): bigint {
    return this.liveAllocations().filter((row) => row.load === load).reduce((total, row) => total + row.amt, 0n);
  }
  allocatedOfPayment(payment: string): bigint {
    return this.liveAllocations().filter((row) => row.payment === payment).reduce((total, row) => total + row.amt, 0n);
  }

  /** What the payments of a client in a currency have left goes to what his loads have left, oldest first; `except` is a payment left as it is. */
  allocate(client: number, cur: string, except?: string): void {
    // What is left of rows whose side was cancelled counts no more: gone for good.
    this.allocations = this.liveAllocations();
    const payments = [...this.payments.values()].filter((payment) => payment.live && payment.client === client && payment.cur === cur && payment.id !== except).sort(this.paymentOrder);
    const loads = [...this.loads.values()].filter((load) => load.live && load.client === client && load.cur === cur).sort(this.loadOrder);
    for (const payment of payments) {
      let free = payment.amt - this.allocatedOfPayment(payment.id);
      for (const load of loads) {
        if (free <= 0n) break;
        const room = load.amt - this.paidOfLoad(load.id);
        if (room <= 0n) continue;
        const take = room < free ? room : free;
        const row = this.allocations.find((item) => item.payment === payment.id && item.load === load.id);
        if (row) row.amt += take;
        else this.allocations.push({ payment: payment.id, load: load.id, amt: take });
        free -= take;
      }
    }
  }

  releaseLoad(load: string): void {
    this.allocations = this.allocations.filter((row) => row.load !== load);
  }
  releasePayment(payment: string): void {
    this.allocations = this.allocations.filter((row) => row.payment !== payment);
  }

  /** The owner says which loads a payment closed: other payments give way, the newest first, and are allocated anew. */
  allocateByHand(payment: string, pairs: Array<{ load: string; amt: bigint }>): void {
    const mine = this.payments.get(payment)!;
    this.allocations = this.liveAllocations();
    this.releasePayment(payment);
    for (const pair of pairs) {
      const load = this.loads.get(pair.load)!;
      let lacking = pair.amt - (load.amt - this.paidOfLoad(load.id));
      const others = this.allocations.filter((row) => row.load === load.id).sort((a, b) => -this.paymentOrder(this.payments.get(a.payment)!, this.payments.get(b.payment)!));
      for (const row of others) {
        if (lacking <= 0n) break;
        const give = row.amt < lacking ? row.amt : lacking;
        row.amt -= give;
        lacking -= give;
      }
      this.allocations = this.allocations.filter((row) => row.amt > 0n);
      this.allocations.push({ payment, load: load.id, amt: pair.amt });
    }
    // The others are allocated anew; with nothing said, this one as well.
    this.allocate(mine.client, mine.cur, pairs.length === 0 ? undefined : payment);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The reports

  private inPeriod = (period: Period) => (entry: Entry): boolean => entry.date >= period.from && entry.date <= period.to;
  private isSalary = (entry: Entry): boolean => entry.category === this.salaryCategory;

  /** Income, the expenses of trips, the salaries, the exchange difference, the expenses outside trips, the profit: of the lines `where` picks. */
  private profitFigures(where: (entry: Entry) => boolean) {
    const income = -this.sum((entry) => where(entry) && entry.account === "income");
    const tripExpenses = this.sum((entry) => where(entry) && entry.account === "expense" && entry.trip !== undefined && !this.isSalary(entry));
    const salary = this.sum((entry) => where(entry) && entry.account === "expense" && this.isSalary(entry));
    const outside = this.sum((entry) => where(entry) && entry.account === "expense" && entry.trip === undefined && !this.isSalary(entry));
    const fx = this.sum((entry) => where(entry) && entry.account === "fx_difference");
    return { income, tripExpenses, salary, outside, fx, profit: income - tripExpenses - salary - outside - fx };
  }

  trucks(period: Period): { trucks: Map<number, ReturnType<Books["profitFigures"]>>; companyExpenses: bigint; companyFx: bigint; profit: bigint } {
    const inside = this.inPeriod(period);
    const ids = new Set<number>();
    for (const entry of this.entries) if (entry.truck !== undefined) ids.add(entry.truck);
    const trucks = new Map<number, ReturnType<Books["profitFigures"]>>();
    for (const id of ids) trucks.set(id, this.profitFigures((entry) => inside(entry) && entry.truck === id));
    const companyExpenses = this.sum((entry) => inside(entry) && entry.account === "expense" && entry.truck === undefined);
    const companyFx = this.sum((entry) => inside(entry) && entry.account === "fx_difference" && entry.truck === undefined);
    let profit = -companyExpenses - companyFx;
    for (const figures of trucks.values()) profit += figures.profit;
    return { trucks, companyExpenses, companyFx, profit };
  }

  trips(period: Period): Map<number, { income: bigint; expenses: bigint; salary: bigint; fx: bigint; profit: bigint }> {
    const inside = this.inPeriod(period);
    const ids = new Set<number>();
    for (const entry of this.entries) if (entry.trip !== undefined && (entry.account === "income" || entry.account === "expense" || entry.account === "fx_difference")) ids.add(entry.trip);
    const trips = new Map<number, { income: bigint; expenses: bigint; salary: bigint; fx: bigint; profit: bigint }>();
    for (const id of ids) {
      const figures = this.profitFigures((entry) => inside(entry) && entry.trip === id);
      if (figures.income === 0n && figures.tripExpenses === 0n && figures.salary === 0n && figures.fx === 0n) continue;
      trips.set(id, { income: figures.income, expenses: figures.tripExpenses, salary: figures.salary, fx: figures.fx, profit: figures.income - figures.tripExpenses - figures.salary - figures.fx });
    }
    return trips;
  }

  /**
   * The lines a trip opens down to in a period, as "day kind income expense": a document and its cancellation that
   * both fall in the period are not there; a cancellation alone is (its amounts turned).
   */
  tripLines(trip: number, period: Period): string[] {
    const inside = (day: string): boolean => day >= period.from && day <= period.to;
    const lines: string[] = [];
    for (const doc of this.docs.values()) {
      if (!inside(doc.date)) continue;
      if (doc.reversedBy !== null && inside(this.docs.get(doc.reversedBy)!.date)) continue;
      if (doc.reverses !== null && inside(this.docs.get(doc.reverses)!.date)) continue;
      for (const entry of doc.entries) {
        if (entry.trip !== trip) continue;
        if (entry.account === "income") lines.push(`${doc.date} load ${-entry.usd} 0 ${entry.cur} ${-entry.amt}${doc.reverses === null ? "" : ` of ${this.docs.get(doc.reverses)!.date}`}`);
        else if (entry.account === "expense") lines.push(`${doc.date} ${this.isSalary(entry) ? "salary" : "expense"} 0 ${entry.usd} ${entry.cur} ${entry.amt}${doc.reverses === null ? "" : ` of ${this.docs.get(doc.reverses)!.date}`}`);
        else if (entry.account === "fx_difference") lines.push(`${doc.date} exchange 0 ${entry.usd} ${entry.cur} ${entry.amt}${doc.reverses === null ? "" : ` of ${this.docs.get(doc.reverses)!.date}`}`);
      }
    }
    return lines.sort();
  }

  /** The expenses of a period by category, then by currency: [amount, US cents]; narrowed to a truck and to the driver whose wallet paid. */
  expenses(period: Period, filter: { truck?: number; driver?: number } = {}): { byCategory: Map<number, Map<string, [bigint, bigint]>>; total: bigint } {
    const inside = this.inPeriod(period);
    const byCategory = new Map<number, Map<string, [bigint, bigint]>>();
    let total = 0n;
    for (const entry of this.entries) {
      if (entry.account !== "expense" || !inside(entry)) continue;
      if (filter.truck !== undefined && entry.truck !== filter.truck) continue;
      if (filter.driver !== undefined && entry.driver !== filter.driver) continue;
      const currencies = byCategory.get(entry.category!) ?? new Map<string, [bigint, bigint]>();
      byCategory.set(entry.category!, currencies);
      const held = currencies.get(entry.cur) ?? [0n, 0n];
      currencies.set(entry.cur, [held[0] + entry.amt, held[1] + entry.usd]);
      total += entry.usd;
    }
    for (const [category, currencies] of byCategory) {
      for (const [cur, held] of currencies) if (held[0] === 0n && held[1] === 0n) currencies.delete(cur);
      if (currencies.size === 0) byCategory.delete(category);
    }
    return { byCategory, total };
  }

  /** What every client owes today, by currency. */
  debts(): Map<string, { client: number; cur: string; accrued: bigint; paid: bigint; balance: bigint; usd: bigint; unpaid: bigint; prepaid: bigint; unpaidLoads: number; oldest: string | null; oldestDays: number | null; ages: [bigint, bigint, bigint, bigint]; overdue: bigint }> {
    const rows = new Map<string, ReturnType<Books["debts"]> extends Map<string, infer Row> ? Row : never>();
    const rowOf = (client: number, cur: string) => {
      const key = `${client}:${cur}`;
      if (!rows.has(key)) rows.set(key, { client, cur, accrued: 0n, paid: 0n, balance: 0n, usd: 0n, unpaid: 0n, prepaid: 0n, unpaidLoads: 0, oldest: null, oldestDays: null, ages: [0n, 0n, 0n, 0n], overdue: 0n });
      return rows.get(key)!;
    };
    for (const entry of this.entries) {
      if (entry.account !== "client_receivable") continue;
      const row = rowOf(entry.client!, entry.cur);
      row.balance += entry.amt;
      row.usd += entry.usd;
      if (entry.kind === "load_accrual" || entry.kind === "opening_balance") row.accrued += entry.amt;
      if (entry.kind === "client_payment") row.paid -= entry.amt;
    }
    for (const load of this.loads.values()) {
      if (!load.live) continue;
      const left = load.amt - this.paidOfLoad(load.id);
      const row = rowOf(load.client, load.cur);
      row.unpaid += left;
      if (left <= 0n) continue;
      const days = daysBetween(load.loadDate, this.today);
      row.unpaidLoads += 1;
      if (row.oldest === null || load.loadDate < row.oldest) [row.oldest, row.oldestDays] = [load.loadDate, days];
      row.ages[days <= 30 ? 0 : days <= 60 ? 1 : days <= 90 ? 2 : 3] += left;
      if (days > this.dueDays) row.overdue += left;
    }
    for (const payment of this.payments.values()) if (payment.live) rowOf(payment.client, payment.cur).prepaid += payment.amt - this.allocatedOfPayment(payment.id);
    for (const [key, row] of rows) if (row.balance === 0n && row.usd === 0n && row.unpaid === 0n && row.prepaid === 0n) rows.delete(key);
    return rows;
  }

  /** The balances of an account that hold anything, as "holder:currency" -> [amount, US cents]. */
  balances(account: Account): Map<string, [bigint, bigint]> {
    const found = new Map<string, [bigint, bigint]>();
    for (const entry of this.entries) {
      if (entry.account !== account) continue;
      const key = `${entry.driver ?? entry.client ?? ""}:${entry.cur}`;
      const held = found.get(key) ?? [0n, 0n];
      found.set(key, [held[0] + entry.amt, held[1] + entry.usd]);
    }
    for (const [key, held] of found) if (held[0] === 0n && held[1] === 0n) found.delete(key);
    return found;
  }

  /** The profit of a period: income less every expense and every exchange difference. */
  profit(period: Period): { income: bigint; truckExpenses: bigint; companyExpenses: bigint; tripFx: bigint; companyFx: bigint; profit: bigint } {
    const inside = this.inPeriod(period);
    const income = -this.sum((entry) => inside(entry) && entry.account === "income");
    const truckExpenses = this.sum((entry) => inside(entry) && entry.account === "expense" && entry.truck !== undefined);
    const companyExpenses = this.sum((entry) => inside(entry) && entry.account === "expense" && entry.truck === undefined);
    const tripFx = this.sum((entry) => inside(entry) && entry.account === "fx_difference" && entry.truck !== undefined);
    const companyFx = this.sum((entry) => inside(entry) && entry.account === "fx_difference" && entry.truck === undefined);
    return { income, truckExpenses, companyExpenses, tripFx, companyFx, profit: income - truckExpenses - companyExpenses - tripFx - companyFx };
  }
}
