// Putting a copy made by deploy/backup.mjs back into PostgreSQL, and proving that what came back is whole.
//
// A copy is never restored into the live database. It goes into a new one first; that one is compared with what the
// migrations of the copy's own version make (every table, constraint, unique index, trigger and function), the rules
// of the journal are tried on it, and, when only a check was asked for, the application is started on it. Only a copy
// that passed takes the place of the live database, by renaming, and the database that was live is kept.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import { MARKER } from "./backup.mjs";
import { compareCatalogs, countCatalog, snapshotCatalog } from "./catalog.mjs";
import { Problem, connectionUrl, findTool, run, sleep, stamp, toolEnvironment } from "./common.mjs";
import { decryptFile, isEncrypted } from "./crypto.mjs";
import { joinParts } from "./offsite.mjs";
import { clientFor, roleReport } from "./roles.mjs";

/**
 * The first characters of a name that take at most `limit` bytes. PostgreSQL cuts a name at 63 bytes, and a name that
 * was cut is not the one that was printed.
 */
function shorten(text, limit) {
  let bytes = 0;
  let result = "";
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > limit) break;
    bytes += size;
    result += char;
  }
  return result;
}

/**
 * The copy as pg_restore reads it. A copy that came in parts (through Telegram) is put together, an encrypted one is
 * decrypted, both into a folder of this run that `cleanup` removes. A plain copy is used where it is.
 */
export async function prepareCopy(from, passphrase) {
  if (!existsSync(from)) throw new Problem(`There is no file ${from}`);
  const work = await mkdtemp(join(tmpdir(), "safar-restore-"));
  const cleanup = () => rm(work, { recursive: true, force: true }).catch(() => {});
  try {
    let path = from;
    const whole = join(work, basename(from).replace(/\.part\d{2}of\d{2}$/, ""));
    if (await joinParts(from, whole)) path = whole;
    if (await isEncrypted(path)) {
      const plain = join(work, `${basename(path).replace(/\.enc$/, "")}.plain`);
      await decryptFile(path, plain, passphrase);
      path = plain;
    }
    return { path, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * Applies the named migration files to an empty database, the way the server does (server/src/migrate.ts): each in
 * one transaction, recorded when done. Here because a copy is compared with the schema of ITS version, which may be
 * older than the code that is installed, and because this must work where the application is not built.
 */
export async function applyMigrationFiles(db, migrationsDir, names) {
  await db.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  for (const name of names) {
    const sql = await readFile(join(migrationsDir, name), "utf8");
    await db.query("BEGIN");
    try {
      await db.query(sql);
      await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw new Problem(`Migration ${name} failed on the reference database: ${error.message}`);
    }
  }
}

/** Whether a statement is refused when it is tried in a transaction that is rolled back whatever happens. */
async function refused(db, sql) {
  await db.query("BEGIN");
  try {
    await db.query(sql);
    return { held: false, detail: "the statement was accepted" };
  } catch (error) {
    return { held: true, detail: error.message };
  } finally {
    await db.query("ROLLBACK").catch(() => {});
  }
}

/**
 * Tries to break the journal in a database, as the role of `db` (the owner, who has every right a role can be given:
 * what refuses here is a trigger, not a missing permission). Nothing is changed: every try is rolled back. Returns
 * one line per rule: { rule, held, detail }. A database from before the journal has none.
 */
export async function probeJournal(db) {
  const has = async (table) => (await db.query("SELECT to_regclass($1) IS NOT NULL AS yes", [`public.${table}`])).rows[0].yes;
  const probes = [];
  if (!(await has("documents")) || !(await has("entry_lines"))) return probes;
  for (const table of ["documents", "entry_lines"]) {
    // With CASCADE, so that what refuses is the trigger of this table and not a foreign key that points at it; and it
    // must be this table's own trigger that speaks, not the one of a table the cascade reaches.
    const tried = await refused(db, `TRUNCATE ${table} CASCADE`);
    probes.push({ rule: `${table} is never truncated`, held: tried.held && tried.detail.includes(table), detail: tried.detail });
  }
  const line = (await db.query("SELECT id FROM entry_lines ORDER BY id LIMIT 1")).rows[0];
  if (line) {
    probes.push({ rule: "a line of the journal is never changed", ...(await refused(db, `UPDATE entry_lines SET document_id = document_id WHERE id = ${pg.escapeLiteral(String(line.id))}`)) });
    probes.push({ rule: "a line of the journal is never deleted", ...(await refused(db, `DELETE FROM entry_lines WHERE id = ${pg.escapeLiteral(String(line.id))}`)) });
  }
  const document = (await db.query("SELECT id FROM documents ORDER BY seq DESC LIMIT 1").catch(() => ({ rows: [] }))).rows[0];
  if (document) {
    probes.push({ rule: "a document is never deleted", ...(await refused(db, `DELETE FROM documents WHERE id = ${pg.escapeLiteral(String(document.id))}`)) });
  }
  return probes;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/**
 * Starts the application on a database and waits until it says the database is up, then stops it. `command` is the
 * program and its arguments (node server/dist/main.js). The application gets no bot, no Google key and no bank: it
 * talks to nobody while it is tried. Returns the port it answered on; a `Problem` with what it printed when it did not.
 */
export async function startApplicationOn({ command, cwd, databaseUrl, migrationDatabaseUrl, timeoutMs = 90_000 }) {
  const port = await freePort();
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(TELEGRAM_|GOOGLE_|BACKUP_|PUBLIC_ORIGIN$|TRUST_PROXY$|WEB_DIST_DIR$|DEV_LOGIN$|MIGRATION_DATABASE_URL$)/.test(name)) delete env[name];
  Object.assign(env, { DATABASE_URL: databaseUrl, PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "production", RATES_AUTO_REFRESH: "0", TELEGRAM_BOT_TOKEN: "", GOOGLE_SERVICE_ACCOUNT_FILE: "" });
  if (migrationDatabaseUrl) env.MIGRATION_DATABASE_URL = migrationDatabaseUrl;
  const child = spawn(command[0], command.slice(1), { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let exited = null;
  child.stdout.on("data", (chunk) => (output = (output + chunk).slice(-4000)));
  child.stderr.on("data", (chunk) => (output = (output + chunk).slice(-4000)));
  child.on("exit", (code) => (exited = code ?? 1));
  child.on("error", (error) => {
    output += `\n${error.message}`;
    exited = 1;
  });
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && exited === null) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
        const body = await response.json().catch(() => ({}));
        if (response.status === 200 && body.status === "ok" && body.database === "up") return port;
      } catch {
        // Not listening yet.
      }
      await sleep(300);
    }
    throw new Problem(`The application did not start on the restored database${exited === null ? ` within ${timeoutMs / 1000} seconds` : ` (it ended with code ${exited})`}. What it printed last:\n${output.trim() || "(nothing)"}`);
  } finally {
    if (exited === null) {
      child.kill();
      await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(5000)]);
    }
  }
}

/** Drops a database this run made. Waits for the last connections to close. */
async function dropDatabase(admin, name) {
  const quoted = pg.escapeIdentifier(name);
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${quoted}`);
      return;
    } catch {
      await sleep(200);
    }
  }
  await admin.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
}

/**
 * Renames the live database out of the way and the restored one into its place, both in one transaction: the computer
 * going down between the two would otherwise leave no database of the live name at all. Returns the new name of the
 * old one, or undefined when there was none (a clean machine).
 */
async function swapIn(admin, restored, live, now) {
  const exists = (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [live])).rowCount > 0;
  const kept = exists ? `${shorten(live, 30)}_before_restore_${stamp(now).replace("-", "_")}` : undefined;
  let renaming = "the live database";
  try {
    await admin.query("BEGIN");
    if (kept) await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(live)} RENAME TO ${pg.escapeIdentifier(kept)}`);
    renaming = "the restored database";
    await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(restored)} RENAME TO ${pg.escapeIdentifier(live)}`);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => {});
    throw new Problem(`${renaming === "the live database" ? "The live database could not be renamed" : "The restored database could not be put in place"}, so nothing was changed: ${error.message}`);
  }
  return kept;
}

/**
 * Restores a copy and proves it.
 *
 *   installation   lib/common.mjs readInstallation: the owner's and the application's connections
 *   from           the copy: a .dump, an encrypted .dump.enc, or one of the parts of either
 *   mode           "check": into a scratch database that is dropped again, nothing in use is touched.
 *                  "replace": in place of the live database, which is kept under another name.
 *   admin          { user, password } of a role that may create databases (the PostgreSQL administrator)
 *   migrationsDir  server/migrations of this checkout
 *   grantAppRole   (ownerUrl, appUrl) => gives the role of appUrl its rights in the database, connected as the
 *                  owner (what the admin command grant-app-role does); called when the installation has two roles
 *   startCommand   the program that starts the application, for the check; undefined: not tried
 *   knownMigrations  with "replace": the names of the migrations the version of the code has that will run on the
 *                  copy (restore.ps1 -Commit goes back to an older version). A copy that holds any other is refused:
 *                  that version would not start on it. undefined: the code that is installed runs on it.
 *
 * Returns what was found: { database, kept, migrations, pendingMigrations, counts, rows, comparison, probes,
 * appRole, startedOnPort, warnings }. Throws a `Problem`, with nothing in use changed, as soon as anything is wrong.
 */
export async function restore({ installation, from, mode, admin: adminLogin, pgBin, migrationsDir, passphrase, grantAppRole, startCommand, startCwd, knownMigrations, log = () => {}, now = new Date() }) {
  const { owner, app, split } = installation;
  const prepared = await prepareCopy(from, passphrase);
  const scratch = new Set();
  const adminConnection = { ...owner, user: adminLogin.user, password: adminLogin.password, database: "postgres" };
  let admin;
  const warnings = [];
  try {
    admin = clientFor(adminConnection);
    try {
      await admin.connect();
    } catch (error) {
      admin = undefined;
      throw new Problem(`Could not connect to PostgreSQL as ${adminLogin.user}: ${error.message}`);
    }
    const serverMajor = Math.floor(Number((await admin.query("SHOW server_version_num")).rows[0].server_version_num) / 10000);
    const pgRestore = await findTool("pg_restore", { pgBin, serverMajor });

    // The copy must be a readable file made by backup.mjs, before anything is created.
    const listing = await run(pgRestore, ["--list", prepared.path], { env: toolEnvironment(owner) });
    if (listing.code !== 0) throw new Problem(`${from} is not a copy that can be restored (pg_restore says: ${listing.stderr.trim() || `exit code ${listing.code}`}).`);
    if (!MARKER.test(listing.stdout)) throw new Problem(`${from} holds no table schema_migrations: it is not a copy of a Trucknote database.`);

    for (const role of new Set([owner.user, app.user])) {
      if ((await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount === 0) {
        throw new Problem(`The PostgreSQL role "${role}" does not exist. Run deploy/setup-database.mjs first: it makes the roles the settings file names.`);
      }
    }
    const live = owner.database;
    if (mode === "replace") {
      const used = (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [live])).rows[0].n;
      if (used > 0) throw new Problem(`"${live}" is in use (${used} connection${used === 1 ? "" : "s"}). Stop the Trucknote service first, and close pgAdmin if it is open.`);
    }

    // A new database owned by the owner role, and the copy restored into it by that role, all or nothing.
    const createScratch = async (purpose) => {
      const name = `${shorten(live, 40)}_${purpose}_${randomBytes(3).toString("hex")}`;
      scratch.add(name);
      await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(name)} OWNER ${pg.escapeIdentifier(owner.user)} ENCODING 'UTF8' TEMPLATE template0`);
      return name;
    };
    const restored = await createScratch(mode === "replace" ? "restoring" : "check");
    log(`Restoring the copy into a new database "${restored}"`);
    const result = await run(pgRestore, ["--exit-on-error", "--single-transaction", "--no-owner", "--no-privileges", "--dbname", restored, prepared.path], { env: toolEnvironment(owner) });
    if (result.code !== 0) throw new Problem(`The copy could not be restored (pg_restore exit code ${result.code}):\n${result.stderr.trim() || "no message"}`);

    const db = clientFor(owner, restored);
    try {
      await db.connect();
    } catch (error) {
      throw new Problem(`Could not connect to the restored database as "${owner.user}": ${error.message}. Is the password in the settings file the role's?`);
    }
    let found;
    let comparison = null;
    let probes;
    let files;
    try {
      const count = async (table) => {
        const exists = (await db.query("SELECT to_regclass($1) IS NOT NULL AS yes", [`public.${table}`])).rows[0].yes;
        return exists ? (await db.query(`SELECT count(*)::int AS n FROM ${pg.escapeIdentifier(table)}`)).rows[0].n : null;
      };
      const migrations = (await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name);
      found = { migrations, rows: { companies: await count("companies"), users: await count("users"), documents: await count("documents"), entryLines: await count("entry_lines"), attachments: await count("attachments") } };
      files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
      const beyond = knownMigrations ? migrations.filter((name) => !knownMigrations.includes(name)) : [];
      if (beyond.length > 0) {
        throw new Problem(
          `This copy was made after a newer version of Trucknote had changed the database (${beyond.join(", ")}), and the version you are going back to does not have these migrations: it would not start on this copy. ` +
            "Take the copy made before the update that changed the database (an earlier ...-before-update.dump), or restore without going back to that version.",
        );
      }
      const newer = migrations.filter((name) => !files.includes(name));
      if (newer.length > 0) {
        const message = `This copy was made by a newer version of Trucknote (${newer.join(", ")}) than the one installed here: install the newer version first.`;
        if (mode === "replace") throw new Problem(message);
        warnings.push(`${message} Its schema could not be compared with the migrations.`);
      } else {
        // What the migrations of the copy's own version make, in a database of its own: the restored one must match it.
        const reference = await createScratch("reference");
        const fresh = clientFor(owner, reference);
        await fresh.connect();
        let expected;
        try {
          await applyMigrationFiles(fresh, migrationsDir, migrations);
          expected = await snapshotCatalog(fresh);
        } finally {
          await fresh.end().catch(() => {});
        }
        await dropDatabase(admin, reference);
        scratch.delete(reference);
        const actual = await snapshotCatalog(db);
        comparison = { ...compareCatalogs(expected, actual), counts: countCatalog(actual) };
        if (!comparison.same) {
          const lines = [...comparison.missing.map((key) => `  missing: ${key}`), ...comparison.different.map((item) => `  different: ${item.key}\n    expected: ${item.expected}\n    restored: ${item.actual}`)];
          throw new Problem(`The restored database is NOT what the migrations make: ${comparison.missing.length} missing, ${comparison.different.length} different.\n${lines.slice(0, 40).join("\n")}`);
        }
        if (comparison.unexpected.length > 0) warnings.push(`The copy has ${comparison.unexpected.length} thing(s) the migrations do not make (made by hand?): ${comparison.unexpected.slice(0, 20).join("; ")}`);
      }
      probes = await probeJournal(db);
      const broken = probes.filter((probe) => !probe.held);
      if (broken.length > 0) throw new Problem(`The restored database does not keep the rules of the journal: ${broken.map((probe) => probe.rule).join("; ")}.`);
    } finally {
      await db.end().catch(() => {});
    }

    // The application role gets its rights in the new database, and is seen to be what it should be there.
    let appRole = null;
    const restoredOwner = { ...owner, database: restored };
    const restoredApp = { ...app, database: restored };
    if (split) {
      if (!grantAppRole) throw new Problem("The installation has an application role of its own, and its rights could not be given: the application is not built (npm run build).");
      await grantAppRole(connectionUrl(restoredOwner), connectionUrl(restoredApp));
      const asApp = clientFor(restoredApp);
      try {
        await asApp.connect();
        appRole = await roleReport(asApp);
      } catch (error) {
        throw new Problem(`The application role "${app.user}" cannot use the restored database: ${error.message}`);
      } finally {
        await asApp.end().catch(() => {});
      }
      if (!appRole.restricted) throw new Problem(`The application role "${app.user}" is not restricted in the restored database (it may create, truncate or owns tables).`);
    }

    const pendingMigrations = files.filter((name) => !found.migrations.includes(name));
    let startedOnPort = null;
    if (mode === "check" && startCommand) {
      log("Starting the application on the restored database");
      // A copy of an older version is brought up to date by the owner when the server starts, as on a real server.
      startedOnPort = await startApplicationOn({ command: startCommand, cwd: startCwd, databaseUrl: connectionUrl(restoredApp), migrationDatabaseUrl: split || pendingMigrations.length > 0 ? connectionUrl(restoredOwner) : undefined });
    }

    let kept;
    if (mode === "replace") {
      kept = await swapIn(admin, restored, live, now);
      scratch.delete(restored);
    }
    return { database: mode === "replace" ? live : restored, kept, ...found, pendingMigrations, comparison, probes, appRole, startedOnPort, warnings };
  } finally {
    if (admin) {
      for (const name of [...scratch]) await dropDatabase(admin, name).catch((error) => log(`Warning: could not delete the scratch database "${name}": ${error.message}`));
      await admin.end().catch(() => {});
    }
    await prepared.cleanup();
  }
}
