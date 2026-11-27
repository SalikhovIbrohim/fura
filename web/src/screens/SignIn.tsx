import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { errorTextKey, fetchConfig, fetchMe, inviteErrorKey, isApiError, signInDev, signInWithTelegram, signInWithWidget, type Config, type Me, type TelegramWidgetUser } from "@/api";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Lang, TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { signInWithInvite } from "@/invite-code";
import { telegramLaunchData } from "@/telegram";
import { launchUser, parseTelegramId } from "@/telegram-id";

type Props = {
  /** Inside Telegram: sign in at once, without a press. Not after the person has signed out themselves. */
  auto: boolean;
  onSignedIn: (me: Me) => void;
  /**
   * The Telegram account is not a member: its id, when it is known, and, when the person came by an invite link that
   * did not let them in, the text of what is wrong with the link.
   */
  onNoAccess: (telegramId: string | null, inviteProblem: TextKey | null) => void;
};

/**
 * The sign-in, by Telegram only. Inside Telegram the launch data signs the person in by itself. In a browser the
 * Telegram Login Widget does, and on a developer's machine (the server says so) a form with a Telegram id. Whichever
 * way, the code of the invite link the person came by goes along (see `pendingInvite`).
 */
export function SignIn({ auto, onSignedIn, onNoAccess }: Props) {
  const t = useT();
  const launch = telegramLaunchData();
  const [busy, setBusy] = useState(auto && launch !== null);
  const [error, setError] = useState<TextKey | null>(null);
  // A browser only. null: loading; undefined: did not load.
  const [config, setConfig] = useState<Config | null | undefined>(null);

  const attempt = useCallback(
    async (work: () => Promise<Me>, telegramId: string | null) => {
      setBusy(true);
      setError(null);
      try {
        onSignedIn(await work());
      } catch (caught) {
        const inviteProblem = inviteErrorKey(caught);
        if (isApiError(caught, "no_access") || inviteProblem !== null) onNoAccess(telegramId, inviteProblem);
        else setError(errorTextKey(caught));
        setBusy(false);
      }
    },
    [onSignedIn, onNoAccess],
  );

  const withLaunchData = useCallback(() => {
    if (launch === null) return;
    void attempt(async () => {
      try {
        return await signInWithInvite((invite) => signInWithTelegram(launch, invite));
      } catch (caught) {
        // Launch data older than a day (the app was left open): an earlier sign-in on this phone may still stand.
        if (!isApiError(caught, "expired")) throw caught;
        return await fetchMe().catch(() => {
          throw caught;
        });
      }
    }, launchUser(launch).id);
  }, [attempt, launch]);

  // Once, also where React runs an effect twice to test it.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (launch !== null) {
      if (auto) withLaunchData();
    } else {
      fetchConfig().then(setConfig, () => setConfig(undefined));
    }
  }, [auto, launch, withLaunchData]);

  const loadConfig = () => {
    setConfig(null);
    fetchConfig().then(setConfig, () => setConfig(undefined));
  };

  const failure = error && (
    <p className={alertVariants({ variant: "destructive" })} role="alert">
      {t(error)}
    </p>
  );

  if (launch !== null) {
    return (
      <>
        {busy ? (
          <p className="text-muted-foreground" role="status">
            {t("signIn.inProgress")}
          </p>
        ) : (
          <>
            {failure}
            <Button type="button" size="lg" onClick={withLaunchData}>
              {t("signIn.viaTelegram")}
            </Button>
          </>
        )}
      </>
    );
  }

  return (
    <>
      <div className="grid gap-1">
        <h1 className="text-xl">{t("signIn.title")}</h1>
        <p className="text-muted-foreground">{t("signIn.lead")}</p>
      </div>
      {config === null && (
        <p className="text-muted-foreground" role="status">
          {t("common.loading")}
        </p>
      )}
      {config === undefined && (
        <>
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t("error.network")}
          </p>
          <Button type="button" variant="outline" onClick={loadConfig}>
            {t("common.retry")}
          </Button>
        </>
      )}
      {config && (
        <>
          {config.botUsername ? (
            <div className="grid gap-2">
              <TelegramLoginWidget botUsername={config.botUsername} onAuth={(user) => void attempt(() => signInWithInvite((invite) => signInWithWidget(user, invite)), String(user.id))} />
              <p className="text-sm text-muted-foreground">{t("signIn.widgetHint")}</p>
            </div>
          ) : (
            <p className={alertVariants({ variant: "info" })}>{t("signIn.noBot")}</p>
          )}
          {busy && (
            <p className="text-muted-foreground" role="status">
              {t("signIn.inProgress")}
            </p>
          )}
          {failure}
          {config.devLogin && <DevSignIn busy={busy} onSubmit={(id) => void attempt(() => signInWithInvite((invite) => signInDev(Number(id), invite)), id)} />}
        </>
      )}
    </>
  );
}

/** The name of the function on `window` that Telegram's widget calls with the person who confirmed the sign-in. */
const WIDGET_CALLBACK = "safarTelegramAuth";
const WIDGET_SCRIPT = "https://telegram.org/js/telegram-widget.js?22";
const WIDGET_LANG: Record<Lang, string> = { ru: "ru", uz: "uz" };

/**
 * Telegram's own "Log in with Telegram" button. Its script puts a frame where the script stands; the person confirms in
 * Telegram, and the script calls the function named in `data-onauth` with the signed data, which goes to the server.
 */
function TelegramLoginWidget({ botUsername, onAuth }: { botUsername: string; onAuth: (user: TelegramWidgetUser) => void }) {
  const lang = useLang();
  const holder = useRef<HTMLDivElement>(null);
  const latest = useRef(onAuth);
  latest.current = onAuth;

  useEffect(() => {
    const place = holder.current;
    if (!place) return;
    const page = window as unknown as Record<string, unknown>;
    page[WIDGET_CALLBACK] = (user: TelegramWidgetUser) => latest.current(user);
    const script = document.createElement("script");
    script.src = WIDGET_SCRIPT;
    script.async = true;
    script.setAttribute("data-telegram-login", botUsername);
    script.setAttribute("data-size", "large");
    script.setAttribute("data-radius", "20");
    script.setAttribute("data-lang", WIDGET_LANG[lang]);
    script.setAttribute("data-onauth", `${WIDGET_CALLBACK}(user)`);
    place.appendChild(script);
    return () => {
      place.replaceChildren();
      delete page[WIDGET_CALLBACK];
    };
  }, [botUsername, lang]);

  return <div ref={holder} className="flex min-h-10 justify-center overflow-hidden" />;
}

/** For a developer's machine: signs in as the member with this Telegram id, nothing checked. Shown only when the server allows it. */
function DevSignIn({ busy, onSubmit }: { busy: boolean; onSubmit: (telegramId: string) => void }) {
  const t = useT();
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);

  function submit(event: FormEvent) {
    event.preventDefault();
    const id = parseTelegramId(text);
    // The server takes a number here: an id it could not hold exactly is not sent.
    if (id === null || !Number.isSafeInteger(Number(id))) {
      setBad(true);
      return;
    }
    setBad(false);
    onSubmit(id);
  }

  return (
    <form className="grid gap-3 border-t pt-4" onSubmit={submit} noValidate>
      <div className="grid gap-0.5">
        <h2 className="text-sm">{t("signIn.dev.title")}</h2>
        <p className="text-sm text-muted-foreground">{t("signIn.dev.hint")}</p>
      </div>
      <Label className="text-sm">
        {t("signIn.dev.id")}
        <Input name="telegramId" inputMode="numeric" autoComplete="off" enterKeyHint="go" aria-invalid={bad || undefined} value={text} onChange={(event) => setText(event.target.value)} />
      </Label>
      {bad && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t("signIn.dev.badId")}
        </p>
      )}
      <Button type="submit" variant="outline" disabled={busy}>
        {t("signIn.dev.submit")}
      </Button>
    </form>
  );
}
