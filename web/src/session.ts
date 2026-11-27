import { createContext, useContext } from "react";
import type { Me } from "./api";
import type { Lang } from "./i18n";
import type { SectionKey } from "./sections";

/** What every screen of a signed-in person may ask for. */
export type Session = {
  me: Me;
  /** The sections of the person, and those of them on the bottom bar of a phone. */
  sections: readonly SectionKey[];
  tabs: readonly SectionKey[];
  open: (key: SectionKey) => void;
  /** Switches the language at once and saves the choice on the server. */
  changeLang: (lang: Lang) => void;
  /** Reads the person again from the server: after a change to their own name, role or access. */
  reloadMe: () => Promise<void>;
  /**
   * For an error of any call: when it means the person is not signed in any more (or has lost access), takes them to
   * the right screen and answers true; the caller then has nothing to show.
   */
  lost: (error: unknown) => boolean;
  /**
   * For an error of a call only an admin may make: when the server answers "forbidden" (another admin changed this
   * person's role while the app was open), reads the person again, so the role and the sections follow and the screen
   * that is no longer theirs gives way to the home screen. Answers true when it was that error; the promise ends once
   * the person has been read again, for a screen that is still there to show the error after all.
   */
  refused: (error: unknown) => Promise<void> | false;
  signOut: () => void;
};

const SessionContext = createContext<Session | null>(null);

export const SessionProvider = SessionContext.Provider;

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession is used outside a signed-in screen");
  return session;
}
