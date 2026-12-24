import type { WalletMovement } from "@/api";
import { Badge } from "@/components/ui/badge";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { isNegative } from "@/payments";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { movementKey, signedMoney } from "@/wallet";

/** A category as it is read: its own name, after the name of the category it is a subcategory of. */
export function categoryText(category: { nameRu: string; nameUz: string; parent: { nameRu: string; nameUz: string } | null }, lang: ReturnType<typeof useLang>): string {
  return category.parent === null ? localName(category, lang) : `${localName(category.parent, lang)} · ${localName(category, lang)}`;
}

type MovementProps = {
  movement: WalletMovement;
  exponent: number;
  /** The expense behind the movement waits for its proof. */
  waiting?: boolean;
  /** The movement was made by an entry that can be opened: the whole row is then a button. */
  onOpen?: () => void;
};

/**
 * A movement of the wallet: what it was (an expense by its category, an exchange by its side), when, and how much,
 * with its sign. A movement made by an entry of the driver opens the card of that entry.
 */
export function MovementRow({ movement, exponent, waiting = false, onOpen }: MovementProps) {
  const t = useT();
  const lang = useLang();
  const out = isNegative(movement.amountMinor);
  const title = movement.category !== null ? categoryText(movement.category, lang) : t(movementKey(movement.kind, movement.amountMinor));
  const body = (
    <>
      <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="min-w-0 text-[17px] font-semibold [overflow-wrap:break-word]">{title}</span>
        <span className={cn("ml-auto text-right text-[17px] font-semibold tabular-nums [overflow-wrap:anywhere]", !out && "text-success")}>{signedMoney(movement.amountMinor, exponent, movement.currency)}</span>
      </span>
      <span className="text-[14px] text-muted-foreground [overflow-wrap:anywhere]">
        {dayText(movement.docDate)}
        {movement.category !== null && ` · ${t(movementKey(movement.kind))}`}
        {movement.trip !== null && ` · ${t("cash.tripOf", { number: movement.trip.number })}`}
      </span>
      {waiting && (
        <Badge variant="outline" className="w-fit" data-proof="waiting">
          {t("expense.proof.waiting")}
        </Badge>
      )}
    </>
  );
  return (
    <li data-movement={movement.documentId} data-kind={movement.kind}>
      {onOpen ? (
        <button type="button" className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3 text-left -outline-offset-2 active:bg-muted" onClick={onOpen}>
          {body}
        </button>
      ) : (
        <span className="grid grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3">{body}</span>
      )}
    </li>
  );
}
