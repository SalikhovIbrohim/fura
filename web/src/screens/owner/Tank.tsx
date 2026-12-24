import { useRef, useState, type FormEvent } from "react";
import {
  addTankArrival,
  addTankFill,
  addTankMeasure,
  addTankOpening,
  cancelTankMove,
  fetchCurrencies,
  fetchTank,
  tankPhotoUrl,
  type Currency,
  type Tank,
  type TankMove,
} from "@/api";
import { dayProblem, magnitude, newId, parseAmount } from "@/cash";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { exponentIn, grouped, shortMoney, wholeDollars } from "@/driver";
import { formatLiters, parseLiters } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { bytesOf, shrinkPhoto } from "@/photo";
import { dayText } from "@/rates";
import { useSession } from "@/session";
import { averageInSums, differenceOf, literPrice, mayCancelMove, signedLiters } from "@/tank";
import { shortName } from "@/trips";
import { isLoaded, useFresh } from "../Cash";
import { AmountField, Aside, Choice, Confirm, Fact, Facts, FormPage, NumberField, useAsk, Window } from "../driver/parts";
import { Field, LoadState, useLoaded } from "../reference/parts";
import { DayField } from "./cash-forms";
import { Dock, FewRows, Hero, Row } from "./parts";

/**
 * The tank of the company (docs/spec.md, section 30): what is left in it, what came and what went. One button writes
 * what happened: a truck filled, diesel bought, the tank measured.
 */

type Entry = "fill" | "arrival" | "measure" | "opening";
type Open = null | { kind: "pick" } | { kind: Entry } | { kind: "move"; move: TankMove } | { kind: "cancel"; move: TankMove };
const FORMS: readonly string[] = ["fill", "arrival", "measure", "opening"];

const moveTitle = (move: TankMove, t: ReturnType<typeof useT>): string => (move.kind === "fill" ? move.truck!.plate : move.kind === "arrival" ? move.supplier!.name : t(`tank.${move.kind}`));

export function TankTab() {
  const t = useT();
  const { me } = useSession();
  const page = useFresh(fetchTank);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  const tank = isLoaded(page.value) ? page.value : null;
  const known = Array.isArray(currencies) ? currencies : null;
  const liters = (milli: string) => t("truck.liters", { value: milli });
  if (tank === null) return <LoadState value={page.value} onRetry={page.reload} />;

  const close = () => setOpen(null);
  const done = (message: TextKey) => {
    close();
    toast(t(message));
    page.refresh();
  };
  const sums = averageInSums(tank.usdMinor, tank.litersMilli, tank.uzsPerUsd);
  const entries: Entry[] = ["fill", "arrival", "measure", ...(me.role === "admin" && !tank.used ? (["opening"] as const) : [])];
  const form = known === null ? null : { tank, currencies: known, onClose: close, onDone: () => done("cash.saved") };
  return (
    <>
      <Hero label={t("tank.left")} value={liters(formatLiters(tank.litersMilli))} bad={tank.low}>
        {tank.litersMilli !== "0" && (
          <span className="flex flex-wrap gap-x-4 text-[14.5px] text-muted-foreground tabular-nums">
            <span>{t("tank.worth", { amount: wholeDollars(tank.usdMinor) })}</span>
            {sums !== null && <span>{t("tank.liter", { price: grouped(sums) })}</span>}
          </span>
        )}
      </Hero>
      {tank.moves.length === 0 ? (
        <p className="px-1 text-[15px] text-muted-foreground">{t("kas.moves.none")}</p>
      ) : (
        <FewRows
          label={t("fuel.tab.tank")}
          rows={tank.moves.map((move) => {
            const off = move.cancelledAt !== null;
            return (
              <Row
                key={move.id}
                data-move={move.id}
                data-kind={move.kind}
                title={<span className={cn(off && "text-muted-foreground line-through")}>{moveTitle(move, t)}</span>}
                aside={dayText(move.day).slice(0, 5)}
                end={<span className={cn(off ? "text-muted-foreground line-through" : move.kind === "arrival" && "text-success")}>{liters(signedLiters(move.litersMilli))}</span>}
                onClick={() => setOpen({ kind: "move", move })}
              />
            );
          })}
        />
      )}
      <Dock label={t("kas.new")} disabled={form === null} onClick={() => setOpen({ kind: "pick" })} data-action="new" />
      <Window open={open !== null} page={open !== null && FORMS.includes(open.kind)} onClose={close}>
        {open?.kind === "pick" && (
          <div className="grid gap-4">
            <DialogTitle className="text-[21px]">{t("kas.new")}</DialogTitle>
            <DialogDescription className="sr-only">{t("kas.new")}</DialogDescription>
            <div className="grid grid-cols-2 gap-2.5">
              {entries.map((entry) => (
                <Button key={entry} type="button" variant="outline" size="lg" className={cn("px-2", (entry === "fill" || entry === "opening") && "col-span-2")} onClick={() => setOpen({ kind: entry })} data-action={entry}>
                  {t(`tank.${entry}`)}
                </Button>
              ))}
            </div>
          </div>
        )}
        {open?.kind === "fill" && form && <FillForm {...form} />}
        {open?.kind === "arrival" && form && <ArrivalForm {...form} />}
        {open?.kind === "measure" && form && <MeasureForm {...form} />}
        {open?.kind === "opening" && form && <OpeningForm {...form} />}
        {open?.kind === "move" && <MoveSheet move={open.move} currencies={known ?? []} onCancel={mayCancelMove(open.move, me.role) ? () => setOpen({ kind: "cancel", move: open.move }) : null} />}
        {open?.kind === "cancel" && (
          <Confirm
            title={t("kas.cancel.ask")}
            text={`${moveTitle(open.move, t)}, ${liters(signedLiters(open.move.litersMilli))}`}
            yes={t("cash.confirm.yes")}
            danger
            onNo={() => setOpen({ kind: "move", move: open.move })}
            onYes={async () => {
              await cancelTankMove(open.move.id);
              done("cash.cancelled");
            }}
          />
        )}
      </Window>
    </>
  );
}

function MoveSheet({ move, currencies, onCancel }: { move: TankMove; currencies: readonly Currency[]; onCancel: (() => void) | null }) {
  const t = useT();
  const lang = useLang();
  const liters = (milli: string) => t("truck.liters", { value: formatLiters(milli) });
  const title = `${t(move.kind === "fill" ? "tank.filled" : `tank.${move.kind}`)}, ${liters(magnitude(move.litersMilli))}`;
  return (
    <div className="grid gap-4">
      <DialogTitle className="text-[21px]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <Facts>
        <Fact name={t("cash.detail.date")}>{dayText(move.day)}</Fact>
        {move.truck && <Fact name={t("cash.field.truck")}>{move.truck.plate}</Fact>}
        {move.trip && <Fact name={t("cash.field.trip")}>{`№ ${move.trip.number} · ${shortName(move.trip.driver)}`}</Fact>}
        {move.supplier && <Fact name={t("tank.supplier")}>{move.supplier.name}</Fact>}
        {move.amount && <Fact name={t("cash.detail.amount")}>{shortMoney(move.amount.amountMinor, exponentIn(currencies, move.amount.currency), move.amount.currency, lang)}</Fact>}
        {move.kind === "arrival" && <Fact name={t("tank.payment")}>{!move.onCredit ? t("tank.cash") : move.paidOn === null ? t("tank.credit") : t("tank.paid", { day: dayText(move.paidOn) })}</Fact>}
        {move.bookLitersMilli !== null && (
          <>
            <Fact name={t("tank.book")}>{liters(move.bookLitersMilli)}</Fact>
            <Fact name={t("tank.fact")}>{liters((BigInt(move.bookLitersMilli) + BigInt(move.litersMilli)).toString())}</Fact>
          </>
        )}
        {(move.kind === "fill" || (move.kind === "measure" && move.usdMinor !== "0")) && (
          <Fact name={t(move.kind === "fill" ? "tank.cost" : move.usdMinor.startsWith("-") ? "tank.loss" : "tank.surplus")}>{wholeDollars(magnitude(move.usdMinor))}</Fact>
        )}
        {move.createdBy !== null && <Fact name={t("cash.detail.by")}>{move.createdBy}</Fact>}
      </Facts>
      {move.kind === "fill" && <img src={tankPhotoUrl(move.id)} alt={t("tank.photo")} className="max-h-[46vh] w-full rounded-[18px] object-contain" loading="lazy" />}
      {move.cancelledAt !== null && <p className="text-[15px] font-semibold text-destructive">{t("cash.status.cancelled")}</p>}
      {onCancel && (
        <Button type="button" variant="outline" size="lg" className="text-destructive" onClick={onCancel} data-action="cancel">
          {t("kas.cancel.do")}
        </Button>
      )}
    </div>
  );
}

type FormProps = { tank: Tank; currencies: readonly Currency[]; onDone: () => void; onClose: () => void };

/** What the form answers to a second look. */
const useTankChecks = () => {
  const t = useT();
  return { twin: t("kas.check.twin"), tanks: t("tank.check.tanks"), price: t("tank.check.price"), much: t("tank.check.much"), difference: t("tank.check.difference") };
};

function LitersField({ value, tank, onChange, label }: { value: string; tank?: Tank; onChange: (value: string) => void; label?: string }) {
  const t = useT();
  return (
    <NumberField plain name="liters" label={label ?? t("tank.liters")} aside={tank && <Aside>{t(label ? "tank.byBook" : "tank.inTank", { liters: formatLiters(tank.litersMilli) })}</Aside>} value={value} onChange={onChange} />
  );
}

function PhotoField({ photo, onPhoto }: { photo: string | null; onPhoto: (photo: string) => void }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  async function take(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    try {
      onPhoto(await shrinkPhoto(file));
    } catch {
      toast(t("tank.photo.bad"), "error");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-2">
      {photo !== null && <img src={photo} alt={t("tank.photo")} className="max-h-[32vh] w-full rounded-[18px] object-contain" />}
      <Button type="button" variant="outline" size="lg" disabled={busy} onClick={() => input.current?.click()} data-action="photo">
        <Icon name="camera" size={20} />
        {t(photo === null ? "tank.photo.take" : "tank.photo.again")}
      </Button>
      <input
        ref={input}
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          void take(file);
        }}
      />
    </div>
  );
}

function FillForm({ tank, onDone, onClose }: FormProps) {
  const t = useT();
  const [id] = useState(newId);
  const [truckId, setTruckId] = useState("");
  const [pickedTrip, setPickedTrip] = useState("");
  const [liters, setLiters] = useState("");
  const [day, setDay] = useState(tank.today);
  const [photo, setPhoto] = useState<string | null>(null);
  const trips = tank.trucks.find((truck) => String(truck.id) === truckId)?.trips ?? [];
  // The one it is on now stands first; with two of them the other can be picked.
  const trip = trips.find((item) => String(item.id) === pickedTrip) ?? trips[0] ?? null;
  const line = (item: { number: number; driver: string }) => `№ ${item.number} · ${shortName(item.driver)}`;
  const form = useAsk([truckId, trip?.id, liters, day, photo?.length].join("|"), useTankChecks());
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (truckId === "") return "cash.badTruck";
      const litersMilli = parseLiters(liters);
      if (litersMilli === null) return "request.badLiters";
      if (BigInt(litersMilli) > BigInt(tank.litersMilli)) return "error.tank_short";
      if (photo === null) return "tank.photo.must";
      if (dayProblem(day, tank.today, tank.closedThrough) !== null) return "cash.badDate";
      return addTankFill({ id, day, truckId: Number(truckId), tripId: trip?.id ?? null, litersMilli, photo: bytesOf(photo), checked }).then(onDone);
    });
  return (
    <FormPage plain title={t("tank.fill")} submitLabel={t("kas.write")} ask={form} onSubmit={submit} onClose={onClose}>
      <Field label={t("cash.field.truck")}>
        <Select name="truckId" aria-label={t("cash.field.truck")} placeholder={t("trip.pick")} value={truckId} onChange={setTruckId} options={tank.trucks.map((truck) => ({ value: String(truck.id), label: truck.plate }))} />
      </Field>
      {trip !== null && trips.length === 1 && (
        <Facts>
          <Fact name={t("cash.field.trip")}>{line(trip)}</Fact>
        </Facts>
      )}
      {trip !== null && trips.length > 1 && (
        <Field label={t("cash.field.trip")}>
          <Select name="tripId" aria-label={t("cash.field.trip")} value={String(trip.id)} onChange={setPickedTrip} options={trips.map((item) => ({ value: String(item.id), label: line(item) }))} />
        </Field>
      )}
      <LitersField value={liters} tank={tank} onChange={setLiters} />
      <PhotoField photo={photo} onPhoto={setPhoto} />
      <DayField value={day} settings={tank} onChange={setDay} />
    </FormPage>
  );
}

/** The currencies diesel is bought for at home: the sum first. */
const homeCurrencies = (currencies: readonly Currency[]): string[] => {
  const active = currencies.filter((item) => item.isActive).map((item) => item.code);
  const home = ["UZS", "USD"].filter((code) => active.includes(code));
  return home.length > 0 ? home : active;
};

/** The sum, and under it what a litre comes to. */
function PriceFields({ currencies, currency, amount, liters, onCurrency, onAmount }: { currencies: readonly Currency[]; currency: string; amount: string; liters: string; onCurrency: (code: string) => void; onAmount: (amount: string) => void }) {
  const t = useT();
  const lang = useLang();
  const exponent = exponentIn(currencies, currency);
  const price = literPrice(parseAmount(amount, exponent), parseLiters(liters));
  return (
    <>
      <AmountField plain name="amount" label={t("cash.field.amount")} currency={currency} currencies={homeCurrencies(currencies)} onCurrency={onCurrency} value={amount} onChange={onAmount} />
      {price !== null && (
        <p className="flex justify-between px-1 text-[16px] text-muted-foreground" data-price>
          {t("request.field.price")}
          <b className="text-foreground tabular-nums">{shortMoney(price, exponent, currency, lang)}</b>
        </p>
      )}
    </>
  );
}

const NEW_SUPPLIER = "new";

function ArrivalForm({ tank, currencies, onDone, onClose }: FormProps) {
  const t = useT();
  const [id] = useState(newId);
  const [supplier, setSupplier] = useState(tank.suppliers.length === 1 ? String(tank.suppliers[0]!.id) : tank.suppliers.length === 0 ? NEW_SUPPLIER : "");
  const [name, setName] = useState("");
  const [liters, setLiters] = useState("");
  const [currency, setCurrency] = useState(() => homeCurrencies(currencies)[0] ?? "USD");
  const [amount, setAmount] = useState("");
  const [payment, setPayment] = useState<"credit" | "cash">("credit");
  const [day, setDay] = useState(tank.today);
  const form = useAsk([supplier, name, liters, currency, amount, payment, day].join("|"), useTankChecks());
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (supplier === "") return "tank.supplier.bad";
      if (supplier === NEW_SUPPLIER && name.trim().length < 2) return "tank.supplier.badName";
      const litersMilli = parseLiters(liters);
      if (litersMilli === null) return "request.badLiters";
      const amountMinor = parseAmount(amount, exponentIn(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      if (dayProblem(day, tank.today, tank.closedThrough) !== null) return "cash.badDate";
      const from = supplier === NEW_SUPPLIER ? { supplierName: name.trim() } : { supplierId: Number(supplier) };
      return addTankArrival({ id, day, ...from, litersMilli, currency, amountMinor, onCredit: payment === "credit", checked }).then(onDone);
    });
  return (
    <FormPage plain title={t("tank.arrivalTitle")} submitLabel={t("kas.write")} ask={form} onSubmit={submit} onClose={onClose}>
      {tank.suppliers.length > 0 && (
        <Field label={t("tank.supplier")}>
          <Select name="supplierId" aria-label={t("tank.supplier")} placeholder={t("trip.pick")} value={supplier} onChange={setSupplier} options={[...tank.suppliers.map((item) => ({ value: String(item.id), label: item.name })), { value: NEW_SUPPLIER, label: t("tank.supplier.new") }]} />
        </Field>
      )}
      {supplier === NEW_SUPPLIER && (
        <label className="grid gap-2 text-base font-semibold">
          {t(tank.suppliers.length > 0 ? "tank.supplier.name" : "tank.supplier")}
          <Input name="supplierName" autoComplete="off" maxLength={100} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
      )}
      <LitersField value={liters} onChange={setLiters} />
      <PriceFields currencies={currencies} currency={currency} amount={amount} liters={liters} onCurrency={setCurrency} onAmount={setAmount} />
      <Field label={t("tank.payment")}>
        <Choice label={t("tank.payment")} value={payment} options={(["credit", "cash"] as const).map((value) => ({ value, label: t(`tank.${value}`) }))} onChange={setPayment} />
      </Field>
      <DayField value={day} settings={tank} onChange={setDay} />
    </FormPage>
  );
}

function OpeningForm({ tank, currencies, onDone, onClose }: FormProps) {
  const t = useT();
  const [id] = useState(newId);
  const [liters, setLiters] = useState("");
  const [currency, setCurrency] = useState(() => homeCurrencies(currencies)[0] ?? "USD");
  const [amount, setAmount] = useState("");
  const [day, setDay] = useState(tank.today);
  const form = useAsk([liters, currency, amount, day].join("|"), {});
  const submit = (event: FormEvent) =>
    form.submit(event, (): TextKey | Promise<void> => {
      const litersMilli = parseLiters(liters);
      if (litersMilli === null) return "request.badLiters";
      const amountMinor = parseAmount(amount, exponentIn(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      if (dayProblem(day, tank.today, tank.closedThrough) !== null) return "cash.badDate";
      return addTankOpening({ id, day, litersMilli, currency, amountMinor }).then(onDone);
    });
  return (
    <FormPage plain title={t("tank.opening")} submitLabel={t("kas.write")} ask={form} onSubmit={submit} onClose={onClose}>
      <LitersField value={liters} onChange={setLiters} />
      <PriceFields currencies={currencies} currency={currency} amount={amount} liters={liters} onCurrency={setCurrency} onAmount={setAmount} />
      <DayField value={day} settings={tank} onChange={setDay} />
    </FormPage>
  );
}

function MeasureForm({ tank, onDone, onClose }: FormProps) {
  const t = useT();
  const [id] = useState(newId);
  const [liters, setLiters] = useState("");
  // An empty tank is measured too: "0" is no litres to fill, and a whole measure.
  const measured = /^0+$/.test(liters.trim()) ? "0" : parseLiters(liters);
  const difference = differenceOf(measured, tank.litersMilli);
  const form = useAsk(liters, useTankChecks());
  const submit = (event: FormEvent) => form.submit(event, (checked): TextKey | Promise<void> => (measured === null ? "request.badLiters" : addTankMeasure({ id, litersMilli: measured, checked }).then(onDone)));
  return (
    <FormPage plain title={t("tank.measureTitle")} submitLabel={t("kas.write")} ask={form} onSubmit={submit} onClose={onClose}>
      <LitersField value={liters} tank={tank} label={t("tank.measured")} onChange={setLiters} />
      {difference !== null && (
        <p className="flex justify-between px-1 text-[16px] text-muted-foreground" data-difference>
          {t("tank.difference")}
          <b className={cn("text-foreground tabular-nums", difference.startsWith("-") && "text-destructive")}>{difference === "0" ? t("tank.agrees") : t("truck.liters", { value: signedLiters(difference) })}</b>
        </p>
      )}
    </FormPage>
  );
}
