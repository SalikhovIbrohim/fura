#!/usr/bin/env node
// What update.ps1 asks about the database between its steps. Node's own modules and psql only: it is asked before
// the packages of the new version are installed.
//
//   node deploy/state.mjs applied --settings <file>                the migrations the database has, one name a line
//   node deploy/state.mjs split --settings <file>                  "yes" when the installation has two roles, else "no"
//   node deploy/state.mjs owner-file --settings <file>             the path of the owner's settings file, or nothing
//   node deploy/state.mjs address --settings <file>                where the application answers on this machine
//   node deploy/state.mjs ports --settings <file>                  the port of the application and of the database
//   node deploy/state.mjs key-file --settings <file>               the key file of the Google service account, or nothing
//   node deploy/state.mjs backup-folder --settings <file>          BACKUP_DIR of the settings, or nothing when it is not set
import { parseArgs } from "node:util";
import { Problem, psqlRows, readInstallation } from "./lib/common.mjs";

const USAGE = "Usage: node deploy/state.mjs <applied|split|owner-file|address|ports|key-file|backup-folder> --settings <settings file> [--owner-settings <file>] [--pg-bin <folder>]";

/** PORT of the settings; 3000 when it is not set, as the server takes it. */
const appPort = (settings) => (/^\d{1,5}$/.test((settings.PORT ?? "").trim()) ? Number(settings.PORT.trim()) : 3000);

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { settings: { type: "string" }, "owner-settings": { type: "string" }, "pg-bin": { type: "string" } },
  });
  if (!values.settings || positionals.length !== 1) {
    console.error(USAGE);
    process.exit(2);
  }
  const installation = await readInstallation(values.settings, values["owner-settings"]);
  const pgBin = values["pg-bin"] ?? (installation.settings.PG_BIN?.trim() || undefined);
  switch (positionals[0]) {
    case "applied": {
      const exists = await psqlRows(installation.owner, "SELECT to_regclass('public.schema_migrations') IS NOT NULL", pgBin);
      const rows = exists[0]?.[0] === "t" ? await psqlRows(installation.owner, "SELECT name FROM schema_migrations ORDER BY name", pgBin) : [];
      for (const row of rows) console.log(row[0]);
      break;
    }
    case "split":
      console.log(installation.split ? "yes" : "no");
      break;
    case "owner-file":
      if (installation.ownerPath) console.log(installation.ownerPath);
      break;
    case "address": {
      // HOST of the settings when it is one address of this machine; the machine itself when it is every address.
      const host = (installation.settings.HOST ?? "").trim();
      const local = host === "" || host === "0.0.0.0" || host === "::" || host === "localhost" ? "127.0.0.1" : host;
      console.log(`http://${local.includes(":") ? `[${local}]` : local}:${appPort(installation.settings)}`);
      break;
    }
    case "ports":
      console.log(`${appPort(installation.settings)} ${installation.app.port}`);
      break;
    case "key-file":
      if (installation.settings.GOOGLE_SERVICE_ACCOUNT_FILE?.trim()) console.log(installation.settings.GOOGLE_SERVICE_ACCOUNT_FILE.trim());
      break;
    case "backup-folder":
      if (installation.settings.BACKUP_DIR?.trim()) console.log(installation.settings.BACKUP_DIR.trim());
      break;
    default:
      console.error(USAGE);
      process.exit(2);
  }
} catch (error) {
  console.error(`Error: ${error instanceof Problem ? error.message : (error?.stack ?? error)}`);
  process.exit(1);
}
