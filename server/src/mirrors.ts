import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { LANGS, type Lang } from "./accounts.js";
import { DAY_PATTERN, isDay } from "./days.js";
import { withTransaction } from "./db.js";
import type { Notifier, NotificationsStatus } from "./notifications.js";
import { MIRROR_CHANNEL_NAMES, queueStatus, requeueFailed, requeueSkipped, skipPending, type MirrorChannelName, type QueueStatus } from "./outbox.js";
import type { SheetMirror } from "./sheet-mirror.js";
import type { GroupMirror } from "./telegram-group.js";

/**
 * What the admin sees and does about the mirrors, and the settings of the company they read. See docs/data-model.md,
 * 5.1 and 5.6; the queue itself is outbox.ts.
 *
 *   GET  /api/mirrors/status                         the admin
 *     { telegram, sheets, notifications }: for each channel whether it is configured, when it last sent something,
 *     how many rows wait, failed or were skipped (and since when), what holds it up now (`problem`: a machine code)
 *     and the oldest failure with its code. Telegram adds whether the installation has a bot and whether the group
 *     has topics; the sheet adds whether the installation has the key of a service account and the address of that
 *     account (the sheet is shared with it). The notifications add the owners the bot cannot write to.
 *
 *   POST /api/mirrors/retry { channel }               the admin
 *     The rows of a channel that were given up are due again ("telegram", "sheets", or "notifications").
 *
 *   POST /api/mirrors/send-skipped { channel, since } the admin
 *     The skipped rows of a channel written on the day `since` or later are due again. Never done by itself: a group
 *     that was just bound gets no old events unless the admin asks for them, and says from which day.
 *
 *   GET and PATCH /api/company-settings               the admin
 *     { lang, googleSheetId, paymentDueDays, roundTrips }: the language of the mirrors, the Google sheet (its id, or the whole
 *     address of the spreadsheet, of which the id is taken), and how many days a client has to pay a load before the
 *     owners are told. Naming a sheet (or another one) skips what was waiting for the sheet from before; the answer
 *     says how many rows that was.
 */

const CHANNEL = { type: "string", enum: MIRROR_CHANNEL_NAMES } as const;
const RETRY_BODY = { type: "object", required: ["channel"], additionalProperties: false, properties: { channel: { type: "string", enum: [...MIRROR_CHANNEL_NAMES, "notifications"] } } } as const;
const SKIPPED_BODY = { type: "object", required: ["channel", "since"], additionalProperties: false, properties: { channel: CHANNEL, since: { type: "string", pattern: DAY_PATTERN } } } as const;
const SETTINGS_BODY = {
  type: "object",
  minProperties: 1,
  additionalProperties: false,
  properties: {
    lang: { type: "string", enum: LANGS },
    // An id, or the address of the spreadsheet as the browser shows it; null takes the sheet away.
    googleSheetId: { anyOf: [{ type: "string", minLength: 1, maxLength: 400 }, { type: "null" }] },
    paymentDueDays: { type: "integer", minimum: 0, maximum: 3650 },
    roundTrips: { type: "boolean" },
    // The name of the app in the header and in the title of the page.
    appName: { type: "string", minLength: 1, maxLength: 40 },
  },
} as const;

/**
 * The id of a spreadsheet out of what a person pasted: the id itself, or the address of the spreadsheet at Google
 * (https://docs.google.com/spreadsheets/d/<id>/edit...), of which the id is taken. Null when it is neither: an address
 * of another site, or anything that is no id. Only the id is ever kept, and it is all letters, digits, "_" and "-",
 * so nothing a person pastes can become another address of the API.
 */
export function sheetIdOf(text: string): string | null {
  const typed = text.trim();
  const ID = /^[A-Za-z0-9_-]{20,100}$/;
  if (ID.test(typed)) return typed;
  const address = /^(?:https?:\/\/)?docs\.google\.com(?::443)?\/spreadsheets(?:\/u\/[0-9]+)?\/d\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/.exec(typed);
  return address && ID.test(address[1]!) ? address[1]! : null;
}

/** The first moment of a business day in a time zone: what "since that day" means for the rows of the queue. */
export function startOfDay(day: string, timeZone: string): Date {
  // The offset of the zone on that day, read off the zone's own clock at noon UTC of it.
  const noon = new Date(`${day}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(noon);
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? "0");
  const local = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  const offset = local - noon.getTime();
  return new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) - offset);
}

export type CompanySettings = { lang: Lang; googleSheetId: string | null; paymentDueDays: number; roundTrips: boolean; appName: string };

type SettingsRow = { lang: Lang; google_sheet_id: string | null; payment_due_days: number; round_trips: boolean; app_name: string };
const SETTINGS_SQL = "SELECT lang, google_sheet_id, payment_due_days, round_trips, app_name FROM company_settings WHERE company_id = $1";
const toSettings = (row: SettingsRow): CompanySettings => ({ lang: row.lang, googleSheetId: row.google_sheet_id, paymentDueDays: row.payment_due_days, roundTrips: row.round_trips, appName: row.app_name });

/**
 * Names the Google sheet of a company (null takes it away), in one transaction; `actor` null is the command line.
 * A sheet that is new to the company skips what was waiting for the sheet from before. Answers how many rows that
 * was; null when there is no such company.
 */
export async function setSheet(pool: pg.Pool, companyId: string | number, sheetId: string | null, actor: string | number | null): Promise<{ skipped: number } | null> {
  return withTransaction(pool, actor, async (client) => {
    const current = await client.query<{ google_sheet_id: string | null }>("SELECT google_sheet_id FROM company_settings WHERE company_id = $1 FOR UPDATE", [companyId]);
    if (!current.rows[0]) return null;
    if (current.rows[0].google_sheet_id === sheetId) return { skipped: 0 };
    const skipped = sheetId === null ? 0 : await skipPending(client, companyId, "sheets");
    await client.query("UPDATE company_settings SET google_sheet_id = $2 WHERE company_id = $1", [companyId, sheetId]);
    return { skipped };
  });
}

export type MirrorsStatus = {
  telegram: QueueStatus & { configured: boolean; botConfigured: boolean; groupBound: boolean; topics: boolean };
  sheets: QueueStatus & { configured: boolean; keyConfigured: boolean; sheetNamed: boolean; serviceAccountEmail: string | null };
  notifications: NotificationsStatus;
};

export type MirrorRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string; group: GroupMirror; sheet: SheetMirror; notifier: Notifier; botConfigured: boolean };

export async function registerMirrors(app: FastifyInstance, options: MirrorRoutesOptions) {
  const { pool, now, timeZone, group, sheet, notifier } = options;
  const admins = { onRequest: [app.authenticate, app.requireAdmin] };

  app.get("/api/mirrors/status", admins, async (request): Promise<MirrorsStatus> => {
    const companyId = request.auth!.company.id;
    const bound = await group.groupOf(companyId);
    const settings = (await pool.query<SettingsRow>(SETTINGS_SQL, [companyId])).rows[0];
    const sheetNamed = settings?.google_sheet_id != null;
    return {
      telegram: { configured: options.botConfigured && bound !== null, botConfigured: options.botConfigured, groupBound: bound !== null, topics: bound?.isForum ?? false, ...(await queueStatus(pool, companyId, "telegram")) },
      sheets: { configured: sheet.clientEmail !== null && sheetNamed, keyConfigured: sheet.clientEmail !== null, sheetNamed, serviceAccountEmail: sheet.clientEmail, ...(await queueStatus(pool, companyId, "sheets")) },
      notifications: await notifier.status(companyId),
    };
  });

  app.post<{ Body: { channel: MirrorChannelName | "notifications" } }>("/api/mirrors/retry", { ...admins, schema: { body: RETRY_BODY } }, async (request) => {
    const companyId = request.auth!.company.id;
    const { channel } = request.body;
    return { requeued: channel === "notifications" ? await notifier.requeueFailed(companyId) : await requeueFailed(pool, companyId, channel, now()) };
  });

  app.post<{ Body: { channel: MirrorChannelName; since: string } }>("/api/mirrors/send-skipped", { ...admins, schema: { body: SKIPPED_BODY } }, async (request, reply) => {
    const { channel, since } = request.body;
    if (!isDay(since)) return reply.code(400).send({ error: "bad_request" });
    return { requeued: await requeueSkipped(pool, request.auth!.company.id, channel, startOfDay(since, timeZone), now()) };
  });

  app.get("/api/company-settings", admins, async (request) => ({ settings: toSettings((await pool.query<SettingsRow>(SETTINGS_SQL, [request.auth!.company.id])).rows[0]!) }));

  app.patch<{ Body: { lang?: Lang; googleSheetId?: string | null; paymentDueDays?: number; roundTrips?: boolean; appName?: string } }>("/api/company-settings", { ...admins, schema: { body: SETTINGS_BODY } }, async (request, reply) => {
    const { company, user } = request.auth!;
    const body = request.body;
    let sheetId: string | null | undefined;
    if (body.googleSheetId !== undefined) {
      sheetId = body.googleSheetId === null ? null : sheetIdOf(body.googleSheetId);
      // What was pasted is neither an id of a spreadsheet nor its address.
      if (body.googleSheetId !== null && sheetId === null) return reply.code(400).send({ error: "bad_sheet_id" });
    }
    const appName = body.appName?.trim();
    if (appName === "") return reply.code(400).send({ error: "bad_request" });
    let skipped = 0;
    if (sheetId !== undefined) skipped = (await setSheet(pool, company.id, sheetId, user.id))?.skipped ?? 0;
    if (body.lang !== undefined || body.paymentDueDays !== undefined || body.roundTrips !== undefined || appName !== undefined) {
      await withTransaction(pool, user.id, (client) =>
        client.query("UPDATE company_settings SET lang = COALESCE($2, lang), payment_due_days = COALESCE($3, payment_due_days), round_trips = COALESCE($4, round_trips), app_name = COALESCE($5, app_name) WHERE company_id = $1", [company.id, body.lang ?? null, body.paymentDueDays ?? null, body.roundTrips ?? null, appName ?? null]),
      );
    }
    return { settings: toSettings((await pool.query<SettingsRow>(SETTINGS_SQL, [company.id])).rows[0]!), skipped };
  });
}
