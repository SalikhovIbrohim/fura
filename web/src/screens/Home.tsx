import { useEffect, useState } from "react";
import { fetchTelegramStatus, type Role, type TelegramStatus } from "@/api";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { botBannerOf } from "@/proofs";
import { useSession } from "@/session";

/**
 * One line for each role that may see this screen: what is still to come for it. Today that is the office alone: a
 * driver opens at his wallet, the owner and the admin at their reports (the lines of those two are kept for a person
 * whose role changes while the app is open).
 */
const LATER: Partial<Record<Role, TextKey>> = {
  admin: "home.later.admin",
  owner: "home.later.owner",
  office: "home.later.office",
};

/**
 * The admin's banner about the bot: while Telegram does not deliver the bot's updates to this installation, the bot
 * takes no photos and videos, and the admin is told, calmly, what to run on the server (see @/proofs). Nothing is
 * shown while the answer is on its way or could not be read: the banner is a notice, not a part of the screen.
 * It stands on the first screen of the admin: the summary of the reports (screens/Reports.tsx).
 */
export function BotBanner() {
  const t = useT();
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  useEffect(() => {
    let here = true;
    fetchTelegramStatus().then(
      (answer) => {
        if (here) setStatus(answer);
      },
      () => {},
    );
    return () => {
      here = false;
    };
  }, []);
  const banner = botBannerOf(status);
  if (!banner) return null;
  return (
    <section className={`${alertVariants({ variant: "warning" })} grid gap-2`} role="status" data-bot-banner={banner.command ? "not-ours" : "unknown"}>
      <h3 className="text-base">{t(banner.title)}</h3>
      {banner.reason && <p>{t(banner.reason)}</p>}
      {banner.command && (
        <>
          <p>{t("telegram.banner.lead")}</p>
          <code className="block rounded-md border border-warning/30 px-2.5 py-2 font-mono text-[13px] [overflow-wrap:anywhere] select-all" data-bot-command>
            {t("telegram.banner.command")}
          </code>
          <p>{t("telegram.banner.shared")}</p>
        </>
      )}
    </section>
  );
}

/** The first screen: who is signed in, to which company and as whom, and what is still to come for that role. */
export function Home() {
  const t = useT();
  const { me } = useSession();
  const later = LATER[me.role];
  return (
    <div className="mx-auto grid w-full max-w-[560px] gap-3.5">
      <Card className="gap-4 px-5 py-5">
        <h3 className="text-[22px] leading-tight [overflow-wrap:anywhere]">{t("home.greeting", { name: me.user.name })}</h3>
        <dl className="grid gap-3">
          <div className="grid gap-0.5">
            <dt className="text-[13px] text-muted-foreground">{t("home.company")}</dt>
            <dd className="font-semibold [overflow-wrap:anywhere]">{me.company.name}</dd>
          </div>
          <div className="grid gap-1">
            <dt className="text-[13px] text-muted-foreground">{t("home.role")}</dt>
            <dd>
              <Badge variant="secondary">{t(`role.${me.role}`)}</Badge>
            </dd>
          </div>
        </dl>
      </Card>
      {later && (
        <Card className="gap-1.5 px-5 py-5">
          <h3 className="text-base">{t("home.later.title")}</h3>
          <p className="text-muted-foreground">{t(later)}</p>
        </Card>
      )}
    </div>
  );
}
