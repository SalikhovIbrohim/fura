// The copy of the database: one compressed file made by pg_dump, read back before it counts, and the old copies
// tidied away. Used by deploy/backup.mjs; see there for the command line.
import { existsSync } from "node:fs";
import { chmod, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Problem, copyPattern, findTool, listCopies, megabytes, patiently, run, serverMajorOf, sleep, stamp, toolEnvironment } from "./common.mjs";

/** How many days a daily copy is kept, unless BACKUP_KEEP_DAYS says. */
export const DEFAULT_KEEP_DAYS = 14;
/** The newest daily copies that are kept whatever their age: a task that stopped must not end with no copy at all. */
export const ALWAYS_KEEP = 3;
/** How many copies of each label (not the daily ones) are kept whatever their age; the others as long as a daily one. */
export const KEEP_LABELED = 5;
// A database this small is copied in seconds. A copy that has not finished by then is stuck (on a lock, say), and a
// stuck copy would also keep the Task Scheduler from starting tomorrow's.
const DUMP_TIMEOUT_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The table every Trucknote database has from its first migration on: a copy without it is a copy of something else. */
export const MARKER = /\bTABLE DATA public schema_migrations\b/;

/**
 * Makes one copy of the database of `connection` in `folder` and returns { path, name, size }. The copy is written
 * under an unfinished name, read back with pg_restore, and only then given its real name: a file with the name of a
 * copy is always a whole copy. The role needs nothing but SELECT: the application role can make it as well as the owner.
 */
export async function makeCopy({ folder, connection, label, pgBin, now = new Date() }) {
  const serverMajor = await serverMajorOf(connection, pgBin);
  const pgDump = await findTool("pg_dump", { pgBin, serverMajor });
  const pgRestore = await findTool("pg_restore", { pgBin, serverMajor });

  try {
    // Only the people who run the server should read copies: they hold every entry of the accounting.
    await mkdir(folder, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new Problem(`Cannot create the folder ${folder}: ${error.message}`);
  }

  // The name is the time to the second. The unfinished file is made first, and only one run can make it: a second
  // copy begun in the same second (a person and the task, say) waits for the next second instead of writing over the first.
  let name;
  let finalPath;
  let partial;
  let time = now;
  for (let attempt = 0; ; attempt++) {
    name = `${connection.database}-${stamp(time)}${label ? `-${label}` : ""}.dump`;
    finalPath = join(folder, name);
    partial = `${finalPath}.partial`;
    if (!existsSync(finalPath)) {
      try {
        await (await open(partial, "wx", 0o600)).close();
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw new Problem(`Cannot create ${partial}: ${error.message}`);
      }
    }
    if (attempt >= 3) throw new Problem(`${finalPath} exists already`);
    await sleep(1100);
    time = new Date(time.getTime() + 1100);
  }

  try {
    const dump = await run(pgDump, ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", "--file", partial, "--dbname", connection.database], {
      env: toolEnvironment(connection),
      timeoutMs: DUMP_TIMEOUT_MS,
    });
    if (dump.timedOut) throw new Problem(`pg_dump did not finish in ${DUMP_TIMEOUT_MS / 60000} minutes and was stopped`);
    if (dump.code !== 0) throw new Problem(`pg_dump failed (exit code ${dump.code}):\n${dump.stderr.trim() || "no message"}`);

    // Read the file back: its table of contents must be there and name the table every Trucknote database has.
    const listing = await run(pgRestore, ["--list", partial], { env: toolEnvironment(connection) });
    if (listing.code !== 0) throw new Problem(`The copy cannot be read back (pg_restore exit code ${listing.code}):\n${listing.stderr.trim()}`);
    if (!MARKER.test(listing.stdout)) {
      throw new Problem(`The copy does not hold the table schema_migrations: is DATABASE_URL pointing at the database of Trucknote ("${connection.database}")?`);
    }
    await patiently(() => rename(partial, finalPath));
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    if (error instanceof Problem) throw error;
    if (error.code === "ENOENT") throw new Problem(`Could not start ${error.path ?? "a PostgreSQL tool"}: ${error.message}`);
    throw error;
  }
  await chmod(finalPath, 0o600).catch(() => {});
  return { path: finalPath, name, size: (await stat(finalPath)).size };
}

/**
 * Deletes what is not kept, and returns what it did as lines for the person.
 *
 *   daily copies       older than `keepDays` days by the time in their names, except the newest ALWAYS_KEEP
 *   copies of a label  older than `keepDays` days, except the newest KEEP_LABELED of that label: an update that is
 *                      tried again and again in one evening must not push out the one copy from before the first try
 *
 * The copy just made is never deleted. A copy dated in the future (the clock was wrong when it was made) is not
 * counted and not deleted: it is named, so that somebody looks. An unfinished file left by a copy that was cut off
 * more than a day ago is removed too; nothing else in the folder is touched.
 */
export async function tidy({ folder, database, keepDays, label, justMade, now = new Date() }) {
  const lines = [];
  const { copies, future } = await listCopies(folder, database, { label, now });
  const stale = label
    ? copies.filter((copy, index) => index >= KEEP_LABELED && now.getTime() - copy.madeAt > keepDays * DAY_MS)
    : copies.filter((copy, index) => index >= ALWAYS_KEEP && now.getTime() - copy.madeAt > keepDays * DAY_MS);
  let removed = 0;
  for (const copy of stale) {
    if (copy.name === justMade) continue;
    try {
      await patiently(() => rm(copy.path));
      removed++;
    } catch (error) {
      lines.push(`Warning: could not delete the old copy ${copy.path}: ${error.message}`);
    }
  }
  if (removed > 0) {
    lines.push(
      label
        ? `Deleted ${removed} ${removed === 1 ? "copy" : "copies"} labelled ${label} older than ${keepDays} days (the newest ${KEEP_LABELED} are kept whatever their age).`
        : `Deleted ${removed} ${removed === 1 ? "copy" : "copies"} older than ${keepDays} days (the newest ${ALWAYS_KEEP} are kept whatever their age).`,
    );
  }
  for (const copy of future) {
    lines.push(`Warning: ${copy.name} is dated in the future: the clock of this computer was wrong when it was made. It is not counted and not deleted; delete it when you have looked at it.`);
  }
  // A copy that was cut off (power loss, the task killed) leaves its unfinished file. Not one that may be running now.
  const partials = copyPattern(database, { partial: true, anyLabel: true });
  for (const name of (await readdir(folder).catch(() => [])).filter((item) => partials.test(item))) {
    const path = join(folder, name);
    const info = await stat(path).catch(() => undefined);
    if (info && now.getTime() - info.mtimeMs > DAY_MS) {
      await rm(path, { force: true }).catch(() => {});
      lines.push(`Deleted an unfinished copy from an earlier run: ${name}`);
    }
  }
  return lines;
}

/**
 * The newest daily copy and its age: { newest, ageHours, count, future }, with `newest` undefined when there is none.
 * A copy made before an update (a label) says nothing about the daily task and is not counted.
 */
export async function copyStatus({ folder, database, now = new Date() }) {
  const { copies, future } = await listCopies(folder, database, { now });
  const newest = copies[0];
  return { newest, ageHours: newest ? (now.getTime() - newest.madeAt) / 3_600_000 : null, count: copies.length, future };
}

export function describeCopy(copy) {
  return `${copy.path} (${megabytes(copy.size)})`;
}
