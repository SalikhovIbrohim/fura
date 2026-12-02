import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ADMIN, asAdmin, createInstallation, type Installation } from "./helpers/installation.js";

/**
 * deploy/windows/update.ps1 and restore.ps1, really run: under PowerShell 7 (`pwsh`) where one is installed, skipped
 * where none is. Set SAFAR_PWSH to the program when it is not on the PATH.
 *
 * What is real: the two scripts and common.ps1 as they are in this checkout (not edited for the test), git with an
 * origin to pull from, the Node programs of deploy/ they call, PostgreSQL with pg_dump and pg_restore, a server root
 * with a space and Cyrillic letters in its name, and a program that is started and stopped as the service.
 *
 * What stands in (test/pwsh): the service cmdlets of Windows with the two rules the scripts lean on (a disabled
 * service cannot be started; stopping a stopped one is no error), the administrator check, Read-Host, npm (no network
 * here: "npm ci" makes the folder, "npm run build" copies the sources) and the application itself: a small server
 * that, like the real one, refuses a database that holds a migration it has no file for.
 *
 * It does not prove that Windows PowerShell 5.1 reads the scripts the same way: deploy-windows.test.ts holds the
 * rules for that, and the guide says what was never run on a Windows.
 */

function findPwsh(): string | undefined {
  if (process.platform === "win32") return undefined;
  const named = process.env.SAFAR_PWSH;
  if (named) return existsSync(named) ? named : undefined;
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    if (folder && existsSync(join(folder, "pwsh"))) return join(folder, "pwsh");
  }
  return undefined;
}

const pwsh = findPwsh();
const deployDir = fileURLToPath(new URL("../../deploy/", import.meta.url));
const standIns = fileURLToPath(new URL("./pwsh/", import.meta.url));
const SERVICE = "SafarApp";

/** What a script printed for the person (`out`), and with it what the programs it started wrote as errors (`all`). */
type Result = { code: number; out: string; all: string };

function start(command: string, args: string[], options: { cwd: string; env?: Record<string, string> }): Promise<Result> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, out: stdout, all: `${stdout}\n${stderr}` });
    });
  });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

/** The application of the test: one file a version, with the behaviour of the real one that the update leans on. */
const mainSource = (startFails: boolean): string => `import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";

const known = readdirSync(new URL("../migrations/", import.meta.url)).filter((name) => name.endsWith(".sql"));
const applied = execFileSync("psql", [process.env.DATABASE_URL, "-AtXc", "SELECT name FROM schema_migrations ORDER BY name"], { encoding: "utf8" }).split("\\n").filter(Boolean);
const foreign = applied.filter((name) => !known.includes(name));
if (foreign.length > 0) {
  console.error("The database was changed by a newer version (" + foreign.join(", ") + "): this version does not start on it.");
  process.exit(1);
}
if (known.some((name) => !applied.includes(name))) {
  console.error("Migrations wait: this version does not start before they are applied.");
  process.exit(1);
}
${startFails ? 'console.error("SIM: this version fails when it starts");\nprocess.exit(1);\n' : ""}
createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ status: "ok", database: "up", migrations: known.length }));
}).listen(Number(process.env.PORT), process.env.HOST);
`;

const cliSource = `import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const psql = (args) => execFileSync("psql", [url, "-AtXq", "-v", "ON_ERROR_STOP=1", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
if (process.argv[2] !== "migrate") {
  console.error("Error: the only command here is migrate");
  process.exit(2);
}
const folder = new URL("../../migrations/", import.meta.url);
psql(["-c", "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"]);
const applied = psql(["-c", "SELECT name FROM schema_migrations"]).split("\\n").filter(Boolean);
for (const name of readdirSync(folder).filter((file) => file.endsWith(".sql")).sort()) {
  if (applied.includes(name)) continue;
  try {
    psql(["-1", "-f", fileURLToPath(new URL(name, folder)), "-c", "INSERT INTO schema_migrations (name) VALUES ('" + name + "')"]);
    console.log("Applied " + name);
  } catch (error) {
    console.error("Error: Migration " + name + " failed: " + String(error.stderr).trim());
    process.exit(1);
  }
}
`;

const buildSource = `import { cpSync, existsSync, rmSync } from "node:fs";
if (existsSync("server/src/does-not-build")) {
  console.error("SIM: this version does not build");
  process.exit(1);
}
rmSync("server/dist", { recursive: true, force: true });
cpSync("server/src", "server/dist", { recursive: true });
console.log("built");
`;

type Version = { migrations: Record<string, string>; startFails?: boolean; buildFails?: boolean; lock?: number };

const FIRST = "CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text NOT NULL);\n";
const SECOND = "ALTER TABLE notes ADD COLUMN checked boolean NOT NULL DEFAULT false;\n";

/** A server as the update finds one: the root with app (a clone, built by hand), config, logs and a running service. */
class Server {
  readonly origin: string;
  /** Where the developer writes the versions; pushing from here is the merge into main. */
  readonly work: string;
  readonly app: string;
  readonly settings: string;
  readonly state: string;
  readonly stateFile: string;

  private constructor(
    readonly installation: Installation,
    readonly root: string,
    readonly port: number,
    private readonly bin: string,
  ) {
    this.origin = join(installation.root, "origin.git");
    this.work = join(installation.root, "work");
    this.app = join(root, "app");
    this.settings = join(root, "config", "safar.env");
    this.state = join(installation.root, "state");
    this.stateFile = join(root, "config", "deployed-commit.txt");
  }

  static async create(bin: string, first: Version): Promise<Server> {
    const installation = await createInstallation({ singleRole: true, migrated: false });
    const server = new Server(installation, join(installation.root, "Сафар учёт"), await freePort(), bin);
    await server.install(first);
    return server;
  }

  private async install(first: Version): Promise<void> {
    for (const folder of [this.work, join(this.root, "config"), join(this.root, "logs"), this.state]) await mkdir(folder, { recursive: true });
    git(this.installation.root, "init", "-q", "--bare", "-b", "main", this.origin);
    git(this.work, "init", "-q", "-b", "main");
    git(this.work, "config", "user.email", "sim@example.invalid");
    git(this.work, "config", "user.name", "sim");
    git(this.work, "remote", "add", "origin", this.origin);
    // The scripts under test, as they are in this checkout.
    await cp(deployDir, join(this.work, "deploy"), { recursive: true });
    await writeFile(join(this.work, ".gitignore"), "node_modules\nserver/dist\n");
    await writeFile(join(this.work, "package.json"), '{ "name": "safar-sim", "private": true, "type": "module" }\n');
    await writeFile(join(this.work, "build.mjs"), buildSource);
    await this.publish(first);

    // Installed by hand, before there were any scripts: cloned, built, migrated, the service started.
    git(this.root, "clone", "-q", this.origin, "app");
    // The settings as Notepad saves them, with one role for everything.
    await writeFile(this.settings, `DATABASE_URL=${this.installation.ownerUrl}\r\nPORT=${this.port}\r\nHOST=127.0.0.1\r\nNODE_ENV=production\r\n`);
    await mkdir(join(this.app, "node_modules"));
    execFileSync(process.execPath, ["build.mjs"], { cwd: this.app });
    execFileSync(process.execPath, [`--env-file=${this.settings}`, "server/dist/admin/cli.js", "migrate"], { cwd: this.app });
    await writeFile(
      join(this.state, "service.json"),
      JSON.stringify({ name: SERVICE, executable: process.execPath, arguments: [`--env-file=${this.settings}`, "server/dist/main.js"], workingDirectory: this.app, logs: join(this.root, "logs"), startMode: "Auto", pid: 0 }),
    );
    this.service("start");
    expect(await this.health(10)).toMatchObject({ status: "ok", database: "up" });
    // What the reflog of git says the checkout was at when the application was built has the precision of a second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
  }

  /** Writes a version, commits it and pushes it to main. Answers its commit. */
  async publish(version: Version): Promise<string> {
    await rm(join(this.work, "server"), { recursive: true, force: true });
    await mkdir(join(this.work, "server", "src", "admin"), { recursive: true });
    await mkdir(join(this.work, "server", "migrations"));
    await writeFile(join(this.work, "server", "src", "main.js"), mainSource(version.startFails === true));
    await writeFile(join(this.work, "server", "src", "admin", "cli.js"), cliSource);
    if (version.buildFails) await writeFile(join(this.work, "server", "src", "does-not-build"), "");
    for (const [name, sql] of Object.entries(version.migrations)) await writeFile(join(this.work, "server", "migrations", name), sql);
    await writeFile(join(this.work, "package-lock.json"), `${JSON.stringify({ name: "safar-sim", lockfileVersion: 3, sim: version.lock ?? 1 })}\n`);
    await writeFile(join(this.work, "version.txt"), `${Date.now()} ${Math.random()}\n`);
    git(this.work, "add", "-A");
    git(this.work, "commit", "-q", "-m", "a version");
    git(this.work, "push", "-q", "origin", "main");
    return git(this.work, "rev-parse", "HEAD");
  }

  private environment(extra: Record<string, string> = {}): Record<string, string> {
    return {
      PATH: `${this.bin}${delimiter}${process.env.PATH ?? ""}`,
      SAFAR_SIM_STATE: this.state,
      SAFAR_SIM_PWSH: pwsh!,
      SAFAR_SIM_RUNNER: join(standIns, "runner.ps1"),
      SAFAR_SIM_PG: dirname(createRequire(import.meta.url).resolve("pg/package.json")),
      SAFAR_SIM_WAIT_SECONDS: "6",
      DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: process.env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT ?? "1",
      ...extra,
    };
  }

  /** What the owner types in the checkout: powershell -ExecutionPolicy Bypass -File deploy\windows\<script> ... */
  script(name: string, args: string[] = [], env: Record<string, string> = {}): Promise<Result> {
    return start("powershell.exe", ["-ExecutionPolicy", "Bypass", "-File", `deploy\\windows\\${name}`, ...args], { cwd: this.app, env: this.environment(env) });
  }

  /** A command the scripts printed for the person, typed in another folder. Only what the test expects is run. */
  typed(command: string, env: Record<string, string> = {}): Promise<Result> {
    const words = [...command.trim().matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
    expect(words.slice(0, 4)).toEqual(["powershell", "-ExecutionPolicy", "Bypass", "-File"]);
    return start("powershell.exe", words.slice(1), { cwd: tmpdir(), env: this.environment(env) });
  }

  service(action: string): string {
    return execFileSync(process.execPath, [join(standIns, "service.mjs"), action, this.state], { encoding: "utf8" }).trim();
  }

  async health(seconds = 3): Promise<unknown> {
    const deadline = Date.now() + seconds * 1000;
    for (;;) {
      try {
        return await (await fetch(`http://127.0.0.1:${this.port}/api/health`, { signal: AbortSignal.timeout(2000) })).json();
      } catch {
        if (Date.now() > deadline) return "no answer";
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }

  rows<Row extends Record<string, unknown>>(sql: string, database = this.installation.database): Promise<Row[]> {
    return asAdmin(async (client) => (await client.query(sql)).rows as Row[], database);
  }

  async applied(): Promise<string[]> {
    return (await this.rows<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name")).map((row) => row.name);
  }

  calls(): string[] {
    const file = join(this.state, "calls.log");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  }

  head(): string {
    return git(this.app, "rev-parse", "HEAD");
  }

  async copies(): Promise<string[]> {
    const folder = join(this.root, "backups");
    return existsSync(folder) ? (await readdir(folder)).filter((name) => name.endsWith(".dump")).sort() : [];
  }

  async remove(): Promise<void> {
    try {
      this.service("stop");
    } catch {
      // Never installed that far.
    }
    await this.installation.remove();
  }
}

const short = (commit: string): string => commit.slice(0, 7);
/** The last line a script printed: the one the person reads. */
const lastLine = (out: string): string => out.trim().split("\n").at(-1)!.trim();
/** The command printed for the way back: the line under the sentence that announces it. */
const restoreCommands = (out: string): string[] => out.split("\n").filter((line) => /^\s+powershell .*restore\.ps1" -From "/.test(line)).map((line) => line.trim());

describe.skipIf(!pwsh)("update.ps1 and restore.ps1, run under PowerShell with stand-ins for what only Windows has", { timeout: 180_000 }, () => {
  let bin: string;
  let server: Server | undefined;

  beforeAll(async () => {
    // The programs the scripts start by their Windows names.
    bin = await mkdtemp(join(tmpdir(), "safar-pwsh-bin-"));
    const programs: Record<string, string> = {
      "powershell.exe": `#!/bin/bash
file=""; rest=()
while [ $# -gt 0 ]; do
  case "$1" in
    -NoProfile|-NonInteractive) shift;;
    -ExecutionPolicy) shift 2;;
    -File) file="$2"; shift 2; rest=("$@"); break;;
    *) echo "powershell.exe stand-in: unexpected argument $1" >&2; exit 64;;
  esac
done
exec "$SAFAR_SIM_PWSH" -NoProfile -NonInteractive -File "$SAFAR_SIM_RUNNER" "\${file//\\\\//}" "\${rest[@]}"
`,
      "npm.cmd": `#!/bin/bash
echo "npm.cmd $*" >> "$SAFAR_SIM_STATE/calls.log"
case "$1" in
  ping) if [ -n "$SAFAR_SIM_NO_NETWORK" ]; then echo "npm error network"; exit 1; fi; echo "PONG"; exit 0;;
  ci) rm -rf node_modules; if [ -n "$SAFAR_SIM_NO_NETWORK" ]; then echo "npm error network"; exit 1; fi
      mkdir node_modules && ln -s "$SAFAR_SIM_PG" node_modules/pg; exit 0;;
  run) exec node build.mjs;;
esac
exit 64
`,
      "sc.exe": `#!/bin/bash
echo "sc.exe $*" >> "$SAFAR_SIM_STATE/calls.log"
`,
    };
    for (const [name, text] of Object.entries(programs)) {
      await writeFile(join(bin, name), text);
      await chmod(join(bin, name), 0o755);
    }
  });

  afterEach(async () => {
    await server?.remove();
    server = undefined;
  });

  afterAll(async () => {
    if (bin) await rm(bin, { recursive: true, force: true });
  });

  it("the first update of a server installed by hand: copy first, new migration on the rows that are there, then nothing new, then the next version", async () => {
    server = await Server.create(bin, { migrations: { "0001_first.sql": FIRST } });
    const first = server.head();
    await server.rows("INSERT INTO notes (body) VALUES ('entered before the update')");
    const second = await server.publish({ migrations: { "0001_first.sql": FIRST, "0002_second.sql": SECOND } });

    // The owner's command: cd C:\safar\app; git pull; powershell -ExecutionPolicy Bypass -File deploy\windows\update.ps1
    git(server.app, "pull", "-q");
    const updated = await server.script("update.ps1");
    expect(lastLine(updated.out), updated.all).toMatch(new RegExp(`^ОБНОВЛЕНО: с версии ${short(first)} до версии ${short(second)}\\.`));
    expect(updated.code).toBe(0);
    // The version that was running was found without any note of an earlier update (the pull was made by hand).
    expect(readFileSync(server.stateFile, "utf8")).toBe(second);
    expect(await server.health()).toMatchObject({ status: "ok", migrations: 2 });
    expect(await server.applied()).toEqual(["0001_first.sql", "0002_second.sql"]);
    expect(await server.rows("SELECT body, checked FROM notes")).toEqual([{ body: "entered before the update", checked: false }]);
    // The copy was made with the service stopped and before anything was built; its path is printed with the
    // command that puts it back together with the version it goes with.
    const copies = await server.copies();
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/-before-update\.dump$/);
    const copyAt = updated.out.indexOf(`Copy made: ${join(server.root, "backups", copies[0]!)}`);
    expect(copyAt).toBeGreaterThan(0);
    expect(copyAt).toBeLessThan(updated.out.indexOf("built"));
    expect(restoreCommands(updated.out)).toEqual([`powershell -ExecutionPolicy Bypass -File "${join(server.app, "deploy", "windows", "restore.ps1")}" -From "${join(server.root, "backups", copies[0]!)}" -Replace -Commit ${first}`]);
    expect(server.calls()).toEqual(["npm.cmd ping", `Stop-Service ${SERVICE}`, "npm.cmd ci --include=dev", "npm.cmd run build", `Start-Service ${SERVICE}`]);

    // The same command once more: nothing to do, and it says so.
    const again = await server.script("update.ps1");
    expect(lastLine(again.out), again.all).toMatch(new RegExp(`^ОБНОВЛЯТЬ НЕЧЕГО: установлена последняя версия ${short(second)}`));
    expect(again.code).toBe(0);
    expect(await server.copies()).toHaveLength(1);

    // The next version, without "git pull" typed first: the script pulls, and the newer copy of itself goes on. The
    // packages are not installed again: the lock file is the same.
    const third = await server.publish({ migrations: { "0001_first.sql": FIRST, "0002_second.sql": SECOND } });
    const next = await server.script("update.ps1");
    expect(lastLine(next.out), next.all).toMatch(new RegExp(`^ОБНОВЛЕНО: с версии ${short(second)} до версии ${short(third)}\\.`));
    expect(next.code).toBe(0);
    expect(server.calls().filter((call) => call.startsWith("npm.cmd ci"))).toHaveLength(1);
    expect(await server.copies()).toHaveLength(2);
    expect(server.service("status")).toBe("Running");
  });

  it("a new version that does not answer, the database not changed: the old version is built and started again", async () => {
    server = await Server.create(bin, { migrations: { "0001_first.sql": FIRST } });
    const first = server.head();
    const broken = await server.publish({ migrations: { "0001_first.sql": FIRST }, startFails: true });

    const failed = await server.script("update.ps1");
    expect(failed.code).toBe(1);
    expect(lastLine(failed.out), failed.all).toMatch(new RegExp(`^НЕ ОБНОВЛЕНО: Новая версия ${short(broken)} запущена, но не отвечает\\. База не менялась\\. Работает прежняя версия ${short(first)}\\.$`));
    expect(await server.health()).toMatchObject({ status: "ok" });
    expect(server.head()).toBe(first);
    expect(readFileSync(server.stateFile, "utf8")).toBe(first);
    expect(server.service("startmode")).toBe("Auto");
    // What the service wrote when it failed is shown: the person has something to send to the developer.
    expect(failed.out).toContain("SIM: this version fails when it starts");
    // While the old version was being built again the service could not be started by Windows.
    const calls = server.calls();
    const held = calls.indexOf(`Set-Service ${SERVICE} Disabled`);
    expect(held).toBeGreaterThan(calls.indexOf(`Start-Service ${SERVICE}`));
    expect(calls.indexOf("npm.cmd run build", held)).toBeGreaterThan(held);
    expect(calls.indexOf(`Set-Service ${SERVICE} Automatic`, held)).toBeGreaterThan(calls.indexOf("npm.cmd run build", held));

    // A version that does not build is the same story, and the fixed version then goes in.
    await server.publish({ migrations: { "0001_first.sql": FIRST }, buildFails: true });
    const unbuilt = await server.script("update.ps1");
    expect(unbuilt.code).toBe(1);
    expect(lastLine(unbuilt.out), unbuilt.all).toMatch(new RegExp(`База не менялась\\. Работает прежняя версия ${short(first)}\\.$`));
    expect(await server.health()).toMatchObject({ status: "ok" });
    const fixed = await server.publish({ migrations: { "0001_first.sql": FIRST } });
    const updated = await server.script("update.ps1");
    expect(lastLine(updated.out), updated.all).toMatch(new RegExp(`^ОБНОВЛЕНО: с версии ${short(first)} до версии ${short(fixed)}\\.`));
    expect(updated.code).toBe(0);
  });

  it("a new version that does not answer after its migration: nothing is started, and the printed command brings the old database and the old version back", async () => {
    server = await Server.create(bin, { migrations: { "0001_first.sql": FIRST } });
    const first = server.head();
    await server.rows("INSERT INTO notes (body) VALUES ('entered before the update')");
    await server.publish({ migrations: { "0001_first.sql": FIRST, "0002_second.sql": SECOND }, startFails: true });

    const failed = await server.script("update.ps1");
    expect(failed.code).toBe(1);
    expect(lastLine(failed.out), failed.all).toMatch(/^НЕ ОБНОВЛЕНО: .*Служба SafarApp остановлена и отключена/);
    // True: stopped, and Windows will not start it either. The old code was not started on the changed database.
    expect(server.service("status")).toBe("Stopped");
    expect(server.service("startmode")).toBe("Disabled");
    expect(await server.applied()).toEqual(["0001_first.sql", "0002_second.sql"]);
    const [firstCopy] = await server.copies();
    const wayBack = `powershell -ExecutionPolicy Bypass -File "${join(server.app, "deploy", "windows", "restore.ps1")}" -From "${join(server.root, "backups", firstCopy!)}" -Replace -Commit ${first}`;
    expect(restoreCommands(failed.out)).toEqual([wayBack]);
    expect(failed.out).toContain(`cd "${server.app}"; git pull; powershell -ExecutionPolicy Bypass -File deploy\\windows\\update.ps1`);

    // The owner types the update command again. The copy this run makes holds the new migration already: the way
    // back is still the copy from before the first try, and the version to go back to is still the old one.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const repeated = await server.script("update.ps1");
    expect(repeated.code).toBe(1);
    const copies = await server.copies();
    expect(copies).toHaveLength(2);
    expect(copies[0]).toBe(firstCopy);
    expect(restoreCommands(repeated.out)).toEqual([wayBack]);
    expect(server.service("startmode")).toBe("Disabled");
    expect(readFileSync(server.stateFile, "utf8")).toBe(first);

    // The wrong copy with the old version: refused before the live database is touched.
    const admin = { PGUSER: ADMIN.user, PGPASSWORD: ADMIN.password };
    await writeFile(join(server.state, "answers.txt"), "yes\n");
    const wrong = await server.typed(wayBack.replace(firstCopy!, copies[1]!), admin);
    expect(wrong.code).toBe(1);
    expect(wrong.all).toContain("0002_second.sql");
    expect(await server.applied()).toEqual(["0001_first.sql", "0002_second.sql"]);
    expect(server.service("startmode")).toBe("Disabled");

    // The printed command, typed in another folder, not confirmed: nothing happens.
    await writeFile(join(server.state, "answers.txt"), "no\n");
    const refused = await server.typed(wayBack, admin);
    expect(refused.code).toBe(1);
    expect(await server.applied()).toEqual(["0001_first.sql", "0002_second.sql"]);

    // Confirmed: the old database, the old version, the service enabled and running.
    await writeFile(join(server.state, "answers.txt"), "yes\n");
    const back = await server.typed(wayBack, admin);
    expect(lastLine(back.out), back.all).toMatch(/^ГОТОВО: база возвращена из копии, приложение отвечает\./);
    expect(back.code).toBe(0);
    expect(await server.health()).toMatchObject({ status: "ok", migrations: 1 });
    expect(await server.applied()).toEqual(["0001_first.sql"]);
    expect(await server.rows("SELECT body FROM notes")).toEqual([{ body: "entered before the update" }]);
    expect(server.head()).toBe(first);
    expect(server.service("startmode")).toBe("Auto");
    // The database that was live is kept beside it.
    const kept = await server.rows<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname LIKE '${server.installation.database}_before_restore_%'`, "postgres");
    expect(kept).toHaveLength(1);

    // And the way forward: a fixed version with the same migration goes in afterwards.
    const fixed = await server.publish({ migrations: { "0001_first.sql": FIRST, "0002_second.sql": SECOND } });
    const updated = await server.script("update.ps1");
    expect(lastLine(updated.out), updated.all).toMatch(new RegExp(`^ОБНОВЛЕНО: с версии ${short(first)} до версии ${short(fixed)}\\.`));
    expect(await server.rows("SELECT body, checked FROM notes")).toEqual([{ body: "entered before the update", checked: false }]);
  });

  it("what can be learned before the service is stopped is learned before: no rights, no network, a database that cannot be asked", async () => {
    server = await Server.create(bin, { migrations: { "0001_first.sql": FIRST } });
    const first = server.head();
    await server.publish({ migrations: { "0001_first.sql": FIRST, "0002_second.sql": SECOND }, lock: 2 });
    const untouched = async (result: Result, said: RegExp): Promise<void> => {
      expect(result.code).toBe(1);
      expect(lastLine(result.out), result.all).toMatch(said);
      expect(server!.calls().filter((call) => /^(Stop|Start|Set)-Service/.test(call))).toEqual([]);
      expect(server!.service("status")).toBe("Running");
      expect(await server!.health()).toMatchObject({ status: "ok", migrations: 1 });
      expect(await server!.applied()).toEqual(["0001_first.sql"]);
    };

    await untouched(await server.script("update.ps1", [], { SAFAR_SIM_NOT_ADMIN: "1" }), /^Ошибка: Запустите PowerShell от имени администратора/);
    expect(server.head()).toBe(first);

    // A file of the program changed on the server itself: git refuses to pull over it, and the script says what to do.
    await writeFile(join(server.app, "version.txt"), "edited on the server\n");
    await untouched(await server.script("update.ps1"), /^НЕ ОБНОВЛЕНО: Не удалось получить новый код.*git stash.*работает прежняя версия/);
    git(server.app, "checkout", "--", "version.txt");
    expect(server.head()).toBe(first);

    // The registry of npm cannot be reached, and this version needs its packages installed.
    await untouched(await server.script("update.ps1", [], { SAFAR_SIM_NO_NETWORK: "1" }), new RegExp(`^НЕ ОБНОВЛЕНО: Реестр npm недоступен.*работает прежняя версия ${short(first)}\\.$`));
    expect(server.calls()).toEqual(["npm.cmd ping"]);

    // The password in the settings file is not the one of the database any more (the application still holds its
    // connections): the copy could not be made, so the update stops with the application running.
    const settings = readFileSync(server.settings, "utf8");
    await writeFile(server.settings, settings.replace(`:${server.installation.ownerRole}@`, ":not-the-password@"));
    await untouched(await server.script("update.ps1"), new RegExp(`^НЕ ОБНОВЛЕНО: Не удалось спросить базу.*работает прежняя версия ${short(first)}\\.$`));
    expect(await server.copies()).toEqual([]);
    await writeFile(server.settings, settings);

  });
});
