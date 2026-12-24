import { useCallback, useEffect, useState, type ReactNode } from "react";
import { changeDesk, decideDeskTransfer, errorTextKey, fetchCurrencies, fetchDesks, fetchDeskTransfers, fetchCash, type Currency, type DeskMoney, type DesksOverview, type DeskTransfer } from "@/api";
import { refreshAttention, useAttention } from "@/attention";
import { Count } from "@/components/count";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { addedUp, transferSign } from "@/desks";
import { exponentIn, shortMoney, wholeDollars } from "@/driver";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText } from "@/rates";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { shortName } from "@/trips";
import { isLoaded, useFresh } from "../Cash";
import { DriverList, DriverPage } from "../Drivers";
import { Window } from "../driver/parts";
import { LoadState, useLoaded } from "../reference/parts";
import { OtherExpenses } from "../Spending";
import { DeskForm, ExpenseForm, MoneyForm, SendForm } from "./cash-forms";
import { ConfirmTab, GoingPage } from "./Confirm";
import { signedShort, Tape } from "./Operations";
import { AskCard, cardsClass, column, Dock, FewRows, Hero, PageHead, Row, Rows, SectionTitle, SwipeTabs } from "./parts";

/**
 * The section of the money of the owner and the admin (docs/spec.md, section 29): what waits for a word, the desks with
 * what each holds, and the drivers with what each holds under report. The admin has one tab more: the expenses that wait
 * in the category "other" for their right place.
 */

const TABS = ["confirm", "desks", "drivers"] as const;
const ADMIN_TABS = [...TABS, "other"] as const;
type Tab = (typeof ADMIN_TABS)[number];
const TAB_TEXT = { confirm: "kas.tab.confirm", desks: "kas.tab.desks", drivers: "cash.tab.drivers", other: "cash.tab.other" } as const satisfies Record<Tab, TextKey>;
/** A page over the tabs; `desk` null is the owner's own. */
type Page = null | { kind: "going" | "moves" | "onway" } | { kind: "desk"; desk: number | null } | { kind: "driver"; id: number };

export function CashSection() {
  const t = useT();
  const { me, target, clearTarget } = useSession();
  const admin = me.role === "admin";
  const waiting = useAttention(true, "cash").cash ?? 0;
  const [tab, setTab] = useState<Tab>(() => (target?.kind === "driver" || target?.kind === "drivers" ? "drivers" : target?.kind === "desks" ? "desks" : "confirm"));
  const [page, setPage] = useState<Page>(() => (target?.kind === "driver" ? { kind: "driver", id: target.id } : null));
  const show = useCallback((next: Page) => {
    setPage(next);
    window.scrollTo(0, 0);
  }, []);
  // A link of the bot, or a card of this very section, opens the page of a driver.
  useEffect(() => {
    if (target?.kind !== "driver") return;
    setTab("drivers");
    show({ kind: "driver", id: target.id });
    clearTarget();
  }, [target, clearTarget, show]);
  const back = useCallback(() => show(null), [show]);

  if (page?.kind === "going") return <GoingPage onBack={back} />;
  if (page?.kind === "driver") return <DriverPage key={page.id} id={page.id} onBack={back} />;
  if (page?.kind === "moves") return <MovesPage onBack={back} />;
  if (page?.kind === "onway") return <OnWayPage onBack={back} />;
  if (page?.kind === "desk") return <DeskPage desk={page.desk} onBack={back} />;

  const tabs: readonly Tab[] = admin ? ADMIN_TABS : TABS;
  return (
    <section className={column} aria-label={t("section.cash")}>
      <Tabs value={tab} onValueChange={(next) => setTab(next as Tab)}>
        <TabsList aria-label={t("cash.tabs")}>
          {tabs.map((name) => (
            <TabsTrigger key={name} value={name} className={cn("flex-auto gap-1.5", admin ? "px-1 text-[13px]" : "px-2 text-[14.5px]")}>
              {t(TAB_TEXT[name])}
              {name === "confirm" && waiting > 0 && <Count count={waiting} />}
            </TabsTrigger>
          ))}
        </TabsList>
        <SwipeTabs tabs={tabs} active={tab} onChange={setTab}>
          <TabsContent value={tab} className="grid grid-cols-[minmax(0,1fr)] gap-3">
            {tab === "confirm" && <ConfirmTab onGoing={() => show({ kind: "going" })} />}
            {tab === "desks" && <DesksTab onPage={show} />}
            {tab === "drivers" && <DriverList onOpen={(id) => show({ kind: "driver", id })} />}
            {tab === "other" && <OtherExpenses />}
          </TabsContent>
        </SwipeTabs>
      </Tabs>
    </section>
  );
}

/** The desks, the currencies and the days a form may take, read together. */
const readDesks = () => Promise.all([fetchDesks(), fetchCash()]).then(([board, cash]) => ({ board, settings: { today: cash.today, closedThrough: cash.closedThrough } }));
function useDesks() {
  const lang = useLang();
  const { value, reload, refresh } = useFresh(readDesks);
  const [currencies] = useLoaded(fetchCurrencies);
  const known = Array.isArray(currencies) ? currencies : null;
  return { value, reload, refresh, read: isLoaded(value) && known !== null ? { ...value, currencies: known } : null, money: (item: DeskMoney) => shortMoney(item.amountMinor, exponentIn(known ?? [], item.currency), item.currency, lang) };
}

/** Sums in several currencies in one line that breaks between them. */
const Sums = ({ list, money }: { list: readonly DeskMoney[]; money: (item: DeskMoney) => string }) =>
  list.length === 0 ? null : (
    <p className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[14.5px] font-medium tabular-nums" data-sums>
      {list.map((item) => (
        <span key={item.currency} className={cn(item.amountMinor.startsWith("-") && "text-destructive")}>
          {money(item)}
        </span>
      ))}
    </p>
  );

const waitingOf = (board: DesksOverview) => board.transfers.filter((item) => item.status === "pending");

function DesksTab({ onPage }: { onPage: (page: Page) => void }) {
  const t = useT();
  const { me } = useSession();
  const { value, reload, refresh, read, money } = useDesks();
  const [adding, setAdding] = useState(false);
  if (read === null) return <LoadState value={isLoaded(value) ? null : value} onRetry={reload} />;
  const { board } = read;
  const onWay = waitingOf(board).length;
  return (
    <>
      <Hero label={t("kas.total")} value={wholeDollars(board.totalUsdMinor)} bad={board.totalUsdMinor.startsWith("-")}>
        <Sums list={addedUp([board.main, ...board.desks.map((desk) => desk.balances)])} money={money} />
      </Hero>
      <Rows label={t("kas.tab.desks")}>
        <Row data-desk="main" title={t("kas.main")} end={wholeDollars(board.mainUsdMinor)} onClick={() => onPage({ kind: "desk", desk: null })} />
        {board.desks.map((desk) => (
          <Row key={desk.id} data-desk={desk.id} title={desk.name} aside={desk.isActive ? shortName(desk.member) : t("kas.off")} end={wholeDollars(desk.usdMinor)} onClick={() => onPage({ kind: "desk", desk: desk.id })} />
        ))}
      </Rows>
      <Rows>
        <Row data-row="moves" title={t("kas.moves")} onClick={() => onPage({ kind: "moves" })} />
        {onWay > 0 && <Row data-row="onway" title={t("kas.onway")} end={String(onWay)} onClick={() => onPage({ kind: "onway" })} />}
      </Rows>
      {me.role === "admin" && (
        <Button type="button" variant="outline" onClick={() => setAdding(true)} data-action="add-desk">
          {t("desks.add")}
        </Button>
      )}
      <NewEntry read={read} onDone={refresh} />
      <Window page open={adding} onClose={() => setAdding(false)}>
        {adding && (
          <DeskForm
            onClose={() => setAdding(false)}
            onDone={() => {
              setAdding(false);
              toast(t("desk.saved"));
              refresh();
            }}
          />
        )}
      </Window>
    </>
  );
}

type Read = { board: DesksOverview; settings: { today: string; closedThrough: string | null }; currencies: readonly Currency[] };
type Entry = "expense" | "send" | "dividend" | "contribution" | "opening";
const ENTRY_TEXT = { expense: "kas.expense", send: "kas.send", dividend: "kas.dividend", contribution: "kas.contribution", opening: "cash.kind.opening_balance" } as const satisfies Record<Entry, TextKey>;

/** The one button of the owner's desk: what happened is picked first, the form of it opens then. */
function NewEntry({ read, onDone }: { read: Read; onDone: () => void }) {
  const t = useT();
  const { me } = useSession();
  const [open, setOpen] = useState<"pick" | Entry | null>(null);
  const entries: Entry[] = ["expense", ...(read.board.desks.some((desk) => desk.isActive) ? (["send"] as const) : []), "dividend", "contribution", ...(me.role === "admin" ? (["opening"] as const) : [])];
  const form = {
    settings: read.settings,
    currencies: read.currencies,
    onClose: () => setOpen(null),
    onDone: () => {
      toast(t(open === "send" ? "kas.sent" : "cash.saved"));
      setOpen(null);
      onDone();
    },
  };
  return (
    <>
      <Dock label={t("kas.new")} onClick={() => setOpen("pick")} data-action="new" />
      <Window page={open !== null && open !== "pick"} open={open !== null} onClose={() => setOpen(null)}>
        {open === "pick" && (
          <div className="grid gap-4">
            <DialogTitle className="text-[21px]">{t("kas.new")}</DialogTitle>
            <DialogDescription className="sr-only">{t("kas.new")}</DialogDescription>
            <div className="grid grid-cols-2 gap-2.5">
              {entries.map((entry) => (
                <Button key={entry} type="button" variant="outline" size="lg" className={cn("px-2", entry === "opening" && "col-span-2")} onClick={() => setOpen(entry)} data-action={entry}>
                  {t(ENTRY_TEXT[entry])}
                </Button>
              ))}
            </div>
          </div>
        )}
        {open === "expense" && <ExpenseForm {...form} />}
        {open === "send" && <SendForm {...form} deskId={null} />}
        {open === "dividend" && <MoneyForm {...form} kind="owner_withdrawal" />}
        {open === "contribution" && <MoneyForm {...form} kind="owner_contribution" />}
        {open === "opening" && <MoneyForm {...form} kind="opening_balance" />}
      </Window>
    </>
  );
}

/** One desk: what it holds, what was written in it, and the money that came to it from another desk or went there. */
function DeskPage({ desk: id, onBack }: { desk: number | null; onBack: () => void }) {
  const t = useT();
  const lang = useLang();
  const { me, lost, refused } = useSession();
  useTelegramBackButton(onBack);
  const { value, reload, refresh, read, money } = useDesks();
  const readTransfers = useCallback(() => fetchDeskTransfers(id ?? "main"), [id]);
  const passed = useFresh(readTransfers);
  const [sending, setSending] = useState(false);
  // What the forms wrote is read by the tape anew: it is drawn again.
  const [version, setVersion] = useState(0);
  const desk = id === null ? null : (read?.board.desks.find((item) => item.id === id) ?? null);
  const title = id === null ? t("kas.main") : (desk?.name ?? "");

  async function turn(isActive: boolean) {
    try {
      await changeDesk(id!, { isActive });
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      refresh();
    }
  }
  const usdMinor = id === null ? read?.board.mainUsdMinor : desk?.usdMinor;
  const balances = id === null ? read?.board.main : desk?.balances;
  return (
    <section className={column} aria-label={title} data-page="desk">
      <PageHead title={title} onBack={onBack} />
      {read === null && <LoadState value={isLoaded(value) ? null : value} onRetry={reload} />}
      {read !== null && usdMinor !== undefined && balances !== undefined && (
        <>
          <Hero label={[t("kas.balance"), desk && (desk.isActive ? desk.member : t("kas.off"))].filter(Boolean).join(" · ")} value={wholeDollars(usdMinor)} bad={usdMinor.startsWith("-")}>
            <Sums list={balances} money={money} />
          </Hero>
          <SectionTitle>{t("kas.section.moves")}</SectionTitle>
          <Tape key={version} desk={id ?? "main"} settings={read.settings} currencies={read.currencies} onChanged={refresh} />
          {isLoaded(passed.value) && passed.value.length > 0 && (
            <>
              <SectionTitle>{t("kas.section.transfers")}</SectionTitle>
              <FewRows
                label={t("kas.section.transfers")}
                rows={passed.value.map((item) => {
                  const sign = transferSign(item, id);
                  const other = sign === "in" ? item.from : item.to;
                  return (
                    <Row
                      key={item.id}
                      data-transfer={item.id}
                      title={t(sign === "in" ? "kas.from" : "kas.to", { name: other?.name ?? t("kas.owner") })}
                      aside={dayText((item.decidedAt ?? item.createdAt).slice(0, 10)).slice(0, 5)}
                      end={<span className={cn(sign === "in" && "text-success")}>{signedShort(`${sign === "in" ? "" : "-"}${item.amountMinor}`, exponentIn(read.currencies, item.currency), item.currency, lang)}</span>}
                    />
                  );
                })}
              />
            </>
          )}
          {me.role === "admin" && desk !== null && (
            <Button type="button" variant="outline" className="mt-2" onClick={() => void turn(!desk.isActive)} data-action="turn">
              {t(desk.isActive ? "kas.turnOff" : "kas.turnOn")}
            </Button>
          )}
          {id === null && (
            <NewEntry
              read={read}
             
              onDone={() => {
                refresh();
                setVersion((now) => now + 1);
              }}
            />
          )}
          {desk?.isActive && <Dock label={t("kas.send")} icon="send" onClick={() => setSending(true)} data-action="send" />}
          <Window page open={sending} onClose={() => setSending(false)}>
            {sending && (
              <SendForm
                deskId={id}
                currencies={read.currencies}
                onClose={() => setSending(false)}
                onDone={() => {
                  setSending(false);
                  toast(t("kas.sent"));
                  refresh();
                }}
              />
            )}
          </Window>
        </>
      )}
    </section>
  );
}

function PageOf({ title, name, onBack, children }: { title: string; name: string; onBack: () => void; children: ReactNode }) {
  useTelegramBackButton(onBack);
  return (
    <section className={column} aria-label={title} data-page={name}>
      <PageHead title={title} onBack={onBack} />
      {children}
    </section>
  );
}

/** Everything that moved in every desk. */
function MovesPage({ onBack }: { onBack: () => void }) {
  const t = useT();
  const { value, reload, refresh, read } = useDesks();
  return (
    <PageOf title={t("kas.moves")} name="moves" onBack={onBack}>
      {read === null ? <LoadState value={isLoaded(value) ? null : value} onRetry={reload} /> : <Tape settings={read.settings} currencies={read.currencies} onChanged={refresh} />}
    </PageOf>
  );
}

/** Money that left one desk and is not received in the other: who has to say so, and the way to call it back. */
function OnWayPage({ onBack }: { onBack: () => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const { value, reload, refresh, read, money } = useDesks();
  const [busy, setBusy] = useState(false);
  async function decide(transfer: DeskTransfer, decision: "confirm" | "cancel") {
    setBusy(true);
    try {
      await decideDeskTransfer(transfer.id, decision);
      toast(t(decision === "confirm" ? "kas.in.yesDone" : "kas.in.noDone"));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(false);
      refresh();
      refreshAttention();
    }
  }
  const waiting = read === null ? [] : waitingOf(read.board);
  return (
    <PageOf title={t("kas.onway")} name="onway" onBack={onBack}>
      {read === null && <LoadState value={isLoaded(value) ? null : value} onRetry={reload} />}
      {read !== null && waiting.length === 0 && <p className="px-1 text-[15px] text-muted-foreground">{t("kas.onway.none")}</p>}
      <ul className={cardsClass} aria-label={t("kas.onway")}>
        {waiting.map((item) => {
          const mine = item.to === null;
          return (
            <AskCard
              key={item.id}
              data-transfer={item.id}
              title={`${item.from?.name ?? t("kas.main")} → ${item.to?.name ?? t("kas.main")}`}
              amount={money(item)}
              lines={[[dayText(item.createdAt.slice(0, 10)).slice(0, 5), item.createdBy].filter(Boolean).join(" · "), mine ? null : t("kas.state.wait")]}
              busy={busy}
              no={{ label: t(mine ? "kas.in.no" : "kas.onway.cancel"), onClick: () => void decide(item, "cancel"), "data-action": "cancel" }}
              yes={mine ? { label: t("kas.in.yes"), onClick: () => void decide(item, "confirm"), "data-action": "confirm" } : undefined}
            />
          );
        })}
      </ul>
    </PageOf>
  );
}
