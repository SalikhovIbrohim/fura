import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_DELETE_TABLES } from "../src/admin/app-role.js";
import { NOON, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { Problem, applyMigrationFiles, encryptFile, makeCopy, probeJournal, readInstallation, restore, splitFile } from "./helpers/deploy.js";
import { get } from "./helpers/http.js";
import { ADMIN, asAdmin, createInstallation, grantFromSource, urlOf, type Installation } from "./helpers/installation.js";
import { attempt, insertDocument, insertLine, rejected, uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Restoring a copy, for real: a database filled through the application is copied by pg_dump, restored into a new
 * database by pg_restore, compared with what the migrations make, the server is started on it, and the rules of the
 * journal are tried in it. Then the same with copies that must NOT pass.
 */

const serverDir = fileURLToPath(new URL("../", import.meta.url));
const migrationsDir = join(serverDir, "migrations");
/** The application as a program, the way the service starts it (from the sources here, from server/dist on a server). */
const startCommand = [process.execPath, "--import", "tsx", "src/main.ts"];
const PERMISSION_DENIED = "42501";

const problemOf = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "no problem",
    (error: unknown) => {
      expect(error, String((error as Error)?.stack)).toBeInstanceOf(Problem);
      return (error as Error).message;
    },
  );

const databasesLike = (pattern: string) => asAdmin(async (client) => (await client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY 1", [pattern])).rows.map((row) => row.datname));

/** Runs deploy/restore.mjs as restore.ps1 does and answers its exit code and what it wrote as errors. */
function program(args: string[], env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(serverDir, "..", "deploy", "restore.mjs"), ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

describe("restoring a copy of the database", () => {
  let installation: Installation;
  let company: Company;
  let driver: Driver;
  let diesel: number;
  let copy: { path: string; name: string; size: number };
  let live: { documents: number; lines: number; expenses: unknown };
  /** A second machine: the same roles, and a database of another name that is not there yet. */
  let elsewhere: { settingsPath: string; database: string; ownerUrl: string; appUrl: string };

  const countsOf = async (url: string) => {
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    try {
      const row = (await pool.query<{ documents: number; lines: number }>("SELECT (SELECT count(*)::int FROM documents) AS documents, (SELECT count(*)::int FROM entry_lines) AS lines")).rows[0]!;
      return { documents: row.documents, lines: row.lines };
    } finally {
      await pool.end();
    }
  };
  const restoreWith = async (options: Record<string, unknown>) =>
    restore({ installation: await readInstallation(installation.settingsPath), from: copy.path, mode: "check", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource, ...options });

  beforeAll(async () => {
    installation = await createInstallation();
    const app = await startTestApp({ databaseUrl: installation.ownerUrl, appDatabaseUrl: installation.appUrl });
    try {
      app.setNow(NOON);
      // Filled through the application: an advance issued and confirmed, fuel bought on a trip, a rate, people, sessions.
      const kit = closingKit(app);
      company = await kit.newCompany("Restore");
      driver = await kit.newDriver(company, "Сардор");
      await kit.newTrip(company, driver.id);
      await kit.issued(company, driver);
      diesel = await kit.categoryId(company, "Дизель");
      await kit.spend(driver, diesel, { amountMinor: "10000", litersMilli: "50000", odometerKm: 1000 });
      await kit.spend(driver, await kit.categoryId(company, "Питание"), { currency: "UZS", amountMinor: "25000000" });
      live = { ...(await countsOf(installation.ownerUrl)), expenses: await (await get(app, "/api/expenses", company.owner)).json() };
      expect(live.documents).toBeGreaterThanOrEqual(4);
      expect(live.lines).toBeGreaterThanOrEqual(8);
    } finally {
      await app.close();
    }
    copy = await makeCopy({ folder: installation.backups, connection: (await readInstallation(installation.settingsPath)).owner });

    const database = `${installation.database}_r`;
    const settingsPath = join(installation.root, "elsewhere.env");
    const ownerUrl = urlOf(installation.ownerRole, database);
    const appUrl = urlOf(installation.appRole, database);
    await writeFile(settingsPath, `DATABASE_URL=${appUrl}\nMIGRATION_DATABASE_URL=${ownerUrl}\nPORT=3100\n`);
    elsewhere = { settingsPath, database, ownerUrl, appUrl };
  });

  afterAll(async () => {
    await installation?.remove();
  });

  it("a check restores the copy beside the live database, finds it to be what the migrations make, the journal guarded, the application role restricted, and starts the server on it", async () => {
    const said: string[] = [];
    const report = await restoreWith({ startCommand, startCwd: serverDir, log: (line: string) => said.push(line) });

    expect(report.comparison).toMatchObject({ same: true, missing: [], different: [], unexpected: [] });
    expect(report.comparison.counts.table).toBeGreaterThan(30);
    expect(report.comparison.counts.constraint).toBeGreaterThan(300);
    expect(report.comparison.counts.uniqueIndexes).toBeGreaterThan(50);
    expect(report.comparison.counts.trigger).toBeGreaterThan(50);
    expect(report.comparison.counts.function).toBeGreaterThan(30);
    expect(report.probes).toEqual([
      { rule: "documents is never truncated", held: true, detail: expect.stringContaining("documents") },
      { rule: "entry_lines is never truncated", held: true, detail: expect.stringContaining("entry_lines") },
      { rule: "a line of the journal is never changed", held: true, detail: expect.any(String) },
      { rule: "a line of the journal is never deleted", held: true, detail: expect.any(String) },
      { rule: "a document is never deleted", held: true, detail: expect.any(String) },
    ]);
    expect(report.appRole).toMatchObject({ role: installation.appRole, restricted: true, superuser: false, ownedTables: 0, truncates: [], deletes: [...APP_DELETE_TABLES].sort() });
    expect(report.startedOnPort).toBeGreaterThan(0);
    expect(report.rows).toMatchObject({ companies: 1, documents: live.documents, entryLines: live.lines });
    expect(report.pendingMigrations).toEqual([]);
    expect(report.migrations).toEqual((await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort());
    expect(report.warnings).toEqual([]);
    expect(report.kept).toBeUndefined();
    expect(said).toEqual([expect.stringMatching(/^Restoring the copy into a new database "/), "Starting the application on the restored database"]);

    // Nothing is left behind, and the live database is as it was.
    expect(await databasesLike(`${installation.database}%`)).toEqual([installation.database]);
    expect(await countsOf(installation.ownerUrl)).toEqual({ documents: live.documents, lines: live.lines });
  });

  it("on a machine that has no such database the copy becomes it: the same numbers through the application, and the journal cannot be broken in it", async () => {
    const report = await restore({ installation: await readInstallation(elsewhere.settingsPath), from: copy.path, mode: "replace", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource });
    expect(report).toMatchObject({ database: elsewhere.database, kept: undefined, startedOnPort: null });
    expect(report.comparison.same).toBe(true);
    expect(await databasesLike(`${installation.database}%`)).toEqual([installation.database, elsewhere.database]);

    const owner = new pg.Pool({ connectionString: elsewhere.ownerUrl, max: 2 });
    const application = new pg.Pool({ connectionString: elsewhere.appUrl, max: 1 });
    try {
      // The owner of the tables has every right a role can be given: what stops it is the journal itself.
      const line = (await owner.query<{ id: string; document_id: string }>("SELECT id::text, document_id::text FROM entry_lines ORDER BY id LIMIT 1")).rows[0]!;
      for (const sql of [
        `UPDATE entry_lines SET usd_minor = usd_minor + 1 WHERE id = ${line.id}`,
        `DELETE FROM entry_lines WHERE id = ${line.id}`,
        `DELETE FROM documents WHERE id = '${line.document_id}'`,
        `UPDATE documents SET doc_date = doc_date - 1 WHERE id = '${line.document_id}'`,
        "TRUNCATE entry_lines",
        "TRUNCATE documents CASCADE",
      ]) {
        const refused = await rejected(owner, sql);
        expect(refused.code, sql).not.toBe("accepted");
        expect(refused.code, sql).not.toBe(PERMISSION_DENIED);
      }
      // A document that does not balance is refused when it is committed; a balanced one of the same shape is taken.
      const unbalanced = uuid();
      expect(
        (
          await attempt(owner, async (client) => {
            await insertDocument(client, company.id, unbalanced);
            await insertLine(client, company.id, unbalanced, "cash", "USD", 10000, 1, 10000);
            await insertLine(client, company.id, unbalanced, "owner_equity", "USD", -9999, 1, -9999);
          })
        ).code,
      ).not.toBe("accepted");
      // A line in a currency the company does not keep: the foreign key came back with the copy.
      const foreign = uuid();
      expect(
        (
          await attempt(owner, async (client) => {
            await insertDocument(client, company.id, foreign);
            await insertLine(client, company.id, foreign, "cash", "EUR", 10000, 1, 10000);
            await insertLine(client, company.id, foreign, "owner_equity", "EUR", -10000, 1, -10000);
          })
        ).code,
      ).toBe("23503");
      // The same document twice: the unique index came back.
      expect((await rejected(owner, "INSERT INTO documents (id, company_id, kind, doc_date) SELECT id, company_id, kind, doc_date FROM documents LIMIT 1")).code).toBe("23505");
      expect(await countsOf(elsewhere.ownerUrl)).toEqual({ documents: live.documents, lines: live.lines });

      // And the application role has, in the restored database too, no way around the journal.
      for (const sql of ["ALTER TABLE entry_lines DISABLE TRIGGER ALL", "SET session_replication_role = replica", "TRUNCATE entry_lines", `DELETE FROM entry_lines WHERE id = ${line.id}`, "DROP TABLE entry_lines CASCADE", "CREATE TABLE intruder (id int)"]) {
        expect((await rejected(application, sql)).code, sql).toBe(PERMISSION_DENIED);
      }
    } finally {
      await owner.end();
      await application.end();
    }

    // The server on the restored database: the people are signed in as they were, see what they saw, and go on working.
    const restored = await startTestApp({ databaseUrl: elsewhere.ownerUrl, appDatabaseUrl: elsewhere.appUrl });
    try {
      restored.setNow(NOON);
      expect(await (await get(restored, "/api/expenses", company.owner)).json()).toEqual(live.expenses);
      // New rows get new numbers: the sequences came back where they stood.
      await closingKit(restored).spend(driver, diesel, { amountMinor: "5000", litersMilli: "20000", odometerKm: 1400 });
      expect((await countsOf(elsewhere.ownerUrl)).documents).toBe(live.documents + 1);

      // While somebody uses a database, nothing is put in its place.
      expect(await problemOf(restore({ installation: await readInstallation(elsewhere.settingsPath), from: copy.path, mode: "replace", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource }))).toMatch(/is in use \(\d+ connections?\)\. Stop the Trucknote service first/);
    } finally {
      await restored.close();
    }
  });

  it("over a database that is there, the copy takes its place and the database that was live is kept under another name", async () => {
    const before = await countsOf(elsewhere.ownerUrl);
    expect(before.documents).toBe(live.documents + 1);
    const now = new Date(2026, 11, 2, 4, 5, 6);
    const report = await restore({ installation: await readInstallation(elsewhere.settingsPath), from: copy.path, mode: "replace", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource, now });
    expect(report.database).toBe(elsewhere.database);
    expect(report.kept).toBe(`${elsewhere.database.slice(0, 30)}_before_restore_20261202_040506`);
    // The live name holds the copy; what was live is whole under its new name, the newer document with it.
    expect(await countsOf(elsewhere.ownerUrl)).toEqual({ documents: live.documents, lines: live.lines });
    expect((await countsOf(urlOf(installation.ownerRole, report.kept))).documents).toBe(live.documents + 1);
    expect(await databasesLike(`${installation.database}%`)).toEqual([installation.database, report.kept, elsewhere.database].sort());
    await asAdmin((client) => client.query(`DROP DATABASE "${report.kept}"`));
  });

  it("a copy that lost a trigger of the journal, a unique index or a constraint, or whose function was rewritten, is not accepted", async () => {
    // The restored database of the other machine is spoiled the way a careless hand would, and copied.
    const owner = new pg.Pool({ connectionString: elsewhere.ownerUrl, max: 1 });
    let lost: { trigger: string; index: string; constraint: string };
    try {
      const one = async (sql: string) => (await owner.query<{ name: string }>(sql)).rows[0]!.name;
      lost = {
        trigger: await one("SELECT tgname AS name FROM pg_trigger WHERE tgrelid = 'entry_lines'::regclass AND NOT tgisinternal AND tgconstraint = 0 ORDER BY 1 LIMIT 1"),
        index: await one("SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indisunique AND c.relnamespace = 'public'::regnamespace AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid) ORDER BY 1 LIMIT 1"),
        constraint: await one("SELECT conname AS name FROM pg_constraint WHERE conrelid = 'documents'::regclass AND contype = 'c' ORDER BY 1 LIMIT 1"),
      };
      await owner.query(`DROP TRIGGER ${lost.trigger} ON entry_lines`);
      await owner.query(`DROP INDEX ${lost.index}`);
      await owner.query(`ALTER TABLE documents DROP CONSTRAINT ${lost.constraint}`);
      await owner.query("CREATE OR REPLACE FUNCTION journal_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$");
      // The rules of the journal, tried on their own, say the same of the function that lets everything through.
      const probes: Array<{ rule: string; held: boolean }> = await probeJournal(owner);
      expect(probes.filter((probe) => !probe.held).map((probe) => probe.rule)).toEqual(expect.arrayContaining(["documents is never truncated", "entry_lines is never truncated"]));
    } finally {
      await owner.end();
    }
    const spoiled = await makeCopy({ folder: join(installation.root, "spoiled"), connection: (await readInstallation(elsewhere.settingsPath)).owner });

    const message = await problemOf(restoreWith({ from: spoiled.path, startCommand, startCwd: serverDir }));
    expect(message).toMatch(/^The restored database is NOT what the migrations make: 3 missing, 1 different\.\n/);
    expect(message).toContain(`  missing: trigger entry_lines.${lost.trigger}`);
    expect(message).toContain(`  missing: index ${lost.index}`);
    expect(message).toContain(`  missing: constraint documents.${lost.constraint}`);
    expect(message).toMatch(/ {2}different: function journal_no_truncate\(\)/);
    // The same copy is not put in place of anything either, and no scratch database stays.
    expect(await problemOf(restoreWith({ from: spoiled.path, mode: "replace" }))).toMatch(/NOT what the migrations make/);
    expect(await databasesLike(`${installation.database}%`)).toEqual([installation.database, elsewhere.database]);
    expect(await countsOf(installation.ownerUrl)).toEqual({ documents: live.documents, lines: live.lines });
  });

  it("the copy that left the machine, encrypted and in parts, is restored from any one of its parts with the passphrase, and not without it", async () => {
    const passphrase = "the passphrase of the copies";
    const folder = join(installation.root, "arrived");
    const encrypted = join(installation.root, `${copy.name}.enc`);
    await encryptFile(copy.path, encrypted, passphrase);
    await mkdir(folder);
    const parts: string[] = await splitFile(encrypted, folder, Math.ceil((await stat(encrypted)).size / 3));
    expect(parts).toHaveLength(3);

    const report = await restoreWith({ from: parts[1], passphrase });
    expect(report.comparison.same).toBe(true);
    expect(report.rows).toMatchObject({ documents: live.documents, entryLines: live.lines });
    expect(report.startedOnPort).toBeNull();

    expect(await problemOf(restoreWith({ from: parts[0], passphrase: "another passphrase!" }))).toMatch(/could not be decrypted: the passphrase is not the one it was encrypted with/);
    expect(await problemOf(restoreWith({ from: encrypted }))).toMatch(/is an encrypted copy: it needs the passphrase/);
    expect(await databasesLike(`${installation.database}%`)).toEqual([installation.database, elsewhere.database]);
  });

  it("a file that is not a copy, a wrong administrator password and a missing file are said before anything is created", async () => {
    const garbage = join(installation.root, "garbage.dump");
    await writeFile(garbage, "this is not a dump");
    expect(await problemOf(restoreWith({ from: garbage }))).toMatch(/is not a copy that can be restored \(pg_restore says: /);
    // A copy cut short on its way (half a download).
    const half = join(installation.root, "half.dump");
    await writeFile(half, (await readFile(copy.path)).subarray(0, copy.size >> 1));
    expect(await problemOf(restoreWith({ from: half }))).toMatch(/could not be restored|is not a copy that can be restored/);
    expect(await problemOf(restoreWith({ from: join(installation.root, "no-such.dump") }))).toBe(`There is no file ${join(installation.root, "no-such.dump")}`);
    expect(await problemOf(restoreWith({ admin: { ...ADMIN, password: "wrong" } }))).toMatch(/^Could not connect to PostgreSQL as safar_test: /);
    expect(await databasesLike(`${installation.database}%`)).toEqual([installation.database, elsewhere.database]);
  });
});

describe("restoring a copy of another version", () => {
  let old: Installation;
  let files: string[];

  beforeAll(async () => {
    // A database as an older Trucknote left it: only the first six migrations.
    old = await createInstallation({ migrated: false });
    files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
    const owner = new pg.Client({ connectionString: old.ownerUrl });
    await owner.connect();
    try {
      await applyMigrationFiles(owner, migrationsDir, files.slice(0, 6));
    } finally {
      await owner.end();
    }
    await grantFromSource(old.ownerUrl, old.appUrl);
  });

  afterAll(async () => {
    await old?.remove();
  });

  it("a copy of an older version is compared with the migrations of ITS version, and the server brings it up to date when it starts", async () => {
    const installation = await readInstallation(old.settingsPath);
    const copy = await makeCopy({ folder: old.backups, connection: installation.owner });
    const report = await restore({ installation, from: copy.path, mode: "check", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource, startCommand, startCwd: serverDir });
    expect(report.migrations).toEqual(files.slice(0, 6));
    expect(report.pendingMigrations).toEqual(files.slice(6));
    expect(report.comparison.same).toBe(true);
    // The application role cannot migrate: the server started because the owner's connection was at hand.
    expect(report.startedOnPort).toBeGreaterThan(0);
  });

  it("going back to an older version of the code: a copy that holds a migration that version has no file for is refused, the live database untouched", async () => {
    // What restore.ps1 -Commit does after an update that failed: the copy must be one the old version can run on.
    // A copy made by a second try of the update holds the new migrations already.
    const installation = await readInstallation(old.settingsPath);
    const copy = await makeCopy({ folder: join(old.root, "second-try"), connection: installation.owner });
    const databases = await databasesLike(`${old.database}%`);
    const refused = restore({ installation, from: copy.path, mode: "replace", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource, knownMigrations: files.slice(0, 5) });
    await expect(refused).rejects.toThrow(Problem);
    await expect(refused).rejects.toThrow(`made after a newer version of Trucknote had changed the database (${files[5]})`);
    expect(await databasesLike(`${old.database}%`)).toEqual(databases);

    // The program says the same, and ends with an error.
    const typed = await program(["--settings", old.settingsPath, "--from", copy.path, "--replace", "--known-migrations", files.slice(0, 5).join(",")], { PGUSER: ADMIN.user, PGPASSWORD: ADMIN.password });
    expect(typed.code).toBe(1);
    expect(typed.stderr).toContain(`had changed the database (${files[5]})`);
    expect(await databasesLike(`${old.database}%`)).toEqual(databases);
    expect((await program(["--settings", old.settingsPath, "--from", copy.path, "--check", "--known-migrations", "a.sql"], { PGUSER: ADMIN.user, PGPASSWORD: ADMIN.password })).code).toBe(2);

    // A copy that version knows every migration of is put in place.
    const report = await restore({ installation, from: copy.path, mode: "replace", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource, knownMigrations: files.slice(0, 6) });
    expect(report.migrations).toEqual(files.slice(0, 6));
    expect(await databasesLike(`${old.database}%`)).toEqual([old.database, report.kept].sort());
    await asAdmin((client) => client.query(`DROP DATABASE "${report.kept}"`));
  });

  it("a copy of a NEWER version is not put in place, and a check says that its schema could not be compared", async () => {
    const owner = new pg.Client({ connectionString: old.ownerUrl });
    await owner.connect();
    try {
      await owner.query("INSERT INTO schema_migrations (name) VALUES ('9999_from_the_future.sql')");
    } finally {
      await owner.end();
    }
    const installation = await readInstallation(old.settingsPath);
    const copy = await makeCopy({ folder: join(old.root, "newer"), connection: installation.owner });
    const report = await restore({ installation, from: copy.path, mode: "check", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource });
    expect(report.comparison).toBeNull();
    expect(report.warnings).toEqual([expect.stringMatching(/^This copy was made by a newer version of Trucknote \(9999_from_the_future\.sql\) than the one installed here: install the newer version first\. Its schema could not be compared/)]);
    const refused = restore({ installation, from: copy.path, mode: "replace", admin: ADMIN, migrationsDir, grantAppRole: grantFromSource });
    await expect(refused).rejects.toThrow(/made by a newer version of Trucknote/);
  });
});
