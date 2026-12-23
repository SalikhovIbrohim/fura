import { useState } from "react";
import { cancelMyClaim, confirmClaim, errorTextKey, fetchClaimsToDecide, fetchCurrencies, fetchMyClaims, isApiError, rejectClaim, sayReceived, type ClaimGiver, type ClaimStatus, type ClaimToDecide, type Currency } from "@/api";
import { formatAmount, newId, parseAmount } from "@/cash";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * Money a driver says he received (docs/spec.md, section 19). The driver writes the amount and the currency and names
 * who handed it; the one he named sees the record, confirms or refuses. Only a confirmed record is money in the wallet.
 */

const STATUS_TEXT: Record<ClaimStatus, TextKey> = { pending: "claim.status.pending", confirmed: "claim.status.confirmed", rejected: "claim.status.rejected", cancelled: "claim.status.cancelled" };

const bigField = "h-[58px] text-[20px]";
const bigList = "h-[58px] text-[19px]";

const giverKey = (giver: Pick<ClaimGiver, "deskId">) => (giver.deskId === null ? "owner" : String(giver.deskId));

/** The driver's form: how much, in what currency, from whom. One giver is not asked about. */
export function ClaimForm({ onSaved, onClose }: { onSaved: () => void; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  const [mine, , reload] = useLoaded(fetchMyClaims);
  const [currencies] = useLoaded(fetchCurrencies);
  const state = useSubmit();
  const [currency, setCurrency] = useState("USD");
  const [amount, setAmount] = useState("");
  const [giver, setGiver] = useState("owner");
  const [id] = useState(newId);

  if (!isLoaded(mine)) return <LoadState value={mine} onRetry={reload} />;
  const known: Currency[] = Array.isArray(currencies) ? currencies.filter((item) => item.isActive) : [];
  const giverName = (item: ClaimGiver) => (item.deskId === null ? t("claim.giver.owner") : `${item.member} · ${item.name}`);

  const submit = (event: React.FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const amountMinor = parseAmount(amount, exponentOf(known, currency));
      if (amountMinor === null) return "request.badAmount";
      const from = mine.givers.find((item) => giverKey(item) === giver) ?? mine.givers[0]!;
      return sayReceived({ id, currency, amountMinor, deskId: from.deskId }).then(() => {
        toast(t("claim.sent"));
        onSaved();
        onClose();
      });
    });

  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <DialogTitle className="text-[24px]">{t("claim.title")}</DialogTitle>
      <DialogDescription className="text-[16px]">{t("claim.lead")}</DialogDescription>
      <label className="grid gap-2 text-[17px] font-semibold">
        {t("request.field.amount")}
        <Input name="amount" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={32} className={bigField} value={amount} onChange={(event) => setAmount(event.target.value)} />
      </label>
      <Select name="currency" aria-label={t("cash.field.currency")} className={bigList} value={currency} onChange={setCurrency} options={known.map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }))} />
      {mine.givers.length > 1 && (
        <label className="grid gap-2 text-[17px] font-semibold">
          {t("claim.field.giver")}
          <Select name="giver" aria-label={t("claim.field.giver")} className={bigList} value={giver} onChange={setGiver} options={mine.givers.map((item) => ({ value: giverKey(item), label: giverName(item) }))} />
        </label>
      )}
      {state.error && (
        <p className={cn(alertVariants({ variant: "destructive" }), "text-[16px]")} role="alert">
          {t(state.error)}
        </p>
      )}
      <Button type="submit" size="lg" className="h-[60px] text-[19px]" disabled={state.busy}>
        {state.busy ? t("common.saving") : t("claim.submit")}
      </Button>
    </form>
  );
}

/** The driver's own records: those that wait (he may take one back) and the last ones that were refused. */
export function MyClaims({ version, onChanged }: { version: unknown; onChanged: () => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const list = useFresh(fetchMyClaims);
  const [currencies] = useLoaded(fetchCurrencies);
  const [busy, setBusy] = useState<string | null>(null);
  const [seen, setSeen] = useState(version);
  if (seen !== version) {
    setSeen(version);
    list.refresh();
  }
  const known = Array.isArray(currencies) ? currencies : [];
  const claims = isLoaded(list.value) ? list.value.claims.filter((item) => item.status === "pending" || item.status === "rejected").slice(0, 6) : [];
  if (claims.length === 0) return null;

  async function cancel(id: string) {
    setBusy(id);
    try {
      await cancelMyClaim(id);
      toast(t("claim.cancelled"));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      // Decided meanwhile: the list is read again, and it says how.
      if (!isApiError(caught, "wrong_status")) toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(null);
      list.refresh();
      onChanged();
    }
  }

  return (
    <>
      <h3 className="mt-1 text-[19px]">{t("claim.mine")}</h3>
      <ul className={listClass} aria-label={t("claim.mine")}>
        {claims.map((item) => (
          <li key={item.id} className="grid gap-1 px-4 py-3" data-claim={item.id} data-status={item.status}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[19px] font-bold tabular-nums [overflow-wrap:anywhere]">
                {formatAmount(item.amountMinor, exponentOf(known, item.currency))} {item.currency}
              </span>
              <Badge variant={item.status === "rejected" ? "destructive" : "secondary"}>{t(STATUS_TEXT[item.status])}</Badge>
            </div>
            <span className="text-muted-foreground">{t("claim.from", { name: item.desk === null ? t("claim.giver.owner") : item.desk.name })}</span>
            {item.status === "pending" && (
              <Button type="button" variant="outline" size="sm" className="justify-self-start" disabled={busy === item.id} onClick={() => void cancel(item.id)}>
                {t("claim.cancel")}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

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
