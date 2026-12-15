#!/usr/bin/env node
// Prepares PostgreSQL for Trucknote: the role that owns the tables, the restricted role the application connects as, the
// database, and the two settings files that hold their passwords. Safe to run again: what exists is kept.
//
//   node deploy/setup-database.mjs --settings C:\safar\config\safar.env --port 3100 --origin https://safar.example.uz
//
// It connects as the PostgreSQL administrator: PGPASSWORD (the password), PGUSER (default "postgres"), PGHOST (default
// 127.0.0.1), PGPORT (default 5432). No password is ever printed.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Problem } from "./lib/common.mjs";
import { setupDatabase } from "./lib/database-setup.mjs";

const USAGE = `Usage: node deploy/setup-database.mjs --settings <path> [--port <port>] [--origin <https://address>]
                                      [--role <role>] [--app-role <role>] [--database <database>]
                                      [--single-role] [--no-database]

With no settings file at <path>: creates the role that owns the tables ("safar" unless named), the application role
("<role>_app"), the database ("safar"), and writes the settings file (DATABASE_URL of the application role) and, next
to it, safar-owner.env (MIGRATION_DATABASE_URL of the owner). --single-role makes one role only, as older
installations have it. Refuses when the database exists already and holds tables: its settings file was lost.

With the settings file there: the file is never changed. Roles it names that are missing are made with the passwords
it holds, the database is made when it is missing (--no-database: left to a restore). When everything answers,
nothing is done and no administrator password is needed.

Set PGPASSWORD to the password of the PostgreSQL administrator (the "postgres" user) when something is to be made.`;

try {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      settings: { type: "string" },
      port: { type: "string" },
      origin: { type: "string" },
      role: { type: "string" },
      "app-role": { type: "string" },
      database: { type: "string" },
      "single-role": { type: "boolean" },
      "no-database": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!values.settings) throw new Problem(`--settings is required\n\n${USAGE}`);
  if (values.port !== undefined && (!/^\d{1,5}$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535)) throw new Problem(`--port must be a port number, like 3100, got "${values.port}"`);
  if (values.origin !== undefined && !/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(values.origin)) throw new Problem(`--origin must be the address of the app without a path, like https://safar.example.uz, got "${values.origin}"`);
  const lines = await setupDatabase({
    settingsPath: resolve(values.settings),
    templatePath: fileURLToPath(new URL("./safar.env.template", import.meta.url)),
    admin: process.env.PGPASSWORD ? { user: process.env.PGUSER ?? "postgres", password: process.env.PGPASSWORD, host: process.env.PGHOST ?? "127.0.0.1", port: process.env.PGPORT ?? "5432" } : undefined,
    role: values.role,
    appRole: values["app-role"],
    database: values.database,
    port: values.port,
    origin: values.origin,
    singleRole: Boolean(values["single-role"]),
    createDatabase: !values["no-database"],
  });
  for (const line of lines) console.log(line);
} catch (error) {
  console.error(`Error: ${error instanceof Problem ? error.message : (error?.stack ?? error)}`);
  process.exit(1);
}
