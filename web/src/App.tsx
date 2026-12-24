import { useCallback, useEffect, useMemo, useState } from "react";
import { errorTextKey, fetchMe, isApiError, saveLang, signOut, switchRole, type Me, type Role } from "./api";
import { useAttention } from "./attention";
import { guessLang, type Lang, type TextKey } from "./i18n";
import { I18nProvider, useT } from "./i18n-context";
import { mayRestoreSession, pendingInvite } from "./invite-code";
import { chosenLang, forgetChosenLang, langAfterSignIn, rememberChosenLang } from "./lang-choice";
import { SECTION_SCREENS } from "./section-screens";
import { sectionsOf, tabsOf, type SectionKey } from "./sections";
import { SessionProvider, type Session } from "./session";
import { forgetTarget, pendingTarget, sectionOfTarget, type StartTarget } from "./start-param";
import { Shell } from "./Shell";
import { AuthFrame } from "./screens/AuthFrame";
import { NoAccess } from "./screens/NoAccess";
import { SignIn } from "./screens/SignIn";
import { inTelegram, startTelegram, telegramLaunchData, useTelegramBackButton } from "./telegram";
import { launchUser } from "./telegram-id";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toast, Toaster } from "@/components/ui/toast";

/** Where the person is on the way in. */
type Stage =
  | { kind: "starting"; error: TextKey | null }
  | { kind: "signIn"; auto: boolean }
  | { kind: "noAccess"; telegramId: string | null; inviteProblem: TextKey | null }
  | { kind: "in"; me: Me };

const LANG_KEY = "safar.lang";

/** The language of the screens before the server has said the person's own: the last one used here, Telegram's, the browser's. */
function firstLang(): Lang {
  let kept: string | null = null;
  try {
    kept = localStorage.getItem(LANG_KEY);
  } catch {
    // nothing kept on this device
  }
  const launch = telegramLaunchData();
  return guessLang([kept, launch === null ? null : launchUser(launch).languageCode, navigator.language]);
}

function keepLang(lang: Lang) {
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    // not kept: the next visit starts from Telegram's or the browser's
  }
}

export function App() {
  // Inside Telegram the launch data signs in; a browser first asks whether an earlier sign-in still stands.
  const [stage, setStage] = useState<Stage>(() => (inTelegram() ? { kind: "signIn", auto: true } : { kind: "starting", error: null }));
  const [lang, setLang] = useState<Lang>(firstLang);

  useEffect(startTelegram, []);
  // A link of the bot names a screen (start-param.ts): read when the page starts, opened once the person is in.
  useEffect(() => {
    pendingTarget();
  }, []);

  const showLang = useCallback((next: Lang) => {
    setLang(next);
    keepLang(next);
  }, []);

  /** The person picked a language before signing in: it is theirs, and goes to the server once they are in. */
  const chooseLang = useCallback(
    (next: Lang) => {
      showLang(next);
      rememberChosenLang(next);
    },
    [showLang],
  );

  /** The server gave the signed-in person anew (the language saved, the role changed): the screens follow it. */
  const updated = useCallback(
    (me: Me) => {
      // Whatever was picked before the sign-in is behind us: the language is now changed in the settings.
      forgetChosenLang();
      showLang(me.user.lang);
      setStage({ kind: "in", me });
    },
    [showLang],
  );

  /** The way in: a sign-in, or an earlier one that still stands. */
  const signedIn = useCallback(
    (me: Me) => {
      const chosen = chosenLang();
      const { lang: next, save } = langAfterSignIn(me.user.lang, chosen);
      showLang(next);
      setStage({ kind: "in", me: { ...me, user: { ...me.user, lang: next } } });
      if (!save) {
        forgetChosenLang();
        return;
      }
      // The choice made before the sign-in is not thrown away for the server's language: the server is told.
      // Not saved now (no connection): it stays kept on the device and is sent at the next sign-in.
      saveLang(next).then(
        () => {
          // Unless the person has picked another one on a sign-in screen in the meantime.
          if (chosenLang() === chosen) forgetChosenLang();
        },
        () => {},
      );
    },
    [showLang],
  );

  const start = useCallback(() => {
    // With an invite link the person signs in anew, so that the code reaches the server: a session that still
    // stands (maybe in another company) would otherwise let them in and the invite would never be used.
    if (!mayRestoreSession(pendingInvite())) {
      setStage({ kind: "signIn", auto: false });
      return;
    }
    setStage({ kind: "starting", error: null });
    fetchMe().then(signedIn, (error: unknown) => {
      if (isApiError(error, "unauthorized")) setStage({ kind: "signIn", auto: false });
      else setStage({ kind: "starting", error: errorTextKey(error) });
    });
  }, [signedIn]);
  useEffect(() => {
    if (!inTelegram()) start();
  }, [start]);

  const noAccess = useCallback(
    (telegramId: string | null, inviteProblem: TextKey | null) => setStage({ kind: "noAccess", telegramId, inviteProblem }),
    [],
  );

  /** An error that means the person is out: to the sign-in, or to "no access". True when it was one. */
  const lost = useCallback((error: unknown): boolean => {
    if (isApiError(error, "unauthorized")) setStage({ kind: "signIn", auto: false });
    else if (isApiError(error, "no_access")) setStage({ kind: "noAccess", telegramId: null, inviteProblem: null });
    else return false;
    return true;
  }, []);

  const leave = useCallback(() => {
    // Out on this screen whatever the server answers: a session it could not end now ends by its own age.
    signOut().catch(() => {});
    setStage({ kind: "signIn", auto: false });
  }, []);

  return (
    <I18nProvider lang={lang}>
      {stage.kind === "in" ? (
        <Workspace me={stage.me} onMe={updated} lost={lost} onSignOut={leave} />
      ) : (
        <AuthFrame onLangChange={chooseLang}>
          {stage.kind === "starting" && <Starting error={stage.error} onRetry={start} />}
          {stage.kind === "signIn" && <SignIn auto={stage.auto} onSignedIn={signedIn} onNoAccess={noAccess} />}
          {/* "Check again" inside Telegram signs in with the launch data again; a browser goes back to the sign-in. */}
          {stage.kind === "noAccess" && <NoAccess telegramId={stage.telegramId} inviteProblem={stage.inviteProblem} onRetry={() => setStage({ kind: "signIn", auto: true })} />}
        </AuthFrame>
      )}
      <Toaster />
    </I18nProvider>
  );
}

/** Before anything is known: the app asks the server who is here. */
function Starting({ error, onRetry }: { error: TextKey | null; onRetry: () => void }) {
  const t = useT();
  if (error === null) {
    return (
      <p className="text-muted-foreground" role="status">
        {t("common.loading")}
      </p>
    );
  }
  return (
    <>
      <p className={alertVariants({ variant: "destructive" })} role="alert">
        {t(error)}
      </p>
      <Button type="button" variant="outline" onClick={onRetry}>
        {t("common.retry")}
      </Button>
    </>
  );
}

type WorkspaceProps = {
  me: Me;
  /** The server gave the person anew (the language saved, the role changed). */
  onMe: (me: Me) => void;
  lost: (error: unknown) => boolean;
  onSignOut: () => void;
};

/** The app of a signed-in person: the frame, and in it the section that is open. */
function Workspace({ me, onMe, lost, onSignOut }: WorkspaceProps) {
  const t = useT();
  const sections = useMemo(() => sectionsOf(me.role), [me.role]);
  const tabs = useMemo(() => tabsOf(sections), [sections]);
  // The screen a link of the bot asked for, until its section has opened it.
  const [target, setTarget] = useState<StartTarget | null>(pendingTarget);
  const clearTarget = useCallback(() => {
    forgetTarget();
    setTarget(null);
  }, []);
  // The app opens at the first section of the person: the reports of the owner and the admin (their summary), the
  // wallet of a driver, the home screen of the office. With a link of the
  // bot, at the section of the screen the link names, when the person has that section.
  const [opened, setOpened] = useState<SectionKey>(() => sectionOfTarget(pendingTarget(), sections) ?? sections[0]!);
  useEffect(() => {
    // A link to a screen the person has no section for opens nothing, now or at the next visit.
    // One that names no page of its own is done with once its section is drawn: the section has read it by then.
    if (target !== null && (!("id" in target) || sectionOfTarget(target, sections) === null)) clearTarget();
  }, [target, sections, clearTarget]);
  // A role changed while the app was open may take the open section away.
  const active = sections.includes(opened) ? opened : sections[0]!;

  useEffect(() => {
    document.title = me.company.appName;
  }, [me.company.appName]);

  const open = useCallback((key: SectionKey) => {
    setOpened(key);
    window.scrollTo(0, 0);
  }, []);

  const openTarget = useCallback(
    (next: StartTarget) => {
      const section = sectionOfTarget(next, sections);
      if (section === null) return;
      // Both at once: the screen of the section finds the target when it is first drawn.
      setTarget(next);
      open(section);
    },
    [sections, open],
  );

  const changeLang = useCallback(
    (lang: Lang) => {
      if (lang === me.user.lang) return;
      // At once on the screen; the server keeps it for the next visit and the other devices.
      onMe({ ...me, user: { ...me.user, lang } });
      saveLang(lang).then(onMe, (error: unknown) => {
        if (lost(error)) return;
        onMe(me);
        toast(t("settings.langSaveFailed"), "error");
      });
    },
    [me, onMe, lost, t],
  );

  const changeRole = useCallback(
    (role: Role) => {
      if (role === me.role) return;
      switchRole(role).then(onMe, (error: unknown) => {
        if (!lost(error)) toast(t(errorTextKey(error)), "error");
      });
    },
    [me.role, onMe, lost, t],
  );

  const reloadMe = useCallback(
    () =>
      fetchMe().then(onMe, (error: unknown) => {
        // Not reached now: the next call that matters will say so.
        lost(error);
      }),
    [onMe, lost],
  );

  const refused = useCallback((error: unknown) => (isApiError(error, "forbidden") ? reloadMe() : false), [reloadMe]);

  const session = useMemo<Session>(
    () => ({ me, sections, tabs, open, changeLang, changeRole, reloadMe, lost, refused, signOut: onSignOut, target, clearTarget, openTarget }),
    [me, sections, tabs, open, changeLang, changeRole, reloadMe, lost, refused, onSignOut, target, clearTarget, openTarget],
  );

  // A section that is not on the bottom bar was opened from the settings: the way back leads there.
  const back = useCallback(() => open("settings"), [open]);
  const onBack = tabs.includes(active) ? undefined : back;
  useTelegramBackButton(onBack);

  const waiting = useAttention(me.role === "owner" || me.role === "admin", active);

  const Screen = SECTION_SCREENS[active];
  return (
    <SessionProvider value={session}>
      <Shell me={me} sections={sections} tabs={tabs} active={active} waiting={waiting} onOpen={open} onBack={onBack} onSignOut={onSignOut}>
        <Screen />
      </Shell>
    </SessionProvider>
  );
}
