import type { Role } from "@/api";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { useSession } from "@/session";

/** One line for each role that has this screen: the sections the later tickets bring. A driver opens at his wallet instead. */
const LATER: Partial<Record<Role, TextKey>> = {
  admin: "home.later.admin",
  owner: "home.later.owner",
  office: "home.later.office",
};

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
