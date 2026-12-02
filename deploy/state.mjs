#!/usr/bin/env node
// What update.ps1 asks about the database between its steps. Node's own modules and psql only: it is asked before
// the packages of the new version are installed.
//
//   node deploy/state.mjs applied --settings <file>                the migrations the database has, one name a line
//   node deploy/state.mjs split --settings <file>                  "yes" when the installation has two roles, else "no"
//   node deploy/state.mjs owner-file --settings <file>             the path of the owner's settings file, or nothing
import { parseArgs } from "node:util";
import { Problem, psqlRows, readInstallation } from "./lib/common.mjs";

const USAGE = "Usage: node deploy/state.mjs <applied|split|owner-file> --settings <settings file> [--owner-settings <file>] [--pg-bin <folder>]";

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
    default:
      console.error(USAGE);
      process.exit(2);
  }
} catch (error) {
  console.error(`Error: ${error instanceof Problem ? error.message : (error?.stack ?? error)}`);
  process.exit(1);
}
