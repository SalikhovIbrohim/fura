/** Litres (thousandths) times the price of one litre (minor units), in minor units of the currency, rounded half up; null when either is missing or the total is nothing. */
export function fuelAmount(litersMilli: string | null, priceMinor: string | null): string | null {
  if (litersMilli === null || priceMinor === null) return null;
  const rounded = (BigInt(litersMilli) * BigInt(priceMinor) + 500n) / 1000n;
  return rounded > 0n ? rounded.toString() : null;
}
