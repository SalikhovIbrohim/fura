import { Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NOON, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { TEST_BOT_TOKEN, TEST_WEBHOOK_SECRET, TINY_JPEG, TINY_PNG, deliver, photo, update, video, videoNote } from "./helpers/bot.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import type { ExpenseBody, MyExpense } from "./helpers/spending.js";
import { TEST_WEBHOOK_URL, startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The proofs of expenses: the bot asks a driver for what the category of his expense wants, takes the photo, the
 * video or the video note he sends, and the owner sees it. Telegram is a stub (helpers/bot.ts): what the bot sends
 * goes to it, and what a driver sends to the bot is delivered to the webhook as Telegram would deliver it.
 */
describe("proofs of expenses", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let diesel: number;
  let tyres: number;
  let food: number;
  const logged: string[] = [];
  let people = 0;

  beforeAll(async () => {
    const logStream = new Writable({
      write(chunk, _encoding, done) {
        logged.push(String(chunk));
        done();
      },
    });
    app = await startTestApp({ logStream, telegramBotUsername: "safar_test_bot" });
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Proofs");
    // "Дизель" asks for a photo or a video (and the fuel fields), "Шины" for a photo, "Питание" for nothing.
    [diesel, tyres, food] = [await kit.categoryId(company, "Дизель"), await kit.categoryId(company, "Шины"), await kit.categoryId(company, "Питание")];
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    app.telegram.reset();
    app.telegram.down(false);
  });

  type Attachment = { id: number; kind: string; source: string; sizeBytes: number | null; durationSeconds: number | null; createdAt: string; sentBy: string | null; tooLarge: boolean };

  /** A driver on the road, on a trip of his own. */
  const onRoad = async (name = `Водитель ${++people}`): Promise<Driver & { tripId: number }> => {
    const driver = await kit.newDriver(company, name);
    const trip = await kit.newTrip(company, driver.id);
    return { ...driver, tripId: trip.id };
  };
  const FUEL = { litersMilli: "50000", odometerKm: 1000 };
  /** Fuel for 100.00 dollars: an expense that waits for a photo or a video. */
  const fuel = (driver: Driver, changes: Partial<ExpenseBody> = {}) => kit.spend(driver, diesel, { amountMinor: "10000", ...FUEL, ...changes });
  const mine = async (driver: Driver, id: string): Promise<MyExpense & { proof: string; proofCount: number; botPrompted: boolean }> =>
    (await kit.ok<{ expenses: Array<MyExpense & { proof: string; proofCount: number; botPrompted: boolean }> }>(await get(app, "/api/me/expenses?limit=200", driver.cookie))).expenses.find((expense) => expense.id === id)!;
  const row = async (id: string) => (await app.query<{ proof_status: string; prompt: string | null; document_id: string }>("SELECT proof_status, bot_prompt_message_id::text AS prompt, document_id FROM expenses WHERE id = $1", [id]))[0]!;
  const files = (id: string) =>
    app.query<{ kind: string; file: string; unique_id: string; source: string; chat: string; message: string; sent_by: number; size: string | null; duration: number | null }>(
      "SELECT kind, telegram_file_id AS file, telegram_file_unique_id AS unique_id, source, telegram_chat_id::text AS chat, telegram_message_id::text AS message, sent_by::int AS sent_by, size_bytes::text AS size, duration_seconds AS duration FROM attachments WHERE expense_id = $1 ORDER BY id",
      [id],
    );
  const outbox = (id: string) => app.query<{ channel: string; event: string; document_id: string; attachment: boolean }>("SELECT o.channel, o.event, o.document_id, o.attachment_id IS NOT NULL AS attachment FROM outbox_messages o JOIN attachments a ON a.id = o.attachment_id WHERE a.expense_id = $1 ORDER BY o.attachment_id, o.channel", [id]);
  const sends = async (driver: Driver, content: Record<string, unknown>, extra: { replyTo?: number; mediaGroupId?: string; updateId?: number } = {}) => {
    const response = await deliver(app, update({ from: driver.telegramId, ...extra }, content));
    expect(response.status).toBe(200);
  };
  const lastSaid = () => app.telegram.messages.at(-1)?.text ?? "";
  /** A picture of its own: a real JPEG, with bytes after its end that no other picture of the tests has (the same bytes are the same file). */
  let shots = 0;
  const snap = (bytes = TINY_JPEG) => Buffer.concat([bytes, Buffer.from(`shot-${++shots}`)]);
  const promptOf = async (id: string): Promise<number> => Number((await row(id)).prompt);

  describe("the webhook", () => {
    it("does nothing without Telegram's secret: 401 when it is missing, 403 when it is wrong", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      app.telegram.reset();
      const body = update({ from: driver.telegramId }, photo());

      await kit.refused(await deliver(app, body, null), 401, "unauthorized");
      await kit.refused(await deliver(app, body, "wrong-secret"), 403, "forbidden");
      await kit.refused(await deliver(app, body, `${TEST_WEBHOOK_SECRET}0`), 403, "forbidden");
      await kit.refused(await deliver(app, body, ""), 403, "forbidden");
      // The token of the bot itself is not the secret.
      await kit.refused(await deliver(app, body, TEST_BOT_TOKEN), 403, "forbidden");

      expect(await files(expense.id)).toEqual([]);
      expect((await row(expense.id)).proof_status).toBe("waiting");
      expect(await kit.count("telegram_updates WHERE update_id = $1", [body.update_id])).toBe(0);
      expect(app.telegram.calls).toEqual([]);
    });

    it("takes the secret from TELEGRAM_WEBHOOK_SECRET when it is set, and then the derived one opens nothing", async () => {
      const other = await startTestApp({ telegramWebhookSecret: "a-secret-of-our-own_42" });
      try {
        await kit.refused(await deliver(other, update({ from: 1 }, { text: "hi" })), 403, "forbidden");
        expect((await deliver(other, update({ from: 1 }, { text: "hi" }), "a-secret-of-our-own_42")).status).toBe(200);
      } finally {
        await other.close();
      }
    });

    it("has no secret at all on a server without a bot: every delivery is refused", async () => {
      const other = await startTestApp({ telegramBotToken: null });
      try {
        await kit.refused(await deliver(other, update({ from: 1 }, { text: "hi" })), 401, "unauthorized");
      } finally {
        await other.close();
      }
    });

    it("handles an update once: delivered again, it stores nothing more and says nothing more", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      app.telegram.reset();
      const body = update({ from: driver.telegramId }, photo("redelivered"));

      expect((await deliver(app, body)).status).toBe(200);
      expect(await files(expense.id)).toHaveLength(1);
      expect(app.telegram.messages).toHaveLength(1);
      // Telegram did not get the answer and delivers the same update again, and again.
      expect((await deliver(app, body)).status).toBe(200);
      expect((await deliver(app, body)).status).toBe(200);

      expect(await files(expense.id)).toHaveLength(1);
      expect(app.telegram.messages).toHaveLength(1);
      expect(await outbox(expense.id)).toHaveLength(2);
      expect(await kit.count("telegram_updates WHERE update_id = $1", [body.update_id])).toBe(1);
      // A text delivered twice gets its hint once, too.
      const text = update({ from: driver.telegramId }, { text: "привет" });
      await deliver(app, text);
      await deliver(app, text);
      expect(app.telegram.messages).toHaveLength(2);
    });

    it("refuses a body over the limit, and reads nothing of it", async () => {
      const driver = await onRoad();
      const body = update({ from: driver.telegramId }, { text: "x".repeat(200_000) });

      const response = await deliver(app, body);

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "payload_too_large" });
      expect(await kit.count("telegram_updates WHERE update_id = $1", [body.update_id])).toBe(0);
      expect(app.telegram.calls).toEqual([]);
    });

    it("answers 200 to what it does not understand, and does nothing about it", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      app.telegram.reset();
      const before = await kit.count("telegram_updates");
      for (const body of [
        {},
        [],
        "text",
        42,
        null,
        { update_id: 1 },
        { update_id: "seven", message: {} },
        { update_id: 2, edited_message: { message_id: 1, from: { id: driver.telegramId }, chat: { id: driver.telegramId, type: "private" }, ...photo() } },
        { update_id: 3, callback_query: { id: "1", from: { id: driver.telegramId }, data: "x" } },
        { update_id: 4, my_chat_member: { chat: { id: driver.telegramId, type: "private" } } },
        { update_id: 5, message: { message_id: 1, chat: { id: driver.telegramId, type: "private" } } },
        { update_id: 6, message: { message_id: 1, from: { id: driver.telegramId, is_bot: true }, chat: { id: driver.telegramId, type: "private" }, ...photo() } },
        // The mirror group, later: the bot is a member of it and does not listen to it.
        update({ from: driver.telegramId, chat: { id: -1001234567890, type: "supergroup" } }, photo()),
      ]) {
        const response = await deliver(app, JSON.stringify(body));
        expect(response.status, JSON.stringify(body)).toBe(200);
      }
      expect(await files(expense.id)).toEqual([]);
      expect(app.telegram.calls).toEqual([]);
      expect(await kit.count("telegram_updates")).toBe(before);
    });

    it("is a POST and nothing else: any other method finds no such route, with the secret or without, and does nothing", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      const before = await kit.count("telegram_updates");
      const body = JSON.stringify(update({ from: driver.telegramId }, photo()));

      for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        for (const secret of [TEST_WEBHOOK_SECRET, undefined]) {
          const response = await fetch(`${app.baseUrl}/api/telegram/webhook`, {
            method,
            headers: { "content-type": "application/json", ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}) },
            ...(method === "GET" || method === "HEAD" ? {} : { body }),
          });
          expect([method, response.status]).toEqual([method, 404]);
          if (method !== "HEAD") expect(await response.json()).toEqual({ error: "not_found" });
        }
      }

      expect(await kit.count("telegram_updates")).toBe(before);
      expect(await files(expense.id)).toEqual([]);
    });

    it("drops, with a 200 and without a 5xx, an update whose numbers and names are not what Telegram sends; the next good update is taken", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      const asked = await promptOf(expense.id);
      app.telegram.reset();
      const errorsBefore = logged.filter((line) => line.includes('"level":50')).length;
      const [updatesBefore, filesBefore] = [await kit.count("telegram_updates"), await kit.count("attachments")];
      const me = driver.telegramId;
      /** An update as text, so a number is written exactly as an attacker would write it. */
      const raw = (updateId: string, fromId: string, message: string) => `{"update_id":${updateId},"message":{"message_id":41,"from":{"id":${fromId},"is_bot":false},"chat":{"id":${fromId},"type":"private"},${message}}}`;
      const good = '"photo":[{"file_id":"bad-1","file_unique_id":"bad-1-u","width":10,"height":10}]';
      let next = 660_000;
      const bodies: Array<[string, string]> = [
        ["the sender beyond what a number keeps exactly", raw(String(next++), "9007199254740993", good)],
        ["the sender beyond bigint", raw(String(next++), "9223372036854775808", good)],
        ["the sender as 1e22", raw(String(next++), "1e22", good)],
        ["the sender a fraction", raw(String(next++), "1.5", good)],
        ["the sender negative", raw(String(next++), "-5", good)],
        ["the update id a text", raw('"660900"', String(me), good)],
        ["the update id beyond 2^53", raw("9007199254740993", String(me), good)],
        ["the update id a fraction", raw("660901.5", String(me), good)],
        ["the message id a fraction", raw(String(next++), String(me), good).replace('"message_id":41', '"message_id":1.5')],
        ["the message id 1e30", raw(String(next++), String(me), good).replace('"message_id":41', '"message_id":1e30')],
        ["a reply to a fraction", raw(String(next++), String(me), `"reply_to_message":{"message_id":1.5},"text":"x"`)],
        ["a reply to 1e30", raw(String(next++), String(me), `"reply_to_message":{"message_id":1e30},"text":"x"`)],
        ["a photo whose size is null", raw(String(next++), String(me), '"photo":[null]')],
        ["a photo whose names are numbers", raw(String(next++), String(me), '"photo":[{"file_id":1,"file_unique_id":2}]')],
        ["a file name with a NUL", raw(String(next++), String(me), '"photo":[{"file_id":"a\\u0000b","file_unique_id":"c\\u0000d"}]')],
        ["a file name of 100 KB", raw(String(next++), String(me), `"photo":[{"file_id":"${"f".repeat(100_000)}","file_unique_id":"${"u".repeat(3_000)}"}]`)],
        ["a video that is a text", raw(String(next++), String(me), '"video":"clip"')],
      ];
      for (const [name, body] of bodies) {
        const response = await deliver(app, body);
        expect([name, response.status, await response.json()]).toEqual([name, 200, { ok: true }]);
      }
      // None of them stored a file, none was a 5xx, and none left an error in the log.
      expect(await kit.count("attachments")).toBe(filesBefore);
      expect(await files(expense.id)).toEqual([]);
      expect(logged.filter((line) => line.includes('"level":50')).length).toBe(errorsBefore);
      // Whatever of them was a message of the driver without a file got the hint, and no more than that.
      expect(app.telegram.messages.every((message) => message.text.startsWith("Пришлите фото"))).toBe(true);

      // Numbers that are in range but absurd where they are kept as they are: a reply to a huge message id, a size and a length beyond any file.
      await sends(driver, { photo: [{ file_id: "odd-1", file_unique_id: "odd-1-u", width: 1e30, height: -1, file_size: 1e30 }] }, { replyTo: 2 ** 52 });
      expect(await files(expense.id)).toMatchObject([{ file: "odd-1", size: null }]);
      await sends(driver, { video: { file_id: "odd-2", file_unique_id: "odd-2-u", duration: 1e12, file_size: 5 }, media_group_id: "g\u0000" }, { replyTo: asked });
      expect(await files(expense.id)).toMatchObject([{ file: "odd-1" }, { file: "odd-2", duration: null, size: "5" }]);
      expect(logged.filter((line) => line.includes('"level":50')).length).toBe(errorsBefore);
      expect(await kit.count("telegram_updates")).toBeGreaterThan(updatesBefore);
    });
  });

  // The bot may be shared with a program that reads it by polling: the server asks Telegram where the bot delivers
  // and never tells it (telegram-webhook.ts). Telling is the admin command set-webhook (telegram-bot.test.ts).
  describe("whose the webhook is", () => {
    type Status = { configured: boolean; webhookIsOurs: boolean; lastError: string | null };
    const collect = (lines: string[]) => new Writable({ write: (chunk, _encoding, done) => (lines.push(String(chunk)), done()) });
    /** A company with an admin and a driver on the road, in an app of its own. */
    const staffed = async (other: TestApp) => {
      const otherKit = closingKit(other);
      const firm = await otherKit.newCompany("Webhook");
      const driver = await otherKit.newDriver(firm, "Водитель");
      await otherKit.newTrip(firm, driver.id);
      return { otherKit, firm, driver, tyres: await otherKit.categoryId(firm, "Шины") };
    };
    /** An expense of the driver in a category, as his form records it: the answer says whether the bot reached him. */
    const record = async (other: TestApp, driver: Driver, category: number, amountMinor: string) =>
      (await closingKit(other).ok<{ expense: { id: string; proofStatus: string; botPrompted: boolean } }>(await postJson(other, "/api/me/expenses", { id: uuid(), documentId: uuid(), categoryId: category, docDate: TODAY, currency: "USD", amountMinor }, driver.cookie), 201)).expense;
    const statusOf = async (other: TestApp, cookie: string): Promise<Status> => (await (await get(other, "/api/telegram/status", cookie)).json()) as Status;

    it("a real server never registers it at its start, whatever Telegram has: it only asks", async () => {
      for (const registered of ["none", "other", "ours"] as const) {
        const real = await startTestApp({ production: true, devLogin: false, publicOrigin: "https://safar.example.com", telegramWebhook: registered });
        try {
          const before = real.telegram.webhook === null ? null : { ...real.telegram.webhook };
          expect((await fetch(`${real.baseUrl}/api/health`)).status).toBe(200);
          await real.close();
          expect(real.telegram.calls.map((call) => call.method)).toEqual(["getWebhookInfo"]);
          expect(real.telegram.webhook).toEqual(before);
        } finally {
          await real.close();
        }
      }
    });

    it("Telegram out of reach at the start is logged and never fatal, and the token is in no line", async () => {
      const lines: string[] = [];
      const failing = await import("../src/app.js").then(({ buildApp }) =>
        buildApp({
          databaseUrl: app.appDatabaseUrl,
          production: true,
          publicOrigin: "https://safar.example.com",
          telegramBotToken: TEST_BOT_TOKEN,
          logger: { stream: collect(lines) },
          fetch: async () => {
            throw new TypeError(`fetch failed: https://api.telegram.org/bot${TEST_BOT_TOKEN}/getWebhookInfo`);
          },
        }),
      );
      try {
        await failing.listen({ port: 0, host: "127.0.0.1" });
        const address = failing.server.address() as { port: number };
        expect((await fetch(`http://127.0.0.1:${address.port}/api/health`)).status).toBe(200);
      } finally {
        await failing.close();
      }
      expect(lines.some((line) => line.includes("Telegram could not be asked where it delivers") && line.includes('"telegram":"unreachable"'))).toBe(true);
      expect(lines.join("")).not.toContain(TEST_BOT_TOKEN);
    });

    it("the admin is told whether the bot takes files: ours, nobody's, another program's, unknown; and nobody else is told", async () => {
      // This app: the webhook is its own.
      expect(await statusOf(app, company.admin)).toEqual({ configured: true, webhookIsOurs: true, lastError: null });
      const driver = await onRoad();
      for (const cookie of [company.owner, driver.cookie, company.office]) {
        const refused = await get(app, "/api/telegram/status", cookie);
        expect([refused.status, await refused.json()]).toEqual([403, { error: "forbidden" }]);
      }
      expect((await get(app, "/api/telegram/status")).status).toBe(401);

      for (const registered of ["none", "other"] as const) {
        const other = await startTestApp({ telegramWebhook: registered });
        try {
          const { firm } = await staffed(other);
          expect(await statusOf(other, firm.admin)).toEqual({ configured: true, webhookIsOurs: false, lastError: null });
          // Asking changes nothing at Telegram.
          expect(other.telegram.calls.every((call) => call.method === "getWebhookInfo")).toBe(true);
        } finally {
          await other.close();
        }
      }
      const noBot = await startTestApp({ telegramBotToken: null });
      try {
        const { firm } = await staffed(noBot);
        expect(await statusOf(noBot, firm.admin)).toEqual({ configured: false, webhookIsOurs: false, lastError: null });
        expect(noBot.telegram.calls).toEqual([]);
      } finally {
        await noBot.close();
      }
    });

    it("says why it could not tell: Telegram out of reach, or an installation that does not know its own address", async () => {
      const lines: string[] = [];
      const other = await startTestApp({ telegramWebhook: "none", logStream: collect(lines) });
      try {
        const { firm } = await staffed(other);
        other.telegram.down();
        other.setNow(new Date(Date.now() + 60 * 60_000));
        expect(await statusOf(other, firm.admin)).toEqual({ configured: true, webhookIsOurs: false, lastError: "unreachable" });
        expect(lines.join("")).not.toContain(TEST_BOT_TOKEN);
      } finally {
        await other.close();
      }
      const { buildApp } = await import("../src/app.js");
      const blind = await buildApp({ databaseUrl: app.appDatabaseUrl, telegramBotToken: TEST_BOT_TOKEN, devLogin: true, fetch: app.telegram.fetch });
      try {
        await blind.listen({ port: 0, host: "127.0.0.1" });
        const address = blind.server.address() as { port: number };
        app.telegram.reset();
        const answer = await fetch(`http://127.0.0.1:${address.port}/api/telegram/status`, { headers: { cookie: company.admin } });
        expect(await answer.json()).toEqual({ configured: true, webhookIsOurs: false, lastError: "no_public_origin" });
        // Nothing to compare with: Telegram is not even asked.
        expect(app.telegram.calls).toEqual([]);
      } finally {
        await blind.close();
      }
    });

    it("an update that arrives with the secret is proof enough: the webhook is ours from then on, and the bot asks for what waited", async () => {
      const other = await startTestApp({ telegramWebhook: "none" });
      try {
        other.setNow(NOON);
        const { firm, driver, tyres: wheels } = await staffed(other);
        const waited = await record(other, driver, wheels, "30000");
        expect(waited.botPrompted).toBe(false);
        expect(await statusOf(other, firm.admin)).toMatchObject({ webhookIsOurs: false });
        // A delivery without the secret proves nothing.
        expect((await deliver(other, update({ from: driver.telegramId }, { text: "/start" }), "not-the-secret")).status).toBe(403);
        expect(await statusOf(other, firm.admin)).toMatchObject({ webhookIsOurs: false });
        other.telegram.reset();

        // The admin has run set-webhook a moment ago; the server has not asked Telegram since. The driver writes /start.
        expect((await deliver(other, update({ from: driver.telegramId }, { text: "/start" }))).status).toBe(200);

        expect(other.telegram.messages.some((message) => message.text.includes("Шины · 300.00 USD"))).toBe(true);
        expect((await other.query<{ asked: boolean }>("SELECT bot_prompt_message_id IS NOT NULL AS asked FROM expenses WHERE id = $1", [waited.id]))[0]!.asked).toBe(true);
        // Nobody had to ask Telegram for it.
        expect(other.telegram.calls.map((call) => call.method)).not.toContain("getWebhookInfo");
        expect(await statusOf(other, firm.admin)).toEqual({ configured: true, webhookIsOurs: true, lastError: null });
      } finally {
        await other.close();
      }
    });

    it("a Telegram that does not answer the question is not asked a second thing in the same request: the expense is recorded and waits", async () => {
      const other = await startTestApp();
      try {
        other.setNow(NOON);
        const { driver, tyres: wheels } = await staffed(other);
        expect((await record(other, driver, wheels, "10000")).botPrompted).toBe(true);
        // A minute later Telegram is out of reach: the remembered answer is old, the question fails.
        other.setNow(new Date(NOON.getTime() + 61_000));
        other.telegram.down();
        other.telegram.reset();
        const calls: string[] = [];
        const realFetch = other.telegram.fetch;
        (other.telegram as { fetch: typeof fetch }).fetch = (input, init) => (calls.push(String(input).split("/").at(-1)!), realFetch(input, init));

        const waits = await record(other, driver, wheels, "20000");

        expect(waits).toMatchObject({ proofStatus: "waiting", botPrompted: false });
        // One request to Telegram, not two: each would have cost the driver the whole timeout.
        expect(calls).toEqual(["getWebhookInfo"]);
        // What was known stays known: the next request does not ask again, it tries the message (and fails, quietly).
        const next = await record(other, driver, wheels, "30000");
        expect(next.botPrompted).toBe(false);
        expect(calls).toEqual(["getWebhookInfo", "sendMessage"]);
        // Telegram is back: the bot asks at once.
        other.telegram.down(false);
        expect((await record(other, driver, wheels, "40000")).botPrompted).toBe(true);
      } finally {
        await other.close();
      }
    });

    it("while it is not ours the bot asks no driver for a proof, the app is told so, and a photo from the form still goes through; once it is ours, without a restart, the bot asks", async () => {
      const other = await startTestApp({ telegramWebhook: "none", telegramBotUsername: "safar_test_bot" });
      try {
        other.setNow(NOON);
        const { otherKit, firm, driver, tyres: wheels } = await staffed(other);
        other.telegram.reset();
        const first = await record(other, driver, wheels, "30000");
        expect(first).toMatchObject({ proofStatus: "waiting", botPrompted: false });
        // Not a word to the driver: "answer this message with a photo" would be a promise nobody keeps.
        expect(other.telegram.messages).toEqual([]);
        const told = await otherKit.ok<{ bot: { configured: boolean; link: string | null; webhookIsOurs: boolean }; waiting: Array<{ id: string }> }>(await get(other, "/api/me/proofs", driver.cookie));
        expect(told.bot).toEqual({ configured: true, link: "https://t.me/safar_test_bot", webhookIsOurs: false });
        expect(told.waiting.map((expense) => expense.id)).toEqual([first.id]);
        // The photo from the form only SENDS: it works.
        const sent = await fetch(`${other.baseUrl}/api/me/expenses/${first.id}/photo`, { method: "POST", headers: { cookie: driver.cookie, "content-type": "application/octet-stream" }, body: TINY_JPEG });
        expect(sent.status).toBe(201);
        expect((await other.query<{ proof_status: string }>("SELECT proof_status FROM expenses WHERE id = $1", [first.id]))[0]!.proof_status).toBe("received");
        expect(other.telegram.photos).toHaveLength(1);

        // The admin ran set-webhook next to the running server. Nothing is restarted.
        const second = await record(other, driver, wheels, "40000");
        expect(second.botPrompted).toBe(false);
        other.telegram.webhook = { url: TEST_WEBHOOK_URL, secret: TEST_WEBHOOK_SECRET, allowedUpdates: ["message"] };
        other.setNow(new Date(NOON.getTime() + 61_000));
        expect(await statusOf(other, firm.admin)).toEqual({ configured: true, webhookIsOurs: true, lastError: null });
        const third = await record(other, driver, wheels, "50000");
        expect(third.botPrompted).toBe(true);
        expect(other.telegram.messages.at(-1)!.text).toContain("Шины · 500.00 USD");
        expect((await otherKit.ok<{ bot: { webhookIsOurs: boolean } }>(await get(other, "/api/me/proofs", driver.cookie))).bot.webhookIsOurs).toBe(true);
        // What waited before is asked for when the driver writes /start.
        other.telegram.reset();
        expect((await deliver(other, update({ from: driver.telegramId }, { text: "/start" }))).status).toBe(200);
        expect(other.telegram.messages.some((message) => message.text.includes("Шины · 400.00 USD"))).toBe(true);
      } finally {
        await other.close();
      }
    });
  });

  describe("the bot asks", () => {
    it("for a photo or a video when the category wants one, in the driver's language, and keeps the id of its message", async () => {
      const driver = await onRoad();

      const expense = await fuel(driver, { currency: "UZS", amountMinor: "50000000" });

      expect(app.telegram.messages).toHaveLength(1);
      const asked = app.telegram.messages[0]!;
      expect(asked.chatId).toBe(String(driver.telegramId));
      expect(asked.text).toBe(["Нужно фото или видео к расходу:", "Топливо · Дизель · 500 000.00 UZS · 26.11.2026", "", "Ответьте на это сообщение фотографией, видео или видео-кружком."].join("\n"));
      expect((await row(expense.id)).prompt).toBe(String(asked.messageId));
      expect(await mine(driver, expense.id)).toMatchObject({ proofStatus: "waiting", proof: "photo_or_video", proofCount: 0, botPrompted: true });
    });

    it("for a photo alone when the category wants a photo, and in Uzbek when that is the driver's language", async () => {
      const driver = await onRoad();
      await kit.ok(await patchJson(app, "/api/me", { lang: "uz" }, driver.cookie));

      const expense = await kit.spend(driver, tyres, { amountMinor: "12345" });

      const tyresUz = (await app.query<{ name_uz: string }>("SELECT name_uz FROM expense_categories WHERE id = $1", [tyres]))[0]!.name_uz;
      expect(app.telegram.messages.map((message) => message.text)).toEqual([["Xarajat uchun foto kerak:", `${tyresUz} · 123.45 USD · 26.11.2026`, "", "Shu xabarga foto bilan javob bering."].join("\n")]);
      expect((await row(expense.id)).prompt).not.toBeNull();
    });

    it("for nothing when the category wants no proof", async () => {
      const driver = await onRoad();

      const expense = await kit.spend(driver, food);

      expect(app.telegram.calls).toEqual([]);
      expect(await row(expense.id)).toMatchObject({ proof_status: "not_required", prompt: null });
      expect(await mine(driver, expense.id)).toMatchObject({ proofStatus: "not_required", proof: "none", botPrompted: false });
    });

    it("once: the same request sent again asks nothing more", async () => {
      const driver = await onRoad();
      const body = kit.expenseBody(diesel, FUEL);
      await kit.ok(await kit.postExpense(driver.cookie, body), 201);

      await kit.ok(await kit.postExpense(driver.cookie, body), 200);

      expect(app.telegram.messages).toHaveLength(1);
    });

    it("once, even when the same request arrives twice at the same moment (the app sent it again while the first was on its way)", async () => {
      const driver = await onRoad();
      const body = kit.expenseBody(tyres, { amountMinor: "25000" });
      // Telegram takes its time, as the real one does: long enough for the second request to come while the bot is still writing.
      const realFetch = app.telegram.fetch;
      (app.telegram as { fetch: typeof fetch }).fetch = async (input, init) => (await new Promise((resolve) => setTimeout(resolve, 60)), realFetch(input, init));

      const answers = await Promise.all([kit.postExpense(driver.cookie, body), kit.postExpense(driver.cookie, body), kit.postExpense(driver.cookie, body)]).finally(() => ((app.telegram as { fetch: typeof fetch }).fetch = realFetch));

      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 201]);
      // One message about it in the driver's chat: a second one could be answered, and its number is kept nowhere.
      const asked = app.telegram.messages.filter((message) => message.text.includes("Шины · 250.00 USD"));
      expect(asked).toHaveLength(1);
      expect(await promptOf(body.id)).toBe(asked[0]!.messageId);
    });

    it("in vain when the driver never started the bot: the request succeeds, the expense waits, and the app can say so", async () => {
      const driver = await onRoad();
      app.telegram.notStarted(driver.telegramId);

      const body = kit.expenseBody(diesel, FUEL);
      const answer = await kit.ok<{ expense: MyExpense & { botPrompted: boolean } }>(await kit.postExpense(driver.cookie, body), 201);

      expect(answer.expense).toMatchObject({ proofStatus: "waiting", botPrompted: false });
      expect(await row(body.id)).toMatchObject({ proof_status: "waiting", prompt: null });
      expect(app.telegram.messages).toEqual([]);
      const waiting = await kit.ok<{ bot: { configured: boolean; link: string | null }; waiting: Array<{ id: string; botPrompted: boolean }> }>(await get(app, "/api/me/proofs", driver.cookie));
      expect(waiting.bot).toEqual({ configured: true, link: "https://t.me/safar_test_bot", webhookIsOurs: true });
      expect(waiting.waiting).toMatchObject([{ id: body.id, botPrompted: false }]);

      // He opens the chat and presses Start: what waits is asked for now, and a file is taken as from anybody.
      app.telegram.notStarted(driver.telegramId, false);
      await sends(driver, { text: "/start" });
      expect(app.telegram.messages.map((message) => message.text.split("\n")[0])).toEqual(["Нужно фото или видео к расходу:", "Сюда присылают фото и видео к расходам. Ещё ждут доказательства: 1."]);
      expect((await row(body.id)).prompt).toBe(String(app.telegram.messages[0]!.messageId));
      await sends(driver, videoNote());
      expect((await row(body.id)).proof_status).toBe("received");
    });

    it("never from inside a transaction: a request that is rolled back has sent nothing", async () => {
      const driver = await onRoad();
      const first = await fuel(driver);
      app.telegram.reset();
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);

      // The id of the expense is taken: the document is written, the form is refused, and all of it is rolled back.
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(diesel, { ...FUEL, id: first.id })), 409, "id_conflict");
      // A category that is not his to pick, a day in the future: refused before anything is written.
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(diesel, { ...FUEL, docDate: "2026-11-27" })), 409, "future_date");

      expect(app.telegram.calls).toEqual([]);
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
    });

    it("when Telegram is out of reach the expense is recorded all the same", async () => {
      const driver = await onRoad();
      app.telegram.down();

      const answer = await kit.ok<{ expense: MyExpense & { botPrompted: boolean } }>(await kit.postExpense(driver.cookie, kit.expenseBody(diesel, FUEL)), 201);

      expect(answer.expense).toMatchObject({ proofStatus: "waiting", botPrompted: false });
    });

    it("again when a correction makes an expense wait: moved by its driver to a category that wants a photo", async () => {
      const driver = await onRoad();
      const expense = await kit.spend(driver, food, { amountMinor: "700" });
      expect(app.telegram.messages).toEqual([]);

      const moved = await kit.ok<{ expense: MyExpense & { botPrompted: boolean } }>(await kit.putExpense(driver.cookie, expense.id, kit.expenseEdit(expense, { categoryId: tyres })));

      expect(moved.expense).toMatchObject({ proofStatus: "waiting", botPrompted: true });
      expect(app.telegram.messages.map((message) => message.text.split("\n")[0])).toEqual(["Нужно фото к расходу:"]);
      // Moved back, it waits for nothing and its message is forgotten; moved there again, it is asked for anew.
      const back = await kit.ok<{ expense: MyExpense }>(await kit.putExpense(driver.cookie, expense.id, kit.expenseEdit(expense, { currentDocumentId: moved.expense.documentId })));
      expect(await row(expense.id)).toMatchObject({ proof_status: "not_required", prompt: null });
      await kit.ok(await kit.putExpense(driver.cookie, expense.id, kit.expenseEdit(expense, { categoryId: tyres, currentDocumentId: back.expense.documentId })));
      expect(app.telegram.messages).toHaveLength(2);
      expect((await row(expense.id)).prompt).toBe(String(app.telegram.messages[1]!.messageId));
    });
  });

  describe("the driver answers", () => {
    it("with a photo: the largest size is kept, the expense is proved, the mirrors are told and the bot confirms", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      app.telegram.reset();

      await sends(driver, photo("pump"), { replyTo: await promptOf(expense.id) });

      expect(await files(expense.id)).toEqual([{ kind: "photo", file: "pump-l", unique_id: "pump-ul", source: "chat", chat: String(driver.telegramId), message: expect.any(String), sent_by: driver.userId, size: "140000", duration: null }]);
      expect((await row(expense.id)).proof_status).toBe("received");
      expect(await outbox(expense.id)).toEqual([
        { channel: "sheets", event: "proof_added", document_id: expense.documentId, attachment: true },
        { channel: "telegram", event: "proof_added", document_id: expense.documentId, attachment: true },
      ]);
      expect(app.telegram.messages.map((message) => [message.chatId, message.text])).toEqual([[String(driver.telegramId), "Принято: Топливо · Дизель 100.00 USD. Больше ничего не ждёт."]]);
      expect(await mine(driver, expense.id)).toMatchObject({ proofStatus: "received", proofCount: 1 });
      // The history of the form says who proved it.
      expect(await app.query("SELECT user_id::int AS user_id, after ->> 'proof_status' AS status FROM audit_log WHERE table_name = 'expenses' AND row_id = $1 ORDER BY id DESC LIMIT 1", [expense.id])).toEqual([{ user_id: driver.userId, status: "received" }]);
    });

    it("with a video, and with a video note: each is kept as what it is, with its length", async () => {
      const driver = await onRoad();
      const [one, two] = [await fuel(driver), await fuel(driver)];

      await sends(driver, video("clip", 4_000_000), { replyTo: await promptOf(one.id) });
      await sends(driver, videoNote("round"), { replyTo: await promptOf(two.id) });

      expect(await files(one.id)).toMatchObject([{ kind: "video", file: "clip", unique_id: "clip-u", size: "4000000", duration: 12 }]);
      expect(await files(two.id)).toMatchObject([{ kind: "video_note", file: "round", unique_id: "round-u", size: "640000", duration: 7 }]);
      expect([(await row(one.id)).proof_status, (await row(two.id)).proof_status]).toEqual(["received", "received"]);
    });

    it("with an album: every photo of it goes to the same expense, and the bot confirms once", async () => {
      const driver = await onRoad();
      const [first, second] = [await fuel(driver), await fuel(driver)];
      app.telegram.reset();

      // Telegram delivers the photos of an album as messages of their own, and may deliver them side by side.
      await Promise.all(["a", "b", "c"].map((name) => sends(driver, photo(`album-${name}`), { mediaGroupId: "album-1" })));

      expect((await files(first.id)).map((file) => file.unique_id).sort()).toEqual(["album-a-ul", "album-b-ul", "album-c-ul"]);
      // The expense that waited behind it still waits: the album did not spill over.
      expect(await files(second.id)).toEqual([]);
      expect((await row(second.id)).proof_status).toBe("waiting");
      expect(await outbox(first.id)).toHaveLength(6);
      expect(app.telegram.messages.map((message) => message.text)).toEqual(["Принято: Топливо · Дизель 100.00 USD. Ещё ждут доказательства: 1."]);
    });

    it("without a reply: the file goes to his oldest expense that waits, one after another", async () => {
      const driver = await onRoad();
      const [oldest, middle, newest] = [await fuel(driver, { amountMinor: "100" }), await kit.spend(driver, tyres, { amountMinor: "200" }), await fuel(driver, { amountMinor: "300" })];
      app.telegram.reset();

      await sends(driver, photo());
      expect([await row(oldest.id), await row(middle.id), await row(newest.id)].map((item) => item.proof_status)).toEqual(["received", "waiting", "waiting"]);
      expect(lastSaid()).toBe("Принято: Топливо · Дизель 1.00 USD. Ещё ждут доказательства: 2.");
      await sends(driver, photo());
      expect([await row(oldest.id), await row(middle.id), await row(newest.id)].map((item) => item.proof_status)).toEqual(["received", "received", "waiting"]);
      await sends(driver, videoNote());
      expect([await row(oldest.id), await row(middle.id), await row(newest.id)].map((item) => item.proof_status)).toEqual(["received", "received", "received"]);
      expect(lastSaid()).toBe("Принято: Топливо · Дизель 3.00 USD. Больше ничего не ждёт.");
    });

    it("with a reply: the file goes to the expense the bot asked about, whatever waits before it, and a later file is added to it", async () => {
      const driver = await onRoad();
      const [oldest, newest] = [await fuel(driver, { amountMinor: "100" }), await fuel(driver, { amountMinor: "300" })];

      await sends(driver, photo(), { replyTo: await promptOf(newest.id) });
      expect([await row(oldest.id), await row(newest.id)].map((item) => item.proof_status)).toEqual(["waiting", "received"]);
      // One more file for the same expense: an attachment more, the status as it was.
      await sends(driver, video(), { replyTo: await promptOf(newest.id) });
      expect((await files(newest.id)).map((file) => file.kind)).toEqual(["photo", "video"]);
      expect(await outbox(newest.id)).toHaveLength(4);
      expect([await row(oldest.id), await row(newest.id)].map((item) => item.proof_status)).toEqual(["waiting", "received"]);
      // A reply to a message that asked about nothing goes the way of a file without a reply.
      await sends(driver, photo(), { replyTo: 1 });
      expect((await row(oldest.id)).proof_status).toBe("received");
    });

    it("when nothing waits: the bot says so and nothing is stored", async () => {
      const driver = await onRoad();
      await kit.spend(driver, food);
      const before = await kit.count("attachments");

      await sends(driver, photo());

      expect(lastSaid()).toBe("Сейчас ни один ваш расход не ждёт доказательства. Файл не сохранён.");
      expect(await kit.count("attachments")).toBe(before);
    });

    it("with a video where a photo is wanted: refused with an explanation, and the expense waits on", async () => {
      const driver = await onRoad();
      const expense = await kit.spend(driver, tyres);

      await sends(driver, video(), { replyTo: await promptOf(expense.id) });
      expect(lastSaid()).toBe("Для расхода «Шины» нужно фото. Видео не принято, пришлите фотографию.");
      await sends(driver, videoNote());
      expect(lastSaid()).toBe("Для расхода «Шины» нужно фото. Видео не принято, пришлите фотографию.");

      expect(await files(expense.id)).toEqual([]);
      expect((await row(expense.id)).proof_status).toBe("waiting");
      await sends(driver, photo());
      expect((await row(expense.id)).proof_status).toBe("received");
    });

    it("with a document, a sticker, a voice message or a text: a short hint, and nothing is stored", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      app.telegram.reset();

      for (const content of [{ document: { file_id: "d", file_unique_id: "du", mime_type: "image/jpeg" } }, { sticker: { file_id: "s", file_unique_id: "su" } }, { voice: { file_id: "v", file_unique_id: "vu", duration: 3 } }, { text: "вот чек" }]) await sends(driver, content);

      expect(app.telegram.messages.map((message) => message.text)).toEqual(Array.from({ length: 4 }, () => "Пришлите фото, видео или видео-кружок. Документы, стикеры, голосовые и текст я не разбираю. Ещё ждут доказательства: 1."));
      expect(await files(expense.id)).toEqual([]);
    });

    it("with the same file twice: acknowledged, and stored once; a file that proves another expense is not taken for a second one", async () => {
      const driver = await onRoad();
      const [one, two] = [await fuel(driver), await fuel(driver)];

      await sends(driver, photo("same"), { replyTo: await promptOf(one.id) });
      // The same picture forwarded again, as a message of its own: another file_id may come with it, the unique id is the same.
      await sends(driver, { photo: [{ file_id: "same-l-again", file_unique_id: "same-ul", width: 1280, height: 960 }] }, { replyTo: await promptOf(one.id) });
      expect(lastSaid()).toBe("Этот файл уже принят: Топливо · Дизель 100.00 USD.");
      expect(await files(one.id)).toHaveLength(1);
      expect(await outbox(one.id)).toHaveLength(2);

      await sends(driver, photo("same"), { replyTo: await promptOf(two.id) });
      expect(lastSaid()).toBe("Этот файл уже приложен к другому расходу. Пришлите новый снимок.");
      expect(await files(two.id)).toEqual([]);
      expect((await row(two.id)).proof_status).toBe("waiting");
    });
  });

  describe("only the driver of the expense proves it", () => {
    it("another driver cannot: a reply to the number of a colleague's message means nothing in his own chat", async () => {
      const [driver, colleague] = [await onRoad(), await onRoad()];
      const expense = await fuel(driver);
      app.telegram.reset();

      await sends(colleague, photo(), { replyTo: await promptOf(expense.id) });

      expect(app.telegram.messages.map((message) => [message.chatId, message.text])).toEqual([[String(colleague.telegramId), "Сейчас ни один ваш расход не ждёт доказательства. Файл не сохранён."]]);
      expect(await files(expense.id)).toEqual([]);
      expect((await row(expense.id)).proof_status).toBe("waiting");
      // With an expense of his own waiting, the colleague's file proves that one and never the other driver's.
      const own = await fuel(colleague);
      await sends(colleague, photo(), { replyTo: await promptOf(expense.id) });
      expect((await row(own.id)).proof_status).toBe("received");
      expect((await row(expense.id)).proof_status).toBe("waiting");
    });

    it("the owner, the admin, the office and somebody the app has never seen cannot: a polite refusal that says nothing of any expense", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      const prompt = await promptOf(expense.id);
      const telegramOf = async (userId: number) => Number((await app.query<{ telegram_id: string }>("SELECT telegram_id FROM users WHERE id = $1", [userId]))[0]!.telegram_id);
      const office = await kit.member(company.id, "office", "Офис два");
      const cardless = await kit.member(company.id, "driver", "Без карточки");
      const before = await kit.count("attachments");

      for (const from of [await telegramOf(company.ownerUserId), await telegramOf(company.adminUserId), office.telegramId, cardless.telegramId, 555_000_111]) {
        app.telegram.reset();
        expect((await deliver(app, update({ from, replyTo: prompt }, photo()))).status).toBe(200);
        expect(app.telegram.messages.map((message) => [message.chatId, message.text])).toEqual([[String(from), "Фото и видео я принимаю только от водителя, который внёс расход. Файл не сохранён."]]);
        // And a text gets nothing that tells a stranger what the bot keeps.
        expect((await deliver(app, update({ from }, { text: "/start" }))).status).toBe(200);
        expect(lastSaid()).toBe("Это бот учёта рейсов. Откройте приложение кнопкой меню.");
      }
      expect(await kit.count("attachments")).toBe(before);
      expect((await row(expense.id)).proof_status).toBe("waiting");
    });

    it("a driver whose access was closed, or whose card was unlinked, is a stranger to the bot", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      await kit.ok(await patchJson(app, `/api/members/${driver.userId}`, { isActive: false }, company.admin));

      await sends(driver, photo(), { replyTo: await promptOf(expense.id) });

      expect(lastSaid()).toBe("Фото и видео я принимаю только от водителя, который внёс расход. Файл не сохранён.");
      expect(await files(expense.id)).toEqual([]);
    });
  });

  describe("what has become of the expense", () => {
    it("a cancelled expense takes no proof", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      const prompt = await promptOf(expense.id);
      await kit.ok(await kit.cancelExpense(driver.cookie, expense.id, expense.documentId));

      await sends(driver, photo(), { replyTo: prompt });
      expect(lastSaid()).toBe("Этот расход отменён, доказательство к нему не нужно. Файл не сохранён.");
      // And without a reply it is not among those that wait.
      await sends(driver, photo());
      expect(lastSaid()).toBe("Сейчас ни один ваш расход не ждёт доказательства. Файл не сохранён.");

      expect(await files(expense.id)).toEqual([]);
      expect((await row(expense.id)).proof_status).toBe("waiting");
    });

    it("a proof is taken after the trip is closed, and after it is confirmed", async () => {
      const driver = await kit.newDriver(company, `Водитель ${++people}`);
      const trip = await kit.tripOnRoad(company, driver);
      const [one, two] = [await fuel(driver, { odometerKm: 100_100 }), await fuel(driver, { odometerKm: 100_200 })];

      await kit.ok(await kit.closeMine(driver.cookie));
      expect((await kit.page(company, trip.id)).closing.waitingProof.count).toBe(2);
      await sends(driver, photo(), { replyTo: await promptOf(one.id) });
      expect((await row(one.id)).proof_status).toBe("received");
      expect((await kit.page(company, trip.id)).closing.waitingProof.count).toBe(1);

      await kit.confirmed(company, trip.id);
      await sends(driver, videoNote());
      expect((await row(two.id)).proof_status).toBe("received");
      const page = await kit.page(company, trip.id);
      expect(page.closing.waitingProof).toEqual({ count: 0, expenses: [] });
      expect(page.expenses.map((expense) => [expense.proofStatus, (expense as unknown as { proofCount: number }).proofCount])).toEqual([
        ["received", 1],
        ["received", 1],
      ]);
    });

    it("moved by the admin to another category it keeps its files, and its status follows the category as before: what was received stays received", async () => {
      const driver = await onRoad();
      const [proved, waiting] = [await fuel(driver), await fuel(driver)];
      await sends(driver, photo(), { replyTo: await promptOf(proved.id) });
      const move = (expense: ExpenseBody, categoryId: number, fuelFields: object = {}) =>
        putJson(app, `/api/cash/expenses/${expense.id}`, { id: uuid(), docDate: TODAY, categoryId, scope: "trip", tripId: driver.tripId, currency: "USD", amountMinor: "10000", ...fuelFields }, company.admin);

      // To a category that wants nothing: the proved one stays proved, with its file; the waiting one waits for nothing.
      await kit.ok(await move(proved, food));
      await kit.ok(await move(waiting, food));
      expect(await row(proved.id)).toMatchObject({ proof_status: "received" });
      expect(await files(proved.id)).toHaveLength(1);
      expect(await row(waiting.id)).toMatchObject({ proof_status: "not_required", prompt: null });
      // The files hang on the expense, not on the document the correction replaced.
      expect((await kit.ok<{ attachments: Attachment[] }>(await get(app, `/api/expenses/${proved.id}/attachments`, company.owner))).attachments).toMatchObject([{ kind: "photo", source: "chat", sentBy: driver.name }]);
      // A file for an expense that asks for none is not kept.
      await sends(driver, photo());
      expect(lastSaid()).toBe("Сейчас ни один ваш расход не ждёт доказательства. Файл не сохранён.");

      // To a category that wants a photo: the waiting one waits again, and the bot asks its driver again.
      app.telegram.reset();
      await kit.ok(await move(waiting, tyres));
      expect((await row(waiting.id)).proof_status).toBe("waiting");
      expect(app.telegram.messages.map((message) => [message.chatId, message.text.split("\n")[0]])).toEqual([[String(driver.telegramId), "Нужно фото к расходу:"]]);
      await sends(driver, photo(), { replyTo: await promptOf(waiting.id) });
      expect((await row(waiting.id)).proof_status).toBe("received");
      // The mirror is told of the file with the document the expense points at now.
      expect((await outbox(waiting.id)).map((item) => item.document_id)).toEqual([(await row(waiting.id)).document_id, (await row(waiting.id)).document_id]);
    });
  });

  describe("a photo from the form", () => {
    const upload = (driver: { cookie: string }, id: string, bytes: Uint8Array, contentType = "image/jpeg") =>
      fetch(`${app.baseUrl}/api/me/expenses/${id}/photo`, { method: "POST", headers: { cookie: driver.cookie, "content-type": contentType, origin: app.baseUrl }, body: bytes as unknown as BodyInit });

    it("takes a real JPEG and a real PNG: sent to the driver's own chat with the bot, and recorded like a photo of the chat", async () => {
      const driver = await onRoad();
      const expense = await kit.spend(driver, tyres);
      app.telegram.reset();

      const first = await upload(driver, expense.id, TINY_JPEG);
      expect(first.status).toBe(201);
      const answer = (await first.json()) as { expense: MyExpense & { proofCount: number }; attachments: Attachment[] };
      expect(answer.expense).toMatchObject({ id: expense.id, proofStatus: "received", proofCount: 1 });
      expect(answer.attachments).toMatchObject([{ kind: "photo", source: "form", sentBy: driver.name }]);
      // A PNG, whatever the header calls it: the bytes say what it is.
      expect((await upload(driver, expense.id, TINY_PNG, "application/octet-stream")).status).toBe(201);

      expect(app.telegram.photos.map((sent) => [sent.chatId, sent.mimeType, sent.caption, sent.bytes.equals(sent.mimeType === "image/png" ? TINY_PNG : TINY_JPEG)])).toEqual([
        [String(driver.telegramId), "image/jpeg", "Фото из формы расхода: Шины 10.00 USD", true],
        [String(driver.telegramId), "image/png", "Фото из формы расхода: Шины 10.00 USD", true],
      ]);
      // The file_id is the one Telegram gave the largest size, and the message is the one the bot sent.
      expect(await files(expense.id)).toMatchObject([
        { kind: "photo", file: app.telegram.photos[0]!.fileId, source: "form", chat: String(driver.telegramId), message: String(app.telegram.photos[0]!.messageId), sent_by: driver.userId },
        { kind: "photo", file: app.telegram.photos[1]!.fileId, source: "form" },
      ]);
      expect(await outbox(expense.id)).toHaveLength(4);
      expect((await row(expense.id)).proof_status).toBe("received");
    });

    it("refuses what is not a picture, whatever it is called: a renamed program, an SVG, a text, nothing at all", async () => {
      const driver = await onRoad();
      const expense = await kit.spend(driver, tyres);
      app.telegram.reset();
      const program = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200, 0x90)]);
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

      for (const [bytes, type] of [[program, "image/jpeg"], [program, "application/octet-stream"], [svg, "image/svg+xml"], [svg, "image/png"], [Buffer.from("just text"), "image/jpeg"]] as const) {
        const response = await upload(driver, expense.id, bytes, type);
        expect(response.status, type).toBe(415);
        expect(await response.json()).toEqual({ error: "unsupported_media_type" });
      }
      // A type the route does not read at all, and an empty body.
      expect((await upload(driver, expense.id, svg, "text/html")).status).toBe(415);
      expect((await upload(driver, expense.id, Buffer.alloc(0))).status).toBe(400);

      expect(app.telegram.calls).toEqual([]);
      expect(await files(expense.id)).toEqual([]);
      expect((await row(expense.id)).proof_status).toBe("waiting");
    });

    it("refuses a file over 10 MB", async () => {
      const driver = await onRoad();
      const expense = await kit.spend(driver, tyres);
      app.telegram.reset();
      const huge = Buffer.concat([TINY_JPEG, Buffer.alloc(10 * 1024 * 1024)]);

      const response = await upload(driver, expense.id, huge);

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "payload_too_large" });
      expect(app.telegram.calls).toEqual([]);
      expect(await files(expense.id)).toEqual([]);
    });

    it("answers 502 when Telegram is out of reach, and 409 when the driver has not started the bot: no attachment, the expense waits", async () => {
      const driver = await onRoad();
      const expense = await kit.spend(driver, tyres);

      app.telegram.down();
      await kit.refused(await upload(driver, expense.id, snap()), 502, "telegram_unavailable");
      app.telegram.down(false);
      app.telegram.failNext(500);
      await kit.refused(await upload(driver, expense.id, snap()), 502, "telegram_unavailable");
      app.telegram.notStarted(driver.telegramId);
      await kit.refused(await upload(driver, expense.id, snap()), 409, "bot_not_started");

      expect(await files(expense.id)).toEqual([]);
      expect((await row(expense.id)).proof_status).toBe("waiting");
      expect(await kit.count("outbox_messages o WHERE o.event = 'proof_added' AND o.document_id = $1", [expense.documentId])).toBe(0);
    });

    it("stores the same picture once: a double tap and a request sent again are one file and one message to Telegram, and the picture proves no second expense", async () => {
      const driver = await onRoad();
      const [expense, second] = [await kit.spend(driver, tyres), await kit.spend(driver, tyres)];
      const picture = snap();
      app.telegram.reset();

      // Two taps at once.
      const [one, two] = await Promise.all([upload(driver, expense.id, picture), upload(driver, expense.id, picture)]);

      expect([one.status, two.status].sort()).toEqual([200, 201]);
      expect(await files(expense.id)).toHaveLength(1);
      expect(app.telegram.photos).toHaveLength(1);
      expect(await outbox(expense.id)).toHaveLength(2);
      // The answer was lost and the app sends it again: the same answer, nothing new anywhere.
      const again = await upload(driver, expense.id, picture, "application/octet-stream");
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ expense: { id: expense.id, proofStatus: "received", proofCount: 1 }, attachments: [{ source: "form" }] });
      expect(await files(expense.id)).toHaveLength(1);
      expect(app.telegram.photos).toHaveLength(1);
      // The same picture for another expense: refused before anything is sent, and that expense waits on.
      await kit.refused(await upload(driver, second.id, picture), 409, "file_used");
      expect(await files(second.id)).toEqual([]);
      expect((await row(second.id)).proof_status).toBe("waiting");
      expect(app.telegram.photos).toHaveLength(1);
      // Another picture for the first expense is a second file of it.
      expect((await upload(driver, expense.id, snap())).status).toBe(201);
      expect(await files(expense.id)).toHaveLength(2);
      // Every file of the form carries the SHA-256 of its bytes, and a file of the chat none.
      await sends(driver, photo(), { replyTo: await promptOf(expense.id) });
      expect(await app.query("SELECT source, content_sha256 IS NOT NULL AS hashed FROM attachments WHERE expense_id = $1 ORDER BY id", [expense.id])).toEqual([{ source: "form", hashed: true }, { source: "form", hashed: true }, { source: "chat", hashed: false }]);
    });

    it("says what Telegram refused: a picture it cannot make a photo of is not a photo (415), a driver it has never met has not started the bot (409)", async () => {
      const driver = await onRoad();
      const expense = await kit.spend(driver, tyres);

      // Telegram is there, and says the bytes are no picture it can take: trying again later would not help.
      app.telegram.failNext(400, 1, "Bad Request: IMAGE_PROCESS_FAILED");
      await kit.refused(await upload(driver, expense.id, snap()), 415, "unsupported_media_type");
      app.telegram.failNext(400, 1, "Bad Request: PHOTO_INVALID_DIMENSIONS");
      await kit.refused(await upload(driver, expense.id, snap()), 415, "unsupported_media_type");
      // A driver who never wrote to the bot: Telegram answers 400 "chat not found", not 403.
      app.telegram.failNext(400, 1, "Bad Request: chat not found");
      await kit.refused(await upload(driver, expense.id, snap()), 409, "bot_not_started");
      // Any other refusal says nothing about the picture.
      app.telegram.failNext(400, 1, "Bad Request: something else");
      await kit.refused(await upload(driver, expense.id, snap()), 502, "telegram_unavailable");

      expect(await files(expense.id)).toEqual([]);
      expect((await row(expense.id)).proof_status).toBe("waiting");
    });

    it("is for his own expense that asks for a proof and stands: another's is 404, one that asks for none or is cancelled is refused", async () => {
      const [driver, colleague] = [await onRoad(), await onRoad()];
      const [theirs, plain, gone] = [await kit.spend(colleague, tyres), await kit.spend(driver, food), await kit.spend(driver, tyres)];
      await kit.ok(await kit.cancelExpense(driver.cookie, gone.id, gone.documentId));
      app.telegram.reset();

      await kit.refused(await upload(driver, theirs.id, snap()), 404, "not_found");
      await kit.refused(await upload(driver, uuid(), snap()), 404, "not_found");
      await kit.refused(await upload(driver, plain.id, snap()), 409, "proof_not_required");
      await kit.refused(await upload(driver, gone.id, snap()), 409, "already_hidden");
      await kit.refused(await upload({ cookie: company.owner }, theirs.id, snap()), 403, "forbidden");
      // From another site's page: the Origin check stands for this route as for every other.
      const foreign = await fetch(`${app.baseUrl}/api/me/expenses/${theirs.id}/photo`, { method: "POST", headers: { cookie: colleague.cookie, "content-type": "image/jpeg", origin: "https://evil.example" }, body: TINY_JPEG });
      expect(foreign.status).toBe(403);

      expect(app.telegram.calls).toEqual([]);
      expect(await files(theirs.id)).toEqual([]);
    });
  });

  describe("the owner looks at the files", () => {
    it("lists the files of an expense, and reads the bytes of each through the server, with the type the bytes have", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      await sends(driver, photo("receipt"), { replyTo: await promptOf(expense.id) });
      await sends(driver, videoNote("around"), { replyTo: await promptOf(expense.id) });
      app.telegram.putFile("receipt-l", { bytes: TINY_PNG, path: "photos/file_7.jpg" });
      app.telegram.putFile("around", { bytes: Buffer.from("not really a video"), path: "video_notes/file_8.mp4" });

      const list = await kit.ok<{ attachments: Attachment[] }>(await get(app, `/api/expenses/${expense.id}/attachments`, company.owner));
      expect(list.attachments).toEqual([
        { id: expect.any(Number), kind: "photo", source: "chat", sizeBytes: 140000, durationSeconds: null, createdAt: NOON.toISOString(), sentBy: driver.name, tooLarge: false },
        { id: expect.any(Number), kind: "video_note", source: "chat", sizeBytes: 640000, durationSeconds: 7, createdAt: NOON.toISOString(), sentBy: driver.name, tooLarge: false },
      ]);
      expect((await kit.ok<{ attachments: Attachment[] }>(await get(app, `/api/expenses/${expense.id}/attachments`, company.admin))).attachments).toEqual(list.attachments);
      expect((await kit.ok<{ attachments: Attachment[] }>(await get(app, `/api/me/expenses/${expense.id}/attachments`, driver.cookie))).attachments).toEqual(list.attachments);

      for (const cookie of [company.owner, company.admin]) {
        const picture = await get(app, `/api/attachments/${list.attachments[0]!.id}/file`, cookie);
        expect(picture.status).toBe(200);
        // A PNG, though Telegram calls the file ".jpg": the type is the one the bytes have.
        expect(picture.headers.get("content-type")).toBe("image/png");
        expect(picture.headers.get("cache-control")).toBe("no-store");
        expect(picture.headers.get("x-content-type-options")).toBe("nosniff");
        expect(Buffer.from(await picture.arrayBuffer()).equals(TINY_PNG)).toBe(true);
      }
      const clip = await get(app, `/api/attachments/${list.attachments[1]!.id}/file`, company.owner);
      expect([clip.status, clip.headers.get("content-type"), await clip.text()]).toEqual([200, "video/mp4", "not really a video"]);
      // The driver who sent it reads it by his own route.
      const own = await get(app, `/api/me/attachments/${list.attachments[0]!.id}/file`, driver.cookie);
      expect([own.status, own.headers.get("content-type")]).toEqual([200, "image/png"]);
    });

    it("lets in the owner, the admin and the driver who sent the file, and nobody else", async () => {
      const [driver, colleague] = [await onRoad(), await onRoad()];
      const expense = await fuel(driver);
      await sends(driver, photo("mine"), { replyTo: await promptOf(expense.id) });
      app.telegram.putFile("mine-l", { bytes: TINY_JPEG });
      const id = (await kit.ok<{ attachments: Attachment[] }>(await get(app, `/api/expenses/${expense.id}/attachments`, company.owner))).attachments[0]!.id;

      // Another driver: his own route knows no such file, and the owner's routes are closed to him.
      await kit.refused(await get(app, `/api/me/attachments/${id}/file`, colleague.cookie), 404, "not_found");
      await kit.refused(await get(app, `/api/me/expenses/${expense.id}/attachments`, colleague.cookie), 404, "not_found");
      await kit.refused(await get(app, `/api/attachments/${id}/file`, colleague.cookie), 403, "forbidden");
      await kit.refused(await get(app, `/api/attachments/${id}/file`, driver.cookie), 403, "forbidden");
      await kit.refused(await get(app, `/api/expenses/${expense.id}/attachments`, driver.cookie), 403, "forbidden");
      // The office: nothing.
      for (const path of [`/api/attachments/${id}/file`, `/api/me/attachments/${id}/file`, `/api/expenses/${expense.id}/attachments`, `/api/me/expenses/${expense.id}/attachments`]) await kit.refused(await get(app, path, company.office), 403, "forbidden");
      await kit.refused(await get(app, `/api/attachments/${id}/file`), 401, "unauthorized");
      // The owner and the admin do not read files as a driver does.
      await kit.refused(await get(app, `/api/me/attachments/${id}/file`, company.owner), 403, "forbidden");

      // Another company: its owner and its admin find no such file and no such expense.
      const other = await kit.newCompany("Proofs elsewhere");
      for (const cookie of [other.owner, other.admin]) {
        await kit.refused(await get(app, `/api/attachments/${id}/file`, cookie), 404, "not_found");
        await kit.refused(await get(app, `/api/expenses/${expense.id}/attachments`, cookie), 404, "not_found");
      }
      await kit.refused(await get(app, "/api/attachments/999999999/file", company.owner), 404, "not_found");
    });

    it("cannot show a file above 20 MB: 409 without asking Telegram, and the list says so", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      await sends(driver, video("long-video", 48 * 1024 * 1024), { replyTo: await promptOf(expense.id) });
      // One whose size Telegram did not say, and which turns out to be too large when it is asked for.
      await sends(driver, { video: { file_id: "unsized", file_unique_id: "unsized-u", duration: 60 } }, { replyTo: await promptOf(expense.id) });
      app.telegram.putFile("unsized", { bytes: Buffer.from("x"), size: 21 * 1024 * 1024 });
      app.telegram.reset();

      const list = (await kit.ok<{ attachments: Attachment[] }>(await get(app, `/api/expenses/${expense.id}/attachments`, company.owner))).attachments;
      expect(list.map((file) => [file.sizeBytes, file.tooLarge])).toEqual([
        [48 * 1024 * 1024, true],
        [null, false],
      ]);
      await kit.refused(await get(app, `/api/attachments/${list[0]!.id}/file`, company.owner), 409, "too_large_to_show");
      expect(app.telegram.calls).toEqual([]);
      await kit.refused(await get(app, `/api/attachments/${list[1]!.id}/file`, company.owner), 409, "too_large_to_show");
      await kit.refused(await get(app, `/api/me/attachments/${list[0]!.id}/file`, driver.cookie), 409, "too_large_to_show");
    });

    it("answers 502 when Telegram does not give the file", async () => {
      const driver = await onRoad();
      const expense = await fuel(driver);
      await sends(driver, photo("lost"), { replyTo: await promptOf(expense.id) });
      const id = (await kit.ok<{ attachments: Attachment[] }>(await get(app, `/api/expenses/${expense.id}/attachments`, company.owner))).attachments[0]!.id;

      // Telegram knows no such file any more; then it is out of reach.
      await kit.refused(await get(app, `/api/attachments/${id}/file`, company.owner), 502, "telegram_unavailable");
      app.telegram.down();
      await kit.refused(await get(app, `/api/attachments/${id}/file`, company.owner), 502, "telegram_unavailable");
    });

    it("the page of the trip and the list of expenses carry the proof and the number of files of every expense", async () => {
      const driver = await onRoad();
      const [proved, waiting, plain] = [await fuel(driver), await kit.spend(driver, tyres), await kit.spend(driver, food)];
      await sends(driver, photo(), { replyTo: await promptOf(proved.id) });
      await sends(driver, photo(), { replyTo: await promptOf(proved.id) });

      const page = await kit.page(company, driver.tripId);
      const shown = (expenses: Array<{ id: string; proofStatus: string }>) => Object.fromEntries(expenses.map((expense) => [expense.id, [expense.proofStatus, (expense as unknown as { proofCount: number }).proofCount]]));
      expect(shown(page.expenses)).toEqual({ [proved.id]: ["received", 2], [waiting.id]: ["waiting", 0], [plain.id]: ["not_required", 0] });
      expect(page.closing.waitingProof.expenses.map((expense) => expense.id)).toEqual([waiting.id]);
      expect(shown((await kit.expenses(company.owner, `?driverId=${driver.id}`)).expenses)).toEqual(shown(page.expenses));
    });
  });

  it("the token of the bot is in no answer and in no line of the log, whatever happened above", async () => {
    const driver = await onRoad();
    const expense = await fuel(driver);
    await sends(driver, photo("secret"), { replyTo: await promptOf(expense.id) });
    app.telegram.down();
    const id = (await kit.ok<{ attachments: Attachment[] }>(await get(app, `/api/expenses/${expense.id}/attachments`, company.owner))).attachments[0]!.id;
    const answers = [
      await get(app, `/api/attachments/${id}/file`, company.owner),
      await get(app, `/api/expenses/${expense.id}/attachments`, company.owner),
      await get(app, "/api/me/proofs", driver.cookie),
      await get(app, "/api/config"),
      await kit.postExpense(driver.cookie, kit.expenseBody(diesel, FUEL)),
      await fetch(`${app.baseUrl}/api/me/expenses/${expense.id}/photo`, { method: "POST", headers: { cookie: driver.cookie, "content-type": "image/jpeg" }, body: snap() }),
      await deliver(app, update({ from: driver.telegramId }, { text: "/start" })),
    ];
    for (const answer of answers) {
      const text = `${await answer.text()} ${JSON.stringify([...answer.headers])}`;
      expect(text).not.toContain(TEST_BOT_TOKEN);
      expect(text).not.toContain("api.telegram.org");
      expect(text).not.toContain(TEST_WEBHOOK_SECRET);
    }
    // The bot was refused, was out of reach and was asked to do a great deal in this file: the log says so, without the token.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const log = logged.join("");
    expect(log).toContain("The bot could not ask a driver for a proof");
    expect(log).toContain("A file could not be read from Telegram");
    expect(log).not.toContain(TEST_BOT_TOKEN);
    expect(log).not.toContain(TEST_WEBHOOK_SECRET);
    expect(log).not.toContain("/bot7000000001");
    // The stub was always asked as the bot of this app, and by nothing else.
    expect(new Set(app.telegram.calls.map((call) => call.token))).toEqual(new Set([TEST_BOT_TOKEN]));
  });

  it("a driver who drives for two companies proves the expense he answers about, and without a reply the oldest of them all", async () => {
    const second = await kit.newCompany("Proofs second");
    const driver = await onRoad();
    // The same Telegram account is a driver of the second company too, with a card and a trip there.
    await app.admin.addMember(second.id, driver.telegramId, "Он же", "driver");
    const card = await kit.ok<{ driver: { id: number } }>(await postJson(app, "/api/drivers", { name: "Он же", userId: driver.userId }, second.admin), 201);
    const tripThere = await kit.newTrip(second, card.driver.id);
    const dieselThere = Number((await app.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Дизель'", [second.id]))[0]!.id);
    // An expense waits in the first company, and a later one in the second (its admin recorded it for him).
    const first = await fuel(driver, { amountMinor: "100" });
    const there = { id: uuid(), documentId: uuid(), categoryId: dieselThere, docDate: TODAY, currency: "USD", amountMinor: "300", ...FUEL };
    await kit.ok(await postJson(app, `/api/trips/${tripThere.id}/driver-expenses`, there, second.admin), 201);
    // Both were asked for in his one chat with the bot.
    expect(app.telegram.messages.map((message) => message.chatId)).toEqual([String(driver.telegramId), String(driver.telegramId)]);

    // A reply to the message about the second company's expense proves that one, though the first waits longer.
    await sends(driver, photo("there"), { replyTo: await promptOf(there.id) });
    expect((await row(there.id)).proof_status).toBe("received");
    expect((await row(first.id)).proof_status).toBe("waiting");
    expect(await app.query("SELECT company_id::int AS company_id, sent_by::int AS sent_by FROM attachments WHERE expense_id = $1", [there.id])).toEqual([{ company_id: second.id, sent_by: driver.userId }]);
    expect(lastSaid()).toBe("Принято: Топливо · Дизель 3.00 USD. Ещё ждут доказательства: 1.");
    // The owner of the first company sees nothing of it.
    await kit.refused(await get(app, `/api/expenses/${there.id}/attachments`, company.owner), 404, "not_found");

    await sends(driver, photo());
    expect((await row(first.id)).proof_status).toBe("received");
  });
});
