import { useState, type FormEvent, type ReactNode } from "react";
import { cancelMyExchange, cancelMyExpense, fetchMyProofs, isApiError, setMyOdometer, type Currency, type MoneyRequest, type MyExchange, type MyExpense, type MyTrip, type Wallet, type WalletMovement } from "@/api";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { exponentIn, grouped, isFarRate, shortMoney } from "@/driver";
import { formatLiters, rateLine } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { botStateOf } from "@/proofs";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { parseOdometer } from "@/trips";
import { money, movementKey } from "@/wallet";
import { HistoryButton, HistoryView } from "../History";
import { categoryText } from "../Movement";
import { BotButton, PhotoButton, ProofBadge, ProofsButton, ProofViewer } from "../Proofs";
import { useLoaded, useSubmit } from "../reference/parts";
import { bigField, COUNTRY_NAME, Fact, Facts, Pill } from "./parts";

/** What a driver looks at after an entry was made: what was saved, the sheet of one operation, of one request for money. */

/** The odometer at the start of the trip, asked of the driver while nobody has entered it: one field, one button. */
export function OdometerCard({ trip, onSaved }: { trip: MyTrip; onSaved: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [reading, setReading] = useState("");
  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const km = parseOdometer(reading);
      if (km === null || km === false) return "expense.badOdometer";
      return setMyOdometer(km).then(onSaved, (error: unknown) => {
        // Somebody entered it meanwhile: the card goes, and the screen shows what was entered.
        if (isApiError(error, "already_set") || isApiError(error, "no_trip")) onSaved();
        throw error;
      });
    });
  return (
    <form className="glass-card grid gap-3 rounded-[26px] border-2 border-primary/20 px-5 py-5" onSubmit={submit} noValidate data-odometer-prompt={trip.id}>
      <label className="grid gap-2 text-[19px] font-semibold">
        {t("odometer.prompt.title")}
        <span className="text-[15px] font-normal text-muted-foreground">{t("odometer.prompt.text", { number: trip.number })}</span>
        <Input name="odometerStart" type="text" inputMode="numeric" autoComplete="off" placeholder="0" maxLength={12} required className={bigField} value={reading} onChange={(event) => setReading(event.target.value)} />
      </label>
      {state.error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(state.error)}
        </p>
      )}
      <Button type="submit" size="lg" className="h-[60px] text-[19px]" disabled={state.busy}>
        {state.busy ? t("common.saving") : t("odometer.prompt.submit")}
      </Button>
    </form>
  );
}

/** A new expense that was saved: what was recorded, and, when its category asks for a proof, what to send to the bot. */
export function SavedExpense({ expense: saved, exponent, onClose }: { expense: MyExpense; exponent: number; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  // A photo attached right here settles the proof: the card then says so.
  const [expense, setExpense] = useState(saved);
  const [proofs] = useLoaded(fetchMyProofs);
  const bot = typeof proofs === "object" && proofs !== null ? proofs.bot : null;
  const botLink = bot?.link ?? null;
  // What is said of the bot follows what the bot can do: nothing is promised while it takes no files (or is not known to).
  const state = botStateOf(bot, expense.botPrompted);
  const { proof } = expense;
  const waiting = expense.proofStatus === "waiting";
  return (
    <div className="grid gap-4" data-saved={expense.id} data-proof={expense.proofStatus}>
      <DialogTitle className="text-[24px]">{t("expense.saved.title")}</DialogTitle>
      <DialogDescription className="text-[16px] [overflow-wrap:anywhere]">{categoryText(expense.category, lang)}</DialogDescription>
      <p className="text-[34px] leading-[1.1] font-extrabold tracking-tight tabular-nums [overflow-wrap:anywhere]">{money(expense.amountMinor, exponent, expense.currency)}</p>
      {waiting && (
        <div className={cn(alertVariants({ variant: "warning" }), "grid gap-2 text-[17px]")} role="status" data-bot-state={state}>
          <Badge variant="outline" className="w-fit">
            {t("expense.proof.waiting")}
          </Badge>
          {state === "off" ? (
            <>
              <span className="font-semibold">{t(proof === "photo" ? "expense.proof.needPhoto" : "expense.proof.needPhotoOrVideo")}</span>
              <span className="text-[15px]">{t("expense.proof.hint")}</span>
              {/* Said once it is known: while the answer about the bot is on its way, nothing is said of the bot. */}
              {bot !== null && (
                <span className="text-[15px]" data-bot-off>
                  {t("proof.botOff")}
                </span>
              )}
            </>
          ) : (
            <>
              <span className="font-semibold">{t(proof === "photo" ? "expense.proof.sendPhoto" : "expense.proof.sendPhotoOrVideo")}</span>
              <span className="text-[15px]">{t("expense.proof.hint")}</span>
              {/* The bot could not write to him: he has to open the chat and press Start first. */}
              {state === "start" && botLink !== null && (
                <span className="text-[15px] font-semibold" data-bot-hint>
                  {t("proof.startBot")}
                </span>
              )}
              {botLink !== null && <BotButton link={botLink} />}
            </>
          )}
          <PhotoButton expenseId={expense.id} onDone={setExpense} botLink={botLink} />
          {state !== "off" && proof === "photo_or_video" && <span className="text-[14px]">{t("proof.videoViaBot")}</span>}
        </div>
      )}
      {!waiting && <ProofBadge status={expense.proofStatus} count={expense.proofCount} />}
      <Button type="button" size="lg" className="h-[60px] text-[19px]" onClick={onClose}>
        {t("expense.saved.done")}
      </Button>
    </div>
  );
}

/** The foot of an entry's sheet: "delete" and "correct" while his trip is on the road; after that only the admin corrects. */
function EntryButtons({ editable, onEdit, onDelete }: { editable: boolean; onEdit?: () => void; onDelete: () => void }) {
  const t = useT();
  if (!editable) return <p className="text-center text-[15px] text-muted-foreground">{t("drv.op.closed")}</p>;
  return (
    <div className={cn("grid gap-2.5", onEdit && "grid-cols-2")}>
      <Button type="button" variant="outline" size="lg" className="h-[56px] text-[17px] text-destructive" onClick={onDelete} data-action="delete">
        {t("drv.op.delete")}
      </Button>
      {onEdit && (
        <Button type="button" variant="outline" size="lg" className="h-[56px] text-[17px]" onClick={onEdit} data-action="edit">
          {t("drv.op.edit")}
        </Button>
      )}
    </div>
  );
}

const Sheet = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="grid gap-4">
    <DialogTitle className="text-[22px] [overflow-wrap:anywhere]">{title}</DialogTitle>
    <DialogDescription className="sr-only">{title}</DialogDescription>
    {children}
  </div>
);

/** What a sheet asks before an entry goes away, and what does it. */
export type Deletion = { text: string; run: () => Promise<unknown> };
type SheetProps = { currencies: readonly Currency[]; onDelete: (deletion: Deletion) => void };

/** One expense of his: everything that was said about it, its receipt, and what he can do with it. */
export function ExpenseSheet({ expense: opened, currencies, onEdit, onDelete, onProof }: SheetProps & { expense: MyExpense; onEdit: () => void; onProof: () => void }) {
  const t = useT();
  const lang = useLang();
  const [view, setView] = useState<"card" | "history" | "proofs">("card");
  // A photo attached from the sheet changes the expense: it is shown as it is now.
  const [expense, setExpense] = useState(opened);
  if (view === "history") return <HistoryView entity="expense" id={expense.id} mine onBack={() => setView("card")} />;
  if (view === "proofs") return <ProofViewer expenseId={expense.id} mine onBack={() => setView("card")} />;
  const amount = shortMoney(expense.amountMinor, exponentIn(currencies, expense.currency), expense.currency, lang);
  const title = categoryText(expense.category, lang);
  return (
    <Sheet title={title}>
      <Facts>
        <Fact name={t("request.field.amount")}>{amount}</Fact>
        {expense.fuel && <Fact name={t("drv.filled.total")}>{t("expense.liters", { value: formatLiters(expense.fuel.litersMilli) })}</Fact>}
        {expense.fuel && <Fact name={t("drv.odometerShort")}>{t("trips.km", { value: grouped(expense.fuel.odometerKm) })}</Fact>}
        {expense.country && <Fact name={t("drv.country")}>{t(COUNTRY_NAME[expense.country])}</Fact>}
        {expense.note && <Fact name={t("drv.note.name")}>{expense.note}</Fact>}
        <Fact name={t("cash.detail.date")}>{dayText(expense.docDate)}</Fact>
        {expense.trip && <Fact name={t("drv.op.trip")}>{`№ ${expense.trip.number}`}</Fact>}
      </Facts>
      <ProofBadge status={expense.proofStatus} count={expense.proofCount} />
      {expense.proofStatus === "waiting" && (
        <PhotoButton
          expenseId={expense.id}
          onDone={(next) => {
            setExpense(next);
            onProof();
          }}
        />
      )}
      <div className="grid gap-2">
        {expense.proofCount > 0 && <ProofsButton count={expense.proofCount} onClick={() => setView("proofs")} />}
        <HistoryButton onClick={() => setView("history")} />
      </div>
      <EntryButtons editable={expense.editable} onEdit={onEdit} onDelete={() => onDelete({ text: t("drv.op.deleteExpense", { name: title, amount }), run: () => cancelMyExpense(expense.id, expense.documentId) })} />
    </Sheet>
  );
}

/** One exchange of his: both sides, his rate beside the rate of the day. */
export function ExchangeSheet({ exchange, wallet, currencies, onEdit, onDelete }: SheetProps & { exchange: MyExchange; wallet: Wallet; onEdit: () => void }) {
  const t = useT();
  const lang = useLang();
  const [history, setHistory] = useState(false);
  if (history) return <HistoryView entity="exchange" id={exchange.id} mine onBack={() => setHistory(false)} />;
  const amountOf = (minor: string, currency: string) => shortMoney(minor, exponentIn(currencies, currency), currency, lang);
  const [gave, got] = [amountOf(exchange.fromAmountMinor, exchange.fromCurrency), amountOf(exchange.toAmountMinor, exchange.toCurrency)];
  // What the wallet would hold of the money he got: a deletion may take it below nothing, and it is said before.
  const after = BigInt(wallet.balances.find((item) => item.currency === exchange.toCurrency)?.amountMinor ?? "0") - BigInt(exchange.toAmountMinor);
  const { rate } = exchange;
  return (
    <Sheet title={t("wallet.movement.exchange")}>
      <Facts>
        <Fact name={t("exchange.gave")}>{gave}</Fact>
        <Fact name={t("exchange.got")}>{got}</Fact>
        <Fact name={t("drv.rate")}>
          <span className={cn(isFarRate(Number(rate.actual), Number(rate.reference)) && "text-destructive")}>{rateLine(rate.base, rate.quote, rate.actual)}</span>
        </Fact>
        <Fact name={t("drv.rateOfDay")}>{rateLine(rate.base, rate.quote, rate.reference)}</Fact>
        <Fact name={t("cash.detail.date")}>{dayText(exchange.docDate)}</Fact>
        {exchange.trip && <Fact name={t("drv.op.trip")}>{`№ ${exchange.trip.number}`}</Fact>}
      </Facts>
      <HistoryButton onClick={() => setHistory(true)} />
      <EntryButtons
        editable={exchange.editable}
        onEdit={onEdit}
        onDelete={() =>
          onDelete({
            text: [t("drv.op.deleteExchange", { gave, got }), ...(after < 0n ? [t("drv.op.deleteBelow", { amount: amountOf(String(after), exchange.toCurrency) })] : [])].join(" "),
            run: () => cancelMyExchange(exchange.id, exchange.documentId),
          })
        }
      />
    </Sheet>
  );
}

/** An operation he did not make himself: money received, handed back, a correction. */
export function MovementSheet({ movement, currencies }: { movement: WalletMovement; currencies: readonly Currency[] }) {
  const t = useT();
  const lang = useLang();
  return (
    <Sheet title={movement.category ? categoryText(movement.category, lang) : t(movementKey(movement.kind, movement.amountMinor))}>
      <Facts>
        <Fact name={t("request.field.amount")}>{shortMoney(movement.amountMinor, exponentIn(currencies, movement.currency), movement.currency, lang)}</Fact>
        <Fact name={t("cash.detail.date")}>{dayText(movement.docDate)}</Fact>
        {movement.trip && <Fact name={t("drv.op.trip")}>{`№ ${movement.trip.number}`}</Fact>}
      </Facts>
    </Sheet>
  );
}

const STATES = {
  pending: ["wait", "drv.state.owner"],
  approved: ["go", "drv.state.handing"],
  issued: ["wait", "drv.state.issued"],
  received: ["go", "drv.state.received"],
  rejected: ["no", "drv.state.refused"],
  denied: ["no", "drv.state.denied"],
  withdrawn: ["plain", "drv.state.withdrawn"],
  cancelled: ["plain", "drv.state.cancelled"],
  ended: ["plain", "drv.state.ended"],
} as const satisfies Record<MoneyRequest["state"], readonly ["wait" | "go" | "no" | "plain", TextKey]>;
export function MoneyPill({ state }: { state: MoneyRequest["state"] }) {
  const t = useT();
  const [tone, key] = STATES[state];
  return <Pill tone={tone}>{t(key)}</Pill>;
}

/** His request for money: what for, how much, where it stands; while the owner has not answered he may take it back. */
export function MoneySheet({ request, currencies, onCancel }: { request: MoneyRequest; currencies: readonly Currency[]; onCancel: () => void }) {
  const t = useT();
  const lang = useLang();
  return (
    <Sheet title={t("drv.money")}>
      <Facts>
        <Fact name={t("request.field.amount")}>{shortMoney(request.amountMinor, exponentIn(currencies, request.currency), request.currency, lang)}</Fact>
        {request.category && <Fact name={t("drv.whatFor")}>{localName(request.category, lang)}</Fact>}
        {request.note && <Fact name={t("drv.note.name")}>{request.note}</Fact>}
        <Fact name={t("cash.detail.date")}>{dayText(request.createdAt.slice(0, 10))}</Fact>
        <Fact name={t("drv.op.trip")}>{`№ ${request.trip.number}`}</Fact>
        {request.issuedBy && <Fact name={t("drv.op.issuedBy")}>{request.issuedBy}</Fact>}
        <Fact name={t("drv.op.state")}>
          <MoneyPill state={request.state} />
        </Fact>
      </Facts>
      {request.state === "pending" && request.paymentRequestId === null && (
        <Button type="button" variant="outline" size="lg" className="h-[56px] text-[17px] text-destructive" onClick={onCancel} data-action="cancel-money">
          {t("drv.money.cancel")}
        </Button>
      )}
    </Sheet>
  );
}
