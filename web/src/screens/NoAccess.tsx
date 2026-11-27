import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { useT } from "@/i18n-context";

/**
 * The Telegram account is real but nobody has added it yet. Not an error: the person learns what to do next, and sees
 * the id to pass on to the admin (when it is known).
 */
export function NoAccess({ telegramId, onRetry }: { telegramId: string | null; onRetry: () => void }) {
  const t = useT();

  async function copy(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      toast(t("noAccess.copied"));
    } catch {
      toast(t("noAccess.copyFailed"), "warn");
    }
  }

  return (
    <>
      <div className="grid gap-2">
        <h1 className="text-xl">{t("noAccess.title")}</h1>
        <p className="text-muted-foreground">{t("noAccess.text")}</p>
      </div>
      {telegramId !== null && (
        <div className="grid gap-2 rounded-lg border border-input-edge bg-muted px-4 py-3">
          <span className="text-sm text-muted-foreground">{t("noAccess.idLabel")}</span>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="min-w-0 text-2xl font-bold tracking-wide [overflow-wrap:anywhere] select-all" data-telegram-id>
              {telegramId}
            </span>
            <Button type="button" variant="outline" size="sm" onClick={() => void copy(telegramId)}>
              <Icon name="copy" size={17} />
              {t("noAccess.copy")}
            </Button>
          </div>
          <span className="text-sm text-muted-foreground">{t("noAccess.idHint")}</span>
        </div>
      )}
      <Button type="button" variant="outline" onClick={onRetry}>
        {t("noAccess.retry")}
      </Button>
    </>
  );
}
