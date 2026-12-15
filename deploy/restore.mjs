#!/usr/bin/env node
// Puts a copy made by deploy/backup.mjs back into PostgreSQL, and proves that what came back is whole.
//
//   node deploy/restore.mjs --settings C:\safar\config\safar.env --from C:\safar\backups\safar-20261001-030000.dump --check
//   node deploy/restore.mjs --settings C:\safar\config\safar.env --from C:\safar\backups\safar-20261001-030000.dump --replace
//
// It never writes into the live database: see deploy/lib/restore.mjs for what is done and in which order.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { grantAppRole } from "./lib/app-role-grant.mjs";
import { Problem, readInstallation } from "./lib/common.mjs";
import { restore } from "./lib/restore.mjs";

const USAGE = `Usage:
  node deploy/restore.mjs --settings <settings file> --from <copy> --check [--no-start]
  node deploy/restore.mjs --settings <settings file> --from <copy> --replace [--known-migrations <names>]

<copy> is a file made by backup.mjs (safar-<time>.dump), the encrypted form that left the machine (.dump.enc: the
passphrase is BACKUP_PASSPHRASE of the settings file or of the environment), or any one of the parts a big copy was
sent in through Telegram (all the parts in one folder).

--check     Restores the copy into a scratch database, compares it with what the migrations make (tables,
            constraints, unique indexes, triggers, functions), tries to break the rules of the journal in it, starts
            the application on it (--no-start leaves that out), and deletes the scratch database again. Nothing that
            is in use is touched. Do this now and then: a copy that was never tried is only a hope.
--replace   Does the same checks, then puts the copy in place of the live database (the one DATABASE_URL names).
            Stop the Trucknote service first. The database that was live is NOT deleted: it is renamed
            (<name>_before_restore_<date>), so that the step can be undone. If anything fails, the live database
            stays as it was. On a machine that has no such database yet, the copy simply becomes it.
            --known-migrations <a.sql,b.sql,...>: the migrations of the version of the code that will run on the
            copy, when that is an older one than this checkout (restore.ps1 -Commit). A copy with any other
            migration is refused, with the live database untouched: that version would not start on it.

Needs the password of the PostgreSQL administrator in the variable PGPASSWORD (the user is PGUSER, "postgres" if not
set): creating a database is not something the roles of Trucknote may do. The roles the settings file names must exist
(deploy/setup-database.mjs makes them).

Exit code 0: done. 1: not done (the reason is printed). 2: wrong use.`;

function usageError(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

let options;
try {
  options = parseArgs({
    args: process.argv.slice(2),
    options: {
      settings: { type: "string" },
      "owner-settings": { type: "string" },
      from: { type: "string" },
      check: { type: "boolean" },
      replace: { type: "boolean" },
      "no-start": { type: "boolean" },
      "known-migrations": { type: "string" },
      "pg-bin": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  }).values;
} catch (error) {
  usageError(error.message);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!options.settings) usageError("--settings is required");
if (!options.from) usageError("--from <copy> is required");
if (Boolean(options.check) === Boolean(options.replace)) usageError("Give exactly one of --check and --replace");
if (options["known-migrations"] !== undefined && !options.replace) usageError("--known-migrations goes with --replace");

const appDir = fileURLToPath(new URL("../", import.meta.url));
const migrationsDir = fileURLToPath(new URL("../server/migrations/", import.meta.url));
const built = fileURLToPath(new URL("../server/dist/main.js", import.meta.url));

try {
  const installation = await readInstallation(options.settings, options["owner-settings"]);
  if (!process.env.PGPASSWORD) throw new Problem('Set PGPASSWORD to the password of the PostgreSQL administrator (the "postgres" user).');
  const startCommand = options.check && !options["no-start"] && existsSync(built) ? [process.execPath, built] : undefined;
  if (options.check && !options["no-start"] && !startCommand) console.log("Note: the application is not built (server/dist is missing), so starting it on the copy is not tried.");

  const report = await restore({
    installation,
    from: resolve(options.from),
    mode: options.check ? "check" : "replace",
    admin: { user: process.env.PGUSER ?? "postgres", password: process.env.PGPASSWORD },
    pgBin: options["pg-bin"] ?? (installation.settings.PG_BIN?.trim() || undefined),
    migrationsDir,
    passphrase: process.env.BACKUP_PASSPHRASE ?? installation.settings.BACKUP_PASSPHRASE,
    grantAppRole,
    knownMigrations: options["known-migrations"]?.split(",").map((name) => name.trim()).filter(Boolean),
    startCommand,
    startCwd: appDir,
    log: (line) => console.log(line),
  });

  const rows = report.rows;
  const number = (value, word) => (value === null ? `no table of ${word} yet` : `${value} ${word}`);
  console.log(`The copy holds: ${number(rows.companies, "companies")}, ${number(rows.users, "users")}, ${number(rows.documents, "documents")}, ${number(rows.entryLines, "journal lines")}, ${number(rows.attachments, "proofs")}.`);
  console.log(`Last migration: ${report.migrations.at(-1) ?? "none"} (${report.migrations.length} applied).`);
  if (report.pendingMigrations.length > 0) console.log(`The copy is from an older version of Trucknote: the update brings it up to date (${report.pendingMigrations.join(", ")}).`);
  if (report.comparison) {
    const counts = report.comparison.counts;
    console.log(`Schema: the same as the migrations make. ${counts.table} tables, ${counts.constraint} constraints, ${counts.uniqueIndexes} unique indexes (of ${counts.index}), ${counts.trigger} triggers, ${counts.function} functions, ${counts.view} views.`);
  }
  for (const probe of report.probes) console.log(`Journal: ${probe.rule}: ${probe.held ? "holds" : "BROKEN"}`);
  if (report.probes.length === 0) console.log("Journal: the copy is from before the journal, there are no rules to try.");
  if (report.appRole) console.log(`Application role "${report.appRole.role}": restricted (owns no table, cannot create or truncate; may delete from: ${report.appRole.deletes.join(", ") || "nothing"}).`);
  if (report.startedOnPort) console.log("The application started on the restored database and answered: the database is up.");
  for (const warning of report.warnings) console.log(`Warning: ${warning}`);

  if (options.check) {
    console.log("The copy can be restored. The scratch database is deleted again; nothing in use was touched.");
  } else {
    console.log(`Restored: the database "${report.database}" now holds the copy.`);
    if (report.kept) console.log(`The database that was live is kept as "${report.kept}". Delete it when you are sure the restored data is right.`);
  }
} catch (error) {
  if (error instanceof Problem) console.error(`Error: ${error.message}`);
  else if (error?.code === "ENOENT") console.error(`Error: could not start ${error.path ?? "a PostgreSQL tool"}: ${error.message}`);
  else console.error(`Error: ${error?.stack ?? error}`);
  process.exit(1);
}
