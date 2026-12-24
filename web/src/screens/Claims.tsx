import { useState } from "react";
import { confirmClaim, errorTextKey, fetchClaimsToDecide, fetchCurrencies, rejectClaim, type ClaimToDecide } from "@/api";
import { formatAmount, newId } from "@/cash";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText } from "@/rates";
import { useSession } from "@/session";
import { exponentOf, useFresh } from "./Cash";
import { listClass, useLoaded } from "./reference/parts";

/**
 * Money a driver says he received (docs/spec.md, section 19). The driver writes the amount and the currency and names
 * who handed it; the one he named sees the record, confirms or refuses. Only a confirmed record is money in the wallet.
 * The driver's screens do not offer it any more (section 20 took its place): what was said before is still decided here.
 */

/**
 * For who hands the money out (the owner and the admin in the cash desk, an office member at his desk): the records
 * that wait. A confirmation asks once more on the card itself, with what the desk holds and with the advances that
 * look like this very money, so that it is not written twice.
 */
export function ClaimsToDecide({ onChanged }: { onChanged?: () => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const list = useFresh(fetchClaimsToDecide);
  const [currencies] = useLoaded(fetchCurrencies);
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  // The ids of a confirmation are made once per record: a second press, or a retry over a bad connection, confirms once.
  const [ids] = useState(() => new Map<string, { advanceId: string; issueDocumentId: string; confirmDocumentId: string }>());
  const known = Array.isArray(currencies) ? currencies : [];
  const claims = Array.isArray(list.value) ? list.value : [];
  if (claims.length === 0) return null;
  const money = (minor: string, currency: string) => `${formatAmount(minor, exponentOf(known, currency))} ${currency}`;

  async function run(item: ClaimToDecide, work: () => Promise<unknown>, done: TextKey) {
    setBusy(item.id);
    try {
      await work();
      toast(t(done));
      setAsking(null);
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(null);
      list.refresh();
      onChanged?.();
    }
  }
  const confirm = (item: ClaimToDecide) => {
    if (!ids.has(item.id)) ids.set(item.id, { advanceId: newId(), issueDocumentId: newId(), confirmDocumentId: newId() });
    return run(item, () => confirmClaim(item.id, ids.get(item.id)!), "claim.confirmedDone");
  };

  return (
    <div className="grid gap-3" data-claims>
      <h3 className="text-[18px]">{t("claim.waiting")}</h3>
      <ul className={listClass} aria-label={t("claim.waiting")}>
        {claims.map((item) => {
          const short = BigInt(item.deskHoldsMinor) < BigInt(item.amountMinor);
          return (
            <li key={item.id} className="grid gap-2 px-4 py-3" data-claim={item.id}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">
                  {item.driver.name}
                  {item.trip !== null && ` · ${item.trip.truckPlate}`}
                </span>
                <span className="ml-auto text-[19px] font-bold tabular-nums">{money(item.amountMinor, item.currency)}</span>
              </div>
              <span className="text-sm text-muted-foreground">
                {[dayText(item.createdAt.slice(0, 10)), t("claim.saysFrom", { name: item.desk === null ? t("claim.giver.owner") : item.desk.name })].join(" · ")}
              </span>
              {item.similar.length > 0 && (
                <p className={cn(alertVariants({ variant: "warning" }))} role="status" data-similar>
                  {t("claim.similar", { list: item.similar.map((advance) => `${dayText(advance.docDate)} (${t(advance.status === "confirmed" ? "claim.similar.confirmed" : "claim.similar.pending")})`).join(", ") })}
                </p>
              )}
              {asking === item.id ? (
                <div className="grid gap-2">
                  <p className="font-semibold">{t("claim.confirmQuestion", { amount: money(item.amountMinor, item.currency), name: item.driver.name })}</p>
                  <p className={short ? cn(alertVariants({ variant: "warning" })) : "text-sm text-muted-foreground"} role="status" data-holds={item.deskHoldsMinor}>
                    {t(short ? "claim.holdsShort" : "claim.holds", { amount: money(item.deskHoldsMinor, item.currency) })}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" disabled={busy === item.id} onClick={() => void confirm(item)} data-action="claim-yes">
                      {t("claim.confirmYes")}
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={busy === item.id} onClick={() => setAsking(null)}>
                      {t("common.close")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {item.mine && (
                    <Button type="button" size="sm" disabled={busy === item.id} onClick={() => setAsking(item.id)} data-action="claim-confirm">
                      {t("claim.confirm")}
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="outline" disabled={busy === item.id} onClick={() => void run(item, () => rejectClaim(item.id), "claim.rejectedDone")} data-action="claim-reject">
                    {t("claim.reject")}
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
