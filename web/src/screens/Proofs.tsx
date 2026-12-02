import { useCallback, useEffect, useRef, useState } from "react";
import { errorTextKey, fetchAttachmentFile, fetchAttachments, fetchMyProofs, uploadExpensePhoto, type Attachment, type Currency, type MyExpense, type MyProofs, type ProofStatus } from "@/api";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { botStateOf } from "@/proofs";
import { dayText, momentText } from "@/rates";
import { useSession } from "@/session";
import { openTelegramLink } from "@/telegram";
import { money } from "@/wallet";
import { categoryName, exponentOf, isLoaded, useFresh } from "./Cash";
import { listClass, LoadState, useLoaded } from "./reference/parts";

/**
 * The proofs of expenses on the screen (docs/spec.md, section 9). A driver sends the proof to the bot in their chat:
 * the app tells him what waits and opens the chat; a photo may also be picked right here, as a convenience (a video
 * goes through the chat only). The owner and the admin see on every expense whether its proof came and how many
 * files there are, and look at them: the server hands the bytes over, the browser never talks to Telegram.
 */

/** Whether the proof of an expense came, and how many files there are. Nothing for an expense that needs none and has none. */
export function ProofBadge({ status, count }: { status: ProofStatus; count: number }) {
  const t = useT();
  if (status === "waiting") {
    return (
      <Badge variant="outline" className="w-fit" data-proof="waiting">
        {t("expense.proof.waiting")}
      </Badge>
    );
  }
  if (status !== "received" && count === 0) return null;
  return (
    <Badge variant="secondary" className="w-fit" data-proof="received" data-proof-count={count}>
      {t("proof.status.received")} · {t("proof.files", { count })}
    </Badge>
  );
}

const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(bytes < 1024 * 1024 ? 2 : 1);

/** One file of an expense: what it is, and on a press its picture or its video, read through the server. */
function FileRow({ attachment, mine }: { attachment: Attachment; mine: boolean }) {
  const t = useT();
  const { lost } = useSession();
  const [shown, setShown] = useState<{ url: string; type: string } | null>(null);
  const [state, setState] = useState<"idle" | "loading" | TextKey>("idle");
  const address = useRef<string | null>(null);
  // The address of the bytes is this page's own: given back when the row goes away.
  useEffect(
    () => () => {
      if (address.current !== null) URL.revokeObjectURL(address.current);
    },
    [],
  );

  async function show() {
    if (state === "loading") return;
    setState("loading");
    try {
      const file = await fetchAttachmentFile(attachment.id, mine);
      address.current = file.url;
      setShown(file);
      setState("idle");
    } catch (caught) {
      if (lost(caught)) return;
      setState(errorTextKey(caught));
    }
  }
  const hide = () => {
    if (address.current !== null) URL.revokeObjectURL(address.current);
    address.current = null;
    setShown(null);
  };

  const facts = [t(`proof.kind.${attachment.kind}`), t(`proof.source.${attachment.source}`)];
  if (attachment.sizeBytes !== null) facts.push(t("proof.size", { value: megabytes(attachment.sizeBytes) }));
  if (attachment.durationSeconds !== null) facts.push(t("proof.duration", { value: attachment.durationSeconds }));
  return (
    <li className="grid min-w-0 gap-2 px-4 py-3" data-attachment={attachment.id} data-kind={attachment.kind}>
      <span className="font-semibold [overflow-wrap:anywhere]">{facts.join(" · ")}</span>
      <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{t("proof.sentBy", { name: attachment.sentBy ?? t("history.system"), date: momentText(attachment.createdAt) })}</span>
      {attachment.tooLarge ? (
        <p className="text-sm text-muted-foreground" data-too-large>
          {t("proof.tooLarge")}
        </p>
      ) : shown === null ? (
        <Button type="button" variant="outline" className="justify-self-start" disabled={state === "loading"} onClick={() => void show()}>
          {state === "loading" ? t("proof.loadingFile") : t("proof.show")}
        </Button>
      ) : (
        <>
          {attachment.kind === "photo" ? (
            <a href={shown.url} target="_blank" rel="noreferrer" className="block">
              <img src={shown.url} alt={t("proof.kind.photo")} className="max-h-[70vh] w-full rounded-[14px] object-contain" data-proof-image />
            </a>
          ) : (
            <video src={shown.url} controls playsInline preload="metadata" className="max-h-[70vh] w-full rounded-[14px] bg-black" data-proof-video />
          )}
          <Button type="button" variant="ghost" className="justify-self-start" onClick={hide}>
            {t("proof.hide")}
          </Button>
        </>
      )}
      {state !== "idle" && state !== "loading" && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(state === "error.too_large_to_show" ? "proof.tooLarge" : state)}
        </p>
      )}
    </li>
  );
}

/** The files of an expense, as the contents of a window: each can be looked at. `mine`: the driver's own expense. */
export function ProofViewer({ expenseId, mine = false, onBack }: { expenseId: string; mine?: boolean; onBack?: () => void }) {
  const t = useT();
  const fetcher = useCallback(() => fetchAttachments(expenseId, mine), [expenseId, mine]);
  const [files, , reload] = useLoaded(fetcher);
  return (
    <div className="grid gap-4" data-proof-viewer={expenseId}>
      <DialogTitle>{t("proof.viewer.title")}</DialogTitle>
      <DialogDescription className="sr-only">{t("proof.viewer.title")}</DialogDescription>
      <LoadState value={files} onRetry={reload} />
      {Array.isArray(files) && files.length === 0 && <p className="text-muted-foreground">{t("proof.viewer.empty")}</p>}
      {Array.isArray(files) && files.length > 0 && (
        <ul className={listClass}>
          {files.map((file) => (
            <FileRow key={file.id} attachment={file} mine={mine} />
          ))}
        </ul>
      )}
      {onBack && (
        <Button type="button" variant="outline" onClick={onBack}>
          {t("cash.menu.back")}
        </Button>
      )}
    </div>
  );
}

/** The button of a menu that opens the files of an expense. */
export function ProofsButton({ count, onClick }: { count: number; onClick: () => void }) {
  const t = useT();
  return (
    <Button type="button" variant="outline" className="justify-start" onClick={onClick} data-action="proofs">
      <Icon name="send" size={18} />
      {t("proof.view")} · {count}
    </Button>
  );
}

/** Opens the chat with the bot: inside Telegram by Telegram itself, in a browser in a new tab. */
export function BotButton({ link, variant = "default" }: { link: string; variant?: "default" | "outline" }) {
  const t = useT();
  return (
    <Button type="button" variant={variant} size="lg" onClick={() => openTelegramLink(link)} data-bot-link={link}>
      <Icon name="send" size={18} />
      {t("proof.openBot")}
    </Button>
  );
}

/**
 * "Attach a photo": the file picker of the phone, and the photo it gives goes to the server, which passes it to
 * Telegram and records it as the proof. Only a picture: a video is sent to the bot in the chat.
 */
export function PhotoButton({ expenseId, onDone, botLink = null }: { expenseId: string; onDone: (expense: MyExpense) => void; /** Where the chat with the bot is, offered when the photo was refused because he never started the bot. */ botLink?: string | null }) {
  const t = useT();
  const { lost } = useSession();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);

  async function send(file: File | undefined) {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await uploadExpensePhoto(expenseId, file);
      toast(t("proof.attached"));
      onDone(answer.expense);
    } catch (caught) {
      if (lost(caught)) return;
      setError(errorTextKey(caught));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <span className="grid gap-2">
      <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" tabIndex={-1} aria-hidden="true" data-photo-input={expenseId} onChange={(event) => void send(event.target.files?.[0])} />
      <Button type="button" variant="outline" disabled={busy} onClick={() => input.current?.click()} data-action="attach-photo">
        <Icon name="plus" size={18} />
        {busy ? t("proof.attaching") : t("proof.attachPhoto")}
      </Button>
      {error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(error)}
        </p>
      )}
      {/* The server passes the photo to his own chat with the bot: a chat he never opened takes nothing. */}
      {error === "error.bot_not_started" && botLink !== null && <BotButton link={botLink} variant="outline" />}
    </span>
  );
}

/**
 * The driver's block "waiting for a proof": his expenses whose proof has not come, the oldest first (the order the
 * bot takes files in), each with what is needed, and the way to the chat with the bot. When the bot could not reach
 * him (he never started it), the block says what to do about it.
 */
export function WaitingProofs({ currencies, version, onChanged }: { currencies: readonly Currency[]; /** Changes when the wallet behind the block was read again. */ version: unknown; onChanged: () => void }) {
  const t = useT();
  const lang = useLang();
  const proofs = useFresh<MyProofs>(fetchMyProofs);
  const { refresh } = proofs;
  useEffect(() => {
    refresh();
  }, [refresh, version]);
  if (!isLoaded(proofs.value) || proofs.value.waiting.length === 0) return null;
  const { bot, waiting } = proofs.value;
  // Three states: the bot takes files and has written to him; it takes files but could not reach him; it takes none.
  const state = botStateOf(
    bot,
    waiting.every((expense) => expense.botPrompted),
  );
  return (
    <section className="glass-card grid gap-3 rounded-[26px] px-4 py-4" aria-label={t("proof.waiting.title")} data-waiting-proofs={waiting.length} data-bot-state={state}>
      <h3 className="text-[17px]">
        {t("proof.waiting.title")} · {waiting.length}
      </h3>
      {state === "off" ? (
        // Proofs through the bot are not switched on: nobody is sent to a bot that takes nothing.
        <p className={alertVariants({ variant: "info" })} role="status" data-bot-off>
          {t("proof.botOff")}
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">{t("proof.waiting.lead")}</p>
          {state === "start" && bot.link !== null && (
            <p className={alertVariants({ variant: "warning" })} role="status" data-bot-hint>
              {t("proof.startBot")}
            </p>
          )}
          {bot.link !== null && <BotButton link={bot.link} />}
        </>
      )}
      <ul className="grid gap-3">
        {waiting.map((expense) => (
          <li key={expense.id} className="grid min-w-0 gap-2 border-t border-border pt-3" data-waiting={expense.id}>
            <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{categoryName(expense.category, lang)}</span>
              <span className="ml-auto font-semibold tabular-nums">{money(expense.amountMinor, exponentOf(currencies, expense.currency), expense.currency)}</span>
            </span>
            <span className="text-[13px] text-muted-foreground">
              {dayText(expense.docDate)} · {t(`proof.need.${expense.proof}`)}
            </span>
            <PhotoButton
              expenseId={expense.id}
              botLink={bot.link}
              onDone={() => {
                refresh();
                onChanged();
              }}
            />
          </li>
        ))}
      </ul>
      {state !== "off" && <p className="text-[13px] text-muted-foreground">{t("proof.videoViaBot")}</p>}
    </section>
  );
}
