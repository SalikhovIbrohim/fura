import type { Currency } from "@/api";
import { ApiError, errorTextKey } from "@/api";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { exponentIn, shortMoney } from "@/driver";
import { formatLiters } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import type { Queued, QueuedKind } from "@/outbox";
import { localName } from "@/reference";
import { card, Pill, useDelivery } from "./parts";
import { markTime } from "./Way";

/** What both screens of the driver say in the same words: there is no connection, this waits in the phone, there is no card. */

/** In place of the screens of a driver nobody has linked a card to: what is missing, who does it, and a way to look again. */
export function NoCard({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.road")}>
      <div className={`${card} grid justify-items-start gap-3`} role="status" data-no-card>
        <span aria-hidden="true" className="grid size-12 place-items-center rounded-full bg-accent text-muted-foreground">
          <Icon name="wallet" size={24} />
        </span>
        <h3 className="text-[22px] leading-tight">{t("wallet.noCard.title")}</h3>
        <p className="text-[17px] text-muted-foreground">{t("wallet.noCard.text")}</p>
        <Button type="button" variant="outline" size="lg" className="w-full" onClick={onRetry}>
          {t("wallet.noCard.retry")}
        </Button>
      </div>
    </section>
  );
}

/** One line on top while the server is out of reach. */
export function OfflineBar({ offline, waiting }: { offline: boolean; waiting: number }) {
  const t = useT();
  if (!offline && waiting === 0) return null;
  return (
    <p className="rounded-[14px] bg-warning-bg px-4 py-2.5 text-center text-[15px] font-semibold text-warning" role="status" data-offline={waiting}>
      {waiting > 0 ? t("drv.offline.waiting", { count: waiting }) : t("drv.offline")}
    </p>
  );
}

const KIND_TEXT = { mark: "drv.kind.mark", expense: "drv.kind.expense", exchange: "wallet.movement.exchange", payment: "drv.kind.payment", money: "drv.money", coupons: "drv.fuel.byCoupon", fill: "drv.kind.fill", paid: "drv.kind.paid" } as const satisfies Record<QueuedKind, TextKey>;

/** The entries that have not reached the server, with why the refused ones never will; each can be taken away. */
export function QueuedRows({ entries, currencies }: { entries: readonly Queued[]; currencies: readonly Currency[] }) {
  const t = useT();
  const lang = useLang();
  const { outbox } = useDelivery();
  return entries.map((entry) => {
    const { body, money, refused } = entry;
    const liters = typeof body.litersMilli === "string" && money === null ? t("expense.liters", { value: formatLiters(body.litersMilli) }) : null;
    const amount = (minor: unknown, currency: unknown) => shortMoney(String(minor), exponentIn(currencies, String(currency)), String(currency), lang);
    const sum = money ? `${entry.kind === "expense" || entry.kind === "paid" ? "−" : ""}${amount(money.amountMinor, money.currency)}` : entry.kind === "exchange" ? `${amount(body.fromAmountMinor, body.fromCurrency)} → ${amount(body.toAmountMinor, body.toCurrency)}` : liters;
    return (
      <li key={entry.id} className="flex items-center justify-between gap-3 px-4 py-3" data-queued={entry.kind} data-refused={refused ?? undefined}>
        <span className="grid min-w-0 gap-0.5">
          <span className="text-[16.5px] leading-snug font-semibold [overflow-wrap:break-word]">{entry.name ? localName(entry.name, lang) : t(KIND_TEXT[entry.kind])}</span>
          <span className="text-[14px] text-muted-foreground">
            {refused === null ? markTime(entry.madeAt) : t(errorTextKey(new ApiError(refused, 409)))}
            <button type="button" className="ml-1 cursor-pointer px-1.5 py-1.5 underline underline-offset-4" onClick={() => outbox.drop(entry.id)}>
              {t(refused === null ? "drv.cancel" : "drv.hide")}
            </button>
          </span>
        </span>
        <span className="grid flex-none justify-items-end gap-1">
          {sum && <b className="text-right text-[16px] tabular-nums">{sum}</b>}
          <Pill tone={refused === null ? "plain" : "no"}>{t(refused === null ? "drv.state.kept" : "drv.state.notAccepted")}</Pill>
        </span>
      </li>
    );
  });
}
