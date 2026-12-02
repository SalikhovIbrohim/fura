// What the scripts of deploy/ share: reading the settings files, the two connections of an installation, finding the
// PostgreSQL command line tools, running a program, naming and listing copies. Not meant to be run on its own.
//
// Everything here runs on Node's own modules: the copy made before an update (deploy/backup.mjs) must work before
// the packages of the new version are installed.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, rename, stat, writeFile, copyFile, chmod } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { parseEnv } from "node:util";

/** Something the person running the script can fix: said in plain words, without a stack trace. */
export class Problem extends Error {}

/** The name of the file with the owner's connection, next to the settings file (see docs/deploy-windows.md). */
export const OWNER_SETTINGS_NAME = "safar-owner.env";

/**
 * A settings file, read the way `node --env-file` (and so the service) reads it. The text it was read from is kept
 * as `.raw` (not one of the settings), for the checks that look at how a value was written.
 */
export async function readSettings(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Problem(
      `Cannot read the settings file ${path}: ${error.code === "ENOENT" ? "it does not exist" : error.message}` +
        (error.code === "EACCES" || error.code === "EPERM" ? " (run this as an administrator)" : ""),
    );
  }
  const settings = parseEnv(text.replace(/^\uFEFF/, ""));
  Object.defineProperty(settings, "raw", { value: text, enumerable: false });
  return settings;
}

/** The parts of a connection address, decoded. `what` names the setting in messages. */
export function connectionFrom(text, what) {
  if (!text) throw new Problem(`${what} is missing`);
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Problem(`${what} is not an address (postgres://user:password@host:port/database)`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Problem(`${what} must start with postgres://`);
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!database) throw new Problem(`${what} names no database`);
  return {
    host: url.hostname.replace(/^\[|\]$/g, "") || "127.0.0.1",
    port: url.port || "5432",
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
  };
}

/** A connection as an address again. */
export function connectionUrl(connection) {
  const host = connection.host.includes(":") ? `[${connection.host}]` : connection.host;
  return `postgres://${encodeURIComponent(connection.user)}:${encodeURIComponent(connection.password)}@${host}:${connection.port}/${encodeURIComponent(connection.database)}`;
}

/**
 * An installation as its settings describe it.
 *
 *   settings   every setting: the settings file, and over it the owner's file when there is one
 *   app        the connection of the application (DATABASE_URL of the settings file)
 *   owner      the connection of the owner of the tables: MIGRATION_DATABASE_URL (of the owner's file, or of the
 *              settings file), else the application's own, which is then the owner
 *   split      whether the two are different roles
 *
 * The owner's file is `ownerPath`, or the file safar-owner.env next to the settings file when it is there.
 */
export async function readInstallation(settingsPath, ownerPath) {
  const path = resolve(settingsPath);
  const own = await readSettings(path);
  const beside = join(dirname(path), OWNER_SETTINGS_NAME);
  const ownerFile = ownerPath ? resolve(ownerPath) : existsSync(beside) ? beside : null;
  const ownerSettings = ownerFile ? await readSettings(ownerFile) : {};
  const settings = { ...own, ...ownerSettings };
  const app = connectionFrom(own.DATABASE_URL, `DATABASE_URL in ${path}`);
  const ownerText = (settings.MIGRATION_DATABASE_URL ?? "").trim();
  const owner = ownerText ? connectionFrom(ownerText, `MIGRATION_DATABASE_URL in ${ownerSettings.MIGRATION_DATABASE_URL ? ownerFile : path}`) : app;
  if (owner.database !== app.database || owner.host !== app.host || String(owner.port) !== String(app.port)) {
    throw new Problem(`MIGRATION_DATABASE_URL and DATABASE_URL name different databases (${owner.host}:${owner.port}/${owner.database} and ${app.host}:${app.port}/${app.database}): they must be two roles of one database`);
  }
  return { settingsPath: path, ownerPath: ownerFile, settings, own, app, owner, split: owner.user !== app.user };
}

/** The environment for a PostgreSQL tool: the password goes in a variable, never on the command line. */
export function toolEnvironment(connection) {
  return {
    ...process.env,
    PGHOST: connection.host,
    PGPORT: String(connection.port),
    PGUSER: connection.user,
    PGPASSWORD: connection.password,
    PGDATABASE: connection.database,
    PGCONNECT_TIMEOUT: "15",
    PGCLIENTENCODING: "UTF8",
  };
}

/** Runs a program and collects what it says. Rejects only when it cannot be started at all. */
export function run(command, args, { env, timeoutMs, cwd } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env, cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, timeoutMs)
      : undefined;
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut });
    });
  });
}

/** The folders a PostgreSQL tool may be in, the ones named first: `folder` (--pg-bin or PG_BIN), the PATH, the usual places. */
async function toolFolders(folder) {
  if (folder) return [folder];
  const folders = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  // Where the installers put PostgreSQL: every version that is there, whatever its number.
  const roots =
    process.platform === "win32"
      ? [process.env.ProgramW6432, process.env.ProgramFiles, "C:\\Program Files"].filter(Boolean).map((root) => join(root, "PostgreSQL"))
      : ["/usr/lib/postgresql", "/usr/local/pgsql", "/opt/homebrew/opt", "/usr/pgsql"];
  for (const root of [...new Set(roots)]) {
    for (const version of await readdir(root).catch(() => [])) folders.push(join(root, version, "bin"));
  }
  return [...new Set(folders)];
}

/** The major version a PostgreSQL tool says it is (`pg_dump (PostgreSQL) 18.1` is 18), or null. */
async function toolMajor(path) {
  try {
    const answer = await run(path, ["--version"], { timeoutMs: 15_000 });
    const match = /\(PostgreSQL\)\s+(\d+)/.exec(answer.stdout);
    return answer.code === 0 && match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Finds `pg_dump`, `pg_restore` or `psql`. In the folder given (--pg-bin or PG_BIN) when one is given; else among the
 * ones on the PATH and in every folder a PostgreSQL installer made, whatever the version number in its name. When
 * several are found, the one of the server's own major version wins (`serverMajor`), then the newest: pg_dump refuses
 * a server newer than itself, and a machine may keep the tools of an older PostgreSQL around.
 */
export async function findTool(name, { pgBin, serverMajor } = {}) {
  const file = process.platform === "win32" ? `${name}.exe` : name;
  const found = [];
  for (const folder of await toolFolders(pgBin || undefined)) {
    const path = join(folder, file);
    if (!existsSync(path) || found.some((tool) => tool.path === path)) continue;
    found.push({ path, major: await toolMajor(path) });
  }
  const usable = found.filter((tool) => tool.major !== null);
  if (usable.length === 0) {
    throw new Problem(
      pgBin
        ? `${file} is not in ${pgBin} (the folder given as --pg-bin or PG_BIN)`
        : `${file} was not found. It comes with PostgreSQL (the "Command Line Tools" part of the installer). ` +
            'Name the folder it is in with the line PG_BIN=<folder> in the settings file (like C:\\Program Files\\PostgreSQL\\<version>\\bin).',
    );
  }
  usable.sort((a, b) => b.major - a.major);
  const same = serverMajor ? usable.find((tool) => tool.major === serverMajor) : undefined;
  const chosen = same ?? usable[0];
  if (serverMajor && chosen.major < serverMajor) {
    throw new Problem(`${file} of PostgreSQL ${chosen.major} was found (${chosen.path}), and the server is PostgreSQL ${serverMajor}: the tool must not be older than the server. Name the folder of the right one with PG_BIN=<folder> in the settings file.`);
  }
  return chosen.path;
}

/** The major version of the server behind a connection (18 for 18.1), asked with psql; null when it cannot be asked. */
export async function serverMajorOf(connection, pgBin) {
  try {
    const psql = await findTool("psql", { pgBin });
    const answer = await run(psql, ["--no-psqlrc", "-At", "-c", "SHOW server_version_num"], { env: toolEnvironment(connection), timeoutMs: 30_000 });
    const number = Number(answer.stdout.trim());
    return answer.code === 0 && Number.isInteger(number) && number > 0 ? Math.floor(number / 10000) : null;
  } catch {
    return null;
  }
}

/**
 * Runs SQL with psql and returns the rows as arrays of text (unaligned, tab separated). For the few questions asked
 * before the packages of the application are there; everything else uses the `pg` module.
 */
export async function psqlRows(connection, sql, pgBin) {
  const psql = await findTool("psql", { pgBin });
  const answer = await run(psql, ["--no-psqlrc", "-At", "-F", "\t", "-v", "ON_ERROR_STOP=1", "-c", sql], { env: toolEnvironment(connection), timeoutMs: 60_000 });
  if (answer.code !== 0) throw new Problem(`The database did not answer (${connection.user}@${connection.host}:${connection.port}/${connection.database}): ${answer.stderr.trim() || `psql exit code ${answer.code}`}`);
  return answer.stdout.split(/\r?\n/).filter((line) => line !== "").map((line) => line.split("\t"));
}

const two = (n) => String(n).padStart(2, "0");

/** 2026-10-01 14:30:05, for log lines. */
export function localTime(date = new Date()) {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

/** 20261001-143005: the machine's own clock, sorts like the time does. */
export function stamp(date = new Date()) {
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What may follow the time in the name of a copy that has a purpose of its own: `before-update`. */
export const LABEL = /^[a-z]+(-[a-z]+)*$/;

/**
 * The names of the copies of one database. The daily copy: `safar-20261001-143005.dump`. One made for a purpose:
 * `safar-20261001-143005-before-update.dump`. Without `label` only the daily ones match; with a label only the ones
 * with that label; with `anyLabel` the ones with any (and without) label.
 */
export function copyPattern(database, { partial = false, label, anyLabel = false } = {}) {
  const tail = anyLabel ? "(?:-[a-z]+(?:-[a-z]+)*)?" : label ? `-${escapeRegExp(label)}` : "";
  return new RegExp(`^${escapeRegExp(database)}-(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})${tail}\\.dump${partial ? "\\.partial" : ""}$`);
}

// A copy whose name says it was made later than this from now was made by a clock that was wrong.
const FUTURE_MS = 24 * 60 * 60 * 1000;

/**
 * The copies of one kind (see copyPattern) in a folder, newest first by the time in their names. Other files are not
 * copies and are not listed. A copy dated in the future (the clock of the computer was wrong when it was made) is not
 * among them: it would sort as the newest for ever. Those are in `future`; nothing deletes them.
 */
export async function listCopies(folder, database, { label, now = new Date() } = {}) {
  const names = await readdir(folder).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const pattern = copyPattern(database, { label });
  const copies = [];
  const future = [];
  for (const name of names.sort().reverse()) {
    const match = pattern.exec(name);
    if (!match) continue;
    const path = join(folder, name);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) continue;
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
    const madeAt = new Date(year, month - 1, day, hour, minute, second).getTime();
    (madeAt > now.getTime() + FUTURE_MS ? future : copies).push({ name, path, size: info.size, madeAt });
  }
  return { copies, future };
}

export function megabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 1024 * 1024 ? 2 : 1)} MB`;
}

export const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/** Tries again a few times: on Windows a virus scanner may hold a new file for a moment. */
export async function patiently(work) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const busy = error.code === "EBUSY" || error.code === "EPERM" || error.code === "EACCES";
      if (!busy || attempt >= 6) throw error;
      await sleep(250 * attempt);
    }
  }
}

/**
 * The folder the copies go to: `to`, else BACKUP_DIR of the settings, else `defaultFolder`. Checked, because a
 * scheduled task runs where nobody can see what went wrong.
 */
export function backupFolder({ to, settings, defaultFolder }) {
  const folder = to ?? (settings.BACKUP_DIR?.trim() || undefined) ?? defaultFolder;
  if (!folder) throw new Problem("Where to put the copies? Give --to <folder>, or write BACKUP_DIR=<folder> in the settings file.");
  if (/[\r\n\t]/.test(folder)) throw new Problem("BACKUP_DIR contains a line break or a tab: write the path without quotes (BACKUP_DIR=D:\\safar-copies).");
  // In the file, a # that is not inside quotes starts a comment: "D:\copies #1" would be read as "D:\copies".
  if (to === undefined && /^\s*BACKUP_DIR\s*=\s*[^'"\r\n]*#/m.test(settings.raw ?? "")) {
    throw new Problem("BACKUP_DIR has a # in it, and everything from the # on is read as a comment. Write the path in single quotes: BACKUP_DIR='D:\\safar copies #1'.");
  }
  if (!isAbsolute(folder)) throw new Problem(`"${folder}" is not a full path (like D:\\safar-copies): a scheduled task does not start in the folder you expect.`);
  return folder;
}

/** A whole number of a setting, or `fallback` when it is not set. A `Problem` when it is set to something else. */
export function wholeNumber(text, what, { fallback, minimum = 0 }) {
  if (text === undefined || String(text).trim() === "") return fallback;
  const number = Number(String(text).trim());
  if (!/^\d+$/.test(String(text).trim()) || number < minimum) throw new Problem(`${what} must be a whole number, ${minimum} or more, got "${text}"`);
  return number;
}

/**
 * Sets `KEY=value` in the text of a settings file: the line that sets the key is replaced (the last one, when there
 * are several: it is the one that counts), a commented example of it is left alone, and a key that is not there is
 * added at the end. Everything else in the file stays byte for byte.
 */
export function setSetting(text, key, value) {
  // Lines at the even places, the line ends between them at the odd ones: each line keeps the end it had.
  const parts = text.split(/(\r?\n)/);
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${escapeRegExp(key)}\\s*=`);
  let at = -1;
  for (let index = 0; index < parts.length; index += 2) {
    if (pattern.test(parts[index])) at = index;
  }
  if (at >= 0) {
    parts[at] = `${key}=${value}`;
    return parts.join("");
  }
  const eol = parts[1] ?? "\n";
  const body = text.replace(/(\r?\n)+$/, "");
  return `${body}${body ? eol : ""}${key}=${value}${eol}`;
}

/**
 * Replaces a file all at once: the new text is written beside it and renamed over it, so a reader (or a power cut)
 * never meets half a file. Without a byte order mark, which `node --env-file` would take for a part of the first name.
 */
export async function writeFileAtomic(path, text) {
  const beside = `${path}.new`;
  await writeFile(beside, text, { encoding: "utf8", mode: 0o600 });
  await patiently(() => rename(beside, path));
  await chmod(path, 0o600).catch(() => {});
}

/** Keeps a file as it is now under `<name>.<time>.bak` next to it, and returns that path. */
export async function keepCopyOf(path, now = new Date()) {
  const kept = `${path}.${stamp(now)}.bak`;
  await copyFile(path, kept);
  await chmod(kept, 0o600).catch(() => {});
  return kept;
}
