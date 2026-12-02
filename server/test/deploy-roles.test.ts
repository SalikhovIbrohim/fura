import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_DELETE_TABLES } from "../src/admin/app-role.js";
import { migrate } from "../src/migrate.js";
import { TEST_BOT_TOKEN } from "./helpers/bot.js";
import { Problem, changePassword, convertToTwoRoles, describeInstallation, formatOpenSteps, formatReport, makeCopy, readInstallation, readSettings, restore, runChecks, setupDatabase, stamp } from "./helpers/deploy.js";
import { get, signInAs } from "./helpers/http.js";
import { ADMIN, asAdmin, createInstallation, grantFromSource, urlOf, type Installation } from "./helpers/installation.js";
import { startTestApp } from "./helpers/test-app.js";

/**
 * Setting PostgreSQL up for an installation, turning an installation with one role into one with two, changing a
 * password, and the report of what is wrong with an installation (deploy/lib/database-setup.mjs, checks.mjs). All of
 * it against the real PostgreSQL, with `safar_test` as the administrator.
 */

const serverDir = fileURLToPath(new URL("../", import.meta.url));
const appDir = join(serverDir, "..");
const migrationsDir = join(serverDir, "migrations");
const templatePath = join(appDir, "deploy", "safar.env.template");

const problemOf = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "no problem",
    (error: unknown) => {
      expect(error, String((error as Error)?.stack)).toBeInstanceOf(Problem);
      return (error as Error).message;
    },
  );

/** Whether a role can log in to a database with a password. */
async function logsIn(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

describe("setting up the database of a clean machine", () => {
  const tag = randomBytes(4).toString("hex");
  const role = `safar_test_setup_${tag}`;
  const database = `safar_test_setup_${tag}`;
  let root: string;
  let settingsPath: string;
  let ownerPath: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "safar-setup-"));
    settingsPath = join(root, "config", "safar.env");
    ownerPath = join(root, "config", "safar-owner.env");
  });

  afterAll(async () => {
    await asAdmin(async (client) => {
      const databases = await client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1", [`${database}%`]);
      for (const row of databases.rows) await client.query(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
      const roles = await client.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE rolname LIKE $1", [`${role}%`]);
      for (const row of roles.rows) await client.query(`DROP ROLE IF EXISTS "${row.rolname}"`);
    });
    await rm(root, { recursive: true, force: true });
  });

  const setup = (options: Record<string, unknown> = {}) => setupDatabase({ settingsPath, templatePath, admin: ADMIN, role, database, ...options });

  it("without the administrator's password nothing is made", async () => {
    expect(await problemOf(setup({ admin: undefined }))).toMatch(/^Set PGPASSWORD to the password of the PostgreSQL administrator/);
    expect(existsSync(settingsPath)).toBe(false);
    expect(await asAdmin(async (client) => (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount)).toBe(0);
  });

  it("makes the owner, the application role and the database, and writes the two settings files with new passwords that are printed nowhere", async () => {
    const lines: string[] = await setup({ port: "3155", origin: "https://safar.example.uz" });
    expect(lines).toEqual([
      `Created the role "${role}".`,
      `Created the role "${role}_app".`,
      `Created the database "${database}", owned by "${role}".`,
      `Wrote the settings file ${settingsPath} and the owner's file ${ownerPath}. Only administrators and the service should be able to read them.`,
    ]);
    const installation = await readInstallation(settingsPath);
    expect(installation.split).toBe(true);
    expect(installation.ownerPath).toBe(ownerPath);
    expect([installation.app.user, installation.owner.user, installation.app.database]).toEqual([`${role}_app`, role, database]);
    expect(installation.app.password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(installation.owner.password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(installation.app.password).not.toBe(installation.owner.password);
    for (const line of lines) {
      expect(line).not.toContain(installation.app.password);
      expect(line).not.toContain(installation.owner.password);
    }
    // The service's file has the application's connection only; the owner's is in the file the service does not read.
    const own = await readSettings(settingsPath);
    expect(own.MIGRATION_DATABASE_URL).toBeUndefined();
    expect(own).toMatchObject({ PORT: "3155", HOST: "127.0.0.1", NODE_ENV: "production", TRUST_PROXY: "127.0.0.1", PUBLIC_ORIGIN: "https://safar.example.uz" });
    expect((await readFile(settingsPath)).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    if (process.platform !== "win32") expect((await stat(ownerPath)).mode & 0o077).toBe(0);

    const ownerUrl = urlOf(role, database, installation.owner.password);
    const appUrl = urlOf(`${role}_app`, database, installation.app.password);
    expect([await logsIn(ownerUrl), await logsIn(appUrl)]).toEqual([true, true]);
    const facts = await asAdmin(async (client) => ({
      database: (await client.query("SELECT pg_encoding_to_char(d.encoding) AS encoding, r.rolname AS owner FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname = $1", [database])).rows[0],
      roles: (await client.query("SELECT rolname, rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname LIKE $1 ORDER BY 1", [`${role}%`])).rows,
    }));
    expect(facts.database).toEqual({ encoding: "UTF8", owner: role });
    expect(facts.roles).toEqual([role, `${role}_app`].map((rolname) => ({ rolname, rolsuper: false, rolcreatedb: false, rolcreaterole: false })));

    // The first start: the owner migrates, the application role gets its rights and is restricted.
    const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
    try {
      await migrate(owner);
    } finally {
      await owner.end();
    }
    await grantFromSource(ownerUrl, appUrl);
    expect(await describeInstallation(settingsPath)).toEqual({
      restricted: true,
      lines: [
        `The application connects as "${role}_app": owns no table, cannot create or truncate, may delete only from: ${[...APP_DELETE_TABLES].sort().join(", ")}.`,
        expect.stringMatching(new RegExp(`^The migrations are applied as "${role}" \\(.*safar-owner\\.env\\): owns \\d+ of \\d+ tables, may create in the schema`)),
        "The restricted application role is in use.",
      ],
    });
  });

  it("run again, it keeps everything as it is and needs no administrator", async () => {
    const before = [await readFile(settingsPath, "utf8"), await readFile(ownerPath, "utf8")];
    expect(await setup({ admin: undefined, port: "9999" })).toEqual([`Kept the settings file ${settingsPath}: the database "${database}" and its roles answer.`]);
    expect([await readFile(settingsPath, "utf8"), await readFile(ownerPath, "utf8")]).toEqual(before);
  });

  it("a database that holds tables and has lost its settings file is not given new passwords", async () => {
    const kept = await readFile(settingsPath, "utf8");
    const { owner } = await readInstallation(settingsPath);
    await rm(settingsPath);
    try {
      expect(await problemOf(setup())).toMatch(new RegExp(`^The database "${database}" exists and holds \\d+ tables, but there is no settings file .*Nothing was changed`));
      expect(existsSync(settingsPath)).toBe(false);
      expect(await logsIn(urlOf(role, database, owner.password))).toBe(true);
    } finally {
      await writeFile(settingsPath, kept);
    }
  });

  it("on a new machine with the settings files brought from the old one, the roles are made with the passwords of the files, and the database is left to the restore", async () => {
    // The old machine: an installation with data, and a copy of it.
    const old = await createInstallation();
    const elsewhere = await mkdtemp(join(tmpdir(), "safar-moved-"));
    try {
      const copy = await makeCopy({ folder: old.backups, connection: (await readInstallation(old.settingsPath)).owner });
      // The new machine: the files name roles and a database that PostgreSQL there has never seen.
      const names = { owner: `${role}_moved`, app: `${role}_moved_app`, database: `${database}_moved` };
      const moved = join(elsewhere, "config", "safar.env");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(dirname(moved));
      await writeFile(moved, `DATABASE_URL=${urlOf(names.app, names.database, "app-password-of-the-old-machine")}\nPORT=3100\n`);
      await writeFile(join(elsewhere, "config", "safar-owner.env"), `MIGRATION_DATABASE_URL=${urlOf(names.owner, names.database, "owner-password-of-the-old-machine")}\n`);
      const before = await readFile(moved, "utf8");

      expect(await problemOf(setupDatabase({ settingsPath: moved, templatePath, admin: undefined, createDatabase: false }))).toMatch(/does not answer .*making what is missing needs the PostgreSQL administrator/);
      expect(await setupDatabase({ settingsPath: moved, templatePath, admin: ADMIN, createDatabase: false })).toEqual([
        `Created the role "${names.owner}".`,
        `Created the role "${names.app}".`,
        `There is no database "${names.database}" yet: the restore makes it.`,
        `Kept the settings file ${moved}.`,
      ]);
      expect(await readFile(moved, "utf8")).toBe(before);

      const report = await restore({ installation: await readInstallation(moved), from: copy.path, mode: "replace", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource });
      expect(report).toMatchObject({ database: names.database, kept: undefined });
      expect(report.appRole).toMatchObject({ role: names.app, restricted: true });
      expect(await logsIn(urlOf(names.app, names.database, "app-password-of-the-old-machine"))).toBe(true);
    } finally {
      await old.remove();
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("with --single-role there is one role and one file, as older installations have it", async () => {
    const single = join(root, "single", "safar.env");
    const lines: string[] = await setupDatabase({ settingsPath: single, templatePath, admin: ADMIN, role: `${role}_one`, database: `${database}_one`, singleRole: true });
    expect(lines.slice(0, 2)).toEqual([`Created the role "${role}_one".`, `Created the database "${database}_one", owned by "${role}_one".`]);
    expect(await readdir(dirname(single))).toEqual(["safar.env"]);
    expect((await readInstallation(single)).split).toBe(false);
    expect(await problemOf(setupDatabase({ settingsPath: join(root, "bad", "safar.env"), templatePath, admin: ADMIN, role: "Safar; DROP" }))).toMatch(/--role must be lower-case letters, digits and underscores/);
  });
});

describe("turning an installation with one role into one with two", () => {
  let installation: Installation;
  const now = new Date(2026, 11, 2, 10, 0, 0);

  beforeAll(async () => {
    installation = await createInstallation({ singleRole: true, extraSettings: "# The bot\r\nTELEGRAM_BOT_TOKEN=123:abc\r\n\r\n# DATABASE_URL=postgres://an-example-in-a-comment\r\n" });
  });

  afterAll(async () => {
    await installation?.remove();
  });

  it("as it is, the application runs as the owner of the tables, and the status says so", async () => {
    expect(await describeInstallation(installation.settingsPath)).toEqual({
      restricted: false,
      lines: [expect.stringMatching(new RegExp(`^The application connects as "${installation.ownerRole}": owns \\d+ of \\d+ tables, may create in the schema`)), "The restricted application role is NOT in use: deploy/database-roles.mjs --convert sets it up."],
    });
  });

  it("without the administrator's password, and for a superuser, nothing is changed", async () => {
    const before = await readFile(installation.settingsPath, "utf8");
    expect(await problemOf(convertToTwoRoles({ settingsPath: installation.settingsPath, admin: undefined, grantAppRole: grantFromSource }))).toMatch(/^Set PGPASSWORD/);
    expect(await problemOf(convertToTwoRoles({ settingsPath: installation.settingsPath, admin: ADMIN, appRole: installation.ownerRole, grantAppRole: grantFromSource }))).toMatch(/is the role that owns the tables/);
    expect(await readFile(installation.settingsPath, "utf8")).toBe(before);
    expect(existsSync(installation.ownerSettingsPath)).toBe(false);

    const superuser = join(installation.root, "superuser.env");
    await writeFile(superuser, `DATABASE_URL=${urlOf(ADMIN.user, installation.database, ADMIN.password)}\n`);
    expect(await problemOf(convertToTwoRoles({ settingsPath: superuser, admin: ADMIN, grantAppRole: grantFromSource }))).toMatch(/names the superuser "safar_test"/);
  });

  it("the owner's connection moves to its own file, a restricted role is made, and only then the settings file is pointed at it", async () => {
    const before = await readFile(installation.settingsPath, "utf8");
    const result = await convertToTwoRoles({ settingsPath: installation.settingsPath, admin: ADMIN, grantAppRole: grantFromSource, now });
    expect(result.changed).toBe(true);
    expect(result.keptSettings).toBe(`${installation.settingsPath}.${stamp(now)}.bak`);
    expect(await readFile(result.keptSettings, "utf8")).toBe(before);
    expect(result.lines).toEqual([
      `Wrote the owner's connection to ${installation.ownerSettingsPath}.`,
      `Created the role "${installation.appRole}".`,
      `The role "${installation.appRole}" has the rights of the application: owns no table, cannot create or truncate, may delete only from: ${[...APP_DELETE_TABLES].sort().join(", ")}.`,
      `DATABASE_URL in ${installation.settingsPath} now names "${installation.appRole}". The file as it was is kept as ${result.keptSettings}.`,
      "Restart the service for the application to connect as the new role.",
    ]);

    // The owner's file holds what DATABASE_URL was; the settings file differs in that one line and nothing else.
    expect((await readSettings(installation.ownerSettingsPath)).MIGRATION_DATABASE_URL).toBe(installation.ownerUrl);
    const after = await readFile(installation.settingsPath, "utf8");
    const changed = after.split("\n").filter((line, index) => line !== before.split("\n")[index]);
    expect(changed).toEqual([expect.stringMatching(new RegExp(`^DATABASE_URL=postgres://${installation.appRole}:[A-Za-z0-9_-]{32}@`))]);
    expect(after).toContain("# DATABASE_URL=postgres://an-example-in-a-comment\r\n");
    for (const line of result.lines) expect(line).not.toMatch(/:[A-Za-z0-9_-]{32}@/);

    const converted = await readInstallation(installation.settingsPath);
    expect(converted.split).toBe(true);
    expect((await describeInstallation(installation.settingsPath)).restricted).toBe(true);

    // The server runs on it as the new role: people sign in, and the journal is out of its reach.
    const app = await startTestApp({ databaseUrl: installation.ownerUrl, appDatabaseUrl: (await readSettings(installation.settingsPath)).DATABASE_URL });
    try {
      const company = await app.admin.createCompany("Converted Trans");
      await app.admin.addMember(company.id, 7101, "Admin", "admin");
      const cookie = await signInAs(app, 7101);
      expect((await get(app, "/api/me", cookie)).status).toBe(200);
      const users = await app.query<{ usename: string }>("SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()");
      expect(users.map((row) => row.usename)).toContain(installation.appRole);
    } finally {
      await app.close();
    }
  });

  it("run again, it only renews the rights of the application role", async () => {
    const before = await readFile(installation.settingsPath, "utf8");
    const owner = new pg.Pool({ connectionString: installation.ownerUrl, max: 1 });
    try {
      await owner.query(`REVOKE SELECT ON companies FROM ${installation.appRole}`);
    } finally {
      await owner.end();
    }
    const result = await convertToTwoRoles({ settingsPath: installation.settingsPath, admin: undefined, grantAppRole: grantFromSource });
    expect(result).toEqual({ changed: false, keptSettings: null, lines: [`The installation has two roles already: the owner "${installation.ownerRole}" and the application "${installation.appRole}". The rights of the application role were renewed.`] });
    expect(await readFile(installation.settingsPath, "utf8")).toBe(before);
    const application = new pg.Client({ connectionString: (await readSettings(installation.settingsPath)).DATABASE_URL });
    await application.connect();
    try {
      expect((await application.query("SELECT count(*)::int AS n FROM companies")).rows[0].n).toBe(1);
    } finally {
      await application.end();
    }
  });

  it("a role changes its own password: the file that names it is rewritten, the old password stops working, the file as it was is kept", async () => {
    const oldApp = (await readSettings(installation.settingsPath)).DATABASE_URL;
    const later = new Date(2026, 11, 3, 10, 0, 0);
    const lines: string[] = await changePassword({ settingsPath: installation.settingsPath, which: "app", now: later });
    expect(lines[0]).toBe(`The role "${installation.appRole}" has a new password, written to ${installation.settingsPath} (DATABASE_URL). The file as it was is kept as ${installation.settingsPath}.${stamp(later)}.bak: delete it once the service runs with the new password.`);
    const newApp = (await readSettings(installation.settingsPath)).DATABASE_URL;
    expect(newApp).not.toBe(oldApp);
    expect([await logsIn(oldApp), await logsIn(newApp)]).toEqual([false, true]);
    expect((await readSettings(`${installation.settingsPath}.${stamp(later)}.bak`)).DATABASE_URL).toBe(oldApp);

    await changePassword({ settingsPath: installation.settingsPath, which: "owner", now: later });
    const newOwner = (await readSettings(installation.ownerSettingsPath)).MIGRATION_DATABASE_URL;
    expect(newOwner).not.toBe(installation.ownerUrl);
    expect([await logsIn(installation.ownerUrl), await logsIn(newOwner)]).toEqual([false, true]);
    // The application's line was not touched by the owner's change.
    expect((await readSettings(installation.settingsPath)).DATABASE_URL).toBe(newApp);
    expect(await problemOf(changePassword({ settingsPath: installation.settingsPath, which: "postgres" }))).toMatch(/Whose password\? Say "app" or "owner"/);

    // A password in the file that is not the role's: said, and nothing is written.
    const wrong = join(installation.root, "wrong.env");
    await writeFile(wrong, `DATABASE_URL=${urlOf(installation.appRole, installation.database, "not-the-password")}\n`);
    expect(await problemOf(changePassword({ settingsPath: wrong, which: "app" }))).toMatch(/Could not connect to the database as .* with the password of/);
    expect(await readdir(installation.root)).not.toContain(expect.stringMatching(/^wrong\.env\..*\.bak$/));
  });
});

describe("the report of what is wrong with an installation", () => {
  let good: Installation;
  let plain: Installation;
  const now = new Date();
  const ORIGIN = "https://safar.example.uz";

  /** The application answering (or not), and Telegram saying where the bot delivers. */
  const world = (options: { health?: "ok" | "down" | "no-database"; webhook?: string | "unreachable" } = {}): typeof fetch => {
    return async (input) => {
      const address = String(input);
      if (address.endsWith("/api/health")) {
        if (options.health === "down") throw new TypeError("fetch failed");
        return options.health === "no-database" ? Response.json({ status: "degraded", database: "down" }, { status: 503 }) : Response.json({ status: "ok", database: "up" });
      }
      if (address.endsWith("/getWebhookInfo")) {
        expect(address).toBe(`https://api.telegram.org/bot${TEST_BOT_TOKEN}/getWebhookInfo`);
        if (options.webhook === "unreachable") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
        return Response.json({ ok: true, result: { url: options.webhook ?? `${ORIGIN}/api/telegram/webhook` } });
      }
      throw new Error(`unexpected address ${address}`);
    };
  };
  const goodFacts = () => ({
    service: { name: "SafarApp", exists: true, status: "Running", startMode: "Auto", account: "LocalSystem" },
    listeners: [{ port: 3100, address: "127.0.0.1" }, { port: 5432, address: "127.0.0.1" }, { port: 5432, address: "::1" }],
    firewall: [],
    acl: [{ path: "C:\\safar\\config\\safar.env", broad: [] }],
    task: { name: "Safar backup", exists: true, state: "Ready", lastResult: 0 },
  });
  type Result = { code: string; level: string; text: string; fix?: string; step?: boolean };
  const check = async (installation: Installation, options: Record<string, unknown> = {}): Promise<Result[]> =>
    runChecks({ installation: await readInstallation(installation.settingsPath), appDir, defaultBackupFolder: installation.backups, facts: goodFacts(), fetch: world(), now, ...options });
  const levels = (results: Result[]) => Object.fromEntries(results.map((result) => [result.code, result.level]));
  const one = (results: Result[], code: string) => results.find((result) => result.code === code)!;

  beforeAll(async () => {
    const settings = `TELEGRAM_BOT_TOKEN=${TEST_BOT_TOKEN}\nPUBLIC_ORIGIN=${ORIGIN}\n`;
    good = await createInstallation({ extraSettings: settings });
    plain = await createInstallation({ singleRole: true, extraSettings: settings });
    await makeCopy({ folder: good.backups, connection: (await readInstallation(good.settingsPath)).owner, now });
  });

  afterAll(async () => {
    await good?.remove();
    await plain?.remove();
  });

  it("an installation in order: everything is right, and the one open step is that copies do not leave the machine", async () => {
    const results = await check(good);
    expect(levels(results)).toEqual({ service: "ok", health: "ok", listen: "ok", firewall: "ok", secrets: "ok", migrations: "ok", role: "ok", "backup-task": "ok", backup: "ok", offsite: "warn", webhook: "ok" });
    expect(one(results, "backup-task").text).toBe("Ежедневная копия настроена: задача «Safar backup» в планировщике.");
    expect(one(results, "role").text).toBe(`Приложение работает под ограниченной ролью ${good.appRole}: менять схему, очищать таблицы и удалять записи журнала она не может.`);
    const report: string[] = formatReport(results);
    expect(report.at(-1)).toBe("Ошибок нет, предупреждений: 1.");
    expect(report.filter((line) => line.startsWith("ОШИБКА"))).toEqual([]);
    expect(formatOpenSteps(results)).toEqual([
      "Что ещё можно сделать (необязательно, приложение работает и без этого):",
      "  1. Копии не уходят с этой машины: если пропадёт диск, пропадут и они. Задайте в файле настроек, куда их отправлять.",
      "     BACKUP_TELEGRAM_CHAT_ID=<ваш Telegram ID>   или   BACKUP_RCLONE_REMOTE=<хранилище>:<папка>",
    ]);
  });

  it("the server as it is before any hardening: it works, and every open step is named with its command", async () => {
    // What update.ps1 meets the first time: one role, no task, no copies, settings readable by everybody.
    const facts = { ...goodFacts(), task: { name: "Safar backup", exists: false }, acl: [{ path: "C:\\safar\\config\\safar.env", broad: ["BUILTIN\\Users"] }] };
    const results = await check(plain, { facts });
    expect(levels(results)).toMatchObject({ service: "ok", health: "ok", migrations: "ok", role: "warn", secrets: "fail", "backup-task": "fail", backup: "fail", offsite: "warn" });
    expect(formatOpenSteps(results)).toEqual([
      "Что ещё можно сделать (необязательно, приложение работает и без этого):",
      "  1. Файлы с секретами читают все пользователи машины: C:\\safar\\config\\safar.env (BUILTIN\\Users).",
      "     powershell -ExecutionPolicy Bypass -File deploy\\windows\\protect-secrets.ps1",
      `  2. Приложение работает под ролью ${plain.ownerRole}, которая владеет таблицами: она может менять схему и выключать триггеры журнала. Ограниченная роль не используется.`,
      "     powershell -ExecutionPolicy Bypass -File deploy\\windows\\harden-database.ps1",
      "  3. Ежедневная копия базы не настроена: задачи в планировщике нет.",
      "     powershell -ExecutionPolicy Bypass -File deploy\\windows\\schedule-backup.ps1",
      "  4. Копии не уходят с этой машины: если пропадёт диск, пропадут и они. Задайте в файле настроек, куда их отправлять.",
      "     BACKUP_TELEGRAM_CHAT_ID=<ваш Telegram ID>   или   BACKUP_RCLONE_REMOTE=<хранилище>:<папка>",
    ]);
    expect(formatReport(results).at(-1)).toMatch(/^Ошибок: 3, предупреждений: 2\.$/);
  });

  it("the service not running, the application not answering, a port open to the outside", async () => {
    const stopped = await check(good, { facts: { ...goodFacts(), service: { name: "SafarApp", exists: true, status: "Stopped", startMode: "Manual" } }, fetch: world({ health: "down" }) });
    expect(one(stopped, "service")).toMatchObject({ level: "fail", text: "Служба SafarApp не запущена (состояние: Stopped).", fix: "Start-Service SafarApp" });
    expect(one(stopped, "service-start").level).toBe("fail");
    expect(one(stopped, "health")).toMatchObject({ level: "fail", text: expect.stringMatching(/^Приложение не отвечает на 127\.0\.0\.1:3100/) });
    expect(one(await check(good, { facts: { ...goodFacts(), service: { name: "SafarApp", exists: false } } }), "service").text).toBe("Служба SafarApp не установлена.");
    expect(one(await check(good, { fetch: world({ health: "no-database" }) }), "health").text).toMatch(/отвечает, но база недоступна \(ответ 503\)/);

    const open = await check(good, { facts: { ...goodFacts(), listeners: [{ port: 3100, address: "0.0.0.0" }, { port: 5432, address: "0.0.0.0" }], firewall: ["Safar 3100"] } });
    expect(one(open, "listen")).toMatchObject({ level: "fail", text: "Порт приложения 3100 открыт наружу (слушает 0.0.0.0).", fix: "HOST=127.0.0.1" });
    expect(one(open, "database-listen").level).toBe("warn");
    expect(one(open, "firewall")).toMatchObject({ level: "fail", text: expect.stringContaining("Safar 3100") });

    // The same facts the way Windows PowerShell 5.1 may write them: an array wrapped with its count, one item bare.
    const wrapped = await check(good, {
      facts: { ...goodFacts(), listeners: { value: [{ port: 3100, address: "0.0.0.0" }], Count: 1 }, firewall: "Safar 3100", acl: { path: "C:\\safar\\config\\safar.env", broad: "BUILTIN\\Users" } },
    });
    expect(one(wrapped, "listen").level).toBe("fail");
    expect(one(wrapped, "firewall")).toMatchObject({ level: "fail", text: expect.stringContaining("Safar 3100") });
    expect(one(wrapped, "secrets")).toMatchObject({ level: "fail", text: expect.stringContaining("BUILTIN\\Users") });

    const everywhere = join(good.root, "everywhere.env");
    await writeFile(everywhere, (await readFile(good.settingsPath, "utf8")).replace("HOST=127.0.0.1", "HOST=0.0.0.0"));
    const results: Result[] = await runChecks({ installation: await readInstallation(everywhere, good.ownerSettingsPath), appDir, defaultBackupFolder: good.backups, facts: {}, fetch: world(), now });
    expect(one(results, "listen")).toMatchObject({ level: "fail", text: "Приложение слушает не только эту машину: в файле настроек HOST=0.0.0.0." });
    // Without the facts of Windows, the checks that need them are not made rather than guessed.
    expect(Object.keys(levels(results))).toEqual(["health", "listen", "migrations", "role", "backup", "offsite", "webhook"]);
  });

  it("migrations that wait, a copy older than two days, copies that stopped leaving, a webhook of another program", async () => {
    const behind = await createInstallation({ migrated: false });
    try {
      const results = await check(behind);
      expect(one(results, "migrations")).toMatchObject({ level: "fail", text: expect.stringMatching(/^Не применены миграции: 0001_foundation\.sql, /) });
    } finally {
      await behind.remove();
    }

    const threeDays = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    expect(one(await check(good, { now: threeDays }), "backup")).toMatchObject({ level: "fail", text: expect.stringMatching(/^Последняя копия базы сделана 3 дн назад \(.*\): старше двух дней\.$/), fix: "powershell -ExecutionPolicy Bypass -File deploy\\windows\\backup.ps1" });
    expect(one(await check(good, { facts: { ...goodFacts(), task: { name: "Safar backup", exists: true, state: "Disabled" } } }), "backup-task").text).toBe("Задача ежедневной копии «Safar backup» отключена.");

    const sending = join(good.root, "sending.env");
    await writeFile(sending, `${await readFile(good.settingsPath, "utf8")}BACKUP_TELEGRAM_CHAT_ID=555000111\n`);
    const checkSending = async (options: Record<string, unknown> = {}): Promise<Result[]> =>
      runChecks({ installation: await readInstallation(sending, good.ownerSettingsPath), appDir, defaultBackupFolder: good.backups, facts: goodFacts(), fetch: world(), now, ...options });
    let results = await checkSending();
    expect(one(results, "offsite")).toMatchObject({ level: "warn", text: expect.stringMatching(/ещё ни одна не ушла/) });
    expect(one(results, "offsite-encryption")).toMatchObject({ level: "warn", step: true, fix: "BACKUP_PASSPHRASE=<длинная фраза, не короче 12 знаков>" });
    await writeFile(join(good.backups, "offsite-state.json"), JSON.stringify({ lastCopy: { name: "safar-x.dump", at: now.toISOString(), to: ["Telegram chat 555000111"], encrypted: false } }));
    expect(one(await checkSending(), "offsite")).toMatchObject({ level: "ok", text: "Копия ушла с машины меньше часа назад: Telegram chat 555000111." });
    expect(one(await checkSending({ now: threeDays }), "offsite")).toMatchObject({ level: "fail", text: expect.stringMatching(/^Копия последний раз ушла с машины 3 дн назад/) });

    results = await check(good, { fetch: world({ webhook: `https://kassa.example.com/hook/${TEST_BOT_TOKEN}` }) });
    expect(one(results, "webhook")).toMatchObject({ level: "warn", text: expect.stringMatching(/^Веб-хук бота указывает не на этот сервер \(https:\/\/kassa\.example\.com\/hook\/<token>\)/) });
    expect(JSON.stringify(results)).not.toContain(TEST_BOT_TOKEN);
    expect(one(await check(good, { fetch: world({ webhook: "" }) }), "webhook").text).toMatch(/^Веб-хук бота не задан/);
    expect(one(await check(good, { fetch: world({ webhook: "unreachable" }) }), "webhook").text).toBe("Не удалось спросить Telegram о веб-хуке бота: ENOTFOUND");
  });

  it("a superuser as the application, and a database that does not answer", async () => {
    const superuser = join(good.root, "superuser.env");
    await writeFile(superuser, `DATABASE_URL=${urlOf(ADMIN.user, good.database, ADMIN.password)}\nPORT=3100\n`);
    const results: Result[] = await runChecks({ installation: await readInstallation(superuser, superuser), appDir, defaultBackupFolder: good.backups, facts: {}, fetch: world(), now });
    expect(one(results, "role")).toMatchObject({ level: "fail", step: true, text: "Приложение подключается к базе суперпользователем (safar_test): защита журнала против него не действует." });
    expect(one(results, "webhook").text).toMatch(/^Бот не настроен полностью/);

    const locked = join(good.root, "locked.env");
    await writeFile(locked, `DATABASE_URL=${urlOf(good.appRole, good.database, "wrong-password")}\nPORT=3100\n`);
    const down: Result[] = await runChecks({ installation: await readInstallation(locked, locked), appDir, defaultBackupFolder: good.backups, facts: {}, fetch: world(), now });
    expect(one(down, "database")).toMatchObject({ level: "fail", text: expect.stringMatching(new RegExp(`^Не удалось подключиться к базе как ${good.appRole}: `)) });
  });
});
