import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { Segmented } from "@/components/ui/segmented";
import { LANGS, type Lang } from "@/i18n";
import { useLang, useT } from "@/i18n-context";

/**
 * The frame of the screens shown before a person is in (the sign-in, "no access", the start): a card in the middle of
 * the screen under the name of the app, and the choice of the language under it.
 */
export function AuthFrame({ onLangChange, children }: { onLangChange: (lang: Lang) => void; children: ReactNode }) {
  const t = useT();
  const lang = useLang();
  return (
    <main className="grid min-h-dvh place-items-center px-4 pt-[calc(var(--app-safe-top)+16px)] pb-[calc(var(--app-safe-bottom)+16px)]">
      <div className="grid w-full max-w-[420px] gap-4">
        <Card className="gap-4 p-6">
          <div className="flex items-center gap-3">
            <span aria-hidden="true" className="grid size-12 flex-none place-items-center rounded-[14px] bg-primary text-[22px] font-extrabold text-primary-foreground shadow-[inset_0_1px_0_var(--primary-highlight)]">
              {t("app.name").slice(0, 1)}
            </span>
            <span className="grid leading-tight">
              <span className="text-[1.5rem] font-bold">{t("app.name")}</span>
              <span className="text-sm text-muted-foreground">{t("app.tagline")}</span>
            </span>
          </div>
          {children}
        </Card>
        <Segmented
          label={t("lang.label")}
          size="sm"
          className="mx-auto w-[230px] max-w-full"
          value={lang}
          onChange={onLangChange}
          options={LANGS.map((code) => ({ value: code, label: t(`lang.${code}`) }))}
        />
      </div>
    </main>
  );
}
