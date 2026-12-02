#!/usr/bin/env node
// The two database roles of an installation: says which are in use, turns an installation with one role into one with
// two, gives a role a new password.
//
//   node deploy/database-roles.mjs --settings C:\safar\config\safar.env --status
//   node deploy/database-roles.mjs --settings C:\safar\config\safar.env --convert
//   node deploy/database-roles.mjs --settings C:\safar\config\safar.env --new-password app
//
// deploy\windows\harden-database.ps1 and change-database-password.ps1 run these and restart the service.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { grantAppRole } from "./lib/app-role-grant.mjs";
import { Problem } from "./lib/common.mjs";
import { changePassword, convertToTwoRoles, describeInstallation } from "./lib/database-setup.mjs";

const USAGE = `Usage:
  node deploy/database-roles.mjs --settings <settings file> --status
  node deploy/database-roles.mjs --settings <settings file> --convert [--app-role <role>]
  node deploy/database-roles.mjs --settings <settings file> --new-password <app|owner>

--status        which role the application connects as and what it may do. Changes nothing. Exit code 0 when the
                restricted application role is in use, 4 when it is not.
--convert       an installation whose one role owns the tables and runs the application gets a second role,
                "<role>_app", that only reads and writes rows. The owner's connection moves to safar-owner.env next
                to the settings file, and DATABASE_URL of the settings file is pointed at the new role; the file as
                it was is kept beside it, and its path is printed on the last line as "Kept: <path>". Needs the
                password of the PostgreSQL administrator in PGPASSWORD (user PGUSER, "postgres" unless set).
                Safe to run again. Restart the service afterwards.
--new-password  the role changes its own password, and the file that names the role is rewritten (the file as it
                was is kept beside it). No administrator is needed. Restart the service afterwards.`;

try {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      settings: { type: "string" },
      status: { type: "boolean" },
      convert: { type: "boolean" },
      "app-role": { type: "string" },
      "new-password": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!values.settings) throw new Problem(`--settings is required\n\n${USAGE}`);
  const actions = [values.status, values.convert, values["new-password"] !== undefined].filter(Boolean).length;
  if (actions !== 1) throw new Problem(`Give exactly one of --status, --convert and --new-password\n\n${USAGE}`);
  const settingsPath = resolve(values.settings);

  if (values.status) {
    const { lines, restricted } = await describeInstallation(settingsPath);
    for (const line of lines) console.log(line);
    process.exit(restricted ? 0 : 4);
  } else if (values.convert) {
    const result = await convertToTwoRoles({
      settingsPath,
      admin: process.env.PGPASSWORD ? { user: process.env.PGUSER ?? "postgres", password: process.env.PGPASSWORD } : undefined,
      appRole: values["app-role"],
      grantAppRole,
    });
    for (const line of result.lines) console.log(line);
    // The line harden-database.ps1 reads, to put the file back if the service does not come up as the new role.
    if (result.keptSettings) console.log(`Kept: ${result.keptSettings}`);
  } else {
    for (const line of await changePassword({ settingsPath, which: values["new-password"] })) console.log(line);
  }
} catch (error) {
  console.error(`Error: ${error instanceof Problem ? error.message : (error?.stack ?? error)}`);
  process.exit(1);
}
