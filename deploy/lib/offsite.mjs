// Sending the daily copy off the machine, and with it the proofs of expenses that came since the last time.
//
// Two ways out, both optional, each used when its settings are there:
//
//   BACKUP_RCLONE_REMOTE=<remote>:<folder>   rclone copies the file to any storage it knows (Google Drive under the
//                                            admin's own login, S3, a disk of another computer). The admin configures
//                                            the remote once (docs/deploy-windows.md). The proofs go the same way.
//   BACKUP_TELEGRAM_CHAT_ID=<id>             the bot sends the file as a document to a private chat. A bot may send
//                                            50 MB in one file: a bigger copy goes in numbered parts.
//
// NOT a Google service account: it has no Drive storage of its own, and a file it uploads to a folder of an ordinary
// Google account is refused for lack of quota. That is why the key of the Google sheet is not used here.
//
// With BACKUP_PASSPHRASE the copy leaves encrypted (lib/crypto.mjs). Without it, it leaves as it is: the whole
// accounting, readable by whoever gets the file.
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Problem, megabytes, psqlRows, run, stamp, wholeNumber } from "./common.mjs";
import { assertPassphrase, encryptFile } from "./crypto.mjs";

/** What a bot may send in one document is 50 MB; a part stays well under it. */
export const TELEGRAM_PART_BYTES = 45 * 1024 * 1024;
const DEFAULT_API_BASE = "https://api.telegram.org";
const DEFAULT_OFFSITE_KEEP_DAYS = 30;
/** The Bot API lets a bot download files of up to 20 MB. */
const TELEGRAM_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** Proofs fetched in one run: the rest waits for tomorrow, so that one run never takes hours. */
const PROOFS_PER_RUN = 500;

const PART = /^(.*)\.part(\d{2})of(\d{2})$/;

/** What the settings say about sending copies away: what is configured, and what is wrong with it. */
export function offsitePlan(settings) {
  const chatId = settings.BACKUP_TELEGRAM_CHAT_ID?.trim() || undefined;
  const token = (settings.BACKUP_TELEGRAM_BOT_TOKEN ?? settings.TELEGRAM_BOT_TOKEN)?.trim() || undefined;
  const remote = settings.BACKUP_RCLONE_REMOTE?.trim().replace(/\/+$/, "") || undefined;
  const passphrase = settings.BACKUP_PASSPHRASE || undefined;
  if (chatId !== undefined && !/^(-?\d{1,20}|@[A-Za-z0-9_]{4,64})$/.test(chatId)) {
    throw new Problem(`BACKUP_TELEGRAM_CHAT_ID must be the number of a chat (like 123456789, or -1001234567890 for a group) or the @name of a channel, got "${chatId}"`);
  }
  if (chatId !== undefined && !token) throw new Problem("BACKUP_TELEGRAM_CHAT_ID is set, but there is no bot to send with: TELEGRAM_BOT_TOKEN is not set");
  if (remote !== undefined && !/^[^:\s]+:/.test(remote)) throw new Problem(`BACKUP_RCLONE_REMOTE must name an rclone remote and a folder in it, like gdrive:safar-copies, got "${remote}"`);
  if (passphrase !== undefined) assertPassphrase(passphrase);
  return {
    telegram: chatId ? { chatId, token, apiBase: (settings.TELEGRAM_API_BASE?.trim() || DEFAULT_API_BASE).replace(/\/+$/, "") } : null,
    rclone: remote
      ? {
          remote,
          exe: settings.BACKUP_RCLONE_EXE?.trim() || "rclone",
          config: settings.BACKUP_RCLONE_CONFIG?.trim() || undefined,
          keepDays: wholeNumber(settings.BACKUP_OFFSITE_KEEP_DAYS, "BACKUP_OFFSITE_KEEP_DAYS", { fallback: DEFAULT_OFFSITE_KEEP_DAYS }),
        }
      : null,
    passphrase,
    proofs: remote !== undefined && (settings.BACKUP_PROOFS ?? "1").trim() !== "0" && token ? { token, apiBase: (settings.TELEGRAM_API_BASE?.trim() || DEFAULT_API_BASE).replace(/\/+$/, "") } : null,
    configured: Boolean(chatId || remote),
  };
}

/**
 * Cuts a file into parts of at most `partBytes`, named `<name>.part01of03` and so on, in `folder`. A file that fits
 * in one part is not cut: the answer is the file itself.
 */
export async function splitFile(path, folder, partBytes = TELEGRAM_PART_BYTES) {
  const size = (await stat(path)).size;
  if (size <= partBytes) return [path];
  const count = Math.ceil(size / partBytes);
  if (count > 99) throw new Problem(`${basename(path)} is ${megabytes(size)}: too big to send in parts through Telegram. Use rclone (BACKUP_RCLONE_REMOTE).`);
  const two = (n) => String(n).padStart(2, "0");
  const parts = [];
  for (let index = 0; index < count; index++) {
    const part = join(folder, `${basename(path)}.part${two(index + 1)}of${two(count)}`);
    await pipeline(createReadStream(path, { start: index * partBytes, end: Math.min(size, (index + 1) * partBytes) - 1 }), createWriteStream(part, { mode: 0o600 }));
    parts.push(part);
  }
  return parts;
}

/**
 * Puts the parts of a copy together again. `anyPart` is one of them: its neighbours are looked for in the same
 * folder, all of them must be there, and the whole is written to `target`. Returns false when `anyPart` is not a part.
 */
export async function joinParts(anyPart, target) {
  const match = PART.exec(basename(anyPart));
  if (!match) return false;
  const [, name, , count] = match;
  const folder = join(anyPart, "..");
  const out = createWriteStream(target, { flags: "wx", mode: 0o600 });
  try {
    for (let index = 1; index <= Number(count); index++) {
      const part = join(folder, `${name}.part${String(index).padStart(2, "0")}of${count}`);
      if (!existsSync(part)) throw new Problem(`The copy came in ${Number(count)} parts, and ${basename(part)} is not in ${folder}: put all the parts in one folder.`);
      await pipeline(createReadStream(part), out, { end: false });
    }
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
  } catch (error) {
    out.destroy();
    await rm(target, { force: true }).catch(() => {});
    throw error;
  }
  return true;
}

/** A failure of Telegram, in words, never with the token of the bot in it. */
const withoutToken = (text, token) => String(text).replaceAll(token, "<token>");

async function telegramCall(fetchImpl, { apiBase, token }, method, body) {
  let response;
  try {
    response = await fetchImpl(`${apiBase}/bot${token}/${method}`, { method: "POST", body, signal: AbortSignal.timeout(10 * 60 * 1000) });
  } catch (error) {
    throw new Problem(`Telegram cannot be reached (${method}): ${withoutToken(error.cause?.code ?? error.message, token)}`);
  }
  const answer = await response.json().catch(() => null);
  if (!response.ok || !answer?.ok) throw new Problem(`Telegram refused ${method}: ${withoutToken(answer?.description ?? `status ${response.status}`, token)}`);
  return answer.result;
}

/** Sends files as documents of the bot to one chat, each with its caption. */
export async function sendToTelegram({ telegram, files, caption, fetch: fetchImpl = fetch }) {
  for (const [index, path] of files.entries()) {
    const form = new FormData();
    form.set("chat_id", telegram.chatId);
    form.set("caption", files.length > 1 ? `${caption} (${index + 1}/${files.length})` : caption);
    form.set("disable_notification", "true");
    form.set("document", new Blob([await readFile(path)]), basename(path));
    await telegramCall(fetchImpl, telegram, "sendDocument", form);
  }
}

const rcloneArguments = (rclone, rest) => [...(rclone.config ? ["--config", rclone.config] : []), ...rest];

async function rcloneRun(runProgram, rclone, rest) {
  let answer;
  try {
    answer = await runProgram(rclone.exe, rcloneArguments(rclone, rest), { timeoutMs: 60 * 60 * 1000 });
  } catch (error) {
    throw new Problem(`rclone could not be started (${rclone.exe}): ${error.message}. Install rclone, or name its program with BACKUP_RCLONE_EXE=<path> in the settings file.`);
  }
  if (answer.timedOut) throw new Problem("rclone did not finish in an hour and was stopped");
  if (answer.code !== 0) throw new Problem(`rclone failed (exit code ${answer.code}): ${(answer.stderr.trim() || answer.stdout.trim() || "no message").slice(-2000)}`);
  return answer;
}

/** Copies one file to the remote and removes the copies of this database there that are older than the remote keeps. */
export async function sendWithRclone({ rclone, file, database, run: runProgram = run }) {
  await rcloneRun(runProgram, rclone, ["copyto", file, `${rclone.remote}/${basename(file)}`]);
  if (rclone.keepDays > 0) {
    // Only files named as copies of this database, and only in the folder the copies go to: nothing else of the remote.
    await rcloneRun(runProgram, rclone, ["delete", rclone.remote, "--max-depth", "1", "--min-age", `${rclone.keepDays}d`, "--include", `/${database}-*.dump*`]);
  }
}

async function readState(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Fetches from Telegram the proofs of expenses recorded since the last run (the files live in Telegram; the database
 * keeps what the bot finds them by) and hands them to rclone. A file is fetched once: the number of the last one is
 * kept in the state file. A file the bot may not download (more than 20 MB) or that Telegram has not got any more is
 * written down as skipped and not asked for again. Returns { fetched, skipped, waiting }.
 */
export async function archiveProofs({ proofs, rclone, connection, folder, statePath, pgBin, fetch: fetchImpl = fetch, run: runProgram = run }) {
  const state = await readState(statePath);
  const done = state.proofs ?? { lastId: "0", skipped: [] };
  const exists = await psqlRows(connection, "SELECT to_regclass('public.attachments') IS NOT NULL", pgBin);
  // A database from before the proofs has none to fetch.
  if (exists[0]?.[0] !== "t") return { fetched: 0, skipped: 0, waiting: 0 };
  if (!/^\d+$/.test(String(done.lastId))) throw new Problem(`${statePath} is damaged: proofs.lastId is not a number`);
  const rows = await psqlRows(
    connection,
    `SELECT id, company_id, kind, telegram_file_id, COALESCE(size_bytes, -1) FROM attachments WHERE id > ${done.lastId} ORDER BY id LIMIT ${PROOFS_PER_RUN + 1}`,
    pgBin,
  );
  const staging = join(folder, "proofs");
  let fetched = 0;
  let skipped = 0;
  for (const [id, companyId, kind, fileId, sizeText] of rows.slice(0, PROOFS_PER_RUN)) {
    let reason = null;
    if (Number(sizeText) > TELEGRAM_DOWNLOAD_BYTES) reason = "bigger than the 20 MB a bot may download";
    else {
      try {
        const form = new FormData();
        form.set("file_id", fileId);
        const file = await telegramCall(fetchImpl, proofs, "getFile", form);
        let bytes;
        try {
          const response = await fetchImpl(`${proofs.apiBase}/file/bot${proofs.token}/${file.file_path}`, { signal: AbortSignal.timeout(10 * 60 * 1000) });
          if (!response.ok) throw new Problem(`Telegram did not give the file (status ${response.status})`);
          bytes = Buffer.from(await response.arrayBuffer());
        } catch (error) {
          if (error instanceof Problem) throw error;
          // The network went away in the middle: said like any other failure to reach Telegram, and never with the
          // address, which has the token of the bot in it.
          throw new Problem(`Telegram cannot be reached (the file of a proof): ${withoutToken(error.cause?.code ?? error.message, proofs.token)}`);
        }
        const target = join(staging, String(companyId));
        await mkdir(target, { recursive: true, mode: 0o700 });
        await writeFile(join(target, `${id}-${kind}${extname(file.file_path ?? "") || ""}`), bytes, { mode: 0o600 });
        fetched++;
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        // Telegram out of reach is not the file's fault: stop here, and start from this file next time.
        if (/cannot be reached/.test(error.message)) throw error;
        reason = error.message;
      }
    }
    if (reason) {
      skipped++;
      done.skipped = [...(done.skipped ?? []), { id, reason }].slice(-1000);
    }
    done.lastId = id;
    await writeFile(statePath, JSON.stringify({ ...(await readState(statePath)), proofs: done }, null, 2), { mode: 0o600 });
  }
  // What was fetched (now, or by a run whose upload failed) goes to the remote, and leaves this disk once it is there.
  if (existsSync(staging) && (await readdir(staging)).length > 0) {
    await rcloneRun(runProgram, rclone, ["copy", staging, `${rclone.remote}/proofs`]);
    await rm(staging, { recursive: true, force: true });
  }
  return { fetched, skipped, waiting: Math.max(0, rows.length - PROOFS_PER_RUN) };
}

/**
 * Sends one copy everywhere the settings name, and the new proofs with it. Returns
 * { configured, encrypted, sent: [{ to, ok, detail }], proofs }: a destination that failed does not stop the others,
 * and the caller decides what a failure means. The state file in the folder of the copies keeps what was sent last.
 */
export async function sendOffsite({ settings, connection, folder, copy, pgBin, fetch: fetchImpl = fetch, run: runProgram = run, now = new Date() }) {
  const plan = offsitePlan(settings);
  if (!plan.configured) return { configured: false, encrypted: false, sent: [], proofs: null };
  const statePath = join(folder, "offsite-state.json");
  const outgoing = join(folder, `.outgoing-${stamp(now)}-${process.pid}`);
  await mkdir(outgoing, { recursive: true, mode: 0o700 });
  const sent = [];
  let proofsResult = null;
  try {
    let file = copy.path;
    if (plan.passphrase) {
      file = join(outgoing, `${copy.name}.enc`);
      await encryptFile(copy.path, file, plan.passphrase);
    }
    if (plan.rclone) {
      try {
        await sendWithRclone({ rclone: plan.rclone, file, database: connection.database, run: runProgram });
        sent.push({ to: `rclone ${plan.rclone.remote}`, ok: true, detail: basename(file) });
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        sent.push({ to: `rclone ${plan.rclone.remote}`, ok: false, detail: error.message });
      }
    }
    if (plan.telegram) {
      try {
        const parts = await splitFile(file, outgoing);
        const caption = `Trucknote: копия базы ${connection.database}, ${copy.name}${plan.passphrase ? ", зашифрована" : ", НЕ зашифрована"}`;
        await sendToTelegram({ telegram: plan.telegram, files: parts, caption, fetch: fetchImpl });
        sent.push({ to: `Telegram chat ${plan.telegram.chatId}`, ok: true, detail: parts.length > 1 ? `${basename(file)} in ${parts.length} parts` : basename(file) });
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        sent.push({ to: `Telegram chat ${plan.telegram.chatId}`, ok: false, detail: error.message });
      }
    }
    if (plan.proofs && plan.rclone) {
      try {
        proofsResult = { ok: true, ...(await archiveProofs({ proofs: plan.proofs, rclone: plan.rclone, connection, folder, statePath, pgBin, fetch: fetchImpl, run: runProgram })) };
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        proofsResult = { ok: false, detail: error.message };
      }
    }
    const state = await readState(statePath);
    const good = sent.filter((item) => item.ok).map((item) => item.to);
    if (good.length > 0) state.lastCopy = { name: copy.name, at: now.toISOString(), to: good, encrypted: Boolean(plan.passphrase) };
    await writeFile(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
  } finally {
    await rm(outgoing, { recursive: true, force: true }).catch(() => {});
  }
  return { configured: true, encrypted: Boolean(plan.passphrase), sent, proofs: proofsResult };
}

/** When a copy last left the machine: { name, at, to, encrypted } of the state file, or null. */
export async function lastOffsite(folder) {
  return (await readState(join(folder, "offsite-state.json"))).lastCopy ?? null;
}
