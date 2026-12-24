import type { Money, SettlementBoard } from "./api";

/** What the forms of a settlement work out while the sums are typed (docs/spec.md, section 25). The server counts anew. */

/** What was brought against what was due. Within a dollar it adds up; `money` is in the one currency that differs, or in dollars when several do. */
export type Difference = { adds: true } | { adds: false; less: boolean; money: Money };

export function differenceOf(due: readonly Money[], received: readonly Money[], rates: SettlementBoard["rates"], exponentOf: (currency: string) => number): Difference {
  const left = new Map<string, bigint>();
  for (const { currency, amountMinor } of due) left.set(currency, (left.get(currency) ?? 0n) + BigInt(amountMinor));
  for (const { currency, amountMinor } of received) left.set(currency, (left.get(currency) ?? 0n) - BigInt(amountMinor));
  const apart = [...left].filter(([, amount]) => amount !== 0n);
  const cents = apart.reduce((sum, [currency, amount]) => sum + (Number(amount) / 10 ** exponentOf(currency) / Number(rates.find((rate) => rate.currency === currency)?.unitsPerUsd ?? 1)) * 100, 0);
  if (Math.abs(cents) < 99.5) return { adds: true };
  const [only] = apart;
  const money = apart.length === 1 && only ? { currency: only[0], amountMinor: String(only[1]).replace("-", "") } : { currency: "USD", amountMinor: String(Math.round(Math.abs(cents))) };
  return { adds: false, less: cents > 0, money };
}
