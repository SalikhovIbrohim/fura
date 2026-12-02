/**
 * The books of a company, kept from a log of the requests that were answered "written" and from nothing else. This
 * file imports nothing: not the application, not the other helpers. It has its own division, its own rule of which
 * rate values a document, its own rule of where an expense of a driver goes and what an exchange loses, its own
 * accrual of a salary and its own revaluation of a wallet (docs/data-model.md, sections 5.3, 5.4 and 6).
 *
 * A log is a list of events in the order the requests were answered. `replay` reads it from the start and answers
 * the books: the cash desk, every wallet, what waits for a driver's confirmation, every debt of a client, the salary
 * of every driver, the figures of every trip and the exchange difference of the company. The random run of
 * closing-invariant.test.ts compares them with what the API says.
 *
 * All the currencies of the run have two digits after the point.
 */

export type Sum = { amount: bigint; usd: bigint };

export type Event =
  | { type: "rate"; currency: string; day: string; unitsPerUsd: string }
  | { type: "day"; day: string }
  | { type: "contribution"; day: string; currency: string; amount: string }
  | { type: "trip"; trip: number; driver: number; salary: string }
  | { type: "start"; trip: number }
  | { type: "salary"; trip: number; salary: string }
  | { type: "close"; trip: number }
  | { type: "confirm"; trip: number; salary?: string }
  | { type: "correctSalary"; trip: number; salary: string }
  | { type: "advance"; id: string; driver: number; day: string; currency: string; amount: string }
  | { type: "advanceCorrect"; id: string; amount: string }
  | { type: "advanceCancel"; id: string }
  | { type: "advanceConfirm"; id: string }
  | { type: "advanceUnconfirm"; id: string }
  | { type: "return"; id: string; driver: number; day: string; currency: string; amount: string }
  | { type: "expense"; id: string; driver: number; day: string; currency: string; amount: string; tripOnly: boolean }
  | { type: "expenseCorrect"; id: string; amount: string }
  | { type: "expenseCancel"; id: string }
  | { type: "exchange"; id: string; driver: number; day: string; from: string; fromAmount: string; to: string; toAmount: string }
  | { type: "exchangeCorrect"; id: string; fromAmount: string; toAmount: string }
  | { type: "exchangeCancel"; id: string }
  | { type: "load"; id: string; trip: number; client: number; day: string; currency: string; amount: string }
  | { type: "loadCorrect"; id: string; amount: string }
  | { type: "loadCancel"; id: string }
  | { type: "payment"; id: string; client: number; day: string; received: string; receivedAmount: string; settled: string; settledAmount: string }
  | { type: "paymentCancel"; id: string }
  | { type: "deskExpense"; id: string; trip: number; day: string; currency: string; amount: string }
  | { type: "deskExpenseCorrect"; id: string; amount: string }
  | { type: "deskExpenseCancel"; id: string }
  | { type: "payout"; id: string; driver: number; day: string; currency: string; amount: string }
  | { type: "offset"; id: string; driver: number; day: string; currency: string; amount: string }
  | { type: "cancel"; id: string };

/** The figures of a trip out of the journal; `ownExpenses` is what its driver paid from his wallet on it. */
export type TripFigures = { income: bigint; expenses: bigint; salary: bigint; fx: bigint; ownExpenses: bigint };
/** A trip: where it stands, who drives it, the salary its row says (`planned`), and its figures. */
export type TripState = TripFigures & { status: "created" | "in_transit" | "closed_by_driver" | "confirmed"; driver: number; planned: bigint };
export type Books = {
  today: string;
  cash: Map<string, Sum>;
  /** By "driver:currency". */
  wallet: Map<string, Sum>;
  pending: Map<string, Sum>;
  /** By "client:currency". */
  debt: Map<string, Sum>;
  /** By driver: what was accrued and what is left to pay, US cents. */
  accrued: Map<number, bigint>;
  payable: Map<number, bigint>;
  trips: Map<number, TripState>;
  companyFx: bigint;
  /** What every wallet is worth at the rates of `today`, by driver. */
  walletToday: (driver: number) => bigint;
  usdToday: (currency: string, amount: bigint) => bigint;
};

/** A line of the books: which sum it moves, and by how much. */
type Line = { book: "cash" | "wallet" | "pending" | "debt" | "payable" | "accrued" | "income" | "expense" | "ownExpense" | "salary" | "tripFx" | "companyFx"; key: string; amount: bigint; usd: bigint };

/** Divided exactly, rounded half away from zero: minor units of a currency at a rate, in US cents. */
export function centsAt(amount: bigint, rate: string): bigint {
  const [whole, fraction = ""] = rate.split(".");
  const scale = 10n ** BigInt(fraction.length);
  const divisor = BigInt(whole! + fraction);
  const magnitude = amount < 0n ? -amount : amount;
  const rounded = (2n * magnitude * scale + divisor) / (2n * divisor);
  return amount < 0n ? -rounded : rounded;
}

export function replay(log: readonly Event[]): Books {
  const rates = new Map<string, Map<string, string>>();
  /** The rate of a day, or of the nearest earlier one; the dollar is one. */
  const rateOn = (currency: string, day: string): string => {
    if (currency === "USD") return "1";
    let best: string | undefined;
    for (const [known] of rates.get(currency) ?? []) if (known <= day && (best === undefined || known > best)) best = known;
    if (best === undefined) throw new Error(`no rate of ${currency} on ${day}`);
    return rates.get(currency)!.get(best)!;
  };
  const usd = (currency: string, amount: bigint, day: string): bigint => (currency === "USD" ? amount : centsAt(amount, rateOn(currency, day)));

  let today = "";
  const cash = new Map<string, Sum>();
  const wallet = new Map<string, Sum>();
  const pending = new Map<string, Sum>();
  const debt = new Map<string, Sum>();
  const accrued = new Map<number, bigint>();
  const payable = new Map<number, bigint>();
  const trips = new Map<number, TripState>();
  let companyFx = 0n;

  const books = { cash, wallet, pending, debt };
  const post = (lines: readonly Line[], sign = 1n) => {
    let balance = 0n;
    for (const line of lines) {
      const [amount, cents] = [sign * line.amount, sign * line.usd];
      if (line.book === "cash" || line.book === "wallet" || line.book === "pending" || line.book === "debt") {
        const sum = books[line.book].get(line.key) ?? { amount: 0n, usd: 0n };
        books[line.book].set(line.key, { amount: sum.amount + amount, usd: sum.usd + cents });
        balance += cents;
      } else if (line.book === "payable") {
        payable.set(Number(line.key), (payable.get(Number(line.key)) ?? 0n) + cents);
        balance -= cents;
      } else if (line.book === "accrued") accrued.set(Number(line.key), (accrued.get(Number(line.key)) ?? 0n) + cents);
      else if (line.book === "companyFx") {
        companyFx += cents;
        balance += cents;
      } else {
        const trip = trips.get(Number(line.key))!;
        if (line.book === "income") (trip.income += cents), (balance -= cents);
        else if (line.book === "expense") (trip.expenses += cents), (balance += cents);
        else if (line.book === "salary") (trip.salary += cents), (balance += cents);
        else if (line.book === "tripFx") (trip.fx += cents), (balance += cents);
        else trip.ownExpenses += cents;
      }
    }
    return balance;
  };
  /** What stands of every form and document, by its id: the lines to turn when it is cancelled or corrected. */
  const standing = new Map<string, { lines: Line[]; valueDay: string; meta: Record<string, unknown> }>();
  const write = (id: string, valueDay: string, lines: Line[], meta: Record<string, unknown> = {}) => {
    post(lines);
    standing.set(id, { lines, valueDay, meta });
  };
  const cancel = (id: string) => {
    const form = standing.get(id);
    if (!form) throw new Error(`the books have nothing standing by ${id}`);
    post(form.lines, -1n);
    standing.delete(id);
    return form;
  };
  /** The trip a driver is on the road with, or null. */
  const inTransit = (driver: number): number | null => {
    for (const [id, trip] of trips) if (trip.driver === driver && trip.status === "in_transit") return id;
    return null;
  };

  const expenseLines = (driver: number, trip: number | null, currency: string, amount: bigint, day: string): Line[] => {
    const cents = usd(currency, amount, day);
    const lines: Line[] = [{ book: "wallet", key: `${driver}:${currency}`, amount: -amount, usd: -cents }];
    if (trip !== null) lines.push({ book: "expense", key: String(trip), amount: 0n, usd: cents }, { book: "ownExpense", key: String(trip), amount: 0n, usd: cents });
    return lines;
  };
  const exchangeLines = (driver: number, trip: number | null, from: string, fromAmount: bigint, to: string, toAmount: bigint, day: string): Line[] => {
    const [gave, got] = [usd(from, fromAmount, day), usd(to, toAmount, day)];
    const lines: Line[] = [
      { book: "wallet", key: `${driver}:${to}`, amount: toAmount, usd: got },
      { book: "wallet", key: `${driver}:${from}`, amount: -fromAmount, usd: -gave },
    ];
    // What was lost against the reference rate (a gain is below zero): of the trip he is on, or of the company.
    if (gave !== got) lines.push(trip === null ? { book: "companyFx", key: "", amount: 0n, usd: gave - got } : { book: "tripFx", key: String(trip), amount: 0n, usd: gave - got });
    return lines;
  };
  const accrualLines = (trip: number, driver: number, salary: bigint): Line[] => [
    { book: "salary", key: String(trip), amount: 0n, usd: salary },
    { book: "payable", key: String(driver), amount: 0n, usd: salary },
    { book: "accrued", key: String(driver), amount: 0n, usd: salary },
  ];

  for (const event of log) {
    switch (event.type) {
      case "rate": {
        if (!rates.has(event.currency)) rates.set(event.currency, new Map());
        rates.get(event.currency)!.set(event.day, event.unitsPerUsd);
        break;
      }
      case "day":
        today = event.day;
        break;
      case "contribution": {
        // Dr the cash desk / Cr the capital of the owner, which the books do not keep.
        const amount = BigInt(event.amount);
        const sum = cash.get(event.currency) ?? { amount: 0n, usd: 0n };
        cash.set(event.currency, { amount: sum.amount + amount, usd: sum.usd + usd(event.currency, amount, event.day) });
        break;
      }
      case "trip":
        trips.set(event.trip, { income: 0n, expenses: 0n, salary: 0n, fx: 0n, ownExpenses: 0n, status: "created", driver: event.driver, planned: BigInt(event.salary) });
        break;
      case "start":
        trips.get(event.trip)!.status = "in_transit";
        break;
      case "salary":
        trips.get(event.trip)!.planned = BigInt(event.salary);
        break;
      case "close":
        trips.get(event.trip)!.status = "closed_by_driver";
        break;
      case "confirm": {
        const trip = trips.get(event.trip)!;
        if (event.salary !== undefined) trip.planned = BigInt(event.salary);
        trip.status = "confirmed";
        // The accrual, unless the salary is nothing.
        if (trip.planned > 0n) write(`accrual:${event.trip}`, today, accrualLines(event.trip, trip.driver, trip.planned));
        // The wallet of the driver, every currency but the dollar, to the rate of the day.
        let difference = 0n;
        for (const [key, sum] of wallet) {
          const [driver, currency] = key.split(":") as [string, string];
          if (Number(driver) !== trip.driver || currency === "USD") continue;
          const target = sum.amount === 0n ? 0n : usd(currency, sum.amount, today);
          difference += target - sum.usd;
          wallet.set(key, { amount: sum.amount, usd: target });
        }
        companyFx -= difference;
        break;
      }
      case "correctSalary": {
        const trip = trips.get(event.trip)!;
        const salary = BigInt(event.salary);
        if (salary === trip.planned) break;
        if (standing.has(`accrual:${event.trip}`)) cancel(`accrual:${event.trip}`);
        if (salary > 0n) write(`accrual:${event.trip}`, today, accrualLines(event.trip, trip.driver, salary));
        trip.planned = salary;
        break;
      }
      case "advance": {
        const amount = BigInt(event.amount);
        const cents = usd(event.currency, amount, event.day);
        write(
          event.id,
          event.day,
          [
            { book: "pending", key: `${event.driver}:${event.currency}`, amount, usd: cents },
            { book: "cash", key: event.currency, amount: -amount, usd: -cents },
          ],
          { driver: event.driver, currency: event.currency },
        );
        break;
      }
      case "advanceCorrect": {
        const old = cancel(event.id);
        const { driver, currency } = old.meta as { driver: number; currency: string };
        const amount = BigInt(event.amount);
        // The day of the issue values the correction too, at the rate that day has now.
        const cents = usd(currency, amount, old.valueDay);
        write(
          event.id,
          old.valueDay,
          [
            { book: "pending", key: `${driver}:${currency}`, amount, usd: cents },
            { book: "cash", key: currency, amount: -amount, usd: -cents },
          ],
          old.meta,
        );
        break;
      }
      case "advanceCancel":
        cancel(event.id);
        break;
      case "advanceConfirm": {
        // Carried over at what the issue was valued at, not at the rate of the day.
        const issue = standing.get(event.id)!;
        const waiting = issue.lines[0]!;
        write(`confirm:${event.id}`, issue.valueDay, [
          { book: "wallet", key: waiting.key, amount: waiting.amount, usd: waiting.usd },
          { book: "pending", key: waiting.key, amount: -waiting.amount, usd: -waiting.usd },
        ]);
        break;
      }
      case "advanceUnconfirm":
        cancel(`confirm:${event.id}`);
        break;
      case "return": {
        const amount = BigInt(event.amount);
        const cents = usd(event.currency, amount, event.day);
        write(event.id, event.day, [
          { book: "cash", key: event.currency, amount, usd: cents },
          { book: "wallet", key: `${event.driver}:${event.currency}`, amount: -amount, usd: -cents },
        ]);
        break;
      }
      case "expense": {
        const trip = inTransit(event.driver);
        if (trip === null && event.tripOnly) throw new Error("the books: an expense of a trip, written with no trip on the road");
        write(event.id, event.day, expenseLines(event.driver, trip, event.currency, BigInt(event.amount), event.day), { driver: event.driver, trip, currency: event.currency });
        break;
      }
      case "expenseCorrect": {
        const old = cancel(event.id);
        const { driver, trip, currency } = old.meta as { driver: number; trip: number | null; currency: string };
        write(event.id, old.valueDay, expenseLines(driver, trip, currency, BigInt(event.amount), old.valueDay), old.meta);
        break;
      }
      case "expenseCancel":
      case "exchangeCancel":
      case "loadCancel":
      case "paymentCancel":
      case "deskExpenseCancel":
      case "cancel":
        cancel(event.id);
        break;
      case "exchange": {
        const trip = inTransit(event.driver);
        write(event.id, event.day, exchangeLines(event.driver, trip, event.from, BigInt(event.fromAmount), event.to, BigInt(event.toAmount), event.day), { driver: event.driver, trip, from: event.from, to: event.to });
        break;
      }
      case "exchangeCorrect": {
        const old = cancel(event.id);
        const { driver, trip, from, to } = old.meta as { driver: number; trip: number | null; from: string; to: string };
        write(event.id, old.valueDay, exchangeLines(driver, trip, from, BigInt(event.fromAmount), to, BigInt(event.toAmount), old.valueDay), old.meta);
        break;
      }
      case "load": {
        const amount = BigInt(event.amount);
        const cents = usd(event.currency, amount, event.day);
        write(
          event.id,
          event.day,
          [
            { book: "debt", key: `${event.client}:${event.currency}`, amount, usd: cents },
            { book: "income", key: String(event.trip), amount: 0n, usd: cents },
          ],
          { client: event.client, trip: event.trip, currency: event.currency },
        );
        break;
      }
      case "loadCorrect": {
        const old = cancel(event.id);
        const { client, trip, currency } = old.meta as { client: number; trip: number; currency: string };
        const amount = BigInt(event.amount);
        const cents = usd(currency, amount, old.valueDay);
        write(
          event.id,
          old.valueDay,
          [
            { book: "debt", key: `${client}:${currency}`, amount, usd: cents },
            { book: "income", key: String(trip), amount: 0n, usd: cents },
          ],
          old.meta,
        );
        break;
      }
      case "payment": {
        const key = `${event.client}:${event.settled}`;
        // First the debt of the client in the settled currency is revalued to the rate of the day of the payment.
        if (event.settled !== "USD") {
          const sum = debt.get(key) ?? { amount: 0n, usd: 0n };
          const target = sum.amount === 0n ? 0n : usd(event.settled, sum.amount, event.day);
          if (target !== sum.usd) {
            debt.set(key, { amount: sum.amount, usd: target });
            companyFx -= target - sum.usd;
          }
        }
        const [received, settled] = [BigInt(event.receivedAmount), BigInt(event.settledAmount)];
        const [receivedUsd, settledUsd] = [usd(event.received, received, event.day), usd(event.settled, settled, event.day)];
        const lines: Line[] = [
          { book: "cash", key: event.received, amount: received, usd: receivedUsd },
          { book: "debt", key, amount: -settled, usd: -settledUsd },
        ];
        if (event.received !== event.settled && settledUsd !== receivedUsd) lines.push({ book: "companyFx", key: "", amount: 0n, usd: settledUsd - receivedUsd });
        write(event.id, event.day, lines);
        break;
      }
      case "deskExpense": {
        const amount = BigInt(event.amount);
        const cents = usd(event.currency, amount, event.day);
        write(
          event.id,
          event.day,
          [
            { book: "cash", key: event.currency, amount: -amount, usd: -cents },
            { book: "expense", key: String(event.trip), amount: 0n, usd: cents },
          ],
          { trip: event.trip, currency: event.currency },
        );
        break;
      }
      case "deskExpenseCorrect": {
        const old = cancel(event.id);
        const { trip, currency } = old.meta as { trip: number; currency: string };
        const amount = BigInt(event.amount);
        const cents = usd(currency, amount, old.valueDay);
        write(
          event.id,
          old.valueDay,
          [
            { book: "cash", key: currency, amount: -amount, usd: -cents },
            { book: "expense", key: String(trip), amount: 0n, usd: cents },
          ],
          old.meta,
        );
        break;
      }
      case "payout":
      case "offset": {
        const amount = BigInt(event.amount);
        const cents = usd(event.currency, amount, event.day);
        write(event.id, event.day, [
          event.type === "payout" ? { book: "cash", key: event.currency, amount: -amount, usd: -cents } : { book: "wallet", key: `${event.driver}:${event.currency}`, amount: -amount, usd: -cents },
          { book: "payable", key: String(event.driver), amount: 0n, usd: -cents },
        ]);
        break;
      }
    }
  }

  const usdToday = (currency: string, amount: bigint): bigint => usd(currency, amount, today);
  const walletToday = (driver: number): bigint => {
    let total = 0n;
    for (const [key, sum] of wallet) {
      const [owner, currency] = key.split(":") as [string, string];
      if (Number(owner) === driver && sum.amount !== 0n) total += usdToday(currency, sum.amount);
    }
    return total;
  };
  return { today, cash, wallet, pending, debt, accrued, payable, trips, companyFx, walletToday, usdToday };
}
