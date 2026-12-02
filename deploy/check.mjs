#!/usr/bin/env node
// Says what is wrong with this installation, in Russian. Changes nothing.
//
//   node deploy/check.mjs --settings C:\safar\config\safar.env            the whole report
//   node deploy/check.mjs --settings C:\safar\config\safar.env --steps    only the optional steps that are still open
//   node deploy/check.mjs --wait http://127.0.0.1:3100                    wait until the application answers
//
// deploy\windows\verify.ps1 runs the first form and adds what only Windows knows (--facts <json file>).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const USAGE = `Usage:
  node deploy/check.mjs --settings <settings file> [--facts <json file>] [--default-folder <folder>] [--steps]
  node deploy/check.mjs --wait <address> [--seconds <number>]

The first form looks at the installation and prints, in Russian, what is right and what is wrong: whether the
application answers, whether it or the database can be reached from outside the machine, who may read the settings,
whether migrations wait, how old the newest copy of the database is and whether copies leave the machine, whether the
bot delivers to this server, and whether the application runs as the restricted database role. --facts names a JSON
file with what only Windows knows (verify.ps1 writes it). --steps prints only the optional steps that are still open.
Exit code 1 when anything failed.

The second form waits (90 seconds unless --seconds says) until <address>/api/health answers that the database is up.
Exit code 0 when it did, 1 when it did not.`;

let options;
try {
  options = parseArgs({
    args: process.argv.slice(2),
    options: {
      settings: { type: "string" },
      "owner-settings": { type: "string" },
      facts: { type: "string" },
      "default-folder": { type: "string" },
      steps: { type: "boolean" },
      wait: { type: "string" },
      seconds: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  }).values;
} catch (error) {
  console.error(`${error.message}\n\n${USAGE}`);
  process.exit(2);
}
if (options.help || (!options.settings && !options.wait)) {
  console.log(USAGE);
  process.exit(options.help ? 0 : 2);
}

if (options.wait) {
  // Node's own modules only: update.ps1 calls this while the packages may be half installed.
  const seconds = /^[1-9]\d*$/.test(options.seconds ?? "") ? Number(options.seconds) : 90;
  const address = new URL("/api/health", options.wait).toString();
  const deadline = Date.now() + seconds * 1000;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(address, { signal: AbortSignal.timeout(5000) });
      const body = await response.json().catch(() => ({}));
      if (response.status === 200 && body.status === "ok" && body.database === "up") process.exit(0);
      last = `status ${response.status}, database ${body.database ?? "unknown"}`;
    } catch (error) {
      last = error.cause?.code ?? error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  console.error(`${address}: ${last}`);
  process.exit(1);
}

const appDir = fileURLToPath(new URL("../", import.meta.url));
try {
  const { Problem, readInstallation } = await import("./lib/common.mjs");
  try {
    const { formatOpenSteps, formatReport, runChecks } = await import("./lib/checks.mjs");
    const installation = await readInstallation(options.settings, options["owner-settings"]);
    const facts = options.facts ? JSON.parse((await readFile(options.facts, "utf8")).replace(/^\uFEFF/, "")) : {};
    const root = join(installation.settingsPath, "..", "..");
    const results = await runChecks({ installation, appDir, defaultBackupFolder: options["default-folder"] ?? join(root, "backups"), facts });
    for (const line of options.steps ? formatOpenSteps(results) : formatReport(results)) console.log(line);
    process.exit(!options.steps && results.some((result) => result.level === "fail") ? 1 : 0);
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    console.error(`Ошибка: ${error.message}`);
    process.exit(1);
  }
} catch (error) {
  console.error(`Ошибка: ${error?.stack ?? error}`);
  process.exit(1);
}
