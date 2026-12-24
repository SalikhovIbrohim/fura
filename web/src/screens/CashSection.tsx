import { useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { useSession } from "@/session";
import { Cash } from "./Cash";
import { Desks } from "./Desks";
import { Drivers } from "./Drivers";
import { OwnerRequests } from "./Requests";
import { OtherExpenses } from "./Spending";

type TabKey = "desk" | "requests" | "drivers" | "desks" | "other";

/**
 * The section of the cash desk: the money of the owner, where it is. Three tabs: the desk itself, what the drivers ask
 * the owner to pay (docs/spec.md, section 17), and the drivers with what each holds under report. The drivers are a tab here and not a section of their own because the bottom bar of
 * a phone is full (four sections and the settings): a fifth would push one of them into the settings, while a tab
 * keeps everything two taps away. Only the chosen tab is on the page, so each is read from the server when it is
 * opened: the desk shows an advance the moment the person comes back from issuing it.
 *
 * The admin has a third tab: the expenses that wait in the category "other" for their right place. It is here, two
 * taps away, for the same reason, and for the admin alone: only the admin keeps the lists the expenses are moved to.
 */
export function CashSection() {
  const t = useT();
  const { me, target } = useSession();
  const admin = me.role === "admin";
  // A link of the bot to a driver opens the tab of the drivers, and that tab opens his page; one to the requests, theirs.
  const [tab, setTab] = useState<TabKey>(() => (target?.kind === "driver" || target?.kind === "drivers" ? "drivers" : target?.kind === "requests" || target?.kind === "desks" ? target.kind : "desk"));
  return (
    // One column that may shrink: nothing inside widens the page.
    <div className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5">
      <Tabs value={tab} onValueChange={(next) => setTab(next as TabKey)}>
        <TabsList aria-label={t("cash.tabs")} className={cn("grid", admin ? "h-auto grid-cols-3 gap-y-1" : "grid-cols-4")}>
          <TabsTrigger value="desk">{t("cash.tab.desk")}</TabsTrigger>
          <TabsTrigger value="requests">{t("cash.tab.requests")}</TabsTrigger>
          <TabsTrigger value="drivers">{t("cash.tab.drivers")}</TabsTrigger>
          <TabsTrigger value="desks">{t("cash.tab.desks")}</TabsTrigger>
          {admin && <TabsTrigger value="other">{t("cash.tab.other")}</TabsTrigger>}
        </TabsList>
        <TabsContent value="desk">
          <Cash />
        </TabsContent>
        <TabsContent value="requests">
          <OwnerRequests />
        </TabsContent>
        <TabsContent value="drivers">
          <Drivers />
        </TabsContent>
        <TabsContent value="desks">
          <Desks />
        </TabsContent>
        {admin && (
          <TabsContent value="other">
            <OtherExpenses />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
