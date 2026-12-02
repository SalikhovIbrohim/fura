import { describe, expect, it } from "vitest";
import { AdminError, POLLING_WARNING, runAdminCommand } from "../src/admin/commands.js";
import { loadConfig, telegramApiBaseOf, webhookSecretSettingOf } from "../src/config.js";
import { TelegramError, botClient, isWebhookSecret, secretMatches, webhookSecretOf, webhookUrlOf } from "../src/telegram-bot.js";
import { TEST_BOT_TOKEN, botStub } from "./helpers/bot.js";

const TOKEN = TEST_BOT_TOKEN;

/** What a call is refused with: the error, or a failure of the test when it went through. */
const refusalOf = async (work: Promise<unknown>): Promise<TelegramError> => {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(TelegramError);
    return error as TelegramError;
  }
  throw new Error("The call was expected to be refused");
};

describe("the Bot API client", () => {
  it("sends a message as the Bot API takes it: the chat, the text, the message it answers and a button with a link", async () => {
    const seen: Array<{ url: string; body: unknown; headers: unknown }> = [];
    const bot = botClient({
      token: TOKEN,
      fetch: async (input, init) => {
        seen.push({ url: String(input), body: JSON.parse(String(init?.body)), headers: init?.headers });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 77, chat: { id: 5, type: "private" } } }), { status: 200 });
      },
    });

    const sent = await bot.sendMessage(5, "Нужно фото", { replyToMessageId: 12, linkButton: { text: "Открыть", url: "https://safar.example.com" } });

    expect(sent.message_id).toBe(77);
    expect(seen).toEqual([
      {
        url: `https://api.telegram.org/bot${TOKEN}/sendMessage`,
        headers: { "content-type": "application/json" },
        body: {
          chat_id: 5,
          text: "Нужно фото",
          link_preview_options: { is_disabled: true },
          reply_parameters: { message_id: 12, allow_sending_without_reply: true },
          reply_markup: { inline_keyboard: [[{ text: "Открыть", url: "https://safar.example.com" }]] },
        },
      },
    ]);
    await bot.sendMessage("5", "Просто текст");
    expect(seen[1]!.body).toEqual({ chat_id: "5", text: "Просто текст", link_preview_options: { is_disabled: true } });
  });

  it("takes an answer that is not the Bot API's JSON for a network in trouble, whatever its status, and never for a refusal of the request", async () => {
    const answers: Array<() => Response> = [
      () => new Response("<html>502 Bad Gateway</html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => new Response("<html>Access denied by the proxy</html>", { status: 403 }),
      () => new Response("Bad Request", { status: 400 }),
      () => new Response("", { status: 200 }),
      () => new Response("null", { status: 200 }),
      () => new Response('{"ok":true,"result":{"mess', { status: 200 }),
    ];
    for (const answer of answers) {
      const bot = botClient({ token: TOKEN, fetch: async () => answer() });
      const refusal = await refusalOf(bot.sendMessage(5, "Текст"));
      expect(refusal.code, await answer().text()).toBe("unreachable");
      expect(refusal.message).not.toContain(TOKEN);
    }
    // What Telegram itself says is still read as it was: a refusal is a refusal, a stranger is a stranger.
    const said = (status: number, description: string) => botClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify({ ok: false, error_code: status, description }), { status }) });
    expect((await refusalOf(said(400, "Bad Request: message text is empty").sendMessage(5, ""))).code).toBe("refused");
    expect((await refusalOf(said(403, "Forbidden: bot was blocked by the user").sendMessage(5, "Текст"))).code).toBe("forbidden");
  });

  it("asks at the address it was given, with or without a slash at its end", async () => {
    const urls: string[] = [];
    const bot = botClient({
      token: TOKEN,
      apiBase: "http://127.0.0.1:8081/",
      fetch: async (input) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ ok: true, result: { id: 1, username: "local_bot" } }));
      },
    });
    expect(await bot.getMe()).toEqual({ id: 1, username: "local_bot" });
    expect(urls).toEqual([`http://127.0.0.1:8081/bot${TOKEN}/getMe`]);
  });

  it("names what went wrong by a code: not started, rate limit, too large, refused, out of reach", async () => {
    const answering = (status: number, body: unknown) => botClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify(body), { status }) });

    expect(await refusalOf(answering(403, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }).sendMessage(1, "x"))).toMatchObject({ code: "forbidden", status: 403 });
    expect(await refusalOf(answering(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 17 } }).sendMessage(1, "x"))).toMatchObject({ code: "rate_limited", retryAfterSeconds: 17 });
    expect(await refusalOf(answering(400, { ok: false, error_code: 400, description: "Bad Request: file is too big" }).downloadFile("f"))).toMatchObject({ code: "too_large" });
    // Somebody the bot has never met has not opened the chat with it either: Telegram says so with a 400, not a 403.
    expect(await refusalOf(answering(400, { ok: false, error_code: 400, description: "Bad Request: chat not found" }).sendMessage(1, "x"))).toMatchObject({ code: "forbidden", status: 400 });
    expect(await refusalOf(answering(400, { ok: false, error_code: 400, description: "Bad Request: IMAGE_PROCESS_FAILED" }).sendMessage(1, "x"))).toMatchObject({ code: "refused", status: 400, description: "Bad Request: IMAGE_PROCESS_FAILED" });
    expect(await refusalOf(answering(502, "<html>Bad Gateway</html>").sendMessage(1, "x"))).toMatchObject({ code: "unreachable", status: 502 });
    // An answer that says "ok" in words but not in its status is no success either.
    expect(await refusalOf(answering(200, { ok: false, error_code: 401, description: "Unauthorized" }).getMe())).toMatchObject({ code: "refused", status: 401 });
  });

  it("gives up when Telegram does not answer in time, and when it cannot be reached; the error never carries the address with the token", async () => {
    const slow = botClient({ token: TOKEN, timeoutMs: 30, fetch: (_input, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))) });
    const down = botClient({
      token: TOKEN,
      fetch: async (input) => {
        throw new TypeError(`fetch failed: connect ECONNREFUSED ${String(input)}`);
      },
    });

    const [late, unreachable] = [await refusalOf(slow.sendMessage(1, "x")), await refusalOf(down.sendMessage(1, "x"))];

    expect(late).toMatchObject({ code: "unreachable", message: "Telegram cannot be reached (no answer in time)" });
    expect(unreachable).toMatchObject({ code: "unreachable", message: "Telegram cannot be reached (no connection)" });
    for (const error of [late, unreachable]) {
      expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toContain(TOKEN);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    }
    // What Telegram itself says of a refusal is passed on, and it never says the token.
    const refused = await refusalOf(botClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify({ ok: false, error_code: 404, description: "Not Found" }), { status: 404 }) }).getWebhookInfo());
    expect(refused.message).toBe("Telegram refused getWebhookInfo (404): Not Found");
  });

  it("downloads a file whole, and not at all when it is above what a bot may download", async () => {
    const stub = botStub();
    const bot = botClient({ token: TOKEN, fetch: stub.fetch });
    stub.putFile("small", { bytes: Buffer.from("the bytes"), path: "photos/file_1.jpg" });
    stub.putFile("huge", { bytes: Buffer.from("x"), size: 30 * 1024 * 1024 });

    expect(await bot.downloadFile("small")).toEqual({ bytes: Buffer.from("the bytes"), filePath: "photos/file_1.jpg" });
    expect(await refusalOf(bot.downloadFile("huge"))).toMatchObject({ code: "too_large" });
    expect(await refusalOf(bot.downloadFile("unknown"))).toMatchObject({ code: "refused" });
    // A body that goes on beyond the limit, whatever the sizes said: cut off, not kept.
    const endless = botClient({
      token: TOKEN,
      fetch: async (input) =>
        String(input).includes("/getFile")
          ? new Response(JSON.stringify({ ok: true, result: { file_path: "videos/big.mp4" } }))
          : new Response(new ReadableStream({ pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)) }), { status: 200 }),
    });
    expect(await refusalOf(endless.downloadFile("f"))).toMatchObject({ code: "too_large" });
  });

  it("sends a photo as a file upload and answers the message Telegram made of it", async () => {
    const stub = botStub();
    const bot = botClient({ token: TOKEN, fetch: stub.fetch });

    const message = await bot.sendPhoto(42, { bytes: Buffer.from([0xff, 0xd8, 0xff, 0x00]), mimeType: "image/jpeg", fileName: "expense.jpg" }, "Подпись");

    expect(stub.photos).toMatchObject([{ chatId: "42", caption: "Подпись", mimeType: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0x00]) }]);
    expect(message.photo!.at(-1)).toMatchObject({ file_id: stub.photos[0]!.fileId });
  });
});

describe("the secret of the webhook", () => {
  it("is the configured one when there is one, and otherwise derived from the token: the same every time, different for another bot, and not the token", () => {
    expect(webhookSecretOf(TOKEN, "configured_secret-1")).toBe("configured_secret-1");
    expect(webhookSecretOf(TOKEN, "  ")).toBe(webhookSecretOf(TOKEN));
    const derived = webhookSecretOf(TOKEN);
    expect(derived).toMatch(/^[0-9a-f]{64}$/);
    expect(webhookSecretOf(TOKEN)).toBe(derived);
    expect(webhookSecretOf(`${TOKEN}x`)).not.toBe(derived);
    expect(derived).not.toContain(TOKEN.split(":")[1]);
    expect(isWebhookSecret(derived)).toBe(true);
  });

  it("is compared whole: a prefix, another case, another type and nothing at all do not match", () => {
    const secret = webhookSecretOf(TOKEN);
    expect(secretMatches(secret, secret)).toBe(true);
    for (const given of [secret.slice(0, -1), `${secret}0`, secret.toUpperCase(), "", undefined, null, 42, [secret], { secret }]) expect(secretMatches(secret, given), String(given)).toBe(false);
  });

  it("the settings: TELEGRAM_WEBHOOK_SECRET must be what Telegram takes, TELEGRAM_API_BASE an http(s) address", () => {
    expect(webhookSecretSettingOf({})).toBeUndefined();
    expect(webhookSecretSettingOf({ TELEGRAM_WEBHOOK_SECRET: " abc_DEF-123 " })).toBe("abc_DEF-123");
    expect(() => webhookSecretSettingOf({ TELEGRAM_WEBHOOK_SECRET: "with space" })).toThrow(/TELEGRAM_WEBHOOK_SECRET/);
    expect(() => webhookSecretSettingOf({ TELEGRAM_WEBHOOK_SECRET: "секрет" })).toThrow(/TELEGRAM_WEBHOOK_SECRET/);
    // The refusal does not repeat the secret.
    expect(() => webhookSecretSettingOf({ TELEGRAM_WEBHOOK_SECRET: "bad secret!" })).not.toThrow(/bad secret/);
    expect(telegramApiBaseOf({})).toBe("https://api.telegram.org");
    expect(telegramApiBaseOf({ TELEGRAM_API_BASE: "http://127.0.0.1:8081/" })).toBe("http://127.0.0.1:8081");
    for (const bad of ["ftp://example.com", "not an address", "https://user:pass@example.com", "https://example.com/?x=1"]) expect(() => telegramApiBaseOf({ TELEGRAM_API_BASE: bad }), bad).toThrow(/TELEGRAM_API_BASE/);
    const config = loadConfig({ DATABASE_URL: "postgres://x", TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: "http://localhost:9000", TELEGRAM_WEBHOOK_SECRET: "s3cret" });
    expect(config).toMatchObject({ telegramApiBase: "http://localhost:9000", telegramWebhookSecret: "s3cret" });
    expect(loadConfig({ DATABASE_URL: "postgres://x" })).toMatchObject({ telegramApiBase: "https://api.telegram.org", telegramWebhookSecret: undefined });
    expect(webhookUrlOf("https://safar.example.com/")).toBe("https://safar.example.com/api/telegram/webhook");
  });
});

describe("the admin commands of the bot", () => {
  const run = async (argv: string[], env: Record<string, string>, fetchImpl: typeof fetch): Promise<string[]> => {
    const lines: string[] = [];
    // Neither command touches the database: a pool that is none shows it.
    await runAdminCommand(null as never, argv, (line) => lines.push(line), env, fetchImpl);
    return lines;
  };
  const ENV = { TELEGRAM_BOT_TOKEN: TOKEN, PUBLIC_ORIGIN: "https://safar.example.com" };

  const OURS = "https://safar.example.com/api/telegram/webhook";

  it("set-webhook on a bot with no webhook: says what Telegram has, warns about a program that polls the bot, then tells Telegram the address, the secret and the updates", async () => {
    const stub = botStub();

    const lines = await run(["set-webhook"], ENV, stub.fetch);

    expect(stub.webhook).toEqual({ url: OURS, secret: webhookSecretOf(TOKEN), allowedUpdates: ["message"] });
    expect(lines).toEqual(["Bot: @safar_test_bot", "Current webhook: (not set)", POLLING_WARNING, `Telegram now delivers the updates of @safar_test_bot to ${OURS}`]);
    expect(POLLING_WARNING).toMatch(/polling \(getUpdates\).*stops receiving updates/);
    // It looked before it changed anything.
    expect(stub.calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo", "setWebhook"]);
    // Run again, the webhook being this server's already: set again (the secret may have changed), no --force needed.
    const again = await run(["set-webhook"], { ...ENV, TELEGRAM_WEBHOOK_SECRET: "our_own" }, stub.fetch);
    expect(again).toEqual(["Bot: @safar_test_bot", `Current webhook: ${OURS}`, POLLING_WARNING, `Telegram now delivers the updates of @safar_test_bot to ${OURS}`]);
    expect(stub.webhook!.secret).toBe("our_own");
    expect([...lines, ...again].join("\n")).not.toContain(TOKEN);
  });

  it("set-webhook refuses to replace a webhook that points at another address, and replaces it with --force", async () => {
    const stub = botStub();
    // Another program of the same owner has the bot; its address carries the token, as some programs make it.
    const theirs = { url: `https://kassa.example.com/hook/${TOKEN}`, secret: "theirs", allowedUpdates: ["message", "callback_query"] };
    stub.webhook = { ...theirs };
    const lines: string[] = [];

    const refused = await runAdminCommand(null as never, ["set-webhook"], (line) => lines.push(line), ENV, stub.fetch).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(AdminError);
    expect((refused as Error).message).toMatch(/another address \(https:\/\/kassa\.example\.com\/hook\/<token>\).*Nothing was changed.*separate bot.*--force/);
    // Told what is there and warned, and nothing was changed at Telegram.
    expect(lines).toEqual(["Bot: @safar_test_bot", "Current webhook: https://kassa.example.com/hook/<token>", POLLING_WARNING]);
    expect(stub.webhook).toEqual(theirs);
    expect(stub.calls.map((call) => call.method)).not.toContain("setWebhook");
    expect(`${lines.join("\n")}${(refused as Error).message}`).not.toContain(TOKEN);

    const forced = await run(["set-webhook", "--force"], ENV, stub.fetch);
    expect(forced).toEqual(["Bot: @safar_test_bot", "Current webhook: https://kassa.example.com/hook/<token>", POLLING_WARNING, `Telegram now delivers the updates of @safar_test_bot to ${OURS}`]);
    expect(stub.webhook).toEqual({ url: OURS, secret: webhookSecretOf(TOKEN), allowedUpdates: ["message"] });
  });

  it("set-webhook says in a line what is missing or wrong, and what Telegram refused, never with the token", async () => {
    const stub = botStub();
    await expect(run(["set-webhook"], { PUBLIC_ORIGIN: ENV.PUBLIC_ORIGIN }, stub.fetch)).rejects.toThrow(/TELEGRAM_BOT_TOKEN/);
    await expect(run(["set-webhook"], { TELEGRAM_BOT_TOKEN: TOKEN }, stub.fetch)).rejects.toThrow(/PUBLIC_ORIGIN/);
    await expect(run(["set-webhook"], { ...ENV, PUBLIC_ORIGIN: "http://safar.example.com" }, stub.fetch)).rejects.toThrow(/https/);
    await expect(run(["set-webhook"], { ...ENV, TELEGRAM_API_BASE: "nonsense" }, stub.fetch)).rejects.toThrow(/TELEGRAM_API_BASE/);
    expect(stub.calls).toEqual([]);
    stub.failNext(401, 1, "Unauthorized");
    const refused = await run(["set-webhook"], ENV, stub.fetch).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AdminError);
    expect((refused as Error).message).toBe("Telegram refused getMe (401): Unauthorized");
    stub.down();
    const unreachable = (await run(["webhook-info"], ENV, stub.fetch).catch((error: unknown) => error)) as Error;
    expect(unreachable).toBeInstanceOf(AdminError);
    expect(unreachable.message).toBe("Telegram cannot be reached (no connection)");
    expect(`${(refused as Error).message}${unreachable.message}`).not.toContain(TOKEN);
  });

  it("webhook-info prints what Telegram says of the bot: where it delivers and whether that is this server, what waits, the last error; and changes nothing", async () => {
    const stub = botStub();
    expect(await run(["webhook-info"], ENV, stub.fetch)).toEqual(["Bot: @safar_test_bot", "Webhook: (not set: Telegram delivers nothing)", `This server: NO, its address is ${OURS} (run set-webhook to take the bot's updates)`, "Updates waiting: 0", "Last error: none"]);
    expect(stub.calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo"]);
    expect(stub.webhook).toBeNull();
    await run(["set-webhook"], ENV, stub.fetch);
    expect(await run(["webhook-info"], ENV, stub.fetch)).toEqual(["Bot: @safar_test_bot", `Webhook: ${OURS}`, "This server: yes, the bot delivers here", "Updates waiting: 0", "Last error: none", "Updates asked for: message"]);
    expect((await run(["webhook-info"], { TELEGRAM_BOT_TOKEN: TOKEN }, stub.fetch))[2]).toBe("This server: unknown, PUBLIC_ORIGIN is not set");
    const failing: typeof fetch = async (input) =>
      new Response(JSON.stringify({ ok: true, result: String(input).endsWith("/getMe") ? { id: 1, username: "b" } : { url: `https://x/${TOKEN}/webhook`, pending_update_count: 3, last_error_message: "Wrong response from the webhook: 502 Bad Gateway", last_error_date: 1_795_000_000 } }));
    expect(await run(["webhook-info"], ENV, failing)).toEqual(["Bot: @b", "Webhook: https://x/<token>/webhook", `This server: NO, its address is ${OURS} (run set-webhook to take the bot's updates)`, "Updates waiting: 3", `Last error: Wrong response from the webhook: 502 Bad Gateway (${new Date(1_795_000_000_000).toISOString()})`]);
  });
});
