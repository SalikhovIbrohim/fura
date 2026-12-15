// Setting up PostgreSQL for an installation: the two roles, the database, the two settings files; turning an
// installation with one role into one with two; changing a password. Used by deploy/setup-database.mjs and
// deploy/database-roles.mjs.
//
// What exists is never dropped and never overwritten: a database, a settings file, the password of a role in use.
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import pg from "pg";
import { OWNER_SETTINGS_NAME, Problem, connectionUrl, keepCopyOf, readInstallation, setSetting, writeFileAtomic } from "./common.mjs";
import { ROLE_NAME, clientFor, ensureLoginRole, keepStatementsOutOfTheLog, newPassword, roleReport } from "./roles.mjs";

const OWNER_FILE_HEAD = [
  "# The connection of the OWNER of the Trucknote tables: the role that applies the migrations and makes the copies.",
  "# Only the scripts of deploy\\windows read this file (update.ps1, backup.ps1, restore.ps1): the service does not,",
  "# and it is readable by administrators only. The application's own, restricted connection is in safar.env.",
].join("\n");

async function connected(connection, database) {
  const client = clientFor(connection, database);
  await client.connect();
  return client;
}

/** Whether a role can log in to a database with the password the settings give; the error text when it cannot. */
async function loginProblem(connection, database) {
  let client;
  try {
    client = await connected(connection, database);
    return null;
  } catch (error) {
    return error.message;
  } finally {
    await client?.end().catch(() => {});
  }
}

/**
 * Only the application on this machine needs PostgreSQL. A pg_hba.conf that lets other addresses log in is worth a
 * warning. The view is readable by the administrator only; if it cannot be read there is nothing to say.
 */
async function openToOthers(admin) {
  try {
    const rules = await admin.query(`
      SELECT line_number, type, database::text AS database, user_name::text AS users, address, auth_method
        FROM pg_hba_file_rules
       WHERE error IS NULL AND type LIKE 'host%' AND (address IS NULL OR address NOT IN ('127.0.0.1', '::1', 'localhost'))
       ORDER BY line_number`);
    return rules.rows.map((row) => `line ${row.line_number}: ${row.type} ${row.database} ${row.users} ${row.address ?? ""} ${row.auth_method}`);
  } catch {
    return [];
  }
}

/**
 * Prepares PostgreSQL and the settings files. Safe to run again. `admin` is { host, port, user, password } of the
 * PostgreSQL administrator, or undefined when no password was given: then only what needs no administrator is done.
 *
 *   The settings file is there   it is kept as it is, to the byte. The roles it names are made when they are missing,
 *                                with the passwords it holds (a clean PostgreSQL on a new machine, before a restore);
 *                                a role that is there keeps its password. The database is made when it is missing,
 *                                unless `createDatabase` is false (a restore brings its own).
 *   It is not there              two roles with new passwords, the database, and the two files written from the
 *                                template. Refused when the database is there already and holds tables: its settings
 *                                file was lost, and a new password would lock the running installation out.
 *
 * Returns the lines to print.
 */
export async function setupDatabase({ settingsPath, templatePath, admin: adminLogin, role = "safar", appRole, database = "safar", port, origin, singleRole = false, createDatabase = true }) {
  const lines = [];
  appRole ??= `${role}_app`;
  for (const [flag, name] of [["--role", role], ["--app-role", appRole], ["--database", database]]) {
    if (!ROLE_NAME.test(name)) throw new Problem(`${flag} must be lower-case letters, digits and underscores, got "${name}"`);
  }
  const fileExists = existsSync(settingsPath);
  const installation = fileExists ? await readInstallation(settingsPath) : null;
  const want = installation
    ? { owner: installation.owner, app: installation.app, split: installation.split }
    : (() => {
        const base = { host: adminLogin?.host ?? "127.0.0.1", port: String(adminLogin?.port ?? 5432), database };
        const owner = { ...base, user: role, password: newPassword() };
        return { owner, app: singleRole ? owner : { ...base, user: appRole, password: newPassword() }, split: !singleRole };
      })();

  // With the file in place and everything it names answering, there is nothing an administrator is needed for.
  if (installation && !(await loginProblem(want.owner)) && !(await loginProblem(want.app))) {
    lines.push(`Kept the settings file ${settingsPath}: the database "${want.owner.database}" and its role${want.split ? "s" : ""} answer.`);
    return lines;
  }
  if (!adminLogin?.password) {
    throw new Problem(
      installation
        ? `The database of ${settingsPath} does not answer (${(await loginProblem(want.owner)) ?? (await loginProblem(want.app))}), and making what is missing needs the PostgreSQL administrator: set PGPASSWORD to the password of the "postgres" user.`
        : 'Set PGPASSWORD to the password of the PostgreSQL administrator (the "postgres" user): a role and a database are to be made.',
    );
  }

  let admin;
  try {
    admin = await connected({ host: want.owner.host, port: want.owner.port, user: adminLogin.user, password: adminLogin.password, database: "postgres" });
  } catch (error) {
    throw new Problem(`Could not connect to PostgreSQL as ${adminLogin.user}: ${error.message}`);
  }
  try {
    await keepStatementsOutOfTheLog(admin);
    const existing = await admin.query("SELECT pg_encoding_to_char(encoding) AS encoding FROM pg_database WHERE datname = $1", [want.owner.database]);
    const roleExists = async (name) => (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [name])).rowCount === 1;

    if (!installation && existing.rowCount === 1) {
      // Is anything in it? Asked as the administrator, in that database.
      const inside = await connected({ host: want.owner.host, port: want.owner.port, user: adminLogin.user, password: adminLogin.password, database: want.owner.database });
      let tables;
      try {
        tables = (await inside.query("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')")).rows[0].n;
      } finally {
        await inside.end().catch(() => {});
      }
      if (tables > 0) {
        throw new Problem(
          `The database "${want.owner.database}" exists and holds ${tables} tables, but there is no settings file ${settingsPath}. ` +
            "Nothing was changed: a new password for its role would lock the installation that uses it out. Put the settings file back (or name the right one with --settings).",
        );
      }
    }

    for (const connection of want.split ? [want.owner, want.app] : [want.owner]) {
      if (await roleExists(connection.user)) {
        if (installation) {
          // The password in the file is the truth of a running installation: a role that is there is not touched.
          lines.push(`The role "${connection.user}" exists already.`);
          continue;
        }
        // No settings file and an empty or missing database: a run that stopped half way left the role behind.
        await ensureLoginRole(admin, connection.user, connection.password);
        lines.push(`The role "${connection.user}" exists already: its password is now the one in the new settings file.`);
      } else {
        await ensureLoginRole(admin, connection.user, connection.password);
        lines.push(`Created the role "${connection.user}".`);
      }
    }

    if (existing.rowCount === 0) {
      if (createDatabase) {
        // UTF8 whatever the locale of the machine: PostgreSQL on Windows would otherwise use the Windows code page
        // of the system (WIN1251, WIN1252...), which cannot keep most of what people type.
        await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(want.owner.database)} OWNER ${pg.escapeIdentifier(want.owner.user)} ENCODING 'UTF8' TEMPLATE template0`);
        lines.push(`Created the database "${want.owner.database}", owned by "${want.owner.user}".`);
      } else lines.push(`There is no database "${want.owner.database}" yet: the restore makes it.`);
    } else if (existing.rows[0].encoding !== "UTF8") {
      throw new Problem(`The database "${want.owner.database}" exists, but stores text as ${existing.rows[0].encoding}, and Trucknote needs UTF8. If it holds nothing you need, drop it and run this again.`);
    } else lines.push(`The database "${want.owner.database}" exists already.`);

    const open = await openToOthers(admin);
    if (open.length > 0) {
      lines.push(`Warning: pg_hba.conf lets other computers than this one log in to PostgreSQL:\n  ${open.join("\n  ")}\n  Trucknote needs only this machine (127.0.0.1 and ::1). On a server shared with other projects, check that these lines are meant.`);
    }
  } finally {
    await admin.end().catch(() => {});
  }

  if (installation) {
    lines.push(`Kept the settings file ${settingsPath}.`);
    return lines;
  }

  let text = await readFile(templatePath, "utf8");
  if (!/^DATABASE_URL=.*$/m.test(text)) throw new Problem(`${templatePath} has no DATABASE_URL= line to write the connection into`);
  text = setSetting(text, "DATABASE_URL", connectionUrl(want.app));
  if (port !== undefined) text = setSetting(text, "PORT", String(port));
  if (origin !== undefined) text = setSetting(text, "PUBLIC_ORIGIN", origin);
  await mkdir(dirname(settingsPath), { recursive: true });
  const ownerPath = join(dirname(settingsPath), OWNER_SETTINGS_NAME);
  // The owner's file first: a run that stops between the two leaves no settings file, and the next run starts over.
  if (want.split) await writeFileAtomic(ownerPath, `${OWNER_FILE_HEAD}\nMIGRATION_DATABASE_URL=${connectionUrl(want.owner)}\n`);
  await writeFileAtomic(settingsPath, text);
  lines.push(`Wrote the settings file ${settingsPath}${want.split ? ` and the owner's file ${ownerPath}` : ""}. Only administrators and the service should be able to read them.`);
  return lines;
}

/**
 * Turns an installation whose one role owns the tables and runs the application into one with two roles. Safe to run
 * again: an installation that has two roles already only gets the rights of its application role renewed.
 *
 *   1. the owner's connection is written to safar-owner.env (the DATABASE_URL of now);
 *   2. the application role is made, with a new password (`admin`: the PostgreSQL administrator);
 *   3. it is given its rights (`grantAppRole(ownerUrl, appUrl)`: the application's own code), and is seen to be restricted;
 *   4. only then DATABASE_URL of the settings file is pointed at it; the file as it was is kept beside it.
 *
 * The service keeps running as the owner until it is restarted. Returns { lines, changed, keptSettings }.
 */
export async function convertToTwoRoles({ settingsPath, admin: adminLogin, appRole, grantAppRole, now = new Date() }) {
  const lines = [];
  const installation = await readInstallation(settingsPath);
  if (installation.split) {
    await grantAppRole(connectionUrl(installation.owner), connectionUrl(installation.app));
    const report = await reportOf(installation.app);
    if (!report.restricted) throw new Problem(`The application role "${installation.app.user}" is still not restricted: ${describeRole(report)}`);
    lines.push(`The installation has two roles already: the owner "${installation.owner.user}" and the application "${installation.app.user}". The rights of the application role were renewed.`);
    if (!installation.ownerPath) lines.push(`Note: MIGRATION_DATABASE_URL is in ${settingsPath}, which the service reads. Move the line to ${join(dirname(settingsPath), OWNER_SETTINGS_NAME)} to keep the owner's password from the service.`);
    return { lines, changed: false, keptSettings: null };
  }

  const owner = installation.owner;
  appRole ??= `${owner.user}_app`;
  if (!ROLE_NAME.test(appRole)) throw new Problem(`--app-role must be lower-case letters, digits and underscores, got "${appRole}"`);
  if (appRole === owner.user) throw new Problem(`"${appRole}" is the role that owns the tables: the application role must be another one`);
  if (!adminLogin?.password) throw new Problem('Set PGPASSWORD to the password of the PostgreSQL administrator (the "postgres" user): a role is to be made.');

  const ownerReport = await reportOf(owner);
  if (ownerReport.superuser) throw new Problem(`DATABASE_URL names the superuser "${owner.user}". Trucknote must not run as one, and this script does not make a superuser the owner of an installation: create an ordinary role, give it the tables (REASSIGN OWNED), and name it in DATABASE_URL first.`);
  if (ownerReport.ownedTables !== ownerReport.tables) throw new Problem(`The role "${owner.user}" of DATABASE_URL owns ${ownerReport.ownedTables} of the ${ownerReport.tables} tables: the owner of the tables must be one role. Nothing was changed.`);

  const app = { ...owner, user: appRole, password: newPassword() };
  const ownerPath = join(dirname(settingsPath), OWNER_SETTINGS_NAME);
  if (existsSync(ownerPath)) lines.push(`The file ${ownerPath} was there already: kept as ${await keepCopyOf(ownerPath, now)}.`);
  await writeFileAtomic(ownerPath, `${OWNER_FILE_HEAD}\nMIGRATION_DATABASE_URL=${installation.own.DATABASE_URL.trim()}\n`);
  lines.push(`Wrote the owner's connection to ${ownerPath}.`);

  let admin;
  try {
    admin = await connected({ host: owner.host, port: owner.port, user: adminLogin.user, password: adminLogin.password, database: owner.database });
  } catch (error) {
    throw new Problem(`Could not connect to PostgreSQL as ${adminLogin.user}: ${error.message}`);
  }
  try {
    lines.push(`${(await ensureLoginRole(admin, appRole, app.password)) === "created" ? "Created" : "Renewed"} the role "${appRole}".`);
    // Whoever owns the schema and the database: nobody else creates in them. (The owner cannot say this of a schema
    // that belongs to the administrator, as in a database that came from a PostgreSQL older than 15.)
    await admin.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
    await admin.query(`REVOKE ALL ON DATABASE ${pg.escapeIdentifier(owner.database)} FROM PUBLIC`);
  } finally {
    await admin.end().catch(() => {});
  }

  await grantAppRole(connectionUrl(owner), connectionUrl(app));
  const report = await reportOf(app);
  if (!report.restricted) throw new Problem(`The new role "${appRole}" is not restricted: ${describeRole(report)}. The settings file was not changed.`);
  lines.push(`The role "${appRole}" has the rights of the application: ${describeRole(report)}.`);

  const keptSettings = await keepCopyOf(settingsPath, now);
  await writeFileAtomic(settingsPath, setSetting(installation.own.raw, "DATABASE_URL", connectionUrl(app)));
  lines.push(`DATABASE_URL in ${settingsPath} now names "${appRole}". The file as it was is kept as ${keptSettings}.`);
  lines.push("Restart the service for the application to connect as the new role.");
  return { lines, changed: true, keptSettings };
}

async function reportOf(connection) {
  let client;
  try {
    client = await connected(connection);
    return await roleReport(client);
  } catch (error) {
    throw new Problem(`Could not connect to the database as "${connection.user}": ${error.message}`);
  } finally {
    await client?.end().catch(() => {});
  }
}

/** A role's rights in one line. */
export function describeRole(report) {
  if (report.superuser) return "a superuser";
  const can = [];
  if (report.ownedTables > 0) can.push(`owns ${report.ownedTables} of ${report.tables} tables`);
  if (report.createsInSchema) can.push("may create in the schema");
  if (report.createsInDatabase) can.push("may create schemas in the database");
  if (report.truncates.length > 0) can.push(`may truncate ${report.truncates.length} tables`);
  if (can.length > 0) return can.join(", ");
  return `owns no table, cannot create or truncate, may delete only from: ${report.deletes.join(", ") || "nothing"}`;
}

/** What the roles of an installation are, as lines. */
export async function describeInstallation(settingsPath) {
  const installation = await readInstallation(settingsPath);
  const lines = [];
  const app = await reportOf(installation.app);
  lines.push(`The application connects as "${installation.app.user}": ${describeRole(app)}.`);
  if (installation.split) lines.push(`The migrations are applied as "${installation.owner.user}"${installation.ownerPath ? ` (${installation.ownerPath})` : " (MIGRATION_DATABASE_URL in the settings file itself)"}: ${describeRole(await reportOf(installation.owner))}.`);
  lines.push(app.restricted ? "The restricted application role is in use." : "The restricted application role is NOT in use: deploy/database-roles.mjs --convert sets it up.");
  return { lines, restricted: app.restricted };
}

/**
 * Gives a role of the installation a new password and writes it into the file that names the role. `which` is "app"
 * (DATABASE_URL) or "owner" (MIGRATION_DATABASE_URL; with one role, that is DATABASE_URL too). The role changes its own
 * password: no administrator is needed. The file as it was is kept beside it; if the file cannot be written, the old
 * password is put back. The service must be restarted afterwards (an open connection goes on working until then).
 */
export async function changePassword({ settingsPath, which, now = new Date() }) {
  const installation = await readInstallation(settingsPath);
  if (which !== "app" && which !== "owner") throw new Problem(`Whose password? Say "app" or "owner", got "${which}"`);
  const ownerInFile = installation.split && installation.ownerPath && !installation.own.MIGRATION_DATABASE_URL;
  const target = which === "owner" && installation.split ? installation.owner : installation.app;
  const key = which === "owner" && installation.split ? "MIGRATION_DATABASE_URL" : "DATABASE_URL";
  const file = key === "MIGRATION_DATABASE_URL" && ownerInFile ? installation.ownerPath : settingsPath;
  const fresh = { ...target, password: newPassword() };
  const text = await readFile(file, "utf8");
  let client;
  try {
    client = await connected(target);
  } catch (error) {
    throw new Problem(`Could not connect to the database as "${target.user}" with the password of ${file}: ${error.message}`);
  }
  try {
    await keepStatementsOutOfTheLog(client);
    const role = pg.escapeIdentifier(target.user);
    await client.query(`ALTER ROLE ${role} PASSWORD ${pg.escapeLiteral(fresh.password)}`);
    let kept;
    try {
      kept = await keepCopyOf(file, now);
      await writeFileAtomic(file, setSetting(text, key, connectionUrl(fresh)));
    } catch (error) {
      await client.query(`ALTER ROLE ${role} PASSWORD ${pg.escapeLiteral(target.password)}`);
      throw new Problem(`${file} could not be written (${error.message}): the password of "${target.user}" was put back as it was.`);
    }
    // An installation with one role that also names it as the owner in a second place keeps both in step.
    if (!installation.split && installation.settings.MIGRATION_DATABASE_URL) {
      const where = installation.own.MIGRATION_DATABASE_URL ? settingsPath : installation.ownerPath;
      await writeFileAtomic(where, setSetting(await readFile(where, "utf8"), "MIGRATION_DATABASE_URL", connectionUrl(fresh)));
    }
    return [`The role "${target.user}" has a new password, written to ${file} (${key}). The file as it was is kept as ${kept}: delete it once the service runs with the new password.`, "Restart the service: it reads the settings when it starts."];
  } finally {
    await client.end().catch(() => {});
  }
}
