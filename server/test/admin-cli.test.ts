import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminError, OWNER_COMMANDS, runAdminCommand, type AdminEnv } from "../src/admin/commands.js";
import { get, postJson, signInAs } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

describe("the admin command line", () => {
  let app: TestApp;
  let pool: pg.Pool;
  /** What the commands run as: the application (the owner only for the commands of the owner), as src/admin/cli.ts does. */
  let appPool: pg.Pool;

  /** The settings the invite links are made of, as a server has them. */
  const LINKS = { TELEGRAM_BOT_USERNAME: "safar_cli_bot", PUBLIC_ORIGIN: "https://safar.example.uz" };

  /** Runs a command the way src/admin/cli.ts does and returns what it printed. */
  const runWith = async (env: AdminEnv, ...argv: string[]): Promise<string> => {
    const lines: string[] = [];
    await runAdminCommand(OWNER_COMMANDS.has(argv[0] ?? "") ? pool : appPool, argv, (line) => lines.push(line), env);
    return lines.join("\n");
  };
  const run = (...argv: string[]) => runWith(LINKS, ...argv);
  const companyIdOf = (output: string) => Number(/^Company (\d+) created/.exec(output)![1]);

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    appPool = new pg.Pool({ connectionString: app.appDatabaseUrl });
  });

  afterAll(async () => {
    await appPool?.end();
    await pool?.end();
    await app?.close();
  });

  it("sets up an installation: a company, its first admin, and the admin signs in", async () => {
    const created = await run("create-company", "--name", "Safar Trans", "--app-name", "Safar Trans Cabinet");
    const companyId = companyIdOf(created);
    const added = await run("add-member", "--company", String(companyId), "--telegram-id", "1001", "--name", "Ibrohim", "--role", "admin");

    expect(added).toMatch(/^Member added: user \d+, Telegram 1001, Ibrohim, admin$/);
    const me = await (await get(app, "/api/me", await signInAs(app, 1001))).json();
    expect(me).toMatchObject({ user: { name: "Ibrohim" }, company: { id: companyId, name: "Safar Trans", appName: "Safar Trans Cabinet" }, role: "admin" });
    expect((await (await get(app, "/api/currencies", await signInAs(app, 1001))).json()).currencies).toHaveLength(7);
  });

  it("invites the first admin by a link, without anybody typing a Telegram id", async () => {
    const companyId = companyIdOf(await run("create-company", "--name", "Invited Trans"));

    const lines = (await run("create-invite", "--company", String(companyId), "--name", "Ibrohim aka", "--role", "admin")).split("\n");

    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^Invite \d+ created: Ibrohim aka, admin, good until \d{4}-\d{2}-\d{2}, for one person$/);
    const telegram = /^Telegram: (https:\/\/t\.me\/safar_cli_bot\?startapp=([A-Za-z0-9_-]{22,}))$/.exec(lines[1]!)!;
    const browser = /^Browser:  (https:\/\/safar\.example\.uz\/\?invite=([A-Za-z0-9_-]{22,}))$/.exec(lines[2]!)!;
    expect(telegram[2]).toBe(browser[2]);

    // The system invited: nobody is named as the creator, here or in the history.
    const rows = await app.query<{ id: string; created_by: null; days: number }>(
      "SELECT id, created_by, round(extract(epoch FROM expires_at - created_at) / 86400)::int AS days FROM invites WHERE company_id = $1",
      [companyId],
    );
    expect(rows).toEqual([{ id: expect.any(String), created_by: null, days: 7 }]);

    const joined = await postJson(app, "/api/auth/dev", { telegramId: 4001, invite: telegram[2] });
    expect(joined.status).toBe(200);
    expect(await joined.json()).toMatchObject({ user: { name: "Ibrohim aka" }, company: { id: companyId, name: "Invited Trans" }, role: "admin" });
    expect(await app.query("SELECT created_by FROM memberships WHERE company_id = $1", [companyId])).toEqual([{ created_by: null }]);
    expect(
      await app.query("SELECT DISTINCT user_id FROM audit_log WHERE company_id = $1 AND table_name IN ('invites', 'memberships')", [companyId]),
    ).toEqual([{ user_id: null }]);
    // The first admin is in, and does the rest in the app.
    expect((await get(app, "/api/invites", await signInAs(app, 4001))).status).toBe(200);
  });

  it("prints the link it can make when only one of the two addresses is set, and refuses when neither is", async () => {
    const companyId = String(companyIdOf(await run("create-company", "--name", "Half configured")));
    const invite = ["create-invite", "--company", companyId, "--name", "A", "--role", "driver"];

    const botOnly = (await runWith({ TELEGRAM_BOT_USERNAME: "@safar_cli_bot" }, ...invite)).split("\n");
    expect(botOnly[1]).toMatch(/^Telegram: https:\/\/t\.me\/safar_cli_bot\?startapp=/);
    expect(botOnly[2]).toBe("Browser:  (PUBLIC_ORIGIN is not set)");

    const originOnly = (await runWith({ PUBLIC_ORIGIN: "http://localhost:3000/" }, ...invite)).split("\n");
    expect(originOnly[1]).toBe("Telegram: (TELEGRAM_BOT_USERNAME is not set)");
    expect(originOnly[2]).toMatch(/^Browser:  http:\/\/localhost:3000\/\?invite=/);

    for (const [env, message] of [
      [{}, /Set TELEGRAM_BOT_USERNAME or PUBLIC_ORIGIN/],
      [{ TELEGRAM_BOT_USERNAME: "not a bot" }, /TELEGRAM_BOT_USERNAME must be/],
      [{ PUBLIC_ORIGIN: "https://safar.example.uz/app" }, /PUBLIC_ORIGIN must be/],
    ] as Array<[AdminEnv, RegExp]>) {
      const failure = await runWith(env, ...invite).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AdminError);
      expect((failure as Error).message).toMatch(message);
    }
    expect(await app.query("SELECT count(*)::int AS invites FROM invites WHERE company_id = $1", [companyId])).toEqual([{ invites: 2 }]);
  });

  it("calls the app Trucknote unless told otherwise", async () => {
    const companyId = companyIdOf(await run("create-company", "--name", "Plain"));

    expect(await app.query("SELECT app_name FROM company_settings WHERE company_id = $1", [companyId])).toEqual([{ app_name: "Trucknote" }]);
  });

  it("lists the members of a company", async () => {
    const companyId = String(companyIdOf(await run("create-company", "--name", "Listed")));
    expect(await run("list-members", "--company", companyId)).toBe("No members yet");

    await run("add-member", "--company", companyId, "--telegram-id", "2001", "--name", "Akmal", "--role", "owner");
    await run("add-member", "--company", companyId, "--telegram-id", "9007199254740993", "--name", "Sardor", "--role", "driver");
    await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1 AND role = 'driver'", [companyId]);

    const lines = (await run("list-members", "--company", companyId)).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d+\t2001\towner\tactive\tAkmal$/);
    expect(lines[1]).toMatch(/^\d+\t9007199254740993\tdriver\tinactive\tSardor$/);
  });

  it("says in one line what is wrong with a command", async () => {
    const companyId = String(companyIdOf(await run("create-company", "--name", "Errors")));
    await run("add-member", "--company", companyId, "--telegram-id", "3001", "--name", "Once", "--role", "driver");

    const failures: Array<[string[], RegExp]> = [
      [[], /Usage:/],
      [["drop-everything"], /Unknown command "drop-everything"/],
      [["create-company"], /--name is required/],
      [["create-company", "--name", "  "], /--name is required/],
      [["create-company", "--name", "a\u0000b"], /--name must not have the NUL character in it/],
      [["create-company", "--name", "A", "--app-name", "a\u0000b"], /--app-name must not have the NUL character in it/],
      [["add-member", "--telegram-id", "1", "--name", "A", "--role", "admin"], /--company is required/],
      [["add-member", "--company", "x", "--telegram-id", "1", "--name", "A", "--role", "admin"], /--company must be the id/],
      [["add-member", "--company", companyId, "--name", "A", "--role", "admin"], /--telegram-id is required/],
      [["add-member", "--company", companyId, "--telegram-id", "@ibrohim", "--name", "A", "--role", "admin"], /--telegram-id must be the number/],
      [["add-member", "--company", companyId, "--telegram-id", "1", "--role", "admin"], /--name is required/],
      [["add-member", "--company", companyId, "--telegram-id", "1", "--name", "a\u0000b", "--role", "admin"], /--name must not have the NUL character in it/],
      [["add-member", "--company", companyId, "--telegram-id", "1", "--name", "A", "--role", "boss"], /--role must be one of admin, owner, driver, office/],
      [["add-member", "--company", "999999", "--telegram-id", "1", "--name", "A", "--role", "admin"], /There is no company 999999/],
      [["add-member", "--company", companyId, "--telegram-id", "3001", "--name", "Twice", "--role", "admin"], /already a member/],
      [["list-members", "--company", "999999"], /There is no company 999999/],
      [["create-invite", "--name", "A", "--role", "admin"], /--company is required/],
      [["create-invite", "--company", companyId, "--role", "admin"], /--name is required/],
      [["create-invite", "--company", companyId, "--name", "x".repeat(101), "--role", "admin"], /--name must be at most 100/],
      [["create-invite", "--company", companyId, "--name", "a\u0000b", "--role", "admin"], /--name must not have the NUL character in it/],
      [["create-invite", "--company", companyId, "--name", "A"], /--role is required/],
      // A name of characters nobody sees is no name here either: the rule of the app's own forms.
      [["create-invite", "--company", companyId, "--name", "\u{200B}\u{FEFF}", "--role", "admin"], /--name must be a name a person can read/],
      [["add-member", "--company", companyId, "--telegram-id", "3002", "--name", "\u{200B}", "--role", "admin"], /--name must be a name a person can read/],
      [["create-company", "--name", "\u{2060}\u{200D}"], /--name must be a name a person can read/],
      [["create-invite", "--company", companyId, "--name", "A", "--role", "boss"], /--role must be one of admin, owner, driver, office/],
      [["create-invite", "--company", "999999", "--name", "A", "--role", "admin"], /There is no company 999999/],
    ];
    for (const [argv, message] of failures) {
      const failure = await run(...argv).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure, argv.join(" ")).toBeInstanceOf(AdminError);
      expect((failure as Error).message).toMatch(message);
    }
    // Nothing of the refused commands was kept.
    expect((await run("list-members", "--company", companyId)).split("\n")).toHaveLength(1);
    expect(await app.query("SELECT 1 FROM invites WHERE company_id = $1", [companyId])).toEqual([]);
  });

  it("applies the migrations on request, and has nothing to do on a database that is up to date", async () => {
    expect(await run("migrate")).toBe("The database is up to date");
  });

  it("runs as a program: reads DATABASE_URL, prints the result, and fails with a message and a non-zero code", () => {
    const serverDir = fileURLToPath(new URL("../", import.meta.url));
    const cli = (args: string[], env: Record<string, string | undefined>) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/admin/cli.ts", ...args], {
        cwd: serverDir,
        env: { ...process.env, DATABASE_URL: app.appDatabaseUrl, ...env },
        encoding: "utf8",
      });

    const created = cli(["create-company", "--name", "From the shell"], {});
    expect(created.status).toBe(0);
    expect(created.stdout).toMatch(/^Company \d+ created: From the shell/);

    const companyId = /^Company (\d+) created/.exec(created.stdout)![1]!;
    const invited = cli(["create-invite", "--company", companyId, "--name", "From the shell", "--role", "admin"], {
      TELEGRAM_BOT_USERNAME: "safar_shell_bot",
      PUBLIC_ORIGIN: "https://shell.example.uz",
    });
    expect(invited.status).toBe(0);
    expect(invited.stdout).toMatch(/\nTelegram: https:\/\/t\.me\/safar_shell_bot\?startapp=[A-Za-z0-9_-]{22,}\nBrowser:  https:\/\/shell\.example\.uz\/\?invite=[A-Za-z0-9_-]{22,}\n$/);

    const unknown = cli(["create-company", "--nmae", "Typo"], {});
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/^Error: /);
    expect(unknown.stderr).not.toMatch(/\n\s+at /);

    const missing = cli(["list-members"], {});
    expect(missing.status).toBe(1);
    expect(missing.stderr).toBe("Error: --company is required\n");
  }, 30_000);
});
