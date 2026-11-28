import { useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useT } from "@/i18n-context";
import { Cash } from "./Cash";
import { Drivers } from "./Drivers";

type TabKey = "desk" | "drivers";

/**
 * The section of the cash desk: the money of the owner, where it is. Two tabs: the desk itself, and the drivers with
 * what each holds under report. The drivers are a tab here and not a section of their own because the bottom bar of
 * a phone is full (four sections and the settings): a fifth would push one of them into the settings, while a tab
 * keeps everything two taps away. Only the chosen tab is on the page, so each is read from the server when it is
 * opened: the desk shows an advance the moment the person comes back from issuing it.
 */
export function CashSection() {
  const t = useT();
  const [tab, setTab] = useState<TabKey>("desk");
  return (
    // One column that may shrink: nothing inside widens the page.
    <div className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5">
      <Tabs value={tab} onValueChange={(next) => setTab(next as TabKey)}>
        <TabsList aria-label={t("cash.tabs")} className="grid grid-cols-2">
          <TabsTrigger value="desk">{t("cash.tab.desk")}</TabsTrigger>
          <TabsTrigger value="drivers">{t("cash.tab.drivers")}</TabsTrigger>
        </TabsList>
        <TabsContent value="desk">
          <Cash />
        </TabsContent>
        <TabsContent value="drivers">
          <Drivers />
        </TabsContent>
      </Tabs>
    </div>
  );
}
