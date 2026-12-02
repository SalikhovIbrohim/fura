import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";

/**
 * The worker of the queue of the mirrors. The forms write a row of `outbox_messages` per channel in the transaction
 * of every event (journal.ts, closing.ts, proofs.ts); this file sends them, afterwards and apart: to the company's
 * Telegram group (telegram-group.ts) and to its Google sheet (sheet-mirror.ts). It also gives the notifications of
 * the owners their turn (notifications.ts). Nothing here is ever called by a request that records money: a Telegram
 * or a Google out of reach cannot delay or fail one. See docs/spec.md, section 13, and docs/data-model.md, 5.6.
 *
 * LANES AND ORDER. The rows of one company and one channel are a lane, and a lane is sent one row at a time, in the
 * order of the ids of the rows. The id of a row is taken in the transaction of its event, so that is the order the
 * events happened in: the "created" of a document always goes before its "hidden" and its "proof_added" (they are
 * written by later transactions), and the documents of one truck reach its topic in the order of their `seq` (two
 * transactions that ran at the very same moment may swap; neither order is the true one). A row that failed holds
 * its lane until it is sent or given up, so the group never reads "cancelled" before "recorded". Lanes do not wait
 * for each other.
 *
 * CLAIMING. One statement: the head of every lane that is due is locked (FOR UPDATE SKIP LOCKED), its `attempts`
 * counted and its `next_try_at` moved a lease ahead. The statement is its own transaction; NO transaction is open
 * while the network is talked to. Two workers (two processes on one database) never send the same row: the second
 * finds the head locked, or leased. Only the head of a lane is ever claimed, so two workers cannot send two rows of
 * one lane side by side either.
 *
 * DELIVERY IS AT LEAST ONCE. A row is marked "sent" (with `external_ref`: the chat and the id of the Telegram
 * message, the number of the row of the sheet) after the channel took it. A process that dies between the two leaves the row "pending"
 * under its lease, and it is sent again when the lease runs out (two minutes). The sheet is asked for the id of the
 * record before a row is added on a second try, so it never gets a second row; Telegram has no such question to ask,
 * so a crash between the send and the mark may show ONE message twice in the group. Nothing is ever lost.
 *
 * FAILURES. Every failure schedules another try: 15 seconds, then twice as long each time, 15 minutes at most; when
 * the channel says how long to wait (Telegram's 429 `retry_after`) that is the wait. What happens next depends on
 * whose failure it is (`MirrorError.scope`):
 *   "channel"  the channel is in trouble (out of reach, 429, 5xx, an answer that is not the channel's own JSON, the
 *              bot removed from the group, the key revoked, the sheet not shared): the row stays "pending" and is
 *              tried again for ever, every 15 minutes at the slowest; the admin sees the code as the problem of the
 *              channel. The mirror catches up when it is over.
 *   "row"      the channel refused this very row (Telegram's 400, Google's 400), or the server could not build it:
 *              after 5 tries it is given up ("failed", with the code in `last_error`) and the lane goes on. The
 *              admin sends the failed rows again from the settings (POST /api/mirrors/retry).
 *
 * A CHANNEL THAT IS NOT CONFIGURED for the company (no group bound, no sheet named, no bot, no key of the service
 * account) sends nothing: when a row of its lane comes up, every pending row of the lane is marked "skipped" with the
 * reason "not_configured", so they do not pile up as due. The moment a channel is configured marks what is still
 * pending from before as "skipped" too ("before_configured"): old events never flood a group. Skipped rows are sent
 * only when the admin asks for it, from a day he names (POST /api/mirrors/send-skipped).
 *
 * PACING is the channel's own (`waitMs`): a lane that must wait gets its row back, not counted as a try.
 *
 * THE TIMER (`start`) looks at the queue every few seconds, one turn at a time; it is unref'd and stops with the
 * server. A test starts none and calls `tick()` itself.
 */

export type MirrorChannelName = "telegram" | "sheets";
export const MIRROR_CHANNEL_NAMES: readonly MirrorChannelName[] = ["telegram", "sheets"];
export type OutboxEvent = "created" | "hidden" | "proof_added" | "trip_closed";

/** A row of the queue as a channel is handed it. `attempts` counts this try: 1 the first time. */
export type OutboxRow = {
  id: string;
  companyId: string;
  channel: MirrorChannelName;
  event: OutboxEvent;
  documentId: string | null;
  tripId: string | null;
  attachmentId: string | null;
  attempts: number;
  createdAt: Date;
};

/** Why a row was not sent: a machine code the admin is shown, and whose failure it is (see the top of this file). */
export class MirrorError extends Error {
  constructor(
    readonly code: string,
    readonly scope: "channel" | "row",
    message: string = code,
    /** How long the channel asks to wait before the next try. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "MirrorError";
  }
}

export type MirrorChannel = {
  /** Whether the channel is configured for the company: when not, the rows of its lane are skipped. */
  ready(companyId: string): Promise<boolean>;
  /** How long the lane of the company must wait before its next row, in milliseconds; 0 or nothing: none. */
  waitMs?(companyId: string, at: Date): number;
  /** Sends a row. Answers what the channel calls what was sent (null when the row needed nothing sent). Throws a `MirrorError`. */
  send(row: OutboxRow, at: Date): Promise<{ externalRef: string | null }>;
};

export type OutboxOptions = {
  pool: pg.Pool;
  /** The clock the waits are counted by. */
  now: () => Date;
  log: FastifyBaseLogger;
  channels: Partial<Record<MirrorChannelName, MirrorChannel | null>>;
  /** The notifications of the owners take their turn after the mirrors: delivers what is due, answers how many were sent. */
  deliverNotifications?: (at: Date) => Promise<number>;
  /** How many lanes one claim takes. */
  batch?: number;
  leaseMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** After how many tries a row the channel refused is given up. */
  maxRowAttempts?: number;
  /**
   * For tests only: called between the send and the mark. When it throws, the row is left as a process that died
   * there would leave it (sent, leased, not marked), and the turn ends with that error.
   */
  afterSend?: (row: OutboxRow) => void | Promise<void>;
};

export type TickResult = { sent: number; failed: number; retried: number; skipped: number; deferred: number; notified: number };

export type OutboxWorker = {
  /** One turn: sends what is due now, lane by lane, until nothing more is; then the notifications. One turn at a time. */
  tick(): Promise<TickResult>;
  /** Looks at the queue every `everyMs` milliseconds from now on. */
  start(everyMs?: number): void;
  /** Stops the timer and waits for the turn that is under way. */
  stop(): Promise<void>;
};

export const OUTBOX_EVERY_MS = 3_000;
export const OUTBOX_LEASE_MS = 120_000;
export const OUTBOX_BASE_BACKOFF_MS = 15_000;
export const OUTBOX_MAX_BACKOFF_MS = 15 * 60_000;
export const OUTBOX_MAX_ROW_ATTEMPTS = 5;
/** A turn does not go on for ever: what is left is taken by the next one. */
const MAX_ROUNDS = 500;

/** The wait before the next try after `attempts` tries: 15 s, 30 s, 1 min, ... 15 min at most. */
export function backoffMs(attempts: number, baseMs = OUTBOX_BASE_BACKOFF_MS, maxMs = OUTBOX_MAX_BACKOFF_MS): number {
  const doubled = baseMs * 2 ** Math.min(Math.max(attempts, 1) - 1, 20);
  return Math.min(maxMs, doubled);
}

type ClaimedRow = { id: string; company_id: string; channel: MirrorChannelName; event: OutboxEvent; document_id: string | null; trip_id: string | null; attachment_id: string | null; attempts: number; created_at: Date };

export function createOutboxWorker(options: OutboxOptions): OutboxWorker {
  const { pool, now, log } = options;
  const batch = options.batch ?? 20;
  const leaseMs = options.leaseMs ?? OUTBOX_LEASE_MS;
  const baseBackoffMs = options.baseBackoffMs ?? OUTBOX_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? OUTBOX_MAX_BACKOFF_MS;
  const maxRowAttempts = options.maxRowAttempts ?? OUTBOX_MAX_ROW_ATTEMPTS;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<TickResult> | null = null;
  let stopped = false;

  /** The heads of the lanes that are due, leased to this worker. One statement, one transaction of its own. */
  const claim = async (at: Date): Promise<OutboxRow[]> => {
    const claimed = await pool.query<ClaimedRow>(
      `WITH heads AS (
         SELECT DISTINCT ON (o.company_id, o.channel) o.id
           FROM outbox_messages o
          WHERE o.status = 'pending' AND o.channel = ANY($3::text[])
          ORDER BY o.company_id, o.channel, o.id
       ), due AS (
         SELECT o.id
           FROM outbox_messages o JOIN heads h ON h.id = o.id
          WHERE o.status = 'pending' AND o.next_try_at <= $1
          ORDER BY o.id
          LIMIT $4
          FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE outbox_messages o
          SET next_try_at = $2, attempts = o.attempts + 1
         FROM due
        WHERE o.id = due.id
       RETURNING o.id, o.company_id, o.channel, o.event, o.document_id, o.trip_id, o.attachment_id, o.attempts, o.created_at`,
      [at, new Date(at.getTime() + leaseMs), [...MIRROR_CHANNEL_NAMES], batch],
    );
    return claimed.rows
      .map((row) => ({ id: row.id, companyId: row.company_id, channel: row.channel, event: row.event, documentId: row.document_id, tripId: row.trip_id, attachmentId: row.attachment_id, attempts: row.attempts, createdAt: row.created_at }))
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  };

  type Outcome = "sent" | "failed" | "retried" | "skipped" | "deferred";

  /** What a failed try leaves behind: another try later, or the row given up. */
  const failed = async (row: OutboxRow, error: unknown, at: Date): Promise<Outcome> => {
    const failure = error instanceof MirrorError ? error : new MirrorError("internal", "row", error instanceof Error ? error.message : "unknown");
    if (failure.scope === "row" && row.attempts >= maxRowAttempts) {
      log.error({ outbox: row.id, channel: row.channel, event: row.event, code: failure.code, attempts: row.attempts, reason: failure.message }, "A row of the mirrors was given up");
      await pool.query("UPDATE outbox_messages SET status = 'failed', last_error = $2 WHERE id = $1 AND status = 'pending'", [row.id, failure.code]);
      return "failed";
    }
    const wait = failure.retryAfterSeconds !== undefined ? Math.max(1, failure.retryAfterSeconds) * 1000 : backoffMs(row.attempts, baseBackoffMs, maxBackoffMs);
    log.warn({ outbox: row.id, channel: row.channel, event: row.event, code: failure.code, attempts: row.attempts, nextInSeconds: Math.round(wait / 1000), reason: failure.message }, "A row of the mirrors was not sent; it will be tried again");
    await pool.query("UPDATE outbox_messages SET next_try_at = $2, last_error = $3 WHERE id = $1 AND status = 'pending'", [row.id, new Date(at.getTime() + wait), failure.code]);
    return "retried";
  };

  const handle = async (row: OutboxRow): Promise<Outcome> => {
    const at = now();
    const channel = options.channels[row.channel] ?? null;
    let ready: boolean;
    try {
      ready = channel !== null && (await channel.ready(row.companyId));
    } catch (error) {
      return failed(row, new MirrorError("internal", "channel", error instanceof Error ? error.message : "unknown"), at);
    }
    if (channel === null || !ready) {
      // Nobody to tell: the whole lane, so nothing of it stays due.
      await pool.query("UPDATE outbox_messages SET status = 'skipped', last_error = 'not_configured' WHERE company_id = $1 AND channel = $2 AND status = 'pending'", [row.companyId, row.channel]);
      return "skipped";
    }
    const wait = channel.waitMs?.(row.companyId, at) ?? 0;
    if (wait > 0) {
      // The lane is paced: the row goes back as it was, and this was no try.
      await pool.query("UPDATE outbox_messages SET next_try_at = $2, attempts = GREATEST(attempts - 1, 0) WHERE id = $1 AND status = 'pending'", [row.id, new Date(at.getTime() + wait)]);
      return "deferred";
    }
    let sent: { externalRef: string | null };
    try {
      sent = await channel.send(row, at);
    } catch (error) {
      return failed(row, error, now());
    }
    await options.afterSend?.(row);
    await pool.query("UPDATE outbox_messages SET status = 'sent', external_ref = $2, sent_at = $3, last_error = NULL WHERE id = $1 AND status = 'pending'", [row.id, sent.externalRef, now()]);
    return "sent";
  };

  const turn = async (): Promise<TickResult> => {
    const result: TickResult = { sent: 0, failed: 0, retried: 0, skipped: 0, deferred: 0, notified: 0 };
    for (let round = 0; round < MAX_ROUNDS && !stopped; round++) {
      const rows = await claim(now());
      if (rows.length === 0) break;
      // The lanes side by side: one that waits for a slow channel does not hold the others.
      const outcomes = await Promise.allSettled(rows.map(handle));
      for (const outcome of outcomes) if (outcome.status === "fulfilled") result[outcome.value] += 1;
      const broken = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      if (broken) throw broken.reason;
    }
    if (options.deliverNotifications && !stopped) result.notified = await options.deliverNotifications(now());
    return result;
  };

  const tick = (): Promise<TickResult> => {
    running ??= turn().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    tick,
    start(everyMs = OUTBOX_EVERY_MS) {
      if (timer || stopped) return;
      timer = setInterval(() => {
        // A turn that outlasts the wait for the next one is not doubled (`tick` answers the one under way).
        tick().catch((error: unknown) => log.error({ reason: error instanceof Error ? error.message : "unknown" }, "The queue of the mirrors could not be worked through"));
      }, everyMs);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await running?.catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// What the settings and the admin do to the queue

type Queryable = pg.Pool | pg.PoolClient;

/**
 * A channel has just been configured for a company (a group bound, a sheet named): what is still pending from before
 * is not sent, or years of events would land in a new group at once. Call it in the transaction that writes the
 * setting. Answers how many rows were skipped.
 */
export async function skipPending(client: pg.PoolClient, companyId: string | number, channel: MirrorChannelName): Promise<number> {
  const skipped = await client.query("UPDATE outbox_messages SET status = 'skipped', last_error = 'before_configured' WHERE company_id = $1 AND channel = $2 AND status = 'pending'", [companyId, channel]);
  return skipped.rowCount ?? 0;
}

/** The admin sends again what was given up: the failed rows of a channel are due at once. Answers how many. */
export async function requeueFailed(db: Queryable, companyId: string | number, channel: MirrorChannelName, at: Date): Promise<number> {
  const requeued = await db.query("UPDATE outbox_messages SET status = 'pending', next_try_at = $3, last_error = NULL WHERE company_id = $1 AND channel = $2 AND status = 'failed'", [companyId, channel, at]);
  return requeued.rowCount ?? 0;
}

/** The admin sends what was skipped: the skipped rows of a channel written at `since` or later are due at once. Answers how many. */
export async function requeueSkipped(db: Queryable, companyId: string | number, channel: MirrorChannelName, since: Date, at: Date): Promise<number> {
  const requeued = await db.query("UPDATE outbox_messages SET status = 'pending', next_try_at = $4, last_error = NULL WHERE company_id = $1 AND channel = $2 AND status = 'skipped' AND created_at >= $3", [companyId, channel, since, at]);
  return requeued.rowCount ?? 0;
}

/**
 * The queue of a channel as the admin is shown it. `problem` is why the channel is held up right now: the code of
 * the last failure of the row at the head of its lane (null: nothing is held up). `oldestFailure` is the oldest row
 * that failed and has not been sent since, given up or still being tried.
 */
export type QueueStatus = {
  lastSuccessAt: string | null;
  pending: number;
  failed: number;
  skipped: number;
  skippedSince: string | null;
  problem: string | null;
  oldestFailure: { at: string; code: string; status: "pending" | "failed" } | null;
};

export async function queueStatus(db: Queryable, companyId: string | number, channel: MirrorChannelName): Promise<QueueStatus> {
  const counted = await db.query<{ pending: number; failed: number; skipped: number; skipped_since: Date | null }>(
    `SELECT (count(*) FILTER (WHERE status = 'pending'))::int AS pending,
            (count(*) FILTER (WHERE status = 'failed'))::int AS failed,
            (count(*) FILTER (WHERE status = 'skipped'))::int AS skipped,
            min(created_at) FILTER (WHERE status = 'skipped') AS skipped_since
       FROM outbox_messages
      WHERE company_id = $1 AND channel = $2 AND status <> 'sent'`,
    [companyId, channel],
  );
  const last = await db.query<{ at: Date | null }>("SELECT max(sent_at) AS at FROM outbox_messages WHERE company_id = $1 AND channel = $2 AND status = 'sent'", [companyId, channel]);
  const head = await db.query<{ last_error: string | null }>("SELECT last_error FROM outbox_messages WHERE company_id = $1 AND channel = $2 AND status = 'pending' ORDER BY id LIMIT 1", [companyId, channel]);
  const oldest = await db.query<{ created_at: Date; last_error: string; status: "pending" | "failed" }>(
    "SELECT created_at, last_error, status FROM outbox_messages WHERE company_id = $1 AND channel = $2 AND status IN ('pending', 'failed') AND last_error IS NOT NULL ORDER BY id LIMIT 1",
    [companyId, channel],
  );
  const counts = counted.rows[0]!;
  return {
    lastSuccessAt: last.rows[0]?.at?.toISOString() ?? null,
    pending: counts.pending,
    failed: counts.failed,
    skipped: counts.skipped,
    skippedSince: counts.skipped_since?.toISOString() ?? null,
    problem: head.rows[0]?.last_error ?? null,
    oldestFailure: oldest.rows[0] ? { at: oldest.rows[0].created_at.toISOString(), code: oldest.rows[0].last_error, status: oldest.rows[0].status } : null,
  };
}
