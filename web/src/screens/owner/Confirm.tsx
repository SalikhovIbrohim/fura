import { useState } from "react";
import {
  confirmOdometer,
  decideCouponRequest,
  decideDeskTransfer,
  decideDifference,
  decideMoneyRequest,
  decidePaymentRequest,
  fetchClaimsToDecide,
  fetchCouponRequests,
  fetchCurrencies,
  fetchDesks,
  fetchDriverWallets,
  fetchMoneyRequests,
  fetchOdometers,
  fetchPaymentRequests,
  fetchSettlements,
  issueMoneyRequest,
  rejectOdometer,
  type Money,
  type MoneyRequest,
  type PaymentRequest,
  type SettlementDifference,
} from "@/api";
import { refreshAttention } from "@/attention";
import { newId } from "@/cash";
import { Icon } from "@/components/icons";
import { toast } from "@/components/ui/toast";
import { freeInMain, moreForPayment } from "@/desks";
import { exponentIn, grouped, shortMoney, wholeDollars } from "@/driver";
import { formatLiters } from "@/expenses";
import { useLang, useT } from "@/i18n-context";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { isLoaded, useFresh } from "../Cash";
import { ClaimsToDecide } from "../Claims";
import { Confirm, Window } from "../driver/parts";
import { LoadState, useLoaded } from "../reference/parts";
import { useDecision } from "../Requests";
import { Settlements } from "../Settlements";
import { AskCard, cardsClass, column, PageHead, Row, Rows } from "./parts";

/**
 * What waits for the owner's word (docs/spec.md, section 29): one card for each matter, whatever it is about, and one
 * row for what he has agreed to and somebody still has to do.
 */

const readAll = async () => {
  const [money, payments, coupons, settlements, odometers, desks, wallets, claims] = await Promise.all([
    fetchMoneyRequests(),
    fetchPaymentRequests(),
    fetchCouponRequests(),
    fetchSettlements(),
    fetchOdometers(),
    fetchDesks(),
    fetchDriverWallets(),
    fetchClaimsToDecide(),
  ]);
  return { money, payments, coupons, settlements, odometers, desks, wallets, claims };
};

/** Everything that waits, with the one decision that runs, and the words the cards are made of. */
function useMatters() {
  const t = useT();
  const lang = useLang();
  const all = useFresh(readAll);
  const [currencies] = useLoaded(fetchCurrencies);
  const known = Array.isArray(currencies) ? currencies : [];
  const reread = () => {
    all.refresh();
    refreshAttention();
  };
  const { busy, run } = useDecision(reread);
  const money = (amountMinor: string, currency: string) => shortMoney(amountMinor, exponentIn(known, currency), currency, lang);
  const sums = (list: readonly Money[]) => list.map((item) => money(item.amountMinor, item.currency)).join(" · ");
  const paymentTitle = (item: PaymentRequest) => (item.litersMilli === null ? localName(item.category, lang) : t("kas.fuel", { liters: t("kas.litres", { value: formatLiters(item.litersMilli) }) }));
  const whatFor = (item: MoneyRequest) => [item.category ? localName(item.category, lang) : null, item.note].filter(Boolean).join(", ");
  return { all, value: isLoaded(all.value) ? all.value : null, reread, busy: busy !== null, run, money, sums, paymentTitle, whatFor };
}
const line = (...parts: ReadonlyArray<string | null>) => parts.filter(Boolean).join(" · ");

export function ConfirmTab({ onGoing }: { onGoing: () => void }) {
  const t = useT();
  const { open } = useSession();
  const { all, value, reread, busy, run, money, sums, paymentTitle, whatFor } = useMatters();
  const [deciding, setDeciding] = useState<{ difference: SettlementDifference; decision: "trip" | "salary" } | null>(null);
  if (value === null) return <LoadState value={all.value} onRetry={all.reload} />;

  const walletOf = (driverId: number) => value.wallets.drivers.find((item) => item.driver.id === driverId)?.wallet;
  const requests = value.money.filter((item) => item.state === "pending");
  const payments = value.payments.filter((item) => item.status === "pending");
  const incoming = value.desks.transfers.filter((item) => item.status === "pending" && item.to === null);
  const { differences, tasks, taken } = value.settlements;
  const cards = requests.length + payments.length + value.coupons.requests.length + differences.length + value.odometers.length + incoming.length;
  const denied = value.money.some((item) => item.state === "denied");
  const going = value.money.filter((item) => item.state !== "pending").length + value.payments.length - payments.length + tasks.length;
  const approve = t("request.approve");
  const reject = t("request.reject");

  return (
    <>
      {cards === 0 && value.claims.length === 0 && (
        <div className="grid justify-items-center gap-3 px-4 py-14 text-center" data-all-done>
          <span aria-hidden="true" className="grid size-14 place-items-center rounded-full bg-success-bg text-success">
            <Icon name="check" size={28} stroke={2.4} />
          </span>
          <p className="text-[16px] font-medium">{t("kas.allDone")}</p>
        </div>
      )}
      {cards > 0 && (
        <ul className={cardsClass} aria-label={t("kas.tab.confirm")}>
          {requests.map((item) => {
            const wallet = walletOf(item.driver.id);
            return (
              <AskCard
                key={item.id}
                data-money={item.state}
                title={t("kas.ask.money")}
                amount={money(item.amountMinor, item.currency)}
                lines={[line(item.driver.name, whatFor(item)), wallet ? t("kas.holds", { amount: wholeDollars(wallet.netUsdMinor) }) : null]}
                busy={busy}
                no={{ label: reject, onClick: () => void run(item.id, () => decideMoneyRequest(item.id, "reject"), "request.rejectedDone"), "data-action": "reject" }}
                yes={{ label: approve, onClick: () => void run(item.id, () => decideMoneyRequest(item.id, "approve"), "request.approvedDone"), "data-action": "approve" }}
              />
            );
          })}
          {payments.map((item) => {
            const held = walletOf(item.driver.id)?.balances.find((balance) => balance.currency === item.currency)?.amountMinor ?? "0";
            const more = moreForPayment(item, held, value.money, value.payments);
            const price = item.litersMilli === null ? null : String((BigInt(item.amountMinor) * 1000n + BigInt(item.litersMilli) / 2n) / BigInt(item.litersMilli));
            return (
              <AskCard
                key={item.id}
                data-request={item.id}
                title={paymentTitle(item)}
                amount={money(item.amountMinor, item.currency)}
                lines={[line(item.driver.name, price === null ? null : t("kas.literAt", { price: money(price, item.currency) })), t(more === "0" ? "kas.wallet" : "kas.wallet.more", { amount: money(held, item.currency), more: money(more, item.currency) })]}
                busy={busy}
                no={{ label: reject, onClick: () => void run(item.id, () => decidePaymentRequest(item.id, "reject"), "request.rejectedDone"), "data-action": "reject" }}
                yes={{ label: approve, onClick: () => void run(item.id, () => decidePaymentRequest(item.id, "approve"), "request.approvedDone"), "data-action": "approve" }}
              />
            );
          })}
          {value.coupons.requests.map((item) => (
            <AskCard
              key={item.id}
              data-coupons={item.id}
              title={t("drv.fuel.byCoupon")}
              amount={t("kas.litres", { value: formatLiters(item.litersMilli) })}
              lines={[line(item.driver.name, item.trip.truckPlate), item.held.count > 0 ? t("coupons.has", { liters: formatLiters(item.held.litersMilli) }) : null]}
              warning={line(item.missing > 0 ? t("kas.missing", { count: item.missing }) : null, item.aboveTanks ? t("coupons.aboveTanks", { liters: grouped(item.tankLiters ?? 0) }) : null) || null}
              busy={busy}
              no={{ label: reject, onClick: () => void run(item.id, () => decideCouponRequest(item.id, "reject"), "request.rejectedDone"), "data-action": "reject" }}
              yes={item.missing > 0 ? { label: t("coupons.load"), onClick: () => open("fuel"), "data-action": "load" } : { label: approve, onClick: () => void run(item.id, () => decideCouponRequest(item.id, "approve"), "request.approvedDone"), "data-action": "approve" }}
            />
          ))}
          {differences.map((item) => (
            <AskCard
              key={item.settlementId}
              data-difference={item.driver.id}
              title={t(item.less ? "settle.less" : "settle.more")}
              amount={sums(item.money)}
              lines={[line(item.driver.name, item.trip && t("cash.tripOf", { number: item.trip.number }))]}
              busy={busy}
              no={item.trip ? { label: t(item.less ? "settle.less.trip" : "settle.more.trip"), onClick: () => setDeciding({ difference: item, decision: "trip" }), "data-action": "trip" } : undefined}
              yes={{ label: t(item.less ? "settle.less.salary" : "settle.more.salary"), onClick: () => setDeciding({ difference: item, decision: "salary" }), "data-action": "salary" }}
            />
          ))}
          {value.odometers.map((item) => {
            const since = item.previousKm === null ? null : item.odometerKm - item.previousKm;
            return (
              <AskCard
                key={item.tripId}
                data-odometer={item.tripId}
                title={t("kas.odometer")}
                amount={t("trips.km", { value: grouped(item.odometerKm) })}
                lines={[line(dayText(item.departedAt.slice(0, 10)).slice(0, 5), item.driver, item.truckPlate), since !== null && since >= 0 ? t("kas.odometer.gap", { km: t("trips.km", { value: grouped(since) }) }) : null]}
                warning={since !== null && since < 0 ? t("kas.odometer.less", { km: t("trips.km", { value: grouped(item.previousKm!) }) }) : null}
                busy={busy}
                no={{ label: t("odometer.wrong"), onClick: () => void run(String(item.tripId), () => rejectOdometer(item.tripId, "start"), "odometer.sentBack"), "data-action": "reject" }}
                yes={{ label: approve, onClick: () => void run(String(item.tripId), () => confirmOdometer(item.tripId), "request.approvedDone"), "data-action": "approve" }}
              />
            );
          })}
          {incoming.map((item) => (
            <AskCard
              key={item.id}
              data-transfer={item.id}
              title={t("kas.in")}
              amount={money(item.amountMinor, item.currency)}
              lines={[line(item.from?.name ?? null, item.createdBy)]}
              busy={busy}
              no={{ label: t("kas.in.no"), onClick: () => void run(item.id, () => decideDeskTransfer(item.id, "cancel"), "kas.in.noDone"), "data-action": "reject" }}
              yes={{ label: t("kas.in.yes"), onClick: () => void run(item.id, () => decideDeskTransfer(item.id, "confirm"), "kas.in.yesDone"), "data-action": "approve" }}
            />
          ))}
        </ul>
      )}
      {value.claims.length > 0 && <ClaimsToDecide onChanged={reread} />}
      {(going > 0 || taken.length > 0) && (
        <Rows>
          <Row data-row="going" title={t("kas.going")} aside={denied ? <span className="text-destructive">{t("kas.denied")}</span> : going > 0 ? t("kas.going.aside") : undefined} end={going > 0 ? String(going) : undefined} onClick={onGoing} />
        </Rows>
      )}
      <Window open={deciding !== null} onClose={() => setDeciding(null)}>
        {deciding !== null && (
          <Confirm
            title={t(deciding.difference.less ? (deciding.decision === "salary" ? "settle.less.salary.ask" : "settle.less.trip.ask") : deciding.decision === "salary" ? "settle.more.salary.ask" : "settle.more.trip.ask")}
            text={`${deciding.difference.driver.name}: ${sums(deciding.difference.money)}`}
            yes={t("settle.decide.yes")}
            onNo={() => setDeciding(null)}
            onYes={async () => {
              try {
                await decideDifference(deciding.difference.settlementId, { decision: deciding.decision, wallet: deciding.difference.wallet });
              } finally {
                reread();
              }
              setDeciding(null);
              toast(t("settle.done"));
            }}
          />
        )}
      </Window>
    </>
  );
}

/** What is agreed and not done yet: who has to do it, and the way to do it himself or to take his word back. */
export function GoingPage({ onBack }: { onBack: () => void }) {
  const t = useT();
  const { openTarget } = useSession();
  useTelegramBackButton(onBack);
  const { all, value, reread, busy, run, money, paymentTitle, whatFor } = useMatters();
  // The ids of an advance are made once per request and kept until it is through: sent twice, handed out once.
  const [ids] = useState(() => new Map<string, { advanceId: string; documentId: string }>());
  const issue = (item: MoneyRequest) => {
    if (!ids.has(item.id)) ids.set(item.id, { advanceId: newId(), documentId: newId() });
    return run(item.id, () => issueMoneyRequest(item.id, ids.get(item.id)!), "money.issued");
  };
  // His desk does not hold as much: he is asked first, so that it does not go below zero by a stray press.
  const [short, setShort] = useState<MoneyRequest | null>(null);
  const give = (item: MoneyRequest) => (value !== null && BigInt(item.amountMinor) > BigInt(freeInMain(value.desks, item.currency)) ? setShort(item) : void issue(item));
  const given = value?.money.filter((item) => item.state !== "pending") ?? [];
  const agreed = value?.payments.filter((item) => item.status === "approved") ?? [];
  const nothing = value !== null && given.length + agreed.length + value.settlements.tasks.length + value.settlements.taken.length === 0;
  return (
    <section className={column} aria-label={t("kas.going")} data-page="going">
      <PageHead title={t("kas.going")} onBack={onBack} />
      <LoadState value={all.value} onRetry={all.reload} />
      {nothing && <p className="px-1 text-[15px] text-muted-foreground">{t("kas.going.none")}</p>}
      {given.length + agreed.length > 0 && (
        <ul className={cardsClass} aria-label={t("kas.going")}>
          {given.map((item) => (
            <AskCard
              key={item.id}
              data-money={item.state}
              title={whatFor(item) || t("kas.money")}
              amount={money(item.amountMinor, item.currency)}
              lines={[line(item.driver.name, item.trip.truckPlate), item.state === "approved" ? t("kas.state.staff") : line(item.issuedBy && t("kas.gave", { name: item.issuedBy }), item.state === "issued" ? t("kas.state.wait") : null)]}
              warning={item.state === "denied" ? t("kas.denied") : null}
              busy={busy}
              no={item.state === "approved" ? { label: t("kas.takeBack"), onClick: () => void run(item.id, () => decideMoneyRequest(item.id, "reject"), "request.rejectedDone"), "data-action": "reject" } : undefined}
              yes={
                item.state === "approved"
                  ? { label: t("kas.giveMyself"), onClick: () => give(item), "data-action": "issue" }
                  : item.state === "denied"
                    ? { label: t("kas.openDriver"), onClick: () => openTarget({ kind: "driver", id: item.driver.id }), "data-action": "driver" }
                    : undefined
              }
            />
          ))}
          {agreed.map((item) => (
            <AskCard
              key={item.id}
              data-request={item.id}
              title={paymentTitle(item)}
              amount={money(item.amountMinor, item.currency)}
              lines={[line(item.driver.name, item.trip.truckPlate), t("kas.state.driver")]}
              busy={busy}
              no={{ label: t("kas.takeBack"), onClick: () => void run(item.id, () => decidePaymentRequest(item.id, "reject"), "request.rejectedDone"), "data-action": "reject" }}
            />
          ))}
        </ul>
      )}
      {value !== null && <Settlements decides onChanged={reread} />}
      <Window open={short !== null} onClose={() => setShort(null)}>
        {short !== null && (
          <Confirm
            title={t("kas.check.short")}
            text={`${short.driver.name}: ${money(short.amountMinor, short.currency)}`}
            yes={t("kas.driver.give")}
            onNo={() => setShort(null)}
            onYes={async () => {
              setShort(null);
              await issue(short);
            }}
          />
        )}
      </Window>
    </section>
  );
}
