import { useState } from "react";
import { Icon } from "@/components/icons";
import { Segmented } from "@/components/ui/segmented";
import { ROLES } from "@/api";
import { LANGS } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { SECTIONS } from "@/sections";
import { useSession } from "@/session";
import { THEME_CHOICES, useTheme } from "@/theme";
import { NotificationSwitches } from "./Mirrors";
import { PeriodLine } from "./MonthEnd";
import { AdminMenu, AdminPage, type AdminPageKey } from "./admin/Admin";

const row = "flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left";
const listClass = "glass-card divide-y divide-border overflow-hidden rounded-[26px]";
const sectionTitle = "mx-1 mt-2 -mb-1 text-[12px] font-semibold tracking-[.06em] text-muted-foreground uppercase";

/**
 * The settings: who is signed in, the sections that are not on the bottom bar (a phone), the language, the theme, the
 * way out. An owner has his notifications here (which of the three the bot sends him); the admin has everything he keeps (the people, the
 * lists, the closing of the month and the balances of the start, each a line that opens its page). An owner reads
 * through which day the periods are closed.
 */
export function Settings() {
  const { me } = useSession();
  const [page, setPage] = useState<AdminPageKey | null>(null);
  if (me.role === "admin" && page !== null) return <AdminPage page={page} onBack={() => setPage(null)} />;
  return <SettingsList onPage={setPage} />;
}

function SettingsList({ onPage }: { onPage: (page: AdminPageKey) => void }) {
  const t = useT();
  const lang = useLang();
  const { me, sections, tabs, open, changeLang, changeRole, signOut } = useSession();
  const [theme, setTheme] = useTheme();
  const offBar = sections.filter((key) => !tabs.includes(key));

  return (
    <div className="mx-auto grid w-full max-w-[560px] gap-3.5">
      <div className="glass-card flex items-center gap-3 rounded-[26px] px-4 py-3.5">
        <span aria-hidden="true" className="grid size-12 flex-none place-items-center rounded-full bg-accent text-base font-semibold text-muted-foreground">
          {me.user.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="grid min-w-0 gap-0.5">
          <span className="truncate text-[17px] font-semibold">{me.user.name}</span>
          <span className="truncate text-[13px] text-muted-foreground">
            {t(`role.${me.role}`)} · {me.company.name}
          </span>
        </span>
      </div>

      {me.canSwitchRole && (
        <div className={listClass}>
          <div className={cn(row, "flex-wrap justify-between")}>
            <span className="font-semibold">{t("settings.role")}</span>
            <Segmented label={t("settings.role")} size="sm" className="w-full min-[480px]:w-[340px]" value={me.role} onChange={changeRole} options={ROLES.map((role) => ({ value: role, label: t(`role.${role}`) }))} />
          </div>
        </div>
      )}

      {me.role === "admin" && <AdminMenu onOpen={onPage} />}

      {/* A phone: the sections that did not fit the bottom bar open from here. A computer has them all in the menu. */}
      {me.role !== "admin" && offBar.length > 0 && (
        <div className="grid gap-3.5 min-[960px]:hidden">
          <h3 className={sectionTitle}>{t("settings.allSections")}</h3>
          <nav aria-label={t("settings.allSections")} className={listClass}>
            {offBar.map((key) => (
              <button key={key} type="button" className={cn(row, "cursor-pointer -outline-offset-2 active:bg-muted")} onClick={() => open(key)}>
                <span className="grid size-[38px] flex-none place-items-center rounded-full bg-accent text-muted-foreground">
                  <Icon name={SECTIONS[key].icon} size={19} />
                </span>
                <span className="flex-1 font-semibold">{t(SECTIONS[key].label)}</span>
                <Icon name="chevronRight" size={18} className="text-faint-foreground" />
              </button>
            ))}
          </nav>
        </div>
      )}

      {me.role === "owner" && <PeriodLine />}
      {me.role === "owner" && <NotificationSwitches />}

      <h3 className={sectionTitle}>{t("settings.other")}</h3>
      <div className={listClass}>
        <div className={cn(row, "flex-wrap justify-between")}>
          <span className="font-semibold">{t("lang.label")}</span>
          <Segmented
            label={t("lang.label")}
            size="sm"
            className="w-full min-[480px]:w-[280px]"
            value={lang}
            onChange={changeLang}
            options={LANGS.map((code) => ({ value: code, label: t(`lang.${code}`) }))}
          />
        </div>
        <div className={cn(row, "flex-wrap justify-between")}>
          <span className="font-semibold">{t("settings.theme")}</span>
          <Segmented
            label={t("settings.theme")}
            size="sm"
            className="w-full min-[480px]:w-[280px]"
            value={theme}
            onChange={setTheme}
            options={THEME_CHOICES.map((choice) => ({ value: choice, label: t(`settings.theme.${choice}`) }))}
          />
        </div>
        <button type="button" className={cn(row, "cursor-pointer justify-between font-semibold text-destructive -outline-offset-2 active:bg-muted")} onClick={signOut}>
          {t("settings.signOut")}
          <Icon name="logout" size={19} />
        </button>
      </div>
    </div>
  );
}
