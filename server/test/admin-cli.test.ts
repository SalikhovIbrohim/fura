import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminError, runAdminCommand } from "../src/admin/commands.js";
import { get, signInAs } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

describe("the admin command line", () => {
  let app: TestApp;
  let pool: pg.Pool;

  /** Runs a command the way src/admin/cli.ts does and returns what it printed. */
  const run = async (...argv: string[]): Promise<string> => {
    const lines: string[] = [];
    await runAdminCommand(pool, argv, (line) => lines.push(line));
    return lines.join("\n");
  };
  const companyIdOf = (output: string) => Number(/^Company (\d+) created/.exec(output)![1]);

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
  });

  afterAll(async () => {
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

  it("calls the app Safar unless told otherwise", async () => {
    const companyId = companyIdOf(await run("create-company", "--name", "Plain"));

    expect(await app.query("SELECT app_name FROM company_settings WHERE company_id = $1", [companyId])).toEqual([{ app_name: "Safar" }]);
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
      [["add-member", "--telegram-id", "1", "--name", "A", "--role", "admin"], /--company is required/],
      [["add-member", "--company", "x", "--telegram-id", "1", "--name", "A", "--role", "admin"], /--company must be the id/],
      [["add-member", "--company", companyId, "--name", "A", "--role", "admin"], /--telegram-id is required/],
      [["add-member", "--company", companyId, "--telegram-id", "@ibrohim", "--name", "A", "--role", "admin"], /--telegram-id must be the number/],
      [["add-member", "--company", companyId, "--telegram-id", "1", "--role", "admin"], /--name is required/],
      [["add-member", "--company", companyId, "--telegram-id", "1", "--name", "A", "--role", "boss"], /--role must be one of admin, owner, driver, office/],
      [["add-member", "--company", "999999", "--telegram-id", "1", "--name", "A", "--role", "admin"], /There is no company 999999/],
      [["add-member", "--company", companyId, "--telegram-id", "3001", "--name", "Twice", "--role", "admin"], /already a member/],
      [["list-members", "--company", "999999"], /There is no company 999999/],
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
  });

  it("applies the migrations on request, and has nothing to do on a database that is up to date", async () => {
    expect(await run("migrate")).toBe("The database is up to date");
  });

  it("runs as a program: reads DATABASE_URL, prints the result, and fails with a message and a non-zero code", () => {
    const serverDir = fileURLToPath(new URL("../", import.meta.url));
    const cli = (args: string[], env: Record<string, string | undefined>) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/admin/cli.ts", ...args], {
        cwd: serverDir,
        env: { ...process.env, DATABASE_URL: app.databaseUrl, ...env },
        encoding: "utf8",
      });

    const created = cli(["create-company", "--name", "From the shell"], {});
    expect(created.status).toBe(0);
    expect(created.stdout).toMatch(/^Company \d+ created: From the shell/);

    const unknown = cli(["create-company", "--nmae", "Typo"], {});
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/^Error: /);
    expect(unknown.stderr).not.toMatch(/\n\s+at /);

    const missing = cli(["list-members"], {});
    expect(missing.status).toBe(1);
    expect(missing.stderr).toBe("Error: --company is required\n");
  }, 30_000);
});
