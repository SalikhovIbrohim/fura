import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminError, runAdminCommand, type AdminEnv } from "../src/admin/commands.js";
import { TEST_BOT_TOKEN } from "./helpers/bot.js";
import { TEST_SERVICE_EMAIL } from "./helpers/google.js";
import { NOON, mirrorsKit } from "./helpers/mirrors.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The admin commands of the mirrors: set-group and unset-group, set-sheet and unset-sheet, check-mirrors. They do
 * what the command /bind and the settings of the app do, from the server, and talk to the same stubs of Telegram and
 * Google as the app of the test.
 */
describe("the admin commands of the mirrors", () => {
  let app: TestApp;
  let kit: ReturnType<typeof mirrorsKit>;
  let pool: pg.Pool;
  let folder: string;
  let keyFile: string;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = mirrorsKit(app);
    pool = new pg.Pool({ connectionString: app.appDatabaseUrl });
    folder = mkdtempSync(join(tmpdir(), "safar-key-"));
    keyFile = join(folder, "service-account.json");
    writeFileSync(keyFile, JSON.stringify({ type: "service_account", client_email: app.google.account.clientEmail, private_key: app.google.account.privateKey, token_uri: app.google.account.tokenUrl }));
  });

  afterAll(async () => {
    rmSync(folder, { recursive: true, force: true });
    await pool?.end();
    await app?.close();
  });

  const fetchStub: typeof fetch = (input, init) => {
    const address = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return app.telegram.handles(address) ? app.telegram.fetch(input, init) : app.google.fetch(input, init);
  };
  const env = (): AdminEnv => ({ TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, GOOGLE_SERVICE_ACCOUNT_FILE: keyFile });
  const runWith = async (settings: AdminEnv, ...argv: string[]): Promise<string[]> => {
    const lines: string[] = [];
    await runAdminCommand(pool, argv, (line) => lines.push(line), settings, fetchStub);
    return lines;
  };
  const run = (...argv: string[]) => runWith(env(), ...argv);
  const refusal = async (...argv: string[]): Promise<string> => {
    const error = await run(...argv).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AdminError);
    return (error as AdminError).message;
  };

  it("set-group binds a supergroup after asking Telegram about it, says whether it has topics and how many events were not sent; unset-group takes it away", async () => {
    const company = await kit.newCompany("Cli group");
    await kit.cashMove(company, "contributions");
    const chatId = kit.newGroup();
    app.telegram.group(chatId)!.title = "Логистика зеркало";

    // The id of a group is below zero: given as a value of its own, as people type it.
    const lines = await run("set-group", "--company", String(company.id), "--chat-id", String(chatId));
    expect(lines).toEqual([
      `Company ${company.id} is mirrored to the group ${chatId} (Логистика зеркало)`,
      "Topics: yes, each truck gets a topic of its own",
      "Events from before were not sent to the group: 1. The admin sends them from the app (Settings, Mirrors) when they are wanted",
    ]);
    expect(await kit.settings(company.id)).toMatchObject({ group: String(chatId), forum: true });
    // The system did it: the history names nobody.
    const audit = await app.query<{ user_id: number | null }>("SELECT user_id FROM audit_log WHERE company_id = $1 AND table_name = 'company_settings' ORDER BY id DESC LIMIT 1", [company.id]);
    expect(audit).toEqual([{ user_id: null }]);

    // Written with "=" too; a group without topics is bound, and said to be flat.
    const flat = kit.newGroup({ isForum: false, botStatus: "member" });
    expect((await run("set-group", "--company", String(company.id), `--chat-id=${flat}`))[1]).toContain("Topics: no, everything goes to the main chat");
    expect(await kit.settings(company.id)).toMatchObject({ group: String(flat), forum: false });

    expect(await run("unset-group", "--company", String(company.id))).toEqual([`Company ${company.id} has no mirror group any more`]);
    expect(await run("unset-group", "--company", String(company.id))).toEqual([`Company ${company.id} had no mirror group`]);
    expect((await kit.settings(company.id)).group).toBeNull();
  });

  it("set-group refuses what cannot be a mirror, in one line, and changes nothing", async () => {
    const [company, other] = [await kit.newCompany("Cli refusals"), await kit.newCompany("Cli taken")];
    const id = String(company.id);
    expect(await refusal("set-group", "--company", id, "--chat-id", String(kit.newGroup({ type: "group", isForum: false, botStatus: "member" })))).toContain("The chat is not a supergroup");
    expect(await refusal("set-group", "--company", id, "--chat-id", String(kit.newGroup({ botStatus: "member" })))).toContain("the bot is not an admin of it");
    expect(await refusal("set-group", "--company", id, "--chat-id", String(kit.newGroup({ canManageTopics: false })))).toContain("may not manage topics");
    expect(await refusal("set-group", "--company", id, "--chat-id", "-1009999999999")).toContain("chat not found");
    const taken = await kit.bind(other);
    expect(await refusal("set-group", "--company", id, "--chat-id", String(taken))).toBe("The group is the mirror of another company already. Nothing was changed");
    expect(await refusal("set-group", "--company", id, "--chat-id", "12345")).toContain("--chat-id must be the id of a group");
    expect(await refusal("set-group", "--company", id)).toBe("--chat-id is required");
    expect(await refusal("set-group", "--company", "999999", "--chat-id", String(taken))).toBe("There is no company 999999");
    const noBot = await runWith({ GOOGLE_SERVICE_ACCOUNT_FILE: keyFile }, "set-group", "--company", id, "--chat-id", String(taken)).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect((noBot as AdminError).message).toContain("Set TELEGRAM_BOT_TOKEN");
    expect((await kit.settings(company.id)).group).toBeNull();
  });

  it("set-sheet names the spreadsheet by its id or its address, and check-mirrors says whether the two mirrors work now", async () => {
    const company = await kit.newCompany("Cli sheet");
    const id = String(company.id);
    await kit.cashMove(company, "contributions");
    expect(await run("check-mirrors", "--company", id)).toEqual([
      "Telegram group: not bound (an admin sends /bind in the group, or run set-group)",
      "Telegram queue: waiting 1, failed 0, skipped 0; last sent never",
      "Google sheet: not named (run set-sheet, or the admin names it in the app)",
      "Sheet queue: waiting 1, failed 0, skipped 0; last sent never",
    ]);

    const sheetId = app.google.newSheet();
    expect(await run("set-sheet", "--company", id, "--sheet-id", `https://docs.google.com/spreadsheets/d/${sheetId}/edit#gid=0`)).toEqual([
      `Company ${id} is mirrored to the Google spreadsheet ${sheetId}`,
      "Events from before were not sent to the sheet: 1. The admin sends them from the app (Settings, Mirrors) when they are wanted",
      `Check it with: check-mirrors --company ${id}`,
    ]);
    expect((await kit.settings(company.id)).sheet).toBe(sheetId);
    const chatId = kit.newGroup();
    await run("set-group", "--company", id, "--chat-id", String(chatId));

    const working = await run("check-mirrors", "--company", id);
    expect(working[0]).toBe(`Telegram group: ${chatId} (Зеркало): OK, with topics`);
    expect(working[2]).toBe(`Google sheet: ${sheetId}: OK, the service account ${TEST_SERVICE_EMAIL} can write to the tab "Safar"`);
    // The check made the tab and wrote its header, as the first event would.
    expect(app.google.rows(sheetId)).toEqual([["Дата и время", "Кто внёс", "Операция", "Фура", "Рейс", "Водитель", "Клиент", "Категория", "Сумма", "Валюта", "Курс", "Сумма в USD", "Статус", "ID записи"]]);

    // What is wrong is said in words a person can act on.
    app.google.unshare(sheetId);
    app.telegram.group(chatId)!.botStatus = "kicked";
    const broken = await run("check-mirrors", "--company", id);
    expect(broken[0]).toBe(`Telegram group: ${chatId}: NOT WORKING. The group has topics, and the bot is not an admin of it. Make the bot an admin with the right to manage topics, then try again`);
    expect(broken[2]).toBe(`Google sheet: ${sheetId}: NOT WORKING, the spreadsheet is not shared with ${TEST_SERVICE_EMAIL} as an editor (or the Google Sheets API is not enabled for the project of the account)`);
    app.google.unshare(sheetId, false);
    app.google.revoke();
    expect((await run("check-mirrors", "--company", id))[2]).toContain("Google does not take the key of the service account");
    app.google.revoke(false);

    // Without the settings of the installation nothing is asked of anybody.
    expect(await runWith({}, "check-mirrors", "--company", id)).toEqual([
      `Telegram group: ${chatId}, but TELEGRAM_BOT_TOKEN is not set: nothing is sent`,
      "Telegram queue: waiting 0, failed 0, skipped 1; last sent never",
      `Google sheet: ${sheetId}, but GOOGLE_SERVICE_ACCOUNT_FILE is not set: nothing is written`,
      "Sheet queue: waiting 0, failed 0, skipped 1; last sent never",
    ]);
    expect((await runWith({ TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN }, "set-sheet", "--company", id, "--sheet-id", sheetId)).at(-1)).toContain("GOOGLE_SERVICE_ACCOUNT_FILE is not set");

    expect(await run("unset-sheet", "--company", id)).toEqual([`Company ${id} has no Google sheet any more`]);
    expect((await kit.settings(company.id)).sheet).toBeNull();
    expect(await refusal("set-sheet", "--company", id, "--sheet-id", "not a sheet")).toContain("--sheet-id must be the id of a Google spreadsheet");
    const badKey = join(folder, "bad.json");
    writeFileSync(badKey, "{}");
    await run("set-sheet", "--company", id, "--sheet-id", sheetId);
    const failure = await runWith({ GOOGLE_SERVICE_ACCOUNT_FILE: badKey }, "check-mirrors", "--company", id).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect((failure as AdminError).message).toContain("no client_email or private_key");
    expect(((await runWith({ GOOGLE_SERVICE_ACCOUNT_FILE: join(folder, "missing.json") }, "check-mirrors", "--company", id).catch((caught: unknown) => caught)) as AdminError).message).toContain("names a file that cannot be read");
  });
});
