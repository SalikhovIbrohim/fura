import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Lang } from "./accounts.js";
import { businessDay } from "./days.js";
import { withTransaction } from "./db.js";
import { readableDocuments } from "./history.js";
import { dollars, formatDay, money, summaryText, wordsOf, shortMoney } from "./mirror-texts.js";
import { NOTE_AUDIENCE, noteOverdueLoads, walletNetUsd, type NoteKind, type NotificationKind } from "./notify.js";
import { backoffMs, OUTBOX_LEASE_MS, OUTBOX_MAX_ROW_ATTEMPTS } from "./outbox.js";
import { driverStep, type Money } from "./settlements.js";
import { TelegramError, type BotClient } from "./telegram-bot.js";
import { exponentsOf, pacer } from "./telegram-group.js";

/**
 * Notifications to the owner (ticket 18): the bot writes to every owner privately about three events. See
 * docs/spec.md, section 13, and docs/data-model.md, 5.6.
 *
 *   trip_closed       a driver closed a trip and it waits for confirmation        written by closing.ts, at once
 *   wallet_overdrawn  a document left a driver's wallet worth less than nothing    written by the journal, at once
 *   payment_overdue   a client has not paid a load for longer than the company allows (`payment_due_days`)
 *                                                                                 written by the daily check
 * and since migration 0026 the owner, the driver and the office about the steps of the work (section 24 of the spec): the
 * kinds of NOTE_AUDIENCE, written by `note` of notify.ts and worded by `noteText` below.
 * The rows are written inside the transaction of the event (notify.ts) and DELIVERED here, by the worker of the
 * queue of the mirrors (outbox.ts gives this file its turn), after the commit: a request never waits for Telegram.
 *
 * DELIVERY. A due row is claimed with a lease (one statement; no transaction is open while Telegram is asked), sent
 * to the private chat of the person with the bot, in the person's own language (`users.lang`), as plain text. When
 * the installation says what the bot is called (TELEGRAM_BOT_USERNAME), a button under the message opens the Mini App
 * on the right screen: https://t.me/<bot>?startapp=trip-<id>, driver-<id> or client-<id> (the web app reads the code:
 * web/src/start-param.ts). The same rules of retrying as the mirrors: 15 seconds, doubled, 15 minutes at most,
 * Telegram's `retry_after` when it gives one; a message Telegram refuses for what it is, is given up after 5 tries.
 *   An owner who has not started the bot, or has blocked it (Telegram answers 403, or 400 "chat not found"), cannot
 *   be written to: the row is marked "failed" with the error "forbidden" and is not tried again, and the admin sees
 *   the person in the status of the mirrors. When that person writes /start to the bot, what failed for that reason
 *   in the last 7 days is sent after all (`started`).
 *   A notification is dropped ("failed", with the error "obsolete") when it has nothing left to say by the time it
 *   can be sent: the person is no longer an active owner, or the load has been paid or cancelled.
 *
 * PACING. Telegram takes about one message a second in a private chat. Each chat has a bucket of 5 tokens that
 * refills one a second: the first check of overdue loads after an update, or an owner who starts the bot after a week
 * of silence, may have dozens of messages for one person, and they go out five at once and then one a second. A row
 * that must wait goes back, not counted as a try. When Telegram answers 429 nothing more is sent to anybody until the
 * time it asks for (`retry_after`) has passed: the rest of the turn goes back untried instead of running into the
 * same refusal one message after another.
 *
 * THE DAILY CHECK of overdue loads runs from a timer at a fixed hour of the business time zone (NOTIFY_HOUR, 9 unless
 * set): from that hour on, once per business day. It writes a notification per overdue load and owner, once: run
 * again (after a restart, by the button, the next day) it writes only what is new. The same timer writes off the diesel
 * coupons whose last day has passed (coupons.ts), before the loads are looked at. POST /api/notifications/overdue-check
 * runs it on demand for the company of the session.
 *
 * WHAT AN OWNER WANTS is his own: GET and PUT /api/notifications/settings (the owner alone) keep three switches in
 * `notification_settings`, all on until he says otherwise. A switch that is off writes no row for him.
 */

export const NOTIFY_HOUR_DEFAULT = 9;
export const PRIVATE_BUCKET_CAPACITY = 5;
export const PRIVATE_BUCKET_REFILL_MS = 1_000;
/** How often the timer looks at the clock. */
export const DAILY_CHECK_EVERY_MS = 5 * 60_000;
/** How far back a notification that failed for want of /start is still sent once the person starts the bot. */
const RESEND_AFTER_START_DAYS = 7;

type Queryable = pg.Pool | pg.PoolClient;

export type NotifierOptions = {
  pool: pg.Pool;
  bot: BotClient | null;
  /** The username of the bot, for the links into the Mini App; none without it. */
  botUsername: string | undefined;
  now: () => Date;
  timeZone: string;
  log: FastifyBaseLogger;
  /** The bucket of a private chat: 5 tokens, one more every second, unless a test says otherwise. */
  pacing?: { capacity: number; refillMs: number };
};

/** The notifications of a company as the admin is shown them. `notStarted`: the people the bot cannot write to. */
export type NotificationsStatus = { pending: number; failed: number; lastSuccessAt: string | null; notStarted: string[] };

export type Notifier = {
  /** Sends what is due, oldest first; answers how many were sent. Called by the worker of the queue. Never throws for Telegram's sake. */
  deliverDue(at: Date, limit?: number): Promise<number>;
  /** The daily check, now: for one company, or for all. Answers how many notifications it wrote. */
  checkOverdue(companyId?: string | null): Promise<number>;
  /** A person wrote /start to the bot: what could not be delivered to them for want of it is due again. */
  started(telegramId: number | string): Promise<void>;
  status(companyId: string): Promise<NotificationsStatus>;
  /** The admin sends again what failed (not what is obsolete). Answers how many rows are due again. */
  requeueFailed(companyId: string): Promise<number>;
};

type Claimed = { id: string; company_id: string; user_id: string; kind: NotificationKind; trip_id: string | null; document_id: string | null; load_id: string | null; payment_request_id: string | null; money_request_id: string | null; coupon_request_id: string | null; advance_id: string | null; settlement_id: string | null; attempts: number };

type Message = { text: string; target: string | null; button: string };

/** The roles a kind may still be told to by the time it is sent: a driver who became an owner is told nothing of his old trips. */
const READERS = { owners: ["owner"], driver: ["driver"], office: ["office"], giver: ["owner", "admin", "office"] } as const;

const litersText = (litersMilli: string): string => {
  const milli = litersMilli.padStart(4, "0");
  return `${milli.slice(0, -3)}.${milli.slice(-3)}`.replace(/\.?0+$/, "");
};
const kmText = (km: number): string => String(km).replace(/\B(?=(\d{3})+$)/g, " ");

/**
 * What the steps of the work say (docs/spec.md, section 24), and null when the step has been overtaken: the request is
 * answered, the money is handed out or received, the odometer is corrected. The code of a coupon is never in it.
 */
async function noteText(db: Queryable, row: Claimed & { kind: NoteKind }, lang: Lang, role: string, today: string): Promise<Message | null> {
  const words = wordsOf(lang).notify;
  const exponents = await exponentsOf(db);
  const amountOf = (item: { amount_minor: string; currency: string }) => shortMoney(item.amount_minor, item.currency, exponents, lang);
  const toOwner: Pick<Message, "target" | "button"> = { target: "requests", button: words.openRequests };
  const toRoad: Pick<Message, "target" | "button"> = { target: "road", button: words.openRoad };
  const toWallet: Pick<Message, "target" | "button"> = { target: "wallet", button: words.openWallet };

  const amountsOf = (list: readonly Money[]) => list.map((item) => shortMoney(item.amountMinor, item.currency, exponents, lang)).join(", ");

  if (row.settlement_id !== null) {
    const settled = (
      await db.query<{ driver_id: string; driver: string; author: string | null; cancelled: boolean; decided: boolean; received: Money[] | null }>(
        `SELECT s.driver_id, dr.name AS driver, m.name AS author, s.cancelled_at IS NOT NULL AS cancelled, s.decision IS NOT NULL AS decided,
                (SELECT jsonb_agg(jsonb_build_object('currency', l.currency_code, 'amountMinor', l.amount_minor::text) ORDER BY (l.currency_code = 'USD') DESC, l.currency_code)
                   FROM settlement_documents sd JOIN entry_lines l ON l.document_id = sd.document_id AND l.account = 'cash' WHERE sd.company_id = s.company_id AND sd.settlement_id = s.id) AS received
           FROM settlements s JOIN drivers dr ON dr.company_id = s.company_id AND dr.id = s.driver_id LEFT JOIN memberships m ON m.company_id = s.company_id AND m.user_id = s.created_by
          WHERE s.company_id = $1 AND s.id = $2`,
        [row.company_id, row.settlement_id],
      )
    ).rows[0];
    if (!settled) return null;
    const received = amountsOf(settled.received ?? []);
    if (row.kind === "settlement_taken") return settled.cancelled ? null : { text: words.moneyTaken(received, settled.author), ...toWallet };
    // Nothing had been put on the table: nothing is back in the wallet.
    if (row.kind === "settlement_cancelled") return settled.cancelled && received !== "" ? { text: words.takingCancelled(received), ...toWallet } : null;
    if (settled.cancelled || settled.decided) return null;
    const difference = await driverStep(db, row.company_id, settled.driver_id, today);
    return difference.step === "decision" ? { text: (difference.less ? words.broughtLess : words.broughtMore)(settled.driver, amountsOf(difference.money)), ...toOwner } : null;
  }

  if (row.trip_id !== null) {
    const trip = (
      await db.query<{ number: number; status: string; plate: string; driver_id: string; driver: string; start_km: number | null; end_km: number | null; rejected: "start" | "end" | null; start_ok: boolean; salary_minor: string }>(
        `SELECT t.number, t.status, k.plate, t.driver_id, d.name AS driver, t.odometer_start_km AS start_km, t.odometer_end_km AS end_km, t.odometer_rejected AS rejected,
                t.start_odometer_ok_at IS NOT NULL AS start_ok, t.salary_minor::text AS salary_minor
           FROM trips t JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
          WHERE t.company_id = $1 AND t.id = $2`,
        [row.company_id, row.trip_id],
      )
    ).rows[0];
    if (!trip) return null;
    if (row.kind === "rest_to_take") {
      const rest = trip.status === "closed_by_driver" ? await driverStep(db, row.company_id, trip.driver_id, today) : null;
      return rest?.step === "give" ? { text: words.restToTake(trip.driver, trip.number, amountsOf(rest.money)), target: "desk", button: words.openDesk } : null;
    }
    if (row.kind === "trip_ready") return trip.status === "created" ? { text: words.tripReady(trip.number, trip.plate), ...toRoad } : null;
    if (row.kind === "trip_confirmed") {
      const salary = trip.salary_minor === "0" ? [] : [words.salary(amountOf({ amount_minor: trip.salary_minor, currency: "USD" }))];
      return trip.status === "confirmed" ? { text: [words.tripConfirmed(trip.number), ...salary].join("\n"), ...toWallet } : null;
    }
    if (row.kind === "odometer_check") return trip.start_ok || trip.rejected === "start" || trip.start_km === null || trip.status === "confirmed" ? null : { text: words.departed(trip.driver, trip.number, kmText(trip.start_km)), ...toOwner };
    const km = trip.rejected === "end" ? trip.end_km : trip.start_km;
    return trip.rejected === null || km === null ? null : { text: words.odometerWrong(trip.number, kmText(km), trip.rejected === "end"), ...toRoad };
  }

  if (row.advance_id !== null) {
    const advance = (
      await db.query<{ amount_minor: string; currency: string; driver: string; confirmed: boolean; denied: boolean; hidden: boolean }>(
        `SELECT a.amount_minor::text AS amount_minor, a.currency_code AS currency, dr.name AS driver, a.confirm_document_id IS NOT NULL AS confirmed, a.denied_at IS NOT NULL AS denied, d.hidden_at IS NOT NULL AS hidden
           FROM advances a JOIN drivers dr ON dr.company_id = a.company_id AND dr.id = a.driver_id JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
          WHERE a.company_id = $1 AND a.id = $2`,
        [row.company_id, row.advance_id],
      )
    ).rows[0];
    if (!advance || advance.confirmed || advance.hidden) return null;
    if (row.kind === "advance_issued") return advance.denied ? null : { text: `${words.issued(amountOf(advance))} ${words.confirmReceipt}`, ...toWallet };
    return { text: words.denied(advance.driver, amountOf(advance)), ...(role === "office" ? { target: "desk", button: words.openDesk } : toOwner) };
  }

  if (row.coupon_request_id !== null) {
    const asked = (
      await db.query<{ status: string; driver: string; liters: string; count: number | null; last_day: string | null }>(
        `SELECT r.status, dr.name AS driver, r.liters_milli::text AS liters, r.coupon_count AS count,
                (SELECT to_char(min(p.valid_until), 'YYYY-MM-DD') FROM coupons c JOIN coupon_purchases p ON p.company_id = c.company_id AND p.id = c.purchase_id WHERE c.company_id = r.company_id AND c.request_id = r.id) AS last_day
           FROM coupon_requests r JOIN drivers dr ON dr.company_id = r.company_id AND dr.id = r.driver_id
          WHERE r.company_id = $1 AND r.id = $2`,
        [row.company_id, row.coupon_request_id],
      )
    ).rows[0];
    if (!asked) return null;
    const what = words.coupons(litersText(asked.liters));
    if (row.kind === "request_new") return asked.status === "pending" ? { text: words.asks(asked.driver, what), ...toOwner } : null;
    if (row.kind === "request_rejected") return { text: words.rejected(what), ...toRoad };
    // Its trip is over and the coupons are the owner's again: there is nothing to open.
    return asked.last_day === null ? null : { text: words.couponsGiven(litersText(asked.liters), asked.count!, formatDay(asked.last_day)), target: "coupons", button: words.openCoupons };
  }

  const ofPayment = row.payment_request_id !== null;
  const asked = (
    await db.query<{ status: string; driver: string; amount_minor: string; currency: string; liters: string | null; name_ru: string; name_uz: string; missing: string | null }>(
      `SELECT r.status, dr.name AS driver, r.amount_minor::text AS amount_minor, r.currency_code AS currency, ${ofPayment ? "r.liters_milli::text" : "NULL"} AS liters, c.name_ru, c.name_uz,
              ${ofPayment ? "(SELECT s.amount_minor::text FROM money_requests s WHERE s.company_id = r.company_id AND s.payment_request_id = r.id AND s.status = 'approved' LIMIT 1)" : "NULL"} AS missing
         FROM ${ofPayment ? "payment_requests" : "money_requests"} r JOIN drivers dr ON dr.company_id = r.company_id AND dr.id = r.driver_id
         JOIN expense_categories c ON c.company_id = r.company_id AND c.id = r.category_id
        WHERE r.company_id = $1 AND r.id = $2`,
      [row.company_id, row.payment_request_id ?? row.money_request_id],
    )
  ).rows[0];
  if (!asked) return null;
  const name = lang === "uz" ? asked.name_uz : asked.name_ru;
  const what = `${asked.liters === null ? name : words.fuel(name, litersText(asked.liters))}, ${amountOf(asked)}`;
  const toDriver = ofPayment ? toRoad : toWallet;
  if (row.kind === "request_new") return asked.status === "pending" ? { text: words.asks(asked.driver, what), ...toOwner } : null;
  if (row.kind === "request_rejected") return asked.status === "rejected" ? { text: words.rejected(what), ...toDriver } : null;
  if (row.kind === "money_to_give") return asked.status === "approved" ? { text: words.giveOut(asked.driver, amountOf(asked)), target: "desk", button: words.openDesk } : null;
  if (asked.status !== "approved") return null;
  const next = !ofPayment ? words.willBeGiven(amountOf(asked)) : asked.missing === null ? words.mayPay : words.willBeGiven(amountOf({ amount_minor: asked.missing, currency: asked.currency }));
  return { text: `${words.approved(what)} ${next}`, ...toDriver };
}

export function createNotifier(options: NotifierOptions): Notifier {
  const { pool, bot, now, timeZone, log } = options;
  const bucket = pacer(options.pacing?.capacity ?? PRIVATE_BUCKET_CAPACITY, options.pacing?.refillMs ?? PRIVATE_BUCKET_REFILL_MS);
  /** Telegram asked the bot to wait (429): nothing is sent to anybody before this moment, in milliseconds. */
  let heldUntil = 0;

  /** A claimed row goes back as it was, not before `at`: this was no try. */
  const release = (id: string, at: Date) => pool.query("UPDATE notifications SET next_try_at = $2, attempts = GREATEST(attempts - 1, 0) WHERE id = $1 AND status = 'pending'", [id, at]);

  /** What a notification says, in the language of its reader; null when it has nothing left to say. */
  const messageOf = async (row: Claimed, lang: Lang, today: string, role: string): Promise<Message | null> => {
    const words = wordsOf(lang).notify;
    const all = wordsOf(lang);
    if (row.kind in NOTE_AUDIENCE) return noteText(pool, row as Claimed & { kind: NoteKind }, lang, role, today);
    if (row.kind === "trip_closed") {
      const found = await pool.query<{ number: number; plate: string; driver: string }>(
        `SELECT t.number, k.plate, d.name AS driver
           FROM trips t JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
          WHERE t.company_id = $1 AND t.id = $2`,
        [row.company_id, row.trip_id],
      );
      const trip = found.rows[0];
      if (!trip) return null;
      return { text: [words.tripClosed(trip.number), `${all.truck}: ${trip.plate}`, `${all.driver}: ${trip.driver}`].join("\n"), target: `trip-${row.trip_id}`, button: words.openTrip };
    }
    if (row.kind === "wallet_overdrawn") {
      const exponents = await exponentsOf(pool);
      const [written] = await readableDocuments(pool, row.company_id, [row.document_id!]);
      if (!written) return null;
      // Whose wallet: the driver the document moved money of. A reversal is told as the document it cancelled.
      const moved = await pool.query<{ driver_id: string; name: string; reverses: string | null }>(
        `SELECT l.driver_id, d.name, x.reverses_document_id AS reverses
           FROM entry_lines l JOIN drivers d ON d.company_id = l.company_id AND d.id = l.driver_id JOIN documents x ON x.id = l.document_id
          WHERE l.company_id = $1 AND l.document_id = $2 AND l.account = 'driver_wallet' AND l.amount_minor <> 0
          ORDER BY l.id LIMIT 1`,
        [row.company_id, row.document_id],
      );
      const driver = moved.rows[0];
      if (!driver) return null;
      // The wallet as it stood right after that document, at today's reference rates.
      const net = await walletNetUsd(pool, row.company_id, driver.driver_id, today, written.seq);
      const told = driver.reverses === null ? written : (await readableDocuments(pool, row.company_id, [driver.reverses]))[0];
      const what = told === undefined ? null : driver.reverses === null ? summaryText(told, lang, exponents) : all.cancelled(summaryText(told, lang, exponents));
      return { text: [words.overdrawn(driver.name, dollars(net.toString())), ...(what === null ? [] : [words.after(what)])].join("\n"), target: `driver-${driver.driver_id}`, button: words.openDriver };
    }
    const found = await pool.query<{ client_id: string; client: string; kind: "trip" | "opening"; trip_number: number | null; load_date: string; currency_code: string; amount_minor: string; paid_minor: string; days: number; due_days: number }>(
      `SELECT l.client_id, c.name AS client, l.kind, t.number AS trip_number, to_char(l.load_date, 'YYYY-MM-DD') AS load_date, l.currency_code, l.amount_minor::text AS amount_minor,
              COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.company_id = l.company_id AND a.load_id = l.id), 0)::text AS paid_minor,
              GREATEST($3::date - l.load_date, 0) AS days, cs.payment_due_days AS due_days
         FROM live_loads l
         JOIN clients c ON c.company_id = l.company_id AND c.id = l.client_id
         JOIN company_settings cs ON cs.company_id = l.company_id
         LEFT JOIN trips t ON t.company_id = l.company_id AND t.id = l.trip_id
        WHERE l.company_id = $1 AND l.id = $2`,
      [row.company_id, row.load_id, today],
    );
    const load = found.rows[0];
    // Cancelled, or paid in full since the check wrote the row: nothing to tell any more.
    if (!load || BigInt(load.amount_minor) <= BigInt(load.paid_minor)) return null;
    const exponents = await exponentsOf(pool);
    const rest = (BigInt(load.amount_minor) - BigInt(load.paid_minor)).toString();
    return {
      text: [
        words.overdue(load.client, load.due_days),
        load.kind === "opening" ? words.openingDebt(formatDay(load.load_date)) : `${words.loadOf(formatDay(load.load_date))}, ${all.trip.toLowerCase()} ${all.tripNumber(load.trip_number!)}`,
        words.remainder(money(rest, load.currency_code, exponents), money(load.amount_minor, load.currency_code, exponents)),
        words.daysOwed(load.days),
      ].join("\n"),
      target: `client-${load.client_id}`,
      button: words.openClient,
    };
  };

  const fail = (id: string, error: string) => pool.query("UPDATE notifications SET status = 'failed', error = $2 WHERE id = $1 AND status = 'pending'", [id, error]);

  /** One notification that was claimed. Answers whether it was sent. */
  const deliver = async (row: Claimed): Promise<boolean> => {
    const at = now();
    try {
      const reader = await pool.query<{ telegram_id: string; lang: Lang; role: string }>(
        "SELECT u.telegram_id::text AS telegram_id, u.lang, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND m.user_id = $2 AND m.role = ANY($3::text[]) AND m.is_active",
        [row.company_id, row.user_id, READERS[row.kind in NOTE_AUDIENCE ? NOTE_AUDIENCE[row.kind as NoteKind] : "owners"]],
      );
      if (!reader.rows[0]) {
        await fail(row.id, "obsolete");
        return false;
      }
      if (bot === null) {
        await fail(row.id, "no_bot");
        return false;
      }
      const message = await messageOf(row, reader.rows[0].lang, businessDay(at, timeZone), reader.rows[0].role);
      if (message === null) {
        await fail(row.id, "obsolete");
        return false;
      }
      const link = options.botUsername && message.target ? { linkButton: { text: message.button, url: `https://t.me/${options.botUsername}?startapp=${message.target}` } } : {};
      // The chat is paced: the row waits for its token, and this was no try.
      const wait = bucket.waitMs(reader.rows[0].telegram_id, at.getTime());
      if (wait > 0) {
        await release(row.id, new Date(at.getTime() + wait));
        return false;
      }
      bucket.take(reader.rows[0].telegram_id, at.getTime());
      const sent = await bot.sendMessage(reader.rows[0].telegram_id, message.text, link);
      await pool.query("UPDATE notifications SET status = 'sent', sent_at = $2, external_ref = $3, error = NULL WHERE id = $1 AND status = 'pending'", [row.id, now(), String(sent.message_id)]);
      return true;
    } catch (error) {
      const telegram = error instanceof TelegramError ? error : null;
      const code = telegram?.code ?? "internal";
      if (telegram?.code === "forbidden") {
        // He has not started the bot, or has blocked it: trying again changes nothing until he does.
        log.warn({ notification: row.id, kind: row.kind }, "A person cannot be notified: the bot may not write to them until they start it");
        await fail(row.id, "forbidden");
        return false;
      }
      const channels = telegram !== null && (telegram.code === "unreachable" || telegram.code === "rate_limited");
      if (!channels && row.attempts >= OUTBOX_MAX_ROW_ATTEMPTS) {
        log.error({ notification: row.id, kind: row.kind, code, reason: error instanceof Error ? error.message : "unknown" }, "A notification was given up");
        await fail(row.id, code);
        return false;
      }
      const wait = telegram?.retryAfterSeconds !== undefined ? Math.max(1, telegram.retryAfterSeconds) * 1000 : backoffMs(row.attempts);
      // Telegram asks the bot to slow down: nobody is written to until then (see `deliverDue`).
      if (telegram?.code === "rate_limited") heldUntil = Math.max(heldUntil, at.getTime() + (telegram.retryAfterSeconds !== undefined ? wait : 30_000));
      log.warn({ notification: row.id, kind: row.kind, code, attempts: row.attempts, reason: error instanceof Error ? error.message : "unknown" }, "A notification was not sent; it will be tried again");
      await pool.query("UPDATE notifications SET next_try_at = $2, error = $3 WHERE id = $1 AND status = 'pending'", [row.id, new Date(at.getTime() + wait), code]);
      return false;
    }
  };

  return {
    async deliverDue(at, limit = 20) {
      let sent = 0;
      // Telegram asked for a pause that has not passed: nothing is claimed, nothing is tried.
      if (now().getTime() < heldUntil) return sent;
      // Round after round, until nothing more is due: a row that failed is not due again in this turn.
      for (let round = 0; round < 50; round++) {
        const claimed = await pool.query<Claimed>(
          `WITH due AS (
             SELECT id FROM notifications WHERE status = 'pending' AND next_try_at <= $1 ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED
           )
           UPDATE notifications n SET next_try_at = $2, attempts = n.attempts + 1
             FROM due WHERE n.id = due.id
           RETURNING n.id, n.company_id, n.user_id, n.kind, n.trip_id, n.document_id, n.load_id, n.payment_request_id, n.money_request_id, n.coupon_request_id, n.advance_id, n.settlement_id, n.attempts`,
          [at, new Date(at.getTime() + OUTBOX_LEASE_MS), limit],
        );
        if (claimed.rows.length === 0) break;
        // One after another, in the order they were written: a person reads them in the order things happened.
        for (const row of claimed.rows.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))) {
          // A 429 in this very turn: what was claimed and not yet tried goes back untried, until the pause is over.
          if (now().getTime() < heldUntil) await release(row.id, new Date(heldUntil));
          else if (await deliver(row)) sent += 1;
        }
        if (now().getTime() < heldUntil) break;
      }
      return sent;
    },

    async checkOverdue(companyId = null) {
      const at = now();
      return noteOverdueLoads(pool, companyId, businessDay(at, timeZone), at);
    },

    async started(telegramId) {
      const at = now();
      await pool.query(
        `UPDATE notifications n SET status = 'pending', next_try_at = $2, error = NULL
           FROM users u
          WHERE u.telegram_id = $1 AND n.user_id = u.id AND n.status = 'failed' AND n.error = 'forbidden' AND n.created_at >= $3`,
        [String(telegramId), at, new Date(at.getTime() - RESEND_AFTER_START_DAYS * 24 * 60 * 60 * 1000)],
      );
    },

    async status(companyId) {
      const counted = await pool.query<{ pending: number; failed: number; last: Date | null }>(
        `SELECT (count(*) FILTER (WHERE status = 'pending'))::int AS pending,
                (count(*) FILTER (WHERE status = 'failed' AND error <> 'obsolete'))::int AS failed,
                max(sent_at) AS last
           FROM notifications WHERE company_id = $1`,
        [companyId],
      );
      // The people whose newest notification could not be delivered because the bot may not write to them.
      const silent = await pool.query<{ name: string }>(
        `SELECT m.name
           FROM memberships m
          WHERE m.company_id = $1 AND m.is_active
            AND (SELECT n.status = 'failed' AND n.error = 'forbidden' FROM notifications n
                  WHERE n.company_id = m.company_id AND n.user_id = m.user_id AND (n.status = 'sent' OR (n.status = 'failed' AND n.error = 'forbidden'))
                  ORDER BY n.id DESC LIMIT 1)
          ORDER BY lower(m.name), m.user_id`,
        [companyId],
      );
      const counts = counted.rows[0]!;
      return { pending: counts.pending, failed: counts.failed, lastSuccessAt: counts.last?.toISOString() ?? null, notStarted: silent.rows.map((row) => row.name) };
    },

    async requeueFailed(companyId) {
      const requeued = await pool.query("UPDATE notifications SET status = 'pending', next_try_at = $2, error = NULL WHERE company_id = $1 AND status = 'failed' AND error <> 'obsolete'", [companyId, now()]);
      return requeued.rowCount ?? 0;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The daily check

/** The hour of a moment in a time zone, 0 to 23. */
export function hourIn(at: Date, timeZone: string): number {
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).formatToParts(at).find((part) => part.type === "hour")?.value ?? "0";
  return Number(hour) % 24;
}

/**
 * Whether the daily check is due at a moment: the hour has come in the time zone, and the check has not run on that
 * business day yet (`lastDay` is the day of its last run in this process; null after a start). Run a second time on
 * a day it writes nothing new, so a restart costs a query and tells nobody twice.
 */
export function dailyCheckDue(at: Date, timeZone: string, hour: number, lastDay: string | null): boolean {
  return hourIn(at, timeZone) >= hour && businessDay(at, timeZone) !== lastDay;
}

export type DailyCheckOptions = { notifier: Notifier; /** Writes off the coupons whose last day has passed; answers how many. */ expireCoupons?: () => Promise<number>; /** Makes a cost of the parts of the papers of trucks whose day has come; answers how many. */ writePaperMonths?: () => Promise<number>; now: () => Date; timeZone: string; hour?: number; everyMs?: number; log: FastifyBaseLogger };

/** Starts the timer of the daily check: unref'd, one run at a time. `stop` ends it and waits for a run under way. */
export function startDailyCheck(options: DailyCheckOptions): { stop(): Promise<void> } {
  const { notifier, now, timeZone, log } = options;
  const hour = options.hour ?? NOTIFY_HOUR_DEFAULT;
  let lastDay: string | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;

  const run = () => {
    if (stopped || running !== null) return;
    const at = now();
    if (!dailyCheckDue(at, timeZone, hour, lastDay)) return;
    const day = businessDay(at, timeZone);
    /** One of the tasks of the day; neither stops the other. */
    const task = (work: Promise<number>, done: string, failed: string): Promise<boolean> =>
      work.then(
        (written) => {
          if (written > 0) log.info({ written, day }, done);
          return true;
        },
        (error: unknown) => {
          log.warn({ reason: error instanceof Error ? error.message : "unknown" }, failed);
          return false;
        },
      );
    running = (async () => {
      const coupons = options.expireCoupons === undefined || (await task(options.expireCoupons(), "Coupons that expired are written off", "The writing off of expired coupons failed"));
      const papers = options.writePaperMonths === undefined || (await task(options.writePaperMonths(), "The parts of the papers of trucks are written", "The writing of the parts of the papers of trucks failed"));
      const loads = await task(notifier.checkOverdue(), "Overdue loads: the owners are told", "The daily check of overdue loads failed");
      // Marked as done only when all are: otherwise the next look at the clock tries again.
      if (coupons && papers && loads) lastDay = day;
    })().finally(() => {
      running = null;
    });
  };

  const every = setInterval(run, options.everyMs ?? DAILY_CHECK_EVERY_MS);
  every.unref();
  // Shortly after the start too: a server that was down at the hour catches up.
  const first = setTimeout(run, Math.min(options.everyMs ?? DAILY_CHECK_EVERY_MS, 15_000));
  first.unref();

  return {
    async stop() {
      stopped = true;
      clearInterval(every);
      clearTimeout(first);
      await running;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The routes

const SETTINGS_BODY = {
  type: "object",
  required: ["tripClosed", "walletOverdrawn", "paymentOverdue"],
  additionalProperties: false,
  properties: { tripClosed: { type: "boolean" }, walletOverdrawn: { type: "boolean" }, paymentOverdue: { type: "boolean" } },
} as const;

/** Which notifications an owner wants. */
export type NotificationSettings = { tripClosed: boolean; walletOverdrawn: boolean; paymentOverdue: boolean };

async function settingsOf(db: Queryable, companyId: string, userId: string): Promise<NotificationSettings> {
  const found = await db.query<{ trip_closed: boolean; wallet_overdrawn: boolean; payment_overdue: boolean }>("SELECT trip_closed, wallet_overdrawn, payment_overdue FROM notification_settings WHERE company_id = $1 AND user_id = $2", [companyId, userId]);
  const row = found.rows[0];
  // No row: nothing was ever switched off.
  return row ? { tripClosed: row.trip_closed, walletOverdrawn: row.wallet_overdrawn, paymentOverdue: row.payment_overdue } : { tripClosed: true, walletOverdrawn: true, paymentOverdue: true };
}

export type NotificationRoutesOptions = { pool: pg.Pool; notifier: Notifier; botLink: string | null };

export async function registerNotifications(app: FastifyInstance, options: NotificationRoutesOptions) {
  const { pool, notifier } = options;

  const requireOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.auth?.role !== "owner") {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const requireCashier = async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.auth?.role !== "owner" && request.auth?.role !== "admin") {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const owners = { onRequest: [app.authenticate, requireOwner] };

  // What the owner of the session wants to be told of, and where the bot is (he must have started it to be written to).
  app.get("/api/notifications/settings", owners, async (request) => ({
    settings: await settingsOf(pool, request.auth!.company.id, request.auth!.user.id),
    botLink: options.botLink,
  }));

  // The three switches, all at once: what is sent is what stands.
  app.put<{ Body: NotificationSettings }>("/api/notifications/settings", { ...owners, schema: { body: SETTINGS_BODY } }, async (request) => {
    const { company, user } = request.auth!;
    const body = request.body;
    await withTransaction(pool, user.id, (client) =>
      client.query(
        `INSERT INTO notification_settings (company_id, user_id, trip_closed, wallet_overdrawn, payment_overdue, created_by)
         VALUES ($1, $2, $3, $4, $5, $2)
         ON CONFLICT (company_id, user_id) DO UPDATE SET trip_closed = EXCLUDED.trip_closed, wallet_overdrawn = EXCLUDED.wallet_overdrawn, payment_overdue = EXCLUDED.payment_overdue`,
        [company.id, user.id, body.tripClosed, body.walletOverdrawn, body.paymentOverdue],
      ),
    );
    return { settings: await settingsOf(pool, company.id, user.id), botLink: options.botLink };
  });

  // The daily check of overdue loads, now, for this company: what it finds new is written and sent as always.
  app.post("/api/notifications/overdue-check", { onRequest: [app.authenticate, requireCashier] }, async (request) => ({ written: await notifier.checkOverdue(request.auth!.company.id) }));
}
