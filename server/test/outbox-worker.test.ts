import { Writable } from "node:stream";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import type { Company } from "./helpers/advances.js";
import { deliver, photo, update } from "./helpers/bot.js";
import { get, postJson } from "./helpers/http.js";
import { NOON, TODAY, mirrorsKit } from "./helpers/mirrors.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";
import { MirrorError, OUTBOX_LEASE_MS, backoffMs, createOutboxWorker, type MirrorChannel, type OutboxRow, type OutboxWorker } from "../src/outbox.js";

/**
 * The worker of the queue of the mirrors: the order of a lane, claiming under two workers, a process that dies
 * between the send and the mark, the waits between tries, a channel that is not configured, what the admin sends
 * again, and that no transaction is open while the network is talked to. The rows are written by the real forms; the
 * channels are stubs here where the test is about the queue itself, and the real ones (against the stubs of Telegram
 * and Google) where it is about what a channel does with a second try.
 */
describe("the worker of the queue of the mirrors", () => {
  let app: TestApp;
  let kit: ReturnType<typeof mirrorsKit>;
  let pool: pg.Pool;
  const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet } as unknown as FastifyBaseLogger;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = mirrorsKit(app);
    pool = new pg.Pool({ connectionString: app.databaseUrl, max: 12 });
    pool.on("error", () => {});
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  beforeEach(async () => {
    app.telegram.reset();
    app.telegram.down(false);
    app.google.reset();
    app.setNow(NOON);
    // Every test has a company of its own; what the others left is not this test's to send.
    await app.query("UPDATE outbox_messages SET status = 'skipped', last_error = 'before_test' WHERE status = 'pending'");
    await app.query("UPDATE notifications SET status = 'failed', error = 'obsolete' WHERE status = 'pending'");
  });

  /** A channel that takes everything and remembers the order. */
  const recorder = (options: { ready?: (companyId: string) => boolean; slowMs?: number; fail?: (row: OutboxRow) => MirrorError | null } = {}) => {
    const taken: OutboxRow[] = [];
    const channel: MirrorChannel = {
      ready: async (companyId) => options.ready?.(companyId) ?? true,
      async send(row) {
        if (options.slowMs) await new Promise((resolve) => setTimeout(resolve, options.slowMs));
        const failure = options.fail?.(row) ?? null;
        if (failure) throw failure;
        taken.push(row);
        return { externalRef: `ref-${row.id}` };
      },
    };
    return { channel, taken };
  };

  /** A worker of its own over the database of the app, with a clock the test moves. */
  const worker = (channels: { telegram?: MirrorChannel | null; sheets?: MirrorChannel | null }, clock: { at: Date } = { at: NOON }, extra: Partial<Parameters<typeof createOutboxWorker>[0]> = {}): OutboxWorker =>
    createOutboxWorker({ pool, now: () => clock.at, log: quiet, channels: { telegram: channels.telegram ?? null, sheets: channels.sheets ?? null }, ...extra });

  const seqOf = async (documentId: string): Promise<number> => Number((await app.query<{ seq: string }>("SELECT seq::text AS seq FROM documents WHERE id = $1", [documentId]))[0]!.seq);

  describe("the order of a lane", () => {
    it("sends the 'created' of a document before its 'hidden' and its 'proof_added', and the documents of a truck in the order of their seq", async () => {
      const company = await kit.newCompany("Order");
      const driver = await kit.onRoad(company, "Порядок");
      const [diesel, food] = [await kit.categoryId(company, "Дизель"), await kit.categoryId(company, "Питание")];
      await kit.settle(company.id);
      await kit.issued(company, driver, { tripId: driver.tripId });
      const fuel = await kit.spend(driver, diesel, { amountMinor: "10000", litersMilli: "50000", odometerKm: 100100 });
      expect((await deliver(app, update({ from: driver.telegramId }, photo("order-photo")))).status).toBe(200);
      const meal = await kit.spend(driver, food);
      const corrected = kit.expenseEdit(meal, { amountMinor: "1200" });
      await kit.ok(await kit.putExpense(driver.cookie, meal.id, corrected));
      await kit.ok(await kit.cancelExpense(driver.cookie, fuel.id, fuel.documentId));
      await kit.ok(await kit.closeMine(driver.cookie));

      const { channel, taken } = recorder();
      await worker({ telegram: channel }).tick();

      const told = taken.map((row) => `${row.event}:${row.documentId ?? `trip-${row.tripId}`}`);
      const at = (event: string, id: string) => told.indexOf(`${event}:${id}`);
      expect(told).toHaveLength(9);
      expect(at("created", fuel.documentId)).toBeLessThan(at("proof_added", fuel.documentId));
      expect(at("created", fuel.documentId)).toBeLessThan(at("hidden", fuel.documentId));
      expect(at("proof_added", fuel.documentId)).toBeLessThan(at("hidden", fuel.documentId));
      // A correction: the old version is hidden, then the new one is told; both after the old one was told.
      expect(at("created", meal.documentId)).toBeLessThan(at("hidden", meal.documentId));
      expect(at("hidden", meal.documentId)).toBeLessThan(at("created", corrected.documentId));
      expect(told.at(-1)).toBe(`trip_closed:trip-${driver.tripId}`);
      // The documents of the truck, by their seq: the "created" rows go out in the order the documents were written.
      const seqs = [];
      for (const row of taken.filter((item) => item.event === "created")) seqs.push(await seqOf(row.documentId!));
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(seqs).toHaveLength(5);
      // Each got what the channel called it.
      const rows = await kit.outbox(company.id, "telegram");
      expect(rows.filter((row) => row.status === "sent").map((row) => row.ref)).toEqual(taken.map((row) => `ref-${row.id}`));
    });

    it("holds the rows behind a row that failed until it is sent, and does not hold another channel or another company", async () => {
      const [company, other] = [await kit.newCompany("Hold"), await kit.newCompany("Hold other")];
      await kit.settle(company.id);
      await kit.settle(other.id);
      const first = await kit.cashMove(company, "contributions");
      await kit.cashMove(company, "contributions");
      await kit.cashMove(other, "contributions");
      const clock = { at: NOON };
      let broken = true;
      const telegram = recorder({ fail: (row) => (broken && row.documentId === first.id ? new MirrorError("unreachable", "channel") : null) });
      const sheets = recorder();
      const own = worker({ telegram: telegram.channel, sheets: sheets.channel }, clock);

      await own.tick();
      // The lane of the company in Telegram waits behind its head; the sheet got both, the other company its own.
      expect(telegram.taken.map((row) => row.companyId)).toEqual([String(other.id)]);
      expect(sheets.taken).toHaveLength(3);
      expect((await kit.outbox(company.id, "telegram")).slice(-2)).toMatchObject([{ status: "pending", error: "unreachable", attempts: 1 }, { status: "pending", error: null, attempts: 0 }]);

      broken = false;
      await own.tick();
      // Not due yet: nothing moves.
      expect(telegram.taken).toHaveLength(1);
      clock.at = new Date(NOON.getTime() + 15_000);
      await own.tick();
      expect(telegram.taken.slice(1).map((row) => row.documentId)).toEqual([first.id, expect.any(String)]);
      expect((await kit.outbox(company.id, "telegram")).slice(-2)).toMatchObject([{ status: "sent", error: null, attempts: 2 }, { status: "sent", attempts: 1 }]);
    });
  });

  describe("two workers", () => {
    it("send every row once and lose none, each lane in its order", async () => {
      const companies: Company[] = [];
      for (let index = 0; index < 3; index++) companies.push(await kit.newCompany(`Twin ${index}`));
      for (const company of companies) await kit.settle(company.id);
      const ids = new Map<number, string[]>();
      for (let round = 0; round < 12; round++) {
        for (const company of companies) {
          const move = await kit.cashMove(company, "contributions", { amountMinor: String(100 + round) });
          ids.set(company.id, [...(ids.get(company.id) ?? []), move.id]);
        }
      }
      // Two processes: each a worker with a pool of its own, the same slow channels behind both.
      const second = new pg.Pool({ connectionString: app.databaseUrl, max: 6 });
      try {
        const telegram = recorder({ slowMs: 3 });
        const sheets = recorder({ slowMs: 2 });
        const one = worker({ telegram: telegram.channel, sheets: sheets.channel });
        const two = createOutboxWorker({ pool: second, now: () => NOON, log: quiet, channels: { telegram: telegram.channel, sheets: sheets.channel }, batch: 2 });
        const results = await Promise.all([one.tick(), two.tick(), one.tick(), two.tick()]);
        // Whatever a worker left when the other held the head of a lane.
        await one.tick();
        await two.tick();

        for (const taken of [telegram.taken, sheets.taken]) {
          expect(taken).toHaveLength(36);
          expect(new Set(taken.map((row) => row.id)).size).toBe(36);
          for (const company of companies) expect(taken.filter((row) => row.companyId === String(company.id)).map((row) => row.documentId)).toEqual(ids.get(company.id));
        }
        // Both took part.
        expect(results.reduce((sum, result) => sum + result.sent, 0)).toBeGreaterThan(0);
        for (const company of companies) {
          const rows = await kit.outbox(company.id);
          expect(rows.filter((row) => row.error !== "before_test").map((row) => [row.status, row.attempts])).toEqual(Array.from({ length: 24 }, () => ["sent", 1]));
        }
      } finally {
        await second.end();
      }
    });
  });

  describe("a process that dies between the send and the mark", () => {
    it("leaves the row leased and unmarked; when the lease runs out it is sent again: Telegram shows the message twice, the sheet has one row", async () => {
      let dying = true;
      const crashing = await startTestApp({
        outboxAfterSend: () => {
          if (dying) throw new Error("the process died here");
        },
      });
      try {
        crashing.setNow(NOON);
        const own = mirrorsKit(crashing);
        const company = await own.newCompany("Crash");
        const chatId = await own.bind(company);
        const sheetId = await own.nameSheet(company);
        await own.settle(company.id);
        const move = await own.cashMove(company, "contributions");
        crashing.telegram.reset();

        await expect(crashing.outbox.tick()).rejects.toThrow("the process died here");
        // Both channels took the event, and neither row says so.
        expect(own.groupSent(chatId)).toHaveLength(1);
        expect(crashing.google.rows(sheetId)!.filter((row) => row.at(-1) === move.id)).toHaveLength(1);
        const left = await crashing.query<{ status: string; attempts: number; leased: Date; ref: string | null }>("SELECT status, attempts, next_try_at AS leased, external_ref AS ref FROM outbox_messages o WHERE company_id = $1 AND status = 'pending' ORDER BY o.id", [company.id]);
        const lease = new Date(NOON.getTime() + OUTBOX_LEASE_MS);
        expect(left).toEqual([
          { status: "pending", attempts: 1, leased: lease, ref: null },
          { status: "pending", attempts: 1, leased: lease, ref: null },
        ]);

        // The process is up again. Under the lease nothing is touched.
        dying = false;
        crashing.setNow(new Date(NOON.getTime() + OUTBOX_LEASE_MS - 1_000));
        expect(await crashing.outbox.tick()).toMatchObject({ sent: 0 });
        crashing.setNow(new Date(NOON.getTime() + OUTBOX_LEASE_MS));
        expect(await crashing.outbox.tick()).toMatchObject({ sent: 2 });

        // At least once: Telegram cannot be asked whether it has the message, so the group reads it twice.
        expect(own.groupSent(chatId).map((item) => item.text)).toEqual([own.groupSent(chatId)[0]!.text, own.groupSent(chatId)[0]!.text]);
        // The sheet is asked for the id of the record on a second try: one row.
        const rows = crashing.google.rows(sheetId)!;
        expect(rows.filter((row) => row.at(-1) === move.id)).toHaveLength(1);
        expect((await own.outbox(company.id)).slice(-2)).toMatchObject([
          { channel: "telegram", status: "sent", attempts: 2 },
          { channel: "sheets", status: "sent", attempts: 2, ref: String(rows.findIndex((row) => row.at(-1) === move.id) + 1) },
        ]);
      } finally {
        await crashing.close();
      }
    });
  });

  describe("the waits between tries", () => {
    it("are 15 seconds, then twice as long each time, 15 minutes at most", () => {
      expect([1, 2, 3, 4, 5, 6, 7, 8, 30].map((attempts) => backoffMs(attempts) / 1000)).toEqual([15, 30, 60, 120, 240, 480, 900, 900, 900]);
    });

    it("a channel in trouble is tried again for ever by that schedule, and its row is never given up", async () => {
      const company = await kit.newCompany("Backoff");
      await kit.settle(company.id);
      await kit.cashMove(company, "contributions");
      const clock = { at: NOON };
      let tries = 0;
      const telegram = recorder({
        fail: () => {
          tries += 1;
          return new MirrorError("unreachable", "channel");
        },
      });
      const own = worker({ telegram: telegram.channel, sheets: recorder().channel }, clock);
      const waits: number[] = [];
      for (let attempt = 1; attempt <= 9; attempt++) {
        await own.tick();
        expect(tries).toBe(attempt);
        const row = (await app.query<{ status: string; attempts: number; next: Date; error: string }>("SELECT status, attempts, next_try_at AS next, last_error AS error FROM outbox_messages WHERE company_id = $1 AND channel = 'telegram' AND status = 'pending'", [company.id]))[0]!;
        expect(row).toMatchObject({ status: "pending", attempts: attempt, error: "unreachable" });
        waits.push((row.next.getTime() - clock.at.getTime()) / 1000);
        // A second before it is due nothing is tried.
        clock.at = new Date(row.next.getTime() - 1_000);
        await own.tick();
        expect(tries).toBe(attempt);
        clock.at = row.next;
      }
      expect(waits).toEqual([15, 30, 60, 120, 240, 480, 900, 900, 900]);
    });

    it("a row its channel refuses is given up after five tries, with the code, and the lane goes on", async () => {
      const company = await kit.newCompany("Give up");
      await kit.settle(company.id);
      const bad = await kit.cashMove(company, "contributions");
      const good = await kit.cashMove(company, "contributions");
      const clock = { at: NOON };
      const telegram = recorder({ fail: (row) => (row.documentId === bad.id ? new MirrorError("refused", "row") : null) });
      const own = worker({ telegram: telegram.channel, sheets: recorder().channel }, clock);
      for (let attempt = 1; attempt <= 5; attempt++) {
        await own.tick();
        clock.at = new Date(clock.at.getTime() + 900_000);
      }
      const rows = (await kit.outbox(company.id, "telegram")).slice(-2);
      expect(rows).toMatchObject([
        { document_id: bad.id, status: "failed", error: "refused", attempts: 5 },
        { document_id: good.id, status: "sent", attempts: 1 },
      ]);
      expect(telegram.taken.map((row) => row.documentId)).toEqual([good.id]);
      // A failure that is not the channel's word (a fault of the server) is the row's too.
      const third = await kit.cashMove(company, "contributions");
      const faulty = worker({ telegram: { ready: async () => true, send: async () => Promise.reject(new TypeError("a bug")) }, sheets: recorder().channel }, clock);
      await faulty.tick();
      expect((await kit.outbox(company.id, "telegram")).at(-1)).toMatchObject({ document_id: third.id, status: "pending", error: "internal", attempts: 1 });
    });

    it("an answer that is not the channel's own (the page of a gateway, an answer that broke off) is the channel's trouble: the row waits and is never given up", async () => {
      const company = await kit.newCompany("Gateway");
      await kit.bind(company);
      await kit.nameSheet(company);
      await kit.settle(company.id);
      const move = await kit.cashMove(company, "contributions");
      const [telegram, google] = [app.telegram.fetch, app.google.fetch];
      // Something between the server and the channel answers in its place: a page, with a status that says success.
      const page = async () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 200, headers: { "content-type": "text/html" } });
      // And an answer whose body breaks off before its end.
      const broken = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"ok":true,"result":{"mess'));
              controller.error(new TypeError("terminated"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      try {
        for (let attempt = 1; attempt <= 8; attempt++) {
          app.telegram.fetch = attempt % 2 ? page : broken;
          app.google.fetch = (input, init) => (String(input).includes("/token") ? google.call(app.google, input, init) : attempt % 2 ? page() : broken());
          app.setNow(new Date(NOON.getTime() + attempt * 900_000));
          expect(await app.outbox.tick()).toMatchObject({ sent: 0, failed: 0, retried: 2 });
          expect((await kit.outbox(company.id)).filter((row) => row.document_id === move.id)).toMatchObject([
            { channel: "telegram", status: "pending", error: "unreachable", attempts: attempt },
            { channel: "sheets", status: "pending", error: "unreachable", attempts: attempt },
          ]);
        }
      } finally {
        app.telegram.fetch = telegram;
        app.google.fetch = google;
      }
      // The way is clear again: both go out, and the sheet has the record once.
      app.setNow(new Date(NOON.getTime() + 10 * 900_000));
      expect(await app.outbox.tick()).toMatchObject({ sent: 2, failed: 0, retried: 0 });
      expect((await kit.outbox(company.id)).filter((row) => row.document_id === move.id).map((row) => row.status)).toEqual(["sent", "sent"]);
    });

    it("waits as long as the channel asks when it says how long (retry_after), not by the schedule", async () => {
      const company = await kit.newCompany("Retry after");
      await kit.settle(company.id);
      await kit.cashMove(company, "contributions");
      const clock = { at: NOON };
      let asked = false;
      const telegram = recorder({
        fail: () => {
          if (asked) return null;
          asked = true;
          return new MirrorError("rate_limited", "channel", "slow down", 47);
        },
      });
      const own = worker({ telegram: telegram.channel, sheets: recorder().channel }, clock);
      await own.tick();
      const next = (await app.query<{ next: Date }>("SELECT next_try_at AS next FROM outbox_messages WHERE company_id = $1 AND channel = 'telegram' AND status = 'pending'", [company.id]))[0]!.next;
      expect(next.getTime() - NOON.getTime()).toBe(47_000);
      clock.at = new Date(NOON.getTime() + 46_000);
      await own.tick();
      expect(telegram.taken).toEqual([]);
      clock.at = next;
      await own.tick();
      expect(telegram.taken).toHaveLength(1);
    });

    it("a lane that is paced gets its row back, not counted as a try", async () => {
      const company = await kit.newCompany("Paced lane");
      await kit.settle(company.id);
      await kit.cashMove(company, "contributions");
      const clock = { at: NOON };
      const telegram = recorder();
      let waitMs = 4_000;
      const own = worker({ telegram: { ...telegram.channel, waitMs: () => waitMs }, sheets: recorder().channel }, clock);
      expect(await own.tick()).toMatchObject({ deferred: 1, sent: 1 });
      const row = (await app.query<{ attempts: number; next: Date }>("SELECT attempts, next_try_at AS next FROM outbox_messages WHERE company_id = $1 AND channel = 'telegram' AND status = 'pending'", [company.id]))[0]!;
      expect(row.attempts).toBe(0);
      expect(row.next.getTime() - NOON.getTime()).toBe(4_000);
      waitMs = 0;
      clock.at = row.next;
      await own.tick();
      expect((await kit.outbox(company.id, "telegram")).at(-1)).toMatchObject({ status: "sent", attempts: 1 });
    });
  });

  describe("a channel that is not configured", () => {
    it("marks the rows of its lane skipped, with the reason, and does not look at them again", async () => {
      const company = await kit.newCompany("Unconfigured");
      await kit.settle(company.id);
      for (let index = 0; index < 4; index++) await kit.cashMove(company, "contributions");
      // No group is bound and no sheet is named: the real channels of the app.
      expect(await app.outbox.tick()).toMatchObject({ sent: 0 });
      const rows = (await kit.outbox(company.id)).filter((row) => row.error !== "before_test");
      expect(rows).toHaveLength(8);
      expect(rows.every((row) => row.status === "skipped" && row.error === "not_configured" && row.ref === null)).toBe(true);
      expect(app.telegram.calls).toEqual([]);
      expect(app.google.calls).toEqual([]);
      // Nothing of it is due any more, at any time.
      app.setNow(new Date(NOON.getTime() + 24 * 60 * 60 * 1000));
      expect(await app.outbox.tick()).toEqual({ sent: 0, failed: 0, retried: 0, skipped: 0, deferred: 0, notified: 0 });
      expect(await kit.count("outbox_messages WHERE company_id = $1 AND status = 'pending'", [company.id])).toBe(0);
      const status = await kit.ok<{ telegram: Record<string, unknown>; sheets: Record<string, unknown> }>(await get(app, "/api/mirrors/status", company.admin));
      expect(status.telegram).toMatchObject({ configured: false, botConfigured: true, groupBound: false, pending: 0, failed: 0, skipped: 4, problem: null, oldestFailure: null, lastSuccessAt: null });
      expect(status.sheets).toMatchObject({ configured: false, keyConfigured: true, sheetNamed: false, skipped: 4 });
    });

    it("is not configured without a bot or without the key of a service account, whatever the settings of the company name", async () => {
      const bare = await startTestApp({ telegramBotToken: null, google: false, devLogin: true });
      try {
        bare.setNow(NOON);
        const own = mirrorsKit(bare);
        const company = await own.newCompany("Bare");
        await bare.query("UPDATE company_settings SET telegram_group_id = -1009990001, google_sheet_id = '1BareSheetIdThatNobodyCanWrite_000' WHERE company_id = $1", [company.id]);
        await own.cashMove(company, "contributions");
        await bare.outbox.tick();
        expect((await own.outbox(company.id)).map((row) => [row.status, row.error])).toEqual([
          ["skipped", "not_configured"],
          ["skipped", "not_configured"],
        ]);
        const status = await own.ok<{ telegram: Record<string, unknown>; sheets: Record<string, unknown> }>(await get(bare, "/api/mirrors/status", company.admin));
        expect(status.telegram).toMatchObject({ configured: false, botConfigured: false, groupBound: true });
        expect(status.sheets).toMatchObject({ configured: false, keyConfigured: false, sheetNamed: true, serviceAccountEmail: null });
      } finally {
        await bare.close();
      }
    });

    it("sends what was skipped only when the admin asks, and only from the day he names", async () => {
      const company = await kit.newCompany("Send skipped");
      await kit.settle(company.id);
      // Three days of events, none of them sent: no group was bound.
      const moves: Array<{ id: string }> = [];
      for (const day of ["2026-11-24", "2026-11-25", "2026-11-26"]) {
        // The moment of writing is what "since" goes by: the clock of the app is moved to noon of each day.
        app.setNow(new Date(`${day}T07:00:00Z`));
        moves.push(await kit.cashMove(company, "contributions", { docDate: "2026-11-24" }));
      }
      // And one just after midnight in Tashkent on the 25th: 19:00 UTC of the 24th.
      app.setNow(new Date("2026-11-24T19:00:00Z"));
      const early = await kit.cashMove(company, "contributions", { docDate: "2026-11-24" });
      app.setNow(NOON);
      const chatId = await kit.bind(company);
      app.telegram.reset();
      await app.outbox.tick();
      expect(kit.groupSent(chatId)).toEqual([]);
      expect((await kit.outbox(company.id, "telegram")).filter((row) => row.error === "before_configured")).toHaveLength(4);
      const status = await kit.ok<{ telegram: { skipped: number; skippedSince: string } }>(await get(app, "/api/mirrors/status", company.admin));
      expect(status.telegram).toMatchObject({ configured: true, skipped: expect.any(Number), skippedSince: expect.any(String) });

      // From the 25th: the two of the 25th (the one just after midnight too) and the one of the 26th, in their order.
      expect(await kit.ok(await postJson(app, "/api/mirrors/send-skipped", { channel: "telegram", since: "2026-11-25" }, company.admin))).toEqual({ requeued: 3 });
      await app.outbox.tick();
      const rows = await kit.outbox(company.id, "telegram");
      // In the order they were written down (the one just after midnight was recorded last).
      expect(rows.filter((row) => row.status === "sent").map((row) => row.document_id)).toEqual([moves[1]!.id, moves[2]!.id, early.id]);
      expect(rows.find((row) => row.document_id === moves[0]!.id)).toMatchObject({ status: "skipped", error: "before_configured" });
      expect(kit.groupSent(chatId)).toHaveLength(3);
      // Asked again, there is nothing left from that day; the sheet was not asked for.
      expect(await kit.ok(await postJson(app, "/api/mirrors/send-skipped", { channel: "telegram", since: "2026-11-25" }, company.admin))).toEqual({ requeued: 0 });
      expect((await kit.outbox(company.id, "sheets")).every((row) => row.status === "skipped")).toBe(true);
    });
  });

  describe("what failed", () => {
    it("is shown to the admin with its code, and sent again when he asks", async () => {
      const company = await kit.newCompany("Failed");
      const chatId = await kit.bind(company);
      await kit.settle(company.id);
      await kit.cashMove(company, "contributions");
      await app.outbox.tick();
      const move = await kit.cashMove(company, "contributions");
      app.telegram.reset();
      // Telegram refuses this very message, every time: a row's own failure.
      app.telegram.failNext(400, 5, "Bad Request: message is too long");
      for (let attempt = 0; attempt < 5; attempt++) {
        await app.outbox.tick();
        app.setNow(new Date(NOON.getTime() + (attempt + 1) * 900_000));
      }
      expect((await kit.outbox(company.id, "telegram")).at(-1)).toMatchObject({ document_id: move.id, status: "failed", error: "refused", attempts: 5 });
      const status = await kit.ok<{ telegram: { failed: number; pending: number; problem: string | null; oldestFailure: { code: string; status: string; at: string } | null; lastSuccessAt: string | null } }>(await get(app, "/api/mirrors/status", company.admin));
      expect(status.telegram).toMatchObject({ failed: 1, pending: 0, problem: null, oldestFailure: { code: "refused", status: "failed" }, lastSuccessAt: NOON.toISOString() });

      expect(await kit.ok(await postJson(app, "/api/mirrors/retry", { channel: "telegram" }, company.admin))).toEqual({ requeued: 1 });
      await app.outbox.tick();
      expect((await kit.outbox(company.id, "telegram")).at(-1)).toMatchObject({ status: "sent", error: null, attempts: 6 });
      expect(kit.groupSent(chatId).at(-1)!.text).toContain("Взнос владельца");
      expect(await kit.ok(await postJson(app, "/api/mirrors/retry", { channel: "telegram" }, company.admin))).toEqual({ requeued: 0 });
    });

    it("a group the bot was removed from holds the lane with the code 'forbidden', and the queue catches up when the bot is back", async () => {
      const company = await kit.newCompany("Kicked");
      const chatId = await kit.bind(company);
      await kit.settle(company.id);
      app.telegram.group(chatId)!.botStatus = "kicked";
      await kit.cashMove(company, "contributions");
      await kit.cashMove(company, "contributions");
      await app.outbox.tick();
      const status = await kit.ok<{ telegram: { problem: string; pending: number; failed: number; oldestFailure: { code: string; status: string } } }>(await get(app, "/api/mirrors/status", company.admin));
      expect(status.telegram).toMatchObject({ problem: "forbidden", pending: 2, failed: 0, oldestFailure: { code: "forbidden", status: "pending" } });
      // A day later it is still tried, and never given up.
      for (let hour = 1; hour <= 24; hour++) {
        app.setNow(new Date(NOON.getTime() + hour * 3_600_000));
        await app.outbox.tick();
      }
      expect((await kit.outbox(company.id, "telegram")).slice(-2).map((row) => row.status)).toEqual(["pending", "pending"]);
      app.telegram.group(chatId)!.botStatus = "administrator";
      app.setNow(new Date(NOON.getTime() + 26 * 3_600_000));
      await app.outbox.tick();
      expect((await kit.outbox(company.id, "telegram")).slice(-2).map((row) => row.status)).toEqual(["sent", "sent"]);
    });
  });

  describe("the network and the database", () => {
    it("holds no transaction open while a channel is slow, and the requests that record money do not wait for it", async () => {
      const company = await kit.newCompany("Slow");
      const chatId = await kit.bind(company);
      const sheetId = await kit.nameSheet(company);
      const driver = await kit.onRoad(company, "Быстрый");
      const food = await kit.categoryId(company, "Питание");
      await kit.settle(company.id);
      await kit.issued(company, driver, { tripId: driver.tripId });
      const meal = await kit.spend(driver, food);
      app.telegram.reset();
      app.telegram.delay(2_000);
      app.google.delay(2_000);
      try {
        const turning = app.outbox.tick();
        // The worker is inside its first calls to Telegram and Google now.
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(app.telegram.calls.length + app.google.calls.length).toBe(0);
        const open = await app.query<{ state: string; query: string }>(
          "SELECT state, query FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid() AND (state LIKE 'idle in transaction%' OR xact_start IS NOT NULL)",
        );
        expect(open).toEqual([]);
        // Nothing of the queue is locked either: the very rows being sent can be read and written by anybody.
        const started = Date.now();
        // The driver corrects and cancels the very expense whose message is on its way, and records another.
        const edit = kit.expenseEdit(meal, { amountMinor: "1100" });
        await kit.ok(await kit.putExpense(driver.cookie, meal.id, edit));
        await kit.ok(await kit.cancelExpense(driver.cookie, meal.id, edit.documentId));
        await kit.spend(driver, food);
        await kit.ok(await kit.closeMine(driver.cookie));
        await kit.cashMove(company, "contributions");
        const took = Date.now() - started;
        expect(took).toBeLessThan(1_500);
        // The first calls have not come back yet: the requests did not wait for them.
        expect(kit.groupSent(chatId)).toEqual([]);
        // The calls that are under way take their time; the ones after them do not.
        app.telegram.delay(0);
        app.google.delay(0);
        await turning;
      } finally {
        app.telegram.delay(0);
        app.google.delay(0);
      }
      await app.outbox.tick();
      expect((await kit.outbox(company.id)).filter((row) => row.status === "pending")).toEqual([]);
      expect(app.google.rows(sheetId)!.length).toBeGreaterThan(5);
    }, 60_000);

    it("a database that fails under the worker fails the turn, not the server; the next turn goes on", async () => {
      const company = await kit.newCompany("Broken pool");
      await kit.settle(company.id);
      await kit.cashMove(company, "contributions");
      const closed = new pg.Pool({ connectionString: app.databaseUrl });
      await closed.end();
      const own = createOutboxWorker({ pool: closed, now: () => NOON, log: quiet, channels: { telegram: recorder().channel, sheets: recorder().channel } });
      await expect(own.tick()).rejects.toThrow();
      // The same rows, a working pool: taken as if nothing had happened.
      const telegram = recorder();
      await worker({ telegram: telegram.channel, sheets: recorder().channel }).tick();
      expect(telegram.taken).toHaveLength(1);
    });
  });

  describe("the timer", () => {
    it("does not run in an app that did not ask for it: nothing is sent until the test turns the worker", async () => {
      const company = await kit.newCompany("No timer");
      const chatId = await kit.bind(company);
      await kit.settle(company.id);
      app.telegram.reset();
      await kit.cashMove(company, "contributions");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(kit.groupSent(chatId)).toEqual([]);
      expect((await kit.outbox(company.id, "telegram")).at(-1)).toMatchObject({ status: "pending", attempts: 0 });
      await app.outbox.tick();
      expect(kit.groupSent(chatId)).toHaveLength(1);
    });

    it("looks at the queue by itself when asked, one turn at a time, and stops when the app closes", async () => {
      const logged: string[] = [];
      const logStream = new Writable({
        write(chunk, _encoding, done) {
          logged.push(String(chunk));
          done();
        },
      });
      const timed = await startTestApp({ outboxWorker: { everyMs: 20 }, logStream });
      const own = mirrorsKit(timed);
      const company = await own.newCompany("Timer");
      const chatId = await own.bind(company);
      timed.telegram.reset();
      await own.cashMove(company, "contributions");
      const until = Date.now() + 5_000;
      while (own.groupSent(chatId).length === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(own.groupSent(chatId)).toHaveLength(1);
      // A turn that is under way when the app closes is waited for, and no turn starts after it.
      timed.telegram.delay(150);
      await own.cashMove(company, "contributions");
      await new Promise((resolve) => setTimeout(resolve, 60));
      await timed.close();
      const calls = timed.telegram.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(timed.telegram.calls.length).toBe(calls);
      expect(logged.join("")).not.toContain("could not be worked through");
    });
  });

  it("uses the day of the test for nothing but the clock: TODAY is the business day of NOON", () => {
    expect(TODAY).toBe("2026-11-26");
  });
});
