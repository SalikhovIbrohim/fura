#!/usr/bin/env node
// Makes a copy of the Trucknote database: one compressed file, named after the database and the time
// (safar-20261001-030000.dump), deletes the copies that are too old, and sends the new one off the machine when the
// settings say where to. Meant to be run every day by the Windows Task Scheduler (deploy\windows\backup.ps1), and by
// update.ps1 before anything else is touched.
//
//   node deploy/backup.mjs --settings C:\safar\config\safar.env --default-folder C:\safar\backups
//   node deploy/backup.mjs --settings C:\safar\config\safar.env --status
//
// Needs nothing but Node itself and the PostgreSQL command line tools: it runs before the packages of a new version
// are installed.
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_KEEP_DAYS, copyStatus, describeCopy, makeCopy, tidy } from "./lib/backup.mjs";
import { LABEL, Problem, backupFolder, localTime, megabytes, readInstallation, wholeNumber } from "./lib/common.mjs";
import { sendOffsite } from "./lib/offsite.mjs";

const USAGE = `Usage:
  node deploy/backup.mjs --settings <settings file> [--to <folder>] [--label <word>] [--no-offsite] [--log <file>]
  node deploy/backup.mjs --settings <settings file> --status [--max-age-hours <hours>]
  node deploy/backup.mjs --settings <settings file> --where

Makes a compressed copy of the database named by DATABASE_URL in the settings file and puts it in the folder given by
--to, or by BACKUP_DIR in the settings file (a full path), or by --default-folder. It connects as the owner of the
tables when the owner's file is there (safar-owner.env next to the settings file, or --owner-settings), else as the
application: reading is all a copy needs.
Daily copies are kept BACKUP_KEEP_DAYS days (14 unless set); the newest 3 are kept whatever their age. Older ones are
deleted only after the new copy is made and read back. Nothing else in the folder is touched.
--label makes a copy for a purpose, named safar-<time>-<label>.dump (update.ps1 uses before-update). Those are kept
apart from the daily ones, as long as a daily one and the newest 5 of each label whatever their age, and are not
sent anywhere.
After a daily copy, the copy is sent off the machine when the settings name a place (BACKUP_RCLONE_REMOTE,
BACKUP_TELEGRAM_CHAT_ID; encrypted when BACKUP_PASSPHRASE is set); --no-offsite leaves that out.
--log adds a line to that file for every run, with the time: OK and the file made, or FAILED and why.
--where only prints the folder the copies go to.

Exit code 0: the copy was made (and sent, when sending is set up). 1: no copy was made (the reason is printed).
3: the copy was made, but it could not be sent everywhere. 2: wrong use.
With --status nothing is copied: the exit code is 0 if the newest daily copy is not older than --max-age-hours
(default 48), and 1 if there is none or it is older.`;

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
      to: { type: "string" },
      "default-folder": { type: "string" },
      label: { type: "string" },
      "no-offsite": { type: "boolean" },
      "pg-bin": { type: "string" },
      log: { type: "string" },
      status: { type: "boolean" },
      where: { type: "boolean" },
      "max-age-hours": { type: "string" },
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
if (options.label !== undefined && !LABEL.test(options.label)) usageError(`--label must be lower-case words joined by hyphens (before-update), got "${options.label}"`);
if (options["max-age-hours"] !== undefined && !/^[1-9]\d*$/.test(options["max-age-hours"])) usageError(`--max-age-hours must be a whole number of hours, got "${options["max-age-hours"]}"`);

/** One line in the log file, for whoever asks later whether the daily copy has been working. */
async function writeLog(text) {
  if (!options.log) return;
  try {
    await mkdir(dirname(resolve(options.log)), { recursive: true });
    await appendFile(resolve(options.log), `${localTime()}  ${text.replace(/\s*\r?\n\s*/g, " | ")}\n`);
  } catch (error) {
    console.error(`Warning: could not write to the log ${options.log}: ${error.message}`);
  }
}

let made = false;
try {
  const installation = await readInstallation(options.settings, options["owner-settings"]);
  const { settings, owner: connection } = installation;
  const folder = backupFolder({ to: options.to, settings, defaultFolder: options["default-folder"] });
  const pgBin = options["pg-bin"] ?? (settings.PG_BIN?.trim() || undefined);

  if (options.where) {
    console.log(folder);
  } else if (options.status) {
    const maxAge = Number(options["max-age-hours"] ?? 48);
    const status = await copyStatus({ folder, database: connection.database });
    for (const copy of status.future) console.log(`Warning: ${copy.name} is dated in the future (the clock was wrong when it was made) and is not counted.`);
    if (!status.newest) throw new Problem(`There is no copy of "${connection.database}" in ${folder}. The daily copy has never worked, or it writes somewhere else.`);
    console.log(
      `Newest copy: ${status.newest.name} (${megabytes(status.newest.size)}), made ${status.ageHours < 1 ? "less than an hour" : `${Math.floor(status.ageHours)} hours`} ago. ` +
        `${status.count} ${status.count === 1 ? "copy" : "copies"} in ${folder}.`,
    );
    if (status.ageHours > maxAge) throw new Problem(`The newest copy is older than ${maxAge} hours: the daily copy has stopped working.`);
  } else {
    const keepDays = wholeNumber(settings.BACKUP_KEEP_DAYS, "BACKUP_KEEP_DAYS in the settings file", { fallback: DEFAULT_KEEP_DAYS, minimum: 1 });
    const copy = await makeCopy({ folder, connection, label: options.label, pgBin });
    made = true;
    // The line deploy\windows\backup.ps1 and update.ps1 read the name of the file from.
    console.log(`Copy made: ${describeCopy(copy)}`);
    for (const line of await tidy({ folder, database: connection.database, keepDays, label: options.label, justMade: copy.name })) console.log(line);

    let away = "";
    if (!options.label && !options["no-offsite"]) {
      const result = await sendOffsite({ settings, connection, folder, copy, pgBin });
      if (!result.configured) {
        console.log("The copy stays on this machine only: no place to send it to is set (BACKUP_RCLONE_REMOTE or BACKUP_TELEGRAM_CHAT_ID in the settings file).");
      } else {
        for (const item of result.sent) console.log(item.ok ? `Sent to ${item.to}: ${item.detail}${result.encrypted ? " (encrypted)" : " (NOT encrypted: BACKUP_PASSPHRASE is not set)"}` : `NOT sent to ${item.to}: ${item.detail}`);
        if (result.proofs?.ok) console.log(`Proofs of expenses: ${result.proofs.fetched} new file(s) sent, ${result.proofs.skipped} skipped${result.proofs.waiting > 0 ? ", more wait for the next run" : ""}.`);
        if (result.proofs && !result.proofs.ok) console.log(`Proofs of expenses NOT sent: ${result.proofs.detail}`);
        const failed = [...result.sent.filter((item) => !item.ok).map((item) => `${item.to}: ${item.detail}`), ...(result.proofs && !result.proofs.ok ? [`proofs: ${result.proofs.detail}`] : [])];
        away = failed.length > 0 ? `; NOT SENT: ${failed.join("; ")}` : `; sent to ${result.sent.map((item) => item.to).join(", ")}`;
        if (failed.length > 0) {
          await writeLog(`PARTLY  Copy made: ${describeCopy(copy)}${away}`);
          console.error("Error: the copy was made, but it could not be sent everywhere (see above).");
          process.exit(3);
        }
      }
    }
    await writeLog(`OK      Copy made: ${describeCopy(copy)}${away}`);
  }
} catch (error) {
  const message = error instanceof Problem ? error.message : (error?.stack ?? String(error));
  console.error(`Error: ${message}`);
  if (!options.status && !options.where) await writeLog(`FAILED  ${made ? "after the copy was made: " : ""}${message}`);
  process.exit(made ? 3 : 1);
}
