import { bankUrl } from "../../src/rates.js";

/** One line of the bank's list: how many soums (`rate`) buy `nominal` units of the currency. Decimal strings, as the bank writes them. */
export type BankQuote = { rate: string; nominal?: string };

/**
 * The bank's answer for a set of currencies, shaped as https://cbu.uz gives it: an array of objects with more
 * fields than the app reads. `date` is the day the bank dates the rates, "YYYY-MM-DD".
 */
export function bankList(date: string, quotes: Record<string, BankQuote | string>): unknown[] {
  const [year, month, day] = date.split("-");
  return Object.entries(quotes).map(([code, quote], index) => ({
    id: index + 1,
    Code: String(100 + index),
    Ccy: code,
    CcyNm_RU: code,
    CcyNm_UZ: code,
    CcyNm_EN: code,
    Nominal: typeof quote === "string" ? "1" : (quote.nominal ?? "1"),
    Rate: typeof quote === "string" ? quote : quote.rate,
    Diff: "0.01",
    Date: `${day}.${month}.${year}`,
  }));
}

/** What the stub does with a request: a `Response` to give back, or an error to fail with (the network is down). */
export type BankBehaviour = (day: string, init: RequestInit | undefined) => Response | Promise<Response>;

/**
 * The central bank, for tests: a `fetch` that never leaves the process. It answers only the bank's own address
 * (anything else fails the test loudly), counts what it was asked, and behaves as the test says. Until told
 * otherwise the bank is down.
 */
export type BankStub = {
  fetch: typeof fetch;
  /** The days asked for, in order. */
  readonly days: string[];
  /** From now on every day gets this list, dated that day (or `date` when the bank repeats an earlier day's rates). */
  answer(quotes: Record<string, BankQuote | string>, date?: string): void;
  /** From now on every request is answered this way. */
  respond(behaviour: BankBehaviour): void;
  /** From now on the bank cannot be reached. */
  down(): void;
};

const URL_PATTERN = new RegExp(`^${bankUrl("DAY").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("DAY", "(\\d{4}-\\d{2}-\\d{2})")}$`);

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function bankStub(): BankStub {
  const days: string[] = [];
  const unreachable: BankBehaviour = () => {
    throw new TypeError("fetch failed");
  };
  let behaviour = unreachable;
  return {
    days,
    async fetch(input, init) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const match = URL_PATTERN.exec(url);
      if (!match) throw new Error(`A test asked the bank's stub for ${url}: the app must ask for nothing but the bank's rates of a day`);
      days.push(match[1]!);
      return behaviour(match[1]!, init);
    },
    answer(quotes, date) {
      behaviour = (day) => jsonResponse(bankList(date ?? day, quotes));
    },
    respond(next) {
      behaviour = next;
    },
    down() {
      behaviour = unreachable;
    },
  };
}
