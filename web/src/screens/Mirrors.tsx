import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  errorTextKey,
  fetchCompanySettings,
  fetchMirrorsStatus,
  fetchNotificationSettings,
  fetchTelegramStatus,
  retryMirror,
  saveCompanySettings,
  saveNotificationSettings,
  sendSkipped,
  type CompanySettings,
  type MirrorChannel,
  type MirrorsStatus,
  type MyNotifications,
  type NotificationSettings,
  type QueueStatus,
} from "@/api";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { LANGS, type Lang, type TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { STATE_TEXT, channelStateOf, formatMoment, isSinceDay, localToday, parseDueDays, problemTextOf, setupTextOf, sinceChoice, type ChannelState } from "@/mirrors";
import { botTakesFiles } from "@/proofs";
import { useSession } from "@/session";
import { openTelegramLink } from "@/telegram";
import { LoadState, useLoaded } from "./reference/parts";

const sectionTitle = "mx-1 mt-2 -mb-1 text-[12px] font-semibold tracking-[.06em] text-muted-foreground uppercase";
const card = "glass-card grid grid-cols-[minmax(0,1fr)] gap-3 rounded-[26px] px-4 py-4";
const small = "text-[14px] text-muted-foreground [overflow-wrap:anywhere]";

const BADGE: Record<ChannelState, "default" | "secondary" | "destructive" | "outline"> = { off: "outline", problem: "destructive", failed: "destructive", waiting: "secondary", ok: "default" };

/**
 * A change the admin makes from this block: one at a time, its failure said in a toast, the status read again after
 * it. A person who is signed out, or not an admin any more, goes where the session says.
 */
function useAction(reload: () => void) {
  const t = useT();
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async (work: () => Promise<string | null>) => {
      if (busy) return;
      setBusy(true);
      try {
        const said = await work();
        if (said !== null) toast(said);
        reload();
      } catch (caught) {
        if (lost(caught)) return;
        await refused(caught);
        toast(t(errorTextKey(caught)), "error");
      } finally {
        setBusy(false);
      }
    },
    [busy, lost, refused, reload, t],
  );
  return { busy, run };
}

/** The head of a channel: its name, and how it stands in a word. */
function ChannelHead({ name, state }: { name: string; state: ChannelState }) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="min-w-0 text-[17px] font-semibold [overflow-wrap:anywhere]">{name}</h4>
      <Badge variant={BADGE[state]} data-state={state}>
        {t(STATE_TEXT[state])}
      </Badge>
    </div>
  );
}

/** What the queue of a channel says: the last success, the counts, what holds it up, the oldest failure. */
function QueueLines({ channel, queue, configured }: { channel: MirrorChannel; queue: QueueStatus; configured: boolean }) {
  const t = useT();
  return (
    <>
      {configured && <p className={small}>{queue.lastSuccessAt === null ? t("mirrors.neverSent") : t("mirrors.lastSuccess", { when: formatMoment(queue.lastSuccessAt) })}</p>}
      {configured && (queue.skipped > 0 || queue.pending > 0 || queue.failed > 0) && (
        <p className={small} data-counts={channel}>
          {t("mirrors.counts", { pending: queue.pending, failed: queue.failed, skipped: queue.skipped })}
        </p>
      )}
      {configured && queue.problem !== null && (
        <p className={alertVariants({ variant: "warning" })} role="status" data-problem={queue.problem}>
          {t(problemTextOf(channel, queue.problem), { code: queue.problem })}
        </p>
      )}
      {configured && queue.oldestFailure !== null && <p className={small}>{t("mirrors.oldestFailure", { when: formatMoment(queue.oldestFailure.at) })}</p>}
    </>
  );
}

/** "Send again" for what was given up, and "send what was skipped since a day" for what the channel never got. */
function QueueActions({ channel, queue, configured, reload }: { channel: MirrorChannel; queue: QueueStatus; configured: boolean; reload: () => void }) {
  const t = useT();
  const { busy, run } = useAction(reload);
  const today = localToday();
  const [since, setSince] = useState<string | null>(null);
  const choice = sinceChoice(queue.skippedSince, today);
  const day = since ?? choice.value;
  if (!configured) return null;

  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!isSinceDay(day, today)) {
      toast(t("mirrors.skipped.badDay"), "error");
      return;
    }
    void run(async () => t("mirrors.skipped.done", { count: await sendSkipped(channel, day) }));
  };

  return (
    <>
      {queue.failed > 0 && (
        <Button type="button" variant="outline" className="justify-self-start" disabled={busy} data-retry={channel} onClick={() => void run(async () => t("mirrors.retry.done", { count: await retryMirror(channel) }))}>
          {t("mirrors.retry")}
        </Button>
      )}
      {queue.skipped > 0 && (
        <form className="grid gap-2 border-t border-border pt-3" onSubmit={send} noValidate data-skipped={channel}>
          <p className={small}>{t("mirrors.skipped.lead")}</p>
          <Label>
            {t("mirrors.skipped.since")}
            <Input type="date" name="since" required value={day} min={choice.min} max={today} onChange={(event) => setSince(event.target.value)} />
          </Label>
          <Button type="submit" variant="outline" disabled={busy}>
            {t("mirrors.skipped.send")}
          </Button>
        </form>
      )}
    </>
  );
}

/** The Google sheet of the company: its address typed or pasted by the admin, and whom to share it with. */
function SheetForm({ status, settings, onSaved }: { status: MirrorsStatus["sheets"]; settings: CompanySettings; onSaved: (settings: CompanySettings) => void }) {
  const t = useT();
  const [typed, setTyped] = useState("");
  const { busy, run } = useAction(() => {});

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (typed.trim() === "") {
      toast(t("mirrors.sheet.empty"), "error");
      return;
    }
    void run(async () => {
      const answer = await saveCompanySettings({ googleSheetId: typed.trim() });
      setTyped("");
      onSaved(answer.settings);
      return answer.skipped > 0 ? t("mirrors.sheet.skipped", { count: answer.skipped }) : t("mirrors.sheet.saved");
    });
  };
  const remove = () =>
    void run(async () => {
      onSaved((await saveCompanySettings({ googleSheetId: null })).settings);
      return t("mirrors.sheet.removed");
    });

  return (
    <>
      {settings.googleSheetId !== null && (
        <p className={small} data-sheet-id>
          {t("mirrors.sheet.current", { id: settings.googleSheetId })}
        </p>
      )}
      {status.serviceAccountEmail !== null && (
        <p className={small}>
          {t("mirrors.sheet.share")}{" "}
          <span className="font-semibold text-foreground select-all" data-service-account>
            {status.serviceAccountEmail}
          </span>
        </p>
      )}
      <form className="grid gap-2" onSubmit={save} noValidate>
        <Label>
          {t("mirrors.sheet.field")}
          <Input name="googleSheetId" type="url" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={400} placeholder={t("mirrors.sheet.placeholder")} value={typed} onChange={(event) => setTyped(event.target.value)} />
        </Label>
        <div className="grid gap-2 min-[400px]:grid-cols-2">
          <Button type="submit" variant="outline" disabled={busy}>
            {t("mirrors.sheet.save")}
          </Button>
          {settings.googleSheetId !== null && (
            <Button type="button" variant="ghost" disabled={busy} onClick={remove}>
              {t("mirrors.sheet.remove")}
            </Button>
          )}
        </div>
      </form>
    </>
  );
}

/** The language of the mirrors and the days a client has to pay a load: the two settings of the company the mirrors and the notifications go by. */
function CompanyForm({ settings, onSaved }: { settings: CompanySettings; onSaved: (settings: CompanySettings) => void }) {
  const t = useT();
  const { busy, run } = useAction(() => {});
  const [days, setDays] = useState(String(settings.paymentDueDays));
  const [appName, setAppName] = useState(settings.appName);

  const setLang = (lang: Lang) => {
    if (lang === settings.lang) return;
    void run(async () => {
      onSaved((await saveCompanySettings({ lang })).settings);
      return t("mirrors.saved");
    });
  };
  const saveDays = (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseDueDays(days);
    if (parsed === null) {
      toast(t("mirrors.dueDays.bad"), "error");
      return;
    }
    void run(async () => {
      const saved = (await saveCompanySettings({ paymentDueDays: parsed })).settings;
      setDays(String(saved.paymentDueDays));
      onSaved(saved);
      return t("mirrors.saved");
    });
  };

  const saveAppName = (event: FormEvent) => {
    event.preventDefault();
    const name = appName.trim();
    if (name === "") return;
    void run(async () => {
      await saveCompanySettings({ appName: name });
      // The header and the title of the page read the name with the session: load the app again.
      window.location.reload();
      return t("mirrors.saved");
    });
  };

  return (
    <div className={card} data-company-settings>
      <form className="grid gap-2 border-b border-border pb-3" onSubmit={saveAppName} noValidate>
        <Label>
          {t("settings.appName")}
          <Input name="appName" type="text" autoComplete="off" maxLength={40} required value={appName} onChange={(event) => setAppName(event.target.value)} />
        </Label>
        <p className={small}>{t("settings.appName.hint")}</p>
        <Button type="submit" variant="outline" className="justify-self-start" disabled={busy || appName.trim() === "" || appName.trim() === settings.appName}>
          {t("settings.appName.save")}
        </Button>
      </form>
      <div className="grid gap-2">
        <span className="font-semibold">{t("mirrors.lang")}</span>
        <Segmented label={t("mirrors.lang")} size="sm" className="w-full min-[480px]:w-[280px]" value={settings.lang} onChange={setLang} options={LANGS.map((code) => ({ value: code, label: t(`lang.${code}`) }))} />
        <p className={small}>{t("mirrors.lang.hint")}</p>
      </div>
      <form className="grid gap-2 border-t border-border pt-3" onSubmit={saveDays} noValidate>
        <Label>
          {t("mirrors.dueDays")}
          <Input name="paymentDueDays" type="text" inputMode="numeric" autoComplete="off" maxLength={4} required value={days} onChange={(event) => setDays(event.target.value)} />
        </Label>
        <p className={small}>{t("mirrors.dueDays.hint")}</p>
        <Button type="submit" variant="outline" className="justify-self-start" disabled={busy || parseDueDays(days) === settings.paymentDueDays}>
          {t("mirrors.dueDays.save")}
        </Button>
      </form>
      <label className="flex items-start gap-3 border-t border-border pt-3">
        <input
          type="checkbox"
          name="roundTrips"
          className="mt-1 size-5 flex-none"
          checked={settings.roundTrips}
          disabled={busy}
          onChange={(event) => {
            const roundTrips = event.target.checked;
            void run(async () => {
              onSaved((await saveCompanySettings({ roundTrips })).settings);
              return t("mirrors.saved");
            });
          }}
        />
        <span>{t("settings.roundTrips")}</span>
      </label>
    </div>
  );
}

type Both = { status: MirrorsStatus; settings: CompanySettings; takesFiles: boolean | null };

/**
 * The admin's block of the mirrors in the settings: whether the Telegram group and the Google sheet of the company
 * are configured and work, what waits, failed or was skipped, with the two things the admin does about it (send again
 * what was given up; send what was skipped since a day), and the settings of the company the mirrors read.
 */
export function MirrorsBlock() {
  const t = useT();
  const fetcher = useCallback(async (): Promise<Both> => {
    const [status, settings, bot] = await Promise.all([fetchMirrorsStatus(), fetchCompanySettings(), fetchTelegramStatus().catch(() => null)]);
    return { status, settings, takesFiles: botTakesFiles(bot) };
  }, []);
  const [value, setValue, reload] = useLoaded(fetcher);
  const loaded = value !== null && typeof value === "object" ? value : null;
  // What was sent again shows in the counts a moment later: read again, quietly, without the block blinking.
  const refresh = useCallback(() => {
    fetcher().then(
      (answer) => setValue(answer),
      () => {},
    );
  }, [fetcher, setValue]);
  const saved = useCallback(
    (settings: CompanySettings) => {
      setValue((current) => (current !== null && typeof current === "object" ? { ...current, settings } : current));
      refresh();
    },
    [refresh, setValue],
  );
  const { busy, run } = useAction(refresh);

  const setup = (channel: MirrorChannel): ReactNode => {
    const key: TextKey | null = loaded === null ? null : setupTextOf(loaded.status, channel);
    return key === null ? null : (
      <p className={alertVariants({ variant: "info" })} role="note" data-setup={channel}>
        {t(key)}
      </p>
    );
  };

  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("mirrors.title")} data-mirrors>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h3 className={sectionTitle}>{t("mirrors.title")}</h3>
        {loaded !== null && (
          <button type="button" className="mx-1 cursor-pointer rounded-md text-[14px] font-semibold text-muted-foreground" onClick={refresh}>
            {t("mirrors.refresh")}
          </button>
        )}
      </div>
      <LoadState value={value} onRetry={reload} />
      {loaded !== null && (
        <>
          <div className={card} data-channel="telegram">
            <ChannelHead name={t("mirrors.telegram")} state={channelStateOf(loaded.status.telegram)} />
            {setup("telegram")}
            {loaded.status.telegram.configured && <p className={small}>{t(loaded.status.telegram.topics ? "mirrors.topics.yes" : "mirrors.topics.no")}</p>}
            <QueueLines channel="telegram" queue={loaded.status.telegram} configured={loaded.status.telegram.configured} />
            <QueueActions channel="telegram" queue={loaded.status.telegram} configured={loaded.status.telegram.configured} reload={refresh} />
          </div>

          <div className={card} data-channel="sheets">
            <ChannelHead name={t("mirrors.sheets")} state={channelStateOf(loaded.status.sheets)} />
            {setup("sheets")}
            <QueueLines channel="sheets" queue={loaded.status.sheets} configured={loaded.status.sheets.configured} />
            {(loaded.status.sheets.keyConfigured || loaded.settings.googleSheetId !== null) && <SheetForm status={loaded.status.sheets} settings={loaded.settings} onSaved={saved} />}
            <QueueActions channel="sheets" queue={loaded.status.sheets} configured={loaded.status.sheets.configured} reload={refresh} />
          </div>

          <div className={card} data-channel="notifications">
            <h4 className="text-[17px] font-semibold [overflow-wrap:anywhere]">{t("mirrors.notifications")}</h4>
            <p className={small}>{loaded.status.notifications.lastSuccessAt === null ? t("mirrors.neverSent") : t("mirrors.lastSuccess", { when: formatMoment(loaded.status.notifications.lastSuccessAt) })}</p>
            {(loaded.status.notifications.pending > 0 || loaded.status.notifications.failed > 0) && <p className={small}>{t("mirrors.notifications.counts", { pending: loaded.status.notifications.pending, failed: loaded.status.notifications.failed })}</p>}
            {loaded.status.notifications.notStarted.length > 0 && (
              <p className={alertVariants({ variant: "warning" })} role="status" data-not-started>
                {t("mirrors.notStarted", { names: loaded.status.notifications.notStarted.join(", ") })}
              </p>
            )}
            {loaded.status.notifications.failed > 0 && (
              <Button type="button" variant="outline" className="justify-self-start" disabled={busy} data-retry="notifications" onClick={() => void run(async () => t("mirrors.retry.done", { count: await retryMirror("notifications") }))}>
                {t("mirrors.retry")}
              </Button>
            )}
          </div>

          {loaded.takesFiles !== null && (
            <div className={card} data-channel="bot">
              <ChannelHead name={t("mirrors.botFiles")} state={loaded.takesFiles ? "ok" : "off"} />
            </div>
          )}

          <CompanyForm settings={loaded.settings} onSaved={saved} />
        </>
      )}
    </section>
  );
}

const SWITCHES: ReadonlyArray<{ key: keyof NotificationSettings; label: TextKey; hint: TextKey }> = [
  { key: "tripClosed", label: "notify.tripClosed", hint: "notify.tripClosed.hint" },
  { key: "walletOverdrawn", label: "notify.walletOverdrawn", hint: "notify.walletOverdrawn.hint" },
  { key: "paymentOverdue", label: "notify.paymentOverdue", hint: "notify.paymentOverdue.hint" },
];

/**
 * The owner's own switches: which of the three notifications the bot sends him. A switch is saved the moment it is
 * turned, and goes back when the server did not take it.
 */
export function NotificationSwitches() {
  const t = useT();
  const { lost } = useSession();
  const [value, setValue, reload] = useLoaded<MyNotifications>(fetchNotificationSettings);
  const loaded = value !== null && typeof value === "object" ? value : null;
  const [saving, setSaving] = useState(false);
  // The newest wish wins: a switch turned while another is being saved is saved after it.
  const [wanted, setWanted] = useState<NotificationSettings | null>(null);

  useEffect(() => {
    if (wanted === null || saving || loaded === null) return;
    const sending = wanted;
    setSaving(true);
    saveNotificationSettings(sending).then(
      (answer) => {
        setValue(answer);
        setWanted((current) => (current === sending ? null : current));
        setSaving(false);
      },
      (error: unknown) => {
        setSaving(false);
        setWanted(null);
        if (lost(error)) return;
        toast(t("notify.saveFailed"), "error");
      },
    );
  }, [wanted, saving, loaded, setValue, lost, t]);

  const shown = wanted ?? loaded?.settings ?? null;
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("notify.title")} data-notifications>
      <h3 className={sectionTitle}>{t("notify.title")}</h3>
      <LoadState value={value} onRetry={reload} />
      {loaded !== null && shown !== null && (
        <>
          <p className={`mx-1 ${small}`}>{t("notify.lead")}</p>
          <div className="glass-card divide-y divide-border overflow-hidden rounded-[26px]">
            {SWITCHES.map((item) => (
              <div key={item.key} className="flex min-h-14 w-full items-center gap-3 px-4 py-3">
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="font-semibold [overflow-wrap:anywhere]">{t(item.label)}</span>
                  <span className={small}>{t(item.hint)}</span>
                </span>
                <Switch aria-label={t(item.label)} data-switch={item.key} checked={shown[item.key]} onCheckedChange={(checked) => setWanted({ ...shown, [item.key]: checked })} />
              </div>
            ))}
          </div>
          {loaded.botLink !== null && (
            <div className={card}>
              <p className={small}>{t("notify.bot")}</p>
              <Button type="button" variant="outline" className="justify-self-start" onClick={() => openTelegramLink(loaded.botLink!)}>
                {t("notify.bot.open")}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
