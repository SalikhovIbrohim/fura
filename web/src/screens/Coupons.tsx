import { useEffect, useRef, useState } from "react";
import {
  buyCoupons,
  changeCouponPurchase,
  checkCouponCodes,
  decideCouponRequest,
  errorTextKey,
  fetchCouponPurchases,
  fetchCouponRequests,
  fetchCurrencies,
  type CouponPurchase,
  type Currency,
} from "@/api";
import { newId, parseAmount } from "@/cash";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { readPictures } from "@/coupon-sheet";
import { exponentIn, grouped, shortMoney } from "@/driver";
import { formatLiters, parseLiters } from "@/expenses";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText } from "@/rates";
import { useSession } from "@/session";
import { isLoaded, useFresh } from "./Cash";
import { AmountField, FormPage, useAsk } from "./driver/parts";
import { listClass, useLoaded } from "./reference/parts";
import { RequestCard } from "./Requests";

/**
 * Diesel by coupons on the owner's side (docs/spec.md, section 23): what the drivers ask for, the sheet of the seller
 * loaded from a picture, and the purchases with their dates. The codes are read in the browser and go to the server
 * alone; no screen shows them.
 */

const READING_DAYS = 3;
type Step = null | { kind: "reading"; found: number } | { kind: "form"; codes: string[]; known: number } | { kind: "purchases" } | { kind: "date"; purchase: CouponPurchase };

export function CouponRequests({ part }: { part: "requests" | "stock" }) {
  const t = useT();
  const { lost, refused } = useSession();
  const list = useFresh(fetchCouponRequests);
  const [currencies] = useLoaded(fetchCurrencies);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<Step>(null);
  const reading = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => reading.current?.abort(), []);
  if (!isLoaded(list.value)) return null;
  const { requests, freeCount, freeLitersMilli, couponLitersMilli } = list.value;

  async function decide(id: string, answer: "approve" | "reject") {
    if (busy) return;
    setBusy(true);
    try {
      await decideCouponRequest(id, answer);
      toast(t(answer === "approve" ? "request.approvedDone" : "request.rejectedDone"));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(false);
      list.refresh();
    }
  }

  async function read(files: File[]) {
    if (files.length === 0) return;
    const control = new AbortController();
    reading.current = control;
    setStep({ kind: "reading", found: 0 });
    let codes: string[] = [];
    try {
      codes = await readPictures(files, (found) => !control.signal.aborted && setStep({ kind: "reading", found }), control.signal);
    } catch {
      if (!control.signal.aborted) {
        setStep(null);
        toast(t("coupons.badFile"), "error");
      }
      return;
    }
    if (control.signal.aborted) return;
    if (codes.length === 0) {
      setStep(null);
      return toast(t("coupons.noneFound"), "warn");
    }
    try {
      const { fresh, known } = await checkCouponCodes(codes);
      if (control.signal.aborted) return;
      if (fresh === 0) {
        setStep(null);
        return toast(t("error.already_loaded"), "warn");
      }
      setStep({ kind: "form", codes, known });
    } catch (caught) {
      setStep(null);
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    }
  }

  const close = () => {
    reading.current?.abort();
    setStep(null);
  };
  const pick = () => input.current?.click();
  const known = Array.isArray(currencies) ? currencies : [];
  return (
    <>
      {part === "requests" && requests.length > 0 && (
        <ul className={listClass} aria-label={t("drv.coupons.title")}>
          {requests.map((item) => (
            <RequestCard
              key={item.id}
              data-coupons={item.id}
              what={t("drv.fuel.byCoupon")}
              who={`${item.driver.name}, ${item.trip.truckPlate}`}
              amount={t("expense.liters", { value: formatLiters(item.litersMilli) })}
              badge={item.missing > 0 && <Badge variant="destructive">{t("coupons.missing", { count: item.missing })}</Badge>}
              note={
                (item.held.count > 0 || item.aboveTanks) && (
                  <span className="text-sm text-warning">
                    {[item.held.count > 0 ? t("coupons.has", { liters: formatLiters(item.held.litersMilli) }) : null, item.aboveTanks ? t("coupons.aboveTanks", { liters: grouped(item.tankLiters ?? 0) }) : null].filter(Boolean).join(" ")}
                  </span>
                )
              }
            >
              {item.missing > 0 ? (
                <Button type="button" size="sm" onClick={pick}>
                  {t("coupons.load")}
                </Button>
              ) : (
                <Button type="button" size="sm" disabled={busy} onClick={() => void decide(item.id, "approve")} data-action="approve">
                  {t("request.approve")}
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void decide(item.id, "reject")}>
                {t("request.reject")}
              </Button>
            </RequestCard>
          ))}
        </ul>
      )}
      <div className={cn("glass-card flex flex-wrap items-center justify-between gap-3 rounded-[22px] px-4 py-3", part === "requests" && "hidden")}>
        <span className="grid" data-free={freeCount}>
          <span className="text-sm text-muted-foreground">{t("coupons.free")}</span>
          <b className="text-[19px] tabular-nums">{t("expense.liters", { value: formatLiters(freeLitersMilli) })}</b>
        </span>
        <span className="flex gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => setStep({ kind: "purchases" })}>
            {t("coupons.purchases")}
          </Button>
          <Button type="button" size="sm" onClick={pick} data-action="load">
            {t("coupons.load")}
          </Button>
        </span>
        <input
          ref={input}
          type="file"
          accept="image/*"
          multiple
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = "";
            void read(files);
          }}
        />
      </div>
      <Dialog open={step !== null} onOpenChange={(open) => !open && close()}>
        <DialogContent>
          {step?.kind === "reading" && (
            <div className="grid gap-3" role="status">
              <DialogTitle>{t("coupons.reading")}</DialogTitle>
              <DialogDescription>{t("coupons.found", { count: step.found })}</DialogDescription>
            </div>
          )}
          {step?.kind === "form" && (
            <PurchaseForm
              codes={step.codes}
              known={step.known}
              litersMilli={couponLitersMilli}
              currencies={known}
              onClose={close}
              onSaved={() => {
                close();
                toast(t("coupons.saved"));
                list.refresh();
              }}
            />
          )}
          {step?.kind === "purchases" && <Purchases currencies={known} onOpen={(purchase) => setStep({ kind: "date", purchase })} />}
          {step?.kind === "date" && (
            <DateForm
              purchase={step.purchase}
              onClose={() => setStep({ kind: "purchases" })}
              onSaved={() => {
                close();
                toast(t("reference.saved"));
                list.refresh();
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A day some days from now, by the calendar of the device. */
function dayAhead(days: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + days)).toISOString().slice(0, 10);
}

function DateField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const t = useT();
  return (
    <Label>
      <span className="flex flex-wrap justify-between gap-x-3">
        {t("coupons.validUntil")}
        {/* A browser may show the day and the month the other way round: said once more, the way it is written here. */}
        <span className="font-normal text-muted-foreground tabular-nums">{value !== "" && dayText(value)}</span>
      </span>
      <Input name="validUntil" type="date" min={dayAhead(0)} required value={value} onChange={(event) => onChange(event.target.value)} />
    </Label>
  );
}

/** What the sheet says in small print and what was paid for it: the codes are read, the rest is typed once. */
function PurchaseForm({ codes, known, litersMilli, currencies, onSaved, onClose }: { codes: string[]; known: number; litersMilli: string; currencies: readonly Currency[]; onSaved: () => void; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  const [id] = useState(newId);
  const count = codes.length - known;
  const active = currencies.filter((item) => item.isActive && item.code !== "BYN").map((item) => item.code);
  const [liters, setLiters] = useState(formatLiters(litersMilli));
  const [validUntil, setValidUntil] = useState(() => dayAhead(READING_DAYS));
  const [picked, setPicked] = useState("KZT");
  const currency = active.includes(picked) ? picked : (active[0] ?? "USD");
  const [amount, setAmount] = useState("");
  const exponent = exponentIn(currencies, currency);
  const [size, total] = [parseLiters(liters), parseAmount(amount, exponent)];
  const price = size !== null && total !== null ? shortMoney(String((BigInt(total) * 1000n) / (BigInt(size) * BigInt(count))), exponent, currency, lang) : null;
  const ask = useAsk([liters, validUntil, currency, amount].join("|"), { price: t("coupons.checkPrice", { price: price ?? "" }), known: t("coupons.known", { count: known }) });
  return (
    <FormPage
      title={t("coupons.load")}
      submitLabel={t("common.save")}
      ask={ask}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          if (size === null) return "request.badLiters";
          if (validUntil === "") return "coupons.badDate";
          if (total === null) return "request.badAmount";
          return buyCoupons({ id, codes, amountMinor: total, currency, litersMilli: size, validUntil, checked }).then(onSaved);
        })
      }
    >
      <p className="text-[16px]" data-codes={count}>
        <b>{t("drv.coupons.count", { count })}</b>
        {known > 0 && <span className="block text-sm text-muted-foreground">{t("coupons.known", { count: known })}</span>}
      </p>
      <Label>
        {t("coupons.size")}
        <Input name="liters" inputMode="decimal" autoComplete="off" maxLength={8} required value={liters} onChange={(event) => setLiters(event.target.value)} />
      </Label>
      <DateField value={validUntil} onChange={setValidUntil} />
      <AmountField name="amount" label={t("coupons.paid")} currency={currency} currencies={active} onCurrency={setPicked} value={amount} onChange={setAmount} />
      {price !== null && (
        <p className="flex justify-between text-[16px] text-muted-foreground">
          {t("request.field.price")}
          <b className="text-foreground tabular-nums">{price}</b>
        </p>
      )}
    </FormPage>
  );
}

function Purchases({ currencies, onOpen }: { currencies: readonly Currency[]; onOpen: (purchase: CouponPurchase) => void }) {
  const t = useT();
  const lang = useLang();
  const [purchases] = useLoaded(fetchCouponPurchases);
  return (
    <div className="grid gap-3">
      <DialogTitle>{t("coupons.purchases")}</DialogTitle>
      <DialogDescription className="sr-only">{t("coupons.purchases")}</DialogDescription>
      {typeof purchases === "string" && <p className={alertVariants({ variant: "destructive" })}>{t(purchases)}</p>}
      {Array.isArray(purchases) && purchases.length === 0 && <p className="text-muted-foreground">{t("coupons.noPurchases")}</p>}
      {Array.isArray(purchases) && purchases.length > 0 && (
        <ul className={listClass}>
          {purchases.map((item) => (
            <li key={item.id}>
              <button type="button" className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left active:bg-muted" onClick={() => onOpen(item)}>
                <span className="grid min-w-0">
                  <b>{`${dayText(item.boughtOn)}, ${t("drv.coupons.count", { count: item.couponCount })}`}</b>
                  <span className="text-sm text-muted-foreground">{t("coupons.left", { free: item.free, drivers: item.withDrivers, date: dayText(item.validUntil) })}</span>
                </span>
                <span className="flex flex-none items-center gap-1 font-semibold tabular-nums">
                  {shortMoney(item.amountMinor, exponentIn(currencies, item.currency), item.currency, lang)}
                  <Icon name="chevronRight" size={17} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The day of a purchase is filled in by itself when a sheet is loaded, so a wrong one is easy to correct afterwards. */
function DateForm({ purchase, onSaved, onClose }: { purchase: CouponPurchase; onSaved: () => void; onClose: () => void }) {
  const t = useT();
  const [validUntil, setValidUntil] = useState(purchase.validUntil);
  const ask = useAsk(validUntil, {});
  return (
    <FormPage title={dayText(purchase.boughtOn)} submitLabel={t("common.save")} ask={ask} onClose={onClose} onSubmit={(event) => ask.submit(event, () => (validUntil === "" ? "coupons.badDate" : changeCouponPurchase(purchase.id, validUntil).then(onSaved)))}>
      <DateField value={validUntil} onChange={setValidUntil} />
    </FormPage>
  );
}
