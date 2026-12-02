import { formatAmount } from "./cash";
import { formatLiters } from "./expenses";
import { translate, type Lang, type TextKey } from "./i18n";
import { dayText } from "./rates";

/**
 * The history of an entry as the screen tells it: every step of the server (docs/data-model.md, 5.4, "Правка и
 * отмена"; server/src/history.ts) said in plain words. A step carries what the entry was before it and after it, as
 * names and amounts; `changeLines` turns the two into the lines a person reads: "сумма 500 000,00 → 700 000,00 UZS",
 * "категория Другое → Ремонт · Тормоза", "отменено".
 */

export const HISTORY_ENTITIES = ["expense", "load", "payment", "advance", "exchange", "salary", "cash-document"] as const;
export type HistoryEntity = (typeof HISTORY_ENTITIES)[number];

type Named = { nameRu: string; nameUz: string };
export type HistoryMoney = { currency: string; amountMinor: string };

/** What is readable of an entry at one moment: only the fields the entry has. */
export type HistoryFields = {
  docDate?: string;
  amount?: HistoryMoney;
  received?: HistoryMoney;
  settled?: HistoryMoney;
  given?: HistoryMoney;
  got?: HistoryMoney;
  category?: Named & { parent: Named | null };
  driver?: string;
  client?: string;
  trip?: number;
  truck?: string;
  fromCity?: Named;
  toCity?: Named;
  loadDate?: string;
  litersMilli?: string;
  odometerKm?: number;
  incomeType?: Named;
  salaryMinor?: string;
  odometerStartKm?: number | null;
  odometerEndKm?: number | null;
  status?: string;
  proof?: string;
  confirmed?: boolean;
};

export type HistoryDocument = { id: string; kind: string; docDate: string; valueDate: string; hiddenAt: string | null; hiddenBy: string | null; replacedBy: string | null };

export type HistoryStep = {
  type: "created" | "corrected" | "changed" | "cancelled";
  at: string;
  by: string | null;
  before: HistoryFields | null;
  after: HistoryFields | null;
  document: HistoryDocument | null;
};

export type History = { entity: HistoryEntity; id: string; cancelled: boolean; steps: HistoryStep[] };

/** How many digits a currency has after the point; two unless the screen knows better. */
export type ExponentOf = (currency: string) => number;

const local = (item: Named, lang: Lang): string => (lang === "uz" ? item.nameUz : item.nameRu);
const whole = (value: number): string => formatAmount(String(value), 0);

/** The fields in the order a person reads them, each with its name in the dictionary. */
const FIELDS: ReadonlyArray<[keyof HistoryFields, TextKey]> = [
  ["amount", "history.field.amount"],
  ["received", "history.field.received"],
  ["settled", "history.field.settled"],
  ["given", "history.field.given"],
  ["got", "history.field.got"],
  ["salaryMinor", "history.field.salary"],
  ["category", "history.field.category"],
  ["incomeType", "history.field.incomeType"],
  ["docDate", "history.field.date"],
  ["loadDate", "history.field.loadDate"],
  ["client", "history.field.client"],
  ["fromCity", "history.field.fromCity"],
  ["toCity", "history.field.toCity"],
  ["driver", "history.field.driver"],
  ["trip", "history.field.trip"],
  ["truck", "history.field.truck"],
  ["litersMilli", "history.field.liters"],
  ["odometerKm", "history.field.odometer"],
  ["odometerStartKm", "history.field.odometerStart"],
  ["odometerEndKm", "history.field.odometerEnd"],
  ["status", "history.field.status"],
  ["proof", "history.field.proof"],
  ["confirmed", "history.field.confirmed"],
];

const MONEY_FIELDS: ReadonlyArray<keyof HistoryFields> = ["amount", "received", "settled", "given", "got"];
const STATUS_KEYS: Record<string, TextKey> = { created: "trips.status.created", in_transit: "trips.status.in_transit", closed_by_driver: "trips.status.closed_by_driver", confirmed: "trips.status.confirmed" };
const PROOF_KEYS: Record<string, TextKey> = { not_required: "history.proof.not_required", waiting: "history.proof.waiting", received: "history.proof.received" };

/** A value of a field as text, without its unit; null when the field is empty. */
function valueText(key: keyof HistoryFields, fields: HistoryFields, lang: Lang, exponentOf: ExponentOf): string | null {
  const value = fields[key];
  if (value === undefined || value === null) return null;
  switch (key) {
    case "amount":
    case "received":
    case "settled":
    case "given":
    case "got": {
      const money = value as HistoryMoney;
      return formatAmount(money.amountMinor, exponentOf(money.currency));
    }
    case "salaryMinor":
      return formatAmount(value as string, 2);
    case "category": {
      const category = value as NonNullable<HistoryFields["category"]>;
      return category.parent === null ? local(category, lang) : `${local(category.parent, lang)} · ${local(category, lang)}`;
    }
    case "incomeType":
    case "fromCity":
    case "toCity":
      return local(value as Named, lang);
    case "docDate":
    case "loadDate":
      return dayText(value as string);
    case "trip":
      return `№\u{A0}${value as number}`;
    case "litersMilli":
      return formatLiters(value as string);
    case "odometerKm":
    case "odometerStartKm":
    case "odometerEndKm":
      return whole(value as number);
    case "status":
      return STATUS_KEYS[value as string] ? translate(lang, STATUS_KEYS[value as string]!) : String(value);
    case "proof":
      return PROOF_KEYS[value as string] ? translate(lang, PROOF_KEYS[value as string]!) : String(value);
    case "confirmed":
      return translate(lang, value ? "history.confirmed.yes" : "history.confirmed.no");
    default:
      return String(value);
  }
}

/** The unit that follows a value: the currency of an amount, the dollar of a salary, kilometres, litres. */
function unitOf(key: keyof HistoryFields, fields: HistoryFields, lang: Lang): string {
  if (MONEY_FIELDS.includes(key)) return (fields[key] as HistoryMoney).currency;
  if (key === "salaryMinor") return "USD";
  if (key === "litersMilli") return translate(lang, "history.unit.liters");
  if (key === "odometerKm" || key === "odometerStartKm" || key === "odometerEndKm") return translate(lang, "history.unit.km");
  return "";
}

const withUnit = (text: string, unit: string): string => (unit === "" ? text : `${text}\u{A0}${unit}`);

/**
 * What changed between two states of an entry, a line per field: "сумма 500 000,00 → 700 000,00 UZS" (the unit once
 * when both sides share it, on each side when the currency changed too), "категория Другое → Ремонт · Тормоза",
 * "дата 25.11.2026 → 26.11.2026". Without a `before` (the entry as it was first recorded) every field of `after` is a
 * line of its own: "сумма: 500 000,00 UZS". Fields that are the same on both sides say nothing.
 */
export function changeLines(before: HistoryFields | null, after: HistoryFields | null, lang: Lang, exponentOf: ExponentOf = () => 2): string[] {
  const lines: string[] = [];
  const [old, now] = [before ?? {}, after ?? {}];
  for (const [key, label] of FIELDS) {
    const [was, is] = [valueText(key, old, lang, exponentOf), valueText(key, now, lang, exponentOf)];
    if (was === null && is === null) continue;
    const name = translate(lang, label);
    const [wasUnit, isUnit] = [was === null ? "" : unitOf(key, old, lang), is === null ? "" : unitOf(key, now, lang)];
    if (before === null || was === null) {
      // Recorded for the first time, or a field the entry did not have before. What is not so says nothing.
      if (key === "confirmed" && now.confirmed === false) continue;
      if (key === "proof" && now.proof === "not_required" && before === null) continue;
      if (is !== null) lines.push(`${name}: ${withUnit(is, isUnit)}`);
      continue;
    }
    if (is === null) {
      lines.push(`${name} ${withUnit(was, wasUnit)} → ${translate(lang, "history.none")}`);
      continue;
    }
    if (was === is && wasUnit === isUnit) continue;
    // The confirmation of an advance reads as what happened, not as a field.
    if (key === "confirmed") {
      lines.push(translate(lang, now.confirmed ? "history.confirmed.done" : "history.confirmed.lifted"));
      continue;
    }
    lines.push(wasUnit === isUnit ? `${name} ${was} → ${withUnit(is, isUnit)}` : `${name} ${withUnit(was, wasUnit)} → ${withUnit(is, isUnit)}`);
  }
  return lines;
}

/** The lines of a step of a history: what it changed, or that the entry was cancelled. */
export function stepLines(step: Pick<HistoryStep, "type" | "before" | "after">, lang: Lang, exponentOf: ExponentOf = () => 2): string[] {
  if (step.type === "cancelled") return [translate(lang, "history.cancelled")];
  return changeLines(step.type === "created" ? null : step.before, step.after, lang, exponentOf);
}

/** What a step is called. */
export const stepTitleKey = (type: HistoryStep["type"]): TextKey => `history.step.${type}`;
