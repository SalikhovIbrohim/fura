import { useEffect, useState } from "react";
import {
  ApiError,
  changeMyExchange,
  changeMyExpense,
  closeMyTrip,
  findMyPlace,
  isApiError,
  type Currency,
  type ExchangeInput,
  type ExpenseOptions,
  type MoneyRequestInput,
  type MyCouponRequests,
  type MyExchange,
  type MyExpense,
  type MyExpenseInput,
  type MyRoad,
  type MyTripSummary,
  type PaymentRequest,
  type Place,
  type RequestInput,
  type RequestOptions,
  type Wallet,
} from "@/api";
import { amountToInput, formatAmount, newId, parseAmount } from "@/cash";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { asksLoad, currencyButton, currencySign, exponentIn, givableCurrencies, grouped, groupTyped, heldWith, inButtonOrder, isFarRate, lastReading, leavesIn, localMoney, shortMoney, stepCoupons, sumLiters, wholeCoupons } from "@/driver";
import { exchangeChanged, exchangeHint, formatLiters, litersToInput, parseLiters, withKept } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import type { Queued } from "@/outbox";
import { findPlace, openPlaceSettings, type NoPlace } from "@/place";
import { localName } from "@/reference";
import { fuelAmount } from "@/requests";
import { parseOdometer } from "@/trips";
import { AmountField, currencyColumns, Aside, Choice, CountryField, Fact, Facts, FormPage, NoteField, NumberField, OdometerField, useAsk, useDelivery } from "./parts";

/**
 * The driver's forms (docs/spec.md, sections 20 to 24). No date: an entry is made when it is made. No place to pick:
 * the phone says where he is, and the lists follow the country. The figure he checks himself by (the last odometer,
 * what is in his wallet) stands beside the name of the field before he makes a mistake. An entry made without a
 * connection is kept in the phone (outbox.ts); a correction and the end of a trip need the server at once.
 */

const bigList = "h-[58px] text-[18px] font-semibold";

/** What is said when an odometer jumps far ahead of the last one. */
const useJump = (odometer: string, previous: number) => {
  const t = useT();
  const km = parseOdometer(odometer);
  return t("drv.check.odometer", { km: grouped(Math.max(0, (typeof km === "number" ? km : 0) - previous)) });
};

/** The reading of a field against the last one: a number, or what is wrong with it. */
const readingOf = (text: string, previous: number): number | TextKey => {
  const km = parseOdometer(text);
  if (typeof km !== "number" || km === 0) return "expense.badOdometer";
  return km < previous ? "error.odometer_below" : km;
};

/** "I am here": the phone says where, he types the odometer (docs/spec.md, section 21). */
export function MarkForm({ road, queued, onClose, onFinish }: { road: MyRoad; queued: readonly Queued[]; onClose: () => void; onFinish: () => void }) {
  const t = useT();
  const { deliver } = useDelivery();
  const [id] = useState(newId);
  const [odometer, setOdometer] = useState("");
  const [found, setFound] = useState<{ place: Place; name: string | null | undefined } | NoPlace | null>(null);
  const previous = lastReading(road.lastOdometerKm, queued);
  const ask = useAsk(odometer, { odometer: useJump(odometer, previous) });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let here = true;
    setFound(null);
    void findPlace().then(async (place) => {
      if (!here) return;
      if (typeof place === "string") return setFound(place);
      setFound({ place, name: undefined });
      // The name of the point is for his eyes: without a connection there is none, and the server finds it later.
      const point = await findMyPlace(place).catch(() => undefined);
      if (here) setFound({ place, name: point === undefined ? undefined : (point?.name ?? null) });
    });
    return () => {
      here = false;
    };
  }, [tries]);
  const at = found !== null && typeof found === "object" ? found : null;
  // On the way home, and nowhere else: a phone that finds no place must not hold him on the road for ever.
  const home = road.hasBase && (road.way === null || road.way.toBase);
  return (
    <FormPage
      title={t("drv.mark")}
      submitLabel={t("drv.mark")}
      ask={ask}
      disabled={at === null}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          const km = readingOf(odometer, previous);
          if (typeof km !== "number") return km;
          return deliver({ id, kind: "mark", path: "/api/me/marks", body: { id, place: at!.place, odometerKm: km, happenedAt: new Date().toISOString(), checked }, name: null, money: null }, "drv.mark.done").then(onClose);
        })
      }
    >
      <div className="flex min-h-[64px] items-center gap-3 rounded-[20px] border border-input-edge bg-secondary px-4 py-2.5" role="status" data-place={typeof found === "string" ? found : at === null ? "finding" : "found"}>
        <span aria-hidden="true" className={cn("grid size-11 flex-none place-items-center rounded-[14px]", at ? "bg-success-bg text-success" : "bg-accent text-muted-foreground")}>
          <Icon name="pin" size={24} />
        </span>
        <span className="grid min-w-0 flex-1">
          <span className="text-[18px] leading-tight font-semibold [overflow-wrap:anywhere]">
            {found === null ? t("drv.place.finding") : found === "denied" ? t("drv.place.denied") : found === "unavailable" ? t("drv.place.unavailable") : found.name === undefined ? t("drv.place.found") : (found.name ?? t("drv.place.onRoad"))}
          </span>
          {found === "denied" && <span className="text-[14px] text-muted-foreground">{t("drv.place.deniedHint")}</span>}
        </span>
        {typeof found === "string" && (
          <Button type="button" variant="outline" size="sm" onClick={() => (found === "denied" && openPlaceSettings() ? undefined : setTries(tries + 1))}>
            {t(found === "denied" ? "drv.place.allow" : "common.retry")}
          </Button>
        )}
      </div>
      <OdometerField value={odometer} onChange={setOdometer} previous={previous} tried={ask.tried} autoFocus />
      {home && (
        <p className="mt-2 text-center text-[15px] text-muted-foreground">
          {t("drv.place.wrong")}
          <button type="button" className="block w-full cursor-pointer p-2.5 text-[16px] text-foreground underline underline-offset-4" onClick={onFinish} data-action="finish-no-location">
            {t("drv.finish.noLocation")}
          </button>
        </p>
      )}
    </FormPage>
  );
}

type FinishProps = { road: MyRoad; noLocation: boolean; summary: MyTripSummary | undefined; wallet: Wallet | null; currencies: readonly Currency[]; couponLiters: string; unpaid: number; queued: readonly Queued[]; onDone: () => void; onClose: () => void };

/** The end of the trip: what was recorded on it, once more before his eyes, because after it nothing is corrected by him. */
export function FinishForm({ road, noLocation, summary, wallet, currencies, couponLiters, unpaid, queued, onDone, onClose }: FinishProps) {
  const t = useT();
  const lang = useLang();
  const { outbox } = useDelivery();
  const [odometer, setOdometer] = useState("");
  const previous = lastReading(road.lastOdometerKm, queued);
  // At the base the last mark has the odometer already; anywhere else he types it.
  const typed = !road.atBase;
  const without = noLocation && typed && road.hasBase;
  const ask = useAsk(odometer, { odometer: useJump(odometer, previous), no_location: t("drv.check.noLocation") });
  const start = road.trip?.odometerStartKm ?? null;
  return (
    <FormPage
      title={t("drv.finish")}
      submitLabel={t("drv.finish")}
      ask={ask}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          const km = typed ? readingOf(odometer, previous) : previous;
          if (typeof km !== "number") return km;
          return (async () => {
            // What waits in the phone belongs to this trip: it goes first, or the trip would end without it.
            await outbox.flush();
            if (outbox.waiting() > 0) throw new ApiError("not_sent", 409);
            await closeMyTrip({ odometerEndKm: km, ...(without && { noLocation: true }), checked });
            onDone();
          })().catch((error: unknown) => {
            // A second press, or the owner has ended it for him: the screen is read again.
            if (isApiError(error, "no_trip")) return onDone();
            throw error;
          });
        })
      }
    >
      <p className="text-[16px] text-muted-foreground">{t("drv.finish.lead", { number: road.trip?.number ?? "" })}</p>
      {typed && <OdometerField value={odometer} onChange={setOdometer} previous={previous} tried={ask.tried} autoFocus />}
      {without && <p className="text-[15px] text-warning">{t("drv.finish.noPlace")}</p>}
      <Facts>
        {!typed && start !== null && (
          <>
            <Fact name={t("drv.odometerShort")}>{`${grouped(start)} → ${grouped(previous)}`}</Fact>
            <Fact name={t("close.summary.distance")}>{t("trips.km", { value: grouped(previous - start) })}</Fact>
          </>
        )}
        {summary && <Fact name={t("close.summary.expenses")}>{t("close.summary.expensesValue", { count: summary.expensesCount, amount: shortMoney(summary.expensesUsdMinor, 2, "USD", lang) })}</Fact>}
        {wallet && (
          <Fact name={t("close.summary.wallet")}>
            {wallet.balances.length === 0 ? t("close.summary.walletEmpty") : wallet.balances.map((balance) => <span key={balance.currency} className="block">{shortMoney(balance.amountMinor, exponentIn(currencies, balance.currency), balance.currency, lang)}</span>)}
          </Fact>
        )}
        {couponLiters !== "0" && <Fact name={t("drv.finish.coupons")}>{t("expense.liters", { value: formatLiters(couponLiters) })}</Fact>}
      </Facts>
      {wallet && wallet.balances.length > 0 && <p className="text-[15px] text-muted-foreground">{t("drv.finish.handOver")}</p>}
      {unpaid > 0 && <p className="text-[15px] text-warning">{t("drv.finish.unpaid", { count: unpaid })}</p>}
    </FormPage>
  );
}

type AskProps = { road: MyRoad; options: RequestOptions; currencies: readonly Currency[]; queued: readonly Queued[]; onClose: () => void };

/** Diesel: by coupons (the custom in Kazakhstan, where the stations take them) or for money he will pay himself. */
export function FuelForm({ road, options, currencies, coupons, queued, onClose }: AskProps & { coupons: MyCouponRequests }) {
  const t = useT();
  const lang = useLang();
  const { deliver } = useDelivery();
  const [id] = useState(newId);
  const leaf = leavesIn(options.categories, null, lang).find((item) => item.hasFuelFields) ?? null;
  const [by, setBy] = useState<"coupon" | "money">(leaf === null || road.country === "kz" ? "coupon" : "money");
  const codes = currencies.filter((item) => item.isActive && item.code !== "BYN").map((item) => item.code);
  const [currency, setCurrency] = useState(() => localMoney(road.country, codes));
  const [wanted, setWanted] = useState(() => groupTyped(litersToInput(coupons.suggestedLitersMilli)));
  const [liters, setLiters] = useState("");
  const [price, setPrice] = useState("");
  const [odometer, setOdometer] = useState("");
  const previous = lastReading(road.lastOdometerKm, queued);
  const tank = coupons.tankLiters;
  const size = coupons.couponLitersMilli;
  const whole = wholeCoupons(parseLiters(wanted), size);
  const exponent = exponentIn(currencies, currency);
  const total = fuelAmount(parseLiters(liters), parseAmount(price, exponent));
  const above = tank === null ? t("drv.check.liters") : t("drv.check.tank", { liters: grouped(tank) });
  const waiting = coupons.requests.find((item) => item.status === "pending");
  const ask = useAsk([by, currency, wanted, liters, price, odometer].join("|"), {
    liters: above,
    price: t("drv.check.price", { price: `${price} ${currencySign(currency, lang)}` }),
    odometer: useJump(odometer, previous),
    held: t("drv.check.held", { liters: formatLiters(coupons.held.litersMilli) }),
    waiting: t("drv.check.waiting", { liters: formatLiters(waiting?.litersMilli ?? "0") }),
  });
  const tanks = tank !== null && <Aside>{t("drv.tank", { liters: grouped(tank) })}</Aside>;
  return (
    <FormPage
      title={t("drv.fuel")}
      submitLabel={t("request.submit")}
      ask={ask}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          if (by === "coupon") {
            if (whole === null) return "request.badLiters";
            return deliver({ id, kind: "coupons", path: "/api/me/coupon-requests", body: { id, litersMilli: whole.litersMilli, checked }, name: null, money: null }, "request.sent").then(onClose);
          }
          const litersMilli = parseLiters(liters);
          if (litersMilli === null) return "request.badLiters";
          if (parseAmount(price, exponent) === null || total === null) return "drv.badPrice";
          const km = readingOf(odometer, previous);
          if (typeof km !== "number") return km;
          const input: RequestInput = { id, categoryId: leaf!.id, currency, amountMinor: total, litersMilli, odometerKm: km, checked };
          return deliver({ id, kind: "payment", path: "/api/me/payment-requests", body: input, name: leaf, money: { currency, amountMinor: total } }, "request.sent").then(onClose);
        })
      }
    >
      {leaf !== null && <Choice label={t("drv.fuel.by")} value={by} options={[{ value: "coupon", label: t("drv.fuel.coupon") }, { value: "money", label: t("drv.fuel.money") }]} onChange={setBy} />}
      {by === "coupon" ? (
        <div className="grid gap-2" key="coupon">
          <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-[17px] font-semibold">
            {t("drv.fuel.howMuch")}
            {tanks}
          </span>
          <div className="flex items-center gap-1.5 rounded-[20px] border border-input-edge bg-input p-1.5 focus-within:border-foreground">
            <StepButton label={t("drv.fuel.less")} sign="−" onClick={() => setWanted(groupTyped(litersToInput(stepCoupons(parseLiters(wanted), size, -1))))} />
            <label className="grid min-w-0 flex-1 justify-items-center">
              <span className="flex items-baseline text-[26px] leading-tight font-bold tabular-nums">
                <input
                  name="wantedLiters"
                  aria-label={t("expense.field.liters")}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={9}
                  placeholder="0"
                  className="max-w-[120px] bg-transparent text-right outline-none"
                  style={{ width: `${Math.max(1, wanted.length)}ch` }}
                  value={wanted}
                  onChange={(event) => setWanted(groupTyped(event.target.value))}
                />
                <span>&nbsp;{t("drv.liter")}</span>
              </span>
              <span className="text-[14px] text-muted-foreground" data-coupons={whole?.count ?? 0}>
                {whole === null ? t("drv.fuel.typeLiters") : `${t("drv.coupons.count", { count: whole.count })}${whole.litersMilli === parseLiters(wanted) ? "" : ` = ${t("expense.liters", { value: formatLiters(whole.litersMilli) })}`}`}
              </span>
            </label>
            <StepButton label={t("drv.fuel.more")} sign="+" onClick={() => setWanted(groupTyped(litersToInput(stepCoupons(parseLiters(wanted), size, 1))))} />
          </div>
          <Choice label={t("drv.fuel.often")} value={parseLiters(wanted) ?? ""} options={coupons.quickLitersMilli.map((milli) => ({ value: milli, label: formatLiters(milli) }))} onChange={(milli) => setWanted(groupTyped(litersToInput(milli)))} />
        </div>
      ) : (
        <>
          <div className="grid gap-2 text-[17px] font-semibold">
            {t("cash.field.currency")}
            <CurrencyChoice codes={codes} value={currency} onChange={setCurrency} />
          </div>
          <div className="grid grid-cols-2 gap-3 [&>div]:content-end">
            <NumberField name="liters" label={t("expense.field.liters")} aside={tanks} value={liters} onChange={setLiters} placeholder="400" />
            <NumberField name="price" label={t("request.field.price")} value={price} onChange={setPrice} placeholder="295" />
          </div>
          <OdometerField value={odometer} onChange={setOdometer} previous={previous} tried={ask.tried} />
          <Facts>
            <Fact name={t("drv.total")}>
              <span className="text-[20px]" data-total>
                {total === null ? "0" : shortMoney(total, exponent, currency, lang)}
              </span>
            </Fact>
          </Facts>
        </>
      )}
    </FormPage>
  );
}

const StepButton = ({ label, sign, onClick }: { label: string; sign: string; onClick: () => void }) => (
  <button type="button" aria-label={label} className="grid h-[56px] w-[64px] flex-none cursor-pointer place-items-center rounded-[15px] bg-accent text-[28px] leading-none font-medium active:scale-95" onClick={onClick}>
    {sign}
  </button>
);

function CurrencyChoice({ codes, value, onChange }: { codes: readonly string[]; value: string; onChange: (code: string) => void }) {
  const t = useT();
  const wordOf = (code: string) => {
    const key = currencyButton(code);
    return key === null ? code : t(key);
  };
  return <Choice label={t("cash.field.currency")} value={value} options={inButtonOrder(codes).map((code) => ({ value: code, label: wordOf(code) }))} onChange={onChange} columns={currencyColumns(codes.length)} />;
}

/** The crossing of Kazakhstan (asked of the owner) and the passage through Uzbekistan (an intermediary paid; written down). */
export function CrossingForm({ road, options, currencies, payments, queued, onClose }: AskProps & { payments: readonly PaymentRequest[] }) {
  const t = useT();
  const lang = useLang();
  const { deliver } = useDelivery();
  const [id] = useState(newId);
  const kinds = [
    ...leavesIn(options.categories, null, lang).filter((item) => !item.hasFuelFields).map((leaf) => ({ leaf, bySupplier: false })),
    ...leavesIn(options.supplierCategories, null, lang).map((leaf) => ({ leaf, bySupplier: true })),
  ];
  const [kindId, setKindId] = useState(String(kinds[0]?.leaf.id ?? ""));
  const kind = kinds.find((item) => String(item.leaf.id) === kindId);
  const codes = currencies.filter((item) => item.isActive).map((item) => item.code);
  const offered = (kind?.bySupplier ? ["UZS", "USD"] : ["KZT", "RUB", "USD"]).filter((code) => codes.includes(code));
  const choices = offered.length > 0 ? offered : codes;
  const [picked, setPicked] = useState("");
  const currency = choices.includes(picked) ? picked : (choices[0] ?? "");
  const [amount, setAmount] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const before = payments.find((item) => item.category.id === kind?.leaf.id && item.trip.id === road.trip?.id && item.status !== "rejected" && item.status !== "cancelled");
  const ask = useAsk([kindId, currency, amount, supplierId].join("|"), {
    again: before ? t("drv.check.againAt", { name: localName(before.category, lang), amount: shortMoney(before.amountMinor, exponentIn(currencies, before.currency), before.currency, lang) }) : t("drv.check.againAny"),
  });
  return (
    <FormPage
      title={kind ? localName(kind.leaf, lang) : t("drv.crossing")}
      submitLabel={t(kind?.bySupplier ? "drv.write" : "request.submit")}
      ask={ask}
      disabled={!kind}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          if (!kind) return "request.badCategory";
          if (kind.bySupplier && supplierId === "") return "request.badSupplier";
          const amountMinor = parseAmount(amount, exponentIn(currencies, currency));
          if (amountMinor === null) return "request.badAmount";
          const input: RequestInput = { id, categoryId: kind.leaf.id, currency, amountMinor, ...(kind.bySupplier && { supplierId: Number(supplierId) }), checked };
          return deliver({ id, kind: "payment", path: "/api/me/payment-requests", body: input, name: kind.leaf, money: { currency, amountMinor } }, kind.bySupplier ? "drv.passage.done" : "request.sent").then(onClose);
        })
      }
    >
      {kinds.length === 0 && <p className="text-[17px] text-muted-foreground">{t("request.noCategories")}</p>}
      {kinds.length > 1 && <Choice label={t("request.field.category")} value={kindId} options={kinds.map((item) => ({ value: String(item.leaf.id), label: localName(item.leaf, lang) }))} onChange={setKindId} columns={Math.min(2, kinds.length)} />}
      {kind?.bySupplier && (
        <div className="grid gap-2 text-[17px] font-semibold">
          {t("request.field.supplier")}
          <Select name="supplierId" aria-label={t("request.field.supplier")} className={bigList} value={supplierId} onChange={setSupplierId} options={options.suppliers.map((item) => ({ value: String(item.id), label: item.name }))} />
        </div>
      )}
      {kind && <AmountField name="amount" label={t("request.field.amount")} currency={currency} currencies={choices} onCurrency={setPicked} value={amount} onChange={setAmount} />}
    </FormPage>
  );
}

type MoneyProps = { road: MyRoad; options: ExpenseOptions; wallet: Wallet; queued: readonly Queued[]; onClose: () => void };

/** The request for money for the road: he asks, the owner agrees, whoever has the money hands it out, he says "received". */
export function MoneyForm({ road, options, wallet, queued, onClose }: MoneyProps) {
  const t = useT();
  const lang = useLang();
  const { deliver } = useDelivery();
  const [id] = useState(newId);
  const codes = options.currencies.map((item) => item.code);
  const [country, setCountry] = useState(road.country);
  const [categoryId, setCategoryId] = useState("");
  const [currency, setCurrency] = useState(codes.includes("USD") ? "USD" : (codes[0] ?? ""));
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const leaves = leavesIn(options.categories, country, lang);
  const leaf = leaves.find((item) => String(item.id) === categoryId);
  const typed = `${amount} ${currencySign(currency, lang)}`;
  const ask = useAsk([country, categoryId, currency, amount, note].join("|"), { duplicate: t("drv.check.duplicate", { amount: typed }), large: t("drv.check.large", { amount: typed }) });
  return (
    <FormPage
      title={t("drv.money")}
      submitLabel={t("drv.money.submit")}
      ask={ask}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          if (!leaf) return "drv.badWhat";
          if (leaf.noteRequired && note.trim().length < 3) return "error.note_required";
          const amountMinor = parseAmount(amount, exponentIn(options.currencies, currency));
          if (amountMinor === null) return "request.badAmount";
          const input: MoneyRequestInput = { id, country, categoryId: leaf.id, currency, amountMinor, ...(note.trim() !== "" && { note: note.trim() }), checked };
          return deliver({ id, kind: "money", path: "/api/me/money-requests", body: input, name: leaf, money: { currency, amountMinor } }, "request.sent").then(onClose);
        })
      }
    >
      <CountryField value={country} onChange={setCountry} />
      <WhatFor leaves={leaves} value={leaf ? categoryId : ""} onChange={setCategoryId} />
      <AmountField name="amount" label={t("drv.howMuch")} aside={<InWallet wallet={wallet} queued={queued} currency={currency} exponent={exponentIn(options.currencies, currency)} />} currency={currency} currencies={codes} onCurrency={setCurrency} value={amount} onChange={setAmount} />
      {leaf && <NoteField value={note} onChange={setNote} required={leaf.noteRequired} />}
    </FormPage>
  );
}

function WhatFor({ leaves, value, onChange }: { leaves: ReturnType<typeof leavesIn>; value: string; onChange: (id: string) => void }) {
  const t = useT();
  return (
    <div className="grid gap-2 text-[17px] font-semibold">
      <span aria-hidden="true">{t("drv.whatFor")}</span>
      <Select name="categoryId" aria-label={t("drv.whatFor")} className={bigList} value={value} onChange={onChange} options={leaves.map((leaf) => ({ value: String(leaf.id), label: leaf.label }))} />
      {leaves.length === 0 && <span className="text-[15px] font-normal text-muted-foreground">{t("expense.noCategories")}</span>}
    </div>
  );
}

function InWallet({ wallet, queued, currency, exponent }: { wallet: Wallet; queued: readonly Queued[]; currency: string; exponent: number }) {
  const t = useT();
  const lang = useLang();
  return <Aside>{t("drv.inWallet", { amount: shortMoney(heldWith(wallet, queued, currency), exponent, currency, lang) })}</Aside>;
}

/** The wallet as if the entry being corrected were not there yet. */
const walletWithout = (wallet: Wallet, back: Array<{ currency: string; amountMinor: string; sign: 1n | -1n }>): Wallet => {
  const balances = wallet.balances.map((item) => ({ ...item }));
  for (const { currency, amountMinor, sign } of back) {
    const balance = balances.find((item) => item.currency === currency);
    const was = BigInt(balance?.amountMinor ?? "0") + sign * BigInt(amountMinor);
    if (balance) balance.amountMinor = String(was);
    else balances.push({ currency, amountMinor: String(was), usdMinor: "0", todayUsdMinor: "0", negative: was < 0n });
  }
  return { ...wallet, balances };
};

/** An expense from his wallet, new or corrected. `onSaved` gets a new one the server has answered; null when it is kept in the phone or was only corrected. */
export function ExpenseForm({ road, options, wallet: held, queued, editing, onSaved, onClose }: MoneyProps & { editing?: MyExpense; onSaved: (expense: MyExpense | null) => void }) {
  const t = useT();
  const lang = useLang();
  const { deliver } = useDelivery();
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const codes = options.currencies.map((item) => item.code);
  const currencies = editing && !codes.includes(editing.currency) ? [...codes, editing.currency] : codes;
  const [country, setCountry] = useState(editing?.country ?? road.country);
  const [categoryId, setCategoryId] = useState(editing ? String(editing.category.id) : "");
  const [currency, setCurrency] = useState(() => editing?.currency ?? localMoney(road.country, codes));
  const exponent = exponentIn(options.currencies, currency);
  const [amount, setAmount] = useState(editing ? groupTyped(amountToInput(editing.amountMinor, exponentIn(options.currencies, editing.currency))) : "");
  const [note, setNote] = useState(editing?.note ?? "");
  const [liters, setLiters] = useState(editing?.fuel ? groupTyped(litersToInput(editing.fuel.litersMilli)) : "");
  const [odometer, setOdometer] = useState(editing?.fuel ? grouped(editing.fuel.odometerKm) : "");
  const [loadId, setLoadId] = useState(editing?.loadId ?? "");
  // The category the entry has stays in the list whatever has become of it: the server lets an entry keep it.
  const own = editing ? { ...editing.category, scope: editing.scope, proof: editing.proof, hasFuelFields: editing.hasFuelFields, hasLoadField: editing.hasLoadField, countries: [], noteRequired: editing.noteRequired } : null;
  const leaves = leavesIn(withKept(options.categories, own), country, lang, own?.id ?? null);
  const leaf = leaves.find((item) => String(item.id) === categoryId);
  const wallet = editing ? walletWithout(held, [{ currency: editing.currency, amountMinor: editing.amountMinor, sign: 1n }]) : held;
  const loads = (options.trip?.loads ?? []).map((load) => ({ value: load.id, label: `${localName(load.fromCity, lang)} → ${localName(load.toCity, lang)}` }));
  const ask = useAsk([country, categoryId, currency, amount, note, liters, odometer, loadId].join("|"), { overdraft: t("drv.check.overdraft", { amount: shortMoney(heldWith(wallet, queued, currency), exponent, currency, lang) }) });
  return (
    <FormPage
      title={t(editing ? "expense.edit.title" : "wallet.action.expense")}
      submitLabel={t(editing ? "common.save" : "expense.submit")}
      ask={ask}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          if (!leaf) return "drv.badWhat";
          if (leaf.noteRequired && note.trim().length < 3) return "error.note_required";
          const amountMinor = parseAmount(amount, exponent);
          if (amountMinor === null) return "request.badAmount";
          let fuel: Pick<MyExpenseInput, "litersMilli" | "odometerKm"> = {};
          if (leaf.hasFuelFields) {
            const litersMilli = parseLiters(liters);
            const km = parseOdometer(odometer);
            if (litersMilli === null) return "request.badLiters";
            if (typeof km !== "number") return "expense.badOdometer";
            fuel = { litersMilli, odometerKm: km };
          }
          if (asksLoad(leaf) && !loads.some((load) => load.value === loadId)) return "cash.badLoad";
          const input: MyExpenseInput = { documentId: ids.documentId, categoryId: leaf.id, docDate: editing?.docDate ?? options.today, currency, amountMinor, ...fuel, ...(asksLoad(leaf) && { loadId }), country, ...(note.trim() !== "" && { note: note.trim() }), checked };
          if (editing) return changeMyExpense(editing.id, { ...input, currentDocumentId: editing.documentId }).then(() => onSaved(null));
          return deliver({ id: ids.id, kind: "expense", path: "/api/me/expenses", body: { ...input, id: ids.id }, name: leaf, money: { currency, amountMinor } }, "expense.saved.title").then((answer) => onSaved((answer as { expense: MyExpense } | null)?.expense ?? null));
        })
      }
    >
      <CountryField value={country} onChange={setCountry} />
      <WhatFor leaves={leaves} value={leaf ? categoryId : ""} onChange={setCategoryId} />
      <AmountField name="amount" label={t("request.field.amount")} aside={<InWallet wallet={wallet} queued={queued} currency={currency} exponent={exponent} />} currency={currency} currencies={currencies} onCurrency={setCurrency} value={amount} onChange={setAmount} />
      {leaf?.hasFuelFields && (
        <>
          <NumberField name="liters" label={t("expense.field.liters")} value={liters} onChange={setLiters} />
          <OdometerField value={odometer} onChange={setOdometer} previous={editing ? 0 : lastReading(road.lastOdometerKm, queued)} />
        </>
      )}
      {leaf && asksLoad(leaf) && <Select name="loadId" aria-label={t("cash.field.load")} placeholder={t("cash.field.load")} className={bigList} value={loadId} onChange={setLoadId} options={loads} />}
      {leaf && <NoteField value={note} onChange={setNote} required={leaf.noteRequired} />}
    </FormPage>
  );
}

/** An exchange inside his wallet: he gives only what he holds, and the same currency never stands on both sides. */
export function ExchangeForm({ road, options, wallet: held, queued, editing, onSaved, onClose }: MoneyProps & { editing?: MyExchange; onSaved: () => void }) {
  const t = useT();
  const lang = useLang();
  const { deliver } = useDelivery();
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const wallet = editing
    ? walletWithout(held, [
        { currency: editing.fromCurrency, amountMinor: editing.fromAmountMinor, sign: 1n },
        { currency: editing.toCurrency, amountMinor: editing.toAmountMinor, sign: -1n },
      ])
    : held;
  const codes = options.currencies.map((item) => item.code);
  const all = [...new Set([...codes, ...(editing ? [editing.fromCurrency, editing.toCurrency] : [])])];
  const heldOf = (code: string) => heldWith(wallet, queued, code);
  const give = givableCurrencies(all, heldOf);
  const exponentOf = (code: string) => exponentIn(options.currencies, code);
  const [from, setFrom] = useState(() => editing?.fromCurrency ?? (give.includes("USD") ? "USD" : give[0]!));
  const [to, setTo] = useState(() => editing?.toCurrency ?? [localMoney(road.country, codes), "USD", ...codes].find((code) => code !== from)!);
  const [gave, setGave] = useState(editing ? groupTyped(amountToInput(editing.fromAmountMinor, exponentOf(editing.fromCurrency))) : "");
  const [got, setGot] = useState(editing ? groupTyped(amountToInput(editing.toAmountMinor, exponentOf(editing.toCurrency))) : "");
  const pickFrom = (code: string) => {
    // The currency of the other side: the sides change places.
    if (code === to) setTo(from);
    setFrom(code);
  };
  const pickTo = (code: string) => {
    if (code === from) {
      const other = give.includes(to) ? to : give.find((item) => item !== code);
      if (other === undefined) return;
      setFrom(other);
    }
    setTo(code);
  };
  const [gaveMinor, gotMinor] = [parseAmount(gave, exponentOf(from)), parseAmount(got, exponentOf(to))];
  const unitsPerUsd = (code: string) => (code === "USD" ? "1" : (options.rates.rates.find((rate) => rate.currency === code)?.unitsPerUsd ?? null));
  const hint = gaveMinor !== null && gotMinor !== null ? exchangeHint({ currency: from, amountMinor: gaveMinor, exponent: exponentOf(from) }, { currency: to, amountMinor: gotMinor, exponent: exponentOf(to) }, unitsPerUsd) : null;
  const inUsd = (minor: string | null, code: string) => Number(minor ?? "0") / 10 ** exponentOf(code) / Number(unitsPerUsd(code) ?? "0");
  const far = isFarRate(inUsd(gotMinor, to), inUsd(gaveMinor, from));
  const ask = useAsk([from, to, gave, got].join("|"), { rate: t("drv.check.rate") });
  return (
    <FormPage
      title={t(editing ? "exchange.edit.title" : "exchange.new.title")}
      submitLabel={t(editing ? "common.save" : "exchange.submit")}
      ask={ask}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          if (gaveMinor === null) return "exchange.badGave";
          if (gotMinor === null) return "exchange.badGot";
          if (BigInt(gaveMinor) > BigInt(heldOf(from))) return "drv.notInWallet";
          const input: ExchangeInput = { documentId: ids.documentId, docDate: editing?.docDate ?? options.today, fromCurrency: from, fromAmountMinor: gaveMinor, toCurrency: to, toAmountMinor: gotMinor, checked };
          if (!editing) return deliver({ id: ids.id, kind: "exchange", path: "/api/me/exchanges", body: { ...input, id: ids.id }, name: null, money: null }, "exchange.saved").then(onSaved);
          if (!exchangeChanged(editing, input)) return Promise.resolve(onClose());
          return changeMyExchange(editing.id, { ...input, currentDocumentId: editing.documentId }).then(onSaved);
        })
      }
    >
      <AmountField name="fromAmount" label={t("exchange.gave")} aside={<InWallet wallet={wallet} queued={queued} currency={from} exponent={exponentOf(from)} />} currency={from} currencies={give} onCurrency={pickFrom} value={gave} onChange={setGave} />
      <AmountField name="toAmount" label={t("exchange.got")} currency={to} currencies={give.length > 1 ? all : all.filter((code) => code !== give[0])} onCurrency={pickTo} value={got} onChange={setGot} />
      {hint !== null && (
        <Facts>
          <Fact name={t("drv.rate")}>
            <span className={cn(far && "text-destructive")} data-rate="implied">
              {hint.implied}
            </span>
          </Fact>
          {hint.reference !== null && (
            <Fact name={t("drv.rateOfDay")}>
              <span className="font-normal" data-rate="reference">
                {hint.reference}
              </span>
            </Fact>
          )}
        </Facts>
      )}
    </FormPage>
  );
}

/** "I paid": what the owner agreed to, as it came out at the station or the border. */
export function PaidForm({ request, wallet, currencies, tankLiters, queued, onSaved, onClose }: { request: PaymentRequest; wallet: Wallet; currencies: readonly Currency[]; tankLiters: number | null; queued: readonly Queued[]; onSaved: (expense: MyExpense | null) => void; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  const { deliver } = useDelivery();
  const [ids] = useState(() => ({ documentId: newId(), expenseId: newId() }));
  const { currency } = request;
  const exponent = exponentIn(currencies, currency);
  const [amount, setAmount] = useState(groupTyped(amountToInput(request.amountMinor, exponent)));
  const [liters, setLiters] = useState(request.litersMilli === null ? "" : groupTyped(litersToInput(request.litersMilli)));
  const fuel = request.litersMilli !== null;
  const held = shortMoney(heldWith(wallet, queued, currency), exponent, currency, lang);
  const ask = useAsk([amount, liters].join("|"), {
    liters: tankLiters === null ? t("drv.check.liters") : t("drv.check.tank", { liters: grouped(tankLiters) }),
    amount: t("drv.check.amount", { amount: shortMoney(request.amountMinor, exponent, currency, lang) }),
    overdraft: t("drv.check.overdraft", { amount: held }),
  });
  return (
    <FormPage
      title={localName(request.category, lang)}
      submitLabel={t("request.payConfirm")}
      ask={ask}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          const litersMilli = fuel ? parseLiters(liters) : undefined;
          if (litersMilli === null) return "request.badLiters";
          const amountMinor = parseAmount(amount, exponent);
          if (amountMinor === null) return "request.badAmount";
          return deliver({ id: ids.expenseId, kind: "paid", path: `/api/me/payment-requests/${request.id}/pay`, body: { ...ids, amountMinor, ...(litersMilli && { litersMilli }), checked }, name: request.category, money: { currency, amountMinor } }, "drv.paid.done").then((answer) =>
            onSaved((answer as { expense: MyExpense } | null)?.expense ?? null),
          );
        })
      }
    >
      {fuel && <NumberField name="liters" label={t("drv.paid.liters")} value={liters} onChange={setLiters} />}
      <NumberField name="amount" label={t("drv.paid.amount", { currency: currencySign(currency, lang) })} aside={<Aside>{t("drv.inWallet", { amount: held })}</Aside>} value={amount} onChange={setAmount} />
    </FormPage>
  );
}

/** "Filled up": which coupons he gave away and what the odometer said. */
export function FillForm({ road, coupons, label, tankLiters, queued, onClose }: { road: MyRoad; coupons: ReadonlyArray<{ id: number; litersMilli: string }>; label: (index: number) => string; tankLiters: number | null; queued: readonly Queued[]; onClose: () => void }) {
  const t = useT();
  const { deliver } = useDelivery();
  const [id] = useState(newId);
  const [skipped, setSkipped] = useState<readonly number[]>([]);
  const [odometer, setOdometer] = useState("");
  const previous = lastReading(road.lastOdometerKm, queued);
  const given = coupons.filter((coupon) => !skipped.includes(coupon.id));
  const ask = useAsk([odometer, ...skipped].join("|"), { odometer: useJump(odometer, previous), liters: tankLiters === null ? t("drv.check.liters") : t("drv.check.tank", { liters: grouped(tankLiters) }) });
  return (
    <FormPage
      title={t("drv.filled")}
      submitLabel={t("drv.write")}
      ask={ask}
      onClose={onClose}
      onSubmit={(event) =>
        ask.submit(event, (checked) => {
          if (given.length === 0) return "drv.badCoupons";
          const km = readingOf(odometer, previous);
          if (typeof km !== "number") return km;
          return deliver({ id, kind: "fill", path: "/api/me/coupon-fills", body: { id, couponIds: given.map((coupon) => coupon.id), odometerKm: km, happenedAt: new Date().toISOString(), checked }, name: null, money: null }, "drv.filled.done").then(onClose);
        })
      }
    >
      {coupons.length > 1 && (
        <fieldset className="grid gap-2">
          <legend className="mb-2 text-[17px] font-semibold">{t("drv.filled.which")}</legend>
          <div className="glass-card divide-y divide-border rounded-[22px]">
            {coupons.map((coupon, index) => (
              <label key={coupon.id} className="flex min-h-[58px] cursor-pointer items-center gap-3 px-4 text-[17px] font-semibold">
                <input type="checkbox" className="size-6 flex-none accent-[var(--primary)]" checked={!skipped.includes(coupon.id)} onChange={(event) => setSkipped(event.target.checked ? skipped.filter((item) => item !== coupon.id) : [...skipped, coupon.id])} />
                {label(index)}
                <span className="ml-auto font-normal text-muted-foreground tabular-nums">{t("expense.liters", { value: formatLiters(coupon.litersMilli) })}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <OdometerField value={odometer} onChange={setOdometer} previous={previous} tried={ask.tried} autoFocus />
      <Facts>
        <Fact name={t("drv.filled.total")}>{t("expense.liters", { value: formatLiters(sumLiters(given)) || formatAmount("0", 0) })}</Fact>
      </Facts>
    </FormPage>
  );
}
