import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmod, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALWAYS_KEEP, KEEP_LABELED, Problem, backupFolder, connectionFrom, connectionUrl, copyStatus, decryptFile, encryptFile, findTool, isEncrypted, joinParts, lastOffsite, listCopies, makeCopy, offsitePlan, readInstallation, sendOffsite, sendToTelegram, setSetting, splitFile, stamp, tidy } from "./helpers/deploy.js";
import { NOON } from "./helpers/advances.js";
import { TEST_BOT_TOKEN, deliver, photo, update } from "./helpers/bot.js";
import { closingKit } from "./helpers/closing.js";
import { createBlankDatabase, startTestApp, type TestApp } from "./helpers/test-app.js";
import { createInstallation, type Installation } from "./helpers/installation.js";

/**
 * The copies of the database (deploy/backup.mjs and deploy/lib): made by the real pg_dump from a database filled
 * through the application, kept by days, encrypted, cut into parts and sent away. Telegram is a stub that answers
 * over HTTP, rclone a stub program: nothing here reaches the network.
 */

const deployDir = fileURLToPath(new URL("../../deploy/", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

const problemOf = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "no problem",
    (error: unknown) => {
      expect(error).toBeInstanceOf(Problem);
      return (error as Error).message;
    },
  );

/** Runs one of the programs of deploy/ and answers what it printed and its exit code. */
function program(name: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(deployDir, name), ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("the copies of the database", () => {
  let installation: Installation;
  let app: TestApp;
  let attachments: Array<{ id: string; company_id: string }>;

  beforeAll(async () => {
    installation = await createInstallation();
    app = await startTestApp({ databaseUrl: installation.ownerUrl, appDatabaseUrl: installation.appUrl });
    app.setNow(NOON);
    // Filled through the application: a company, a driver on the road, fuel bought, and a photo of the receipt.
    const kit = closingKit(app);
    const company = await kit.newCompany("Copies");
    const driver = await kit.newDriver(company, "Сардор");
    await kit.newTrip(company, driver.id);
    await kit.spend(driver, await kit.categoryId(company, "Дизель"), { amountMinor: "10000", litersMilli: "50000", odometerKm: 1000 });
    expect((await deliver(app, update({ from: driver.telegramId }, photo("receipt")))).status).toBe(200);
    attachments = await app.query("SELECT id::text, company_id::text FROM attachments ORDER BY id");
    expect(attachments).toHaveLength(1);
  });

  afterAll(async () => {
    await app?.close();
    await installation?.remove();
  });

  const read = () => readInstallation(installation.settingsPath);

  describe("making one", () => {
    it("the owner's connection is used when the owner's file is there, and the copy is a whole file with the time in its name", async () => {
      const { owner } = await read();
      expect(owner.user).toBe(installation.ownerRole);
      const now = new Date(2026, 10, 26, 3, 0, 5);
      const copy = await makeCopy({ folder: installation.backups, connection: owner, now });
      expect(copy.name).toBe(`${installation.database}-20261126-030005.dump`);
      expect(copy.size).toBeGreaterThan(10_000);
      expect((await readdir(installation.backups)).filter((name) => name.endsWith(".partial"))).toEqual([]);
      // A second copy begun in the same second waits for the next one instead of writing over the first.
      const second = await makeCopy({ folder: installation.backups, connection: owner, now });
      expect(second.name).toBe(`${installation.database}-20261126-030006.dump`);
    });

    it("the application role, which only reads and writes rows, can make the copy too", async () => {
      const { app: connection } = await read();
      expect(connection.user).toBe(installation.appRole);
      const copy = await makeCopy({ folder: join(installation.root, "as-app"), connection, now: new Date(2026, 10, 26, 4, 0, 0) });
      expect(copy.size).toBeGreaterThan(10_000);
    });

    it("a copy for a purpose carries its label and is not one of the daily ones", async () => {
      const { owner } = await read();
      const copy = await makeCopy({ folder: installation.backups, connection: owner, label: "before-update", now: new Date(2026, 10, 26, 5, 0, 0) });
      expect(copy.name).toBe(`${installation.database}-20261126-050000-before-update.dump`);
      const daily = await listCopies(installation.backups, installation.database, { now: new Date(2026, 10, 26, 6) });
      expect(daily.copies.map((item: { name: string }) => item.name)).not.toContain(copy.name);
      const labelled = await listCopies(installation.backups, installation.database, { label: "before-update", now: new Date(2026, 10, 26, 6) });
      expect(labelled.copies.map((item: { name: string }) => item.name)).toEqual([copy.name]);
    });

    it("a database that is not Trucknote's is refused, and no file is left", async () => {
      const blank = await createBlankDatabase();
      const folder = join(installation.root, "not-safar");
      try {
        expect(await problemOf(makeCopy({ folder, connection: connectionFrom(blank.url, "the address") }))).toMatch(/does not hold the table schema_migrations/);
        expect(await readdir(folder)).toEqual([]);
      } finally {
        await blank.drop();
      }
    });

    it("a wrong password is said in words, and no file is left", async () => {
      const { owner } = await read();
      const folder = join(installation.root, "wrong-password");
      expect(await problemOf(makeCopy({ folder, connection: { ...owner, password: "not-it" } }))).toMatch(/pg_dump failed \(exit code 1\):[\s\S]*password authentication failed/);
      expect(await readdir(folder)).toEqual([]);
    });

    it("the tools are found whatever the version of PostgreSQL in the name of their folder, and a folder that has none is said", async () => {
      const found = await findTool("pg_dump", {});
      expect(existsSync(found)).toBe(true);
      expect(await findTool("pg_dump", { serverMajor: 16 })).toMatch(/pg_dump$/);
      // A tool older than the server cannot copy it.
      expect(await problemOf(findTool("pg_dump", { serverMajor: 99 }))).toMatch(/the server is PostgreSQL 99: the tool must not be older than the server/);
      expect(await problemOf(findTool("pg_dump", { pgBin: installation.root }))).toMatch(/pg_dump is not in .* \(the folder given as --pg-bin or PG_BIN\)/);
    });
  });

  describe("keeping them", () => {
    const now = new Date(2026, 10, 26, 12, 0, 0);
    const named = (daysAgo: number, label?: string) => `safar-${stamp(new Date(now.getTime() - daysAgo * DAY))}${label ? `-${label}` : ""}.dump`;
    const folderWith = async (name: string, files: string[]) => {
      const folder = join(installation.root, name);
      await mkdir(folder, { recursive: true });
      for (const file of files) await writeFile(join(folder, file), "copy");
      return folder;
    };

    it("daily copies older than the days kept are deleted, and nothing else in the folder", async () => {
      const folder = await folderWith("keep-days", [named(0), named(1), named(13), named(15), named(40), named(2, "before-update"), named(60, "before-update"), "notes.txt", "other-20260101-000000.dump"]);
      const lines = await tidy({ folder, database: "safar", keepDays: 14, justMade: named(0), now });
      expect(lines).toEqual(["Deleted 2 copies older than 14 days (the newest 3 are kept whatever their age)."]);
      expect((await readdir(folder)).sort()).toEqual([named(0), named(1), named(13), named(2, "before-update"), named(60, "before-update"), "notes.txt", "other-20260101-000000.dump"].sort());
    });

    it("the newest three stay whatever their age: a task that stopped long ago does not end with no copy", async () => {
      const folder = await folderWith("keep-newest", [named(100), named(101), named(102), named(103)]);
      expect(ALWAYS_KEEP).toBe(3);
      await tidy({ folder, database: "safar", keepDays: 14, now });
      expect((await readdir(folder)).sort()).toEqual([named(100), named(101), named(102)].sort());
    });

    it("of the copies of one label the newest five stay whatever their age, and the others as long as a daily copy", async () => {
      const files = [1, 2, 3, 4, 5, 6, 7, 20, 30].map((days) => named(days, "before-update"));
      const folder = await folderWith("keep-labelled", [...files, named(300)]);
      expect(KEEP_LABELED).toBe(5);
      const lines = await tidy({ folder, database: "safar", keepDays: 14, label: "before-update", now });
      expect(lines).toEqual(["Deleted 2 copies labelled before-update older than 14 days (the newest 5 are kept whatever their age)."]);
      expect((await readdir(folder)).sort()).toEqual([...files.slice(0, 7), named(300)].sort());

      // Five old ones and nothing newer: they all stay.
      const old = [100, 101, 102, 103, 104].map((days) => named(days, "before-update"));
      const stopped = await folderWith("keep-labelled-old", old);
      expect(await tidy({ folder: stopped, database: "safar", keepDays: 14, label: "before-update", now })).toEqual([]);
      expect((await readdir(stopped)).sort()).toEqual([...old].sort());
    });

    it("an update tried again and again in one evening does not push out the copy from before the first try", async () => {
      // The first try changed the database and failed; every further try copies the database as it is by then.
      const minutes = (count: number) => `safar-${stamp(new Date(now.getTime() - count * 60_000))}-before-update.dump`;
      const tries = [0, 3, 6, 9, 12, 15, 18, 21, 24, 27].map(minutes);
      const folder = await folderWith("keep-retries", tries);
      const lines = await tidy({ folder, database: "safar", keepDays: 14, label: "before-update", justMade: minutes(0), now });
      expect(lines).toEqual([]);
      expect((await readdir(folder)).sort()).toEqual([...tries].sort());
    });

    it("a copy dated in the future is named and neither counted nor deleted; an unfinished file of an earlier day is removed", async () => {
      const folder = await folderWith("keep-future", [named(-3), named(1), `${named(5)}.partial`, `${named(0)}.partial`]);
      const old = new Date(now.getTime() - 5 * DAY);
      await utimes(join(folder, `${named(5)}.partial`), old, old);
      await utimes(join(folder, `${named(0)}.partial`), now, now);
      const lines = await tidy({ folder, database: "safar", keepDays: 14, now });
      expect(lines).toEqual([expect.stringMatching(/is dated in the future/), `Deleted an unfinished copy from an earlier run: ${named(5)}.partial`]);
      expect((await readdir(folder)).sort()).toEqual([named(-3), named(1), `${named(0)}.partial`].sort());
      const status = await copyStatus({ folder, database: "safar", now });
      expect(status.newest.name).toBe(named(1));
      expect(Math.round(status.ageHours)).toBe(24);
      expect(status.count).toBe(1);
    });

    it("the folder comes from the command, the settings or the default, and must be a full path", async () => {
      const settings = Object.assign({ BACKUP_DIR: "/data/copies" }, {});
      expect(backupFolder({ to: "/other", settings, defaultFolder: "/default" })).toBe("/other");
      expect(backupFolder({ settings, defaultFolder: "/default" })).toBe("/data/copies");
      expect(backupFolder({ settings: {}, defaultFolder: "/default" })).toBe("/default");
      expect(() => backupFolder({ settings: { BACKUP_DIR: "copies" }, defaultFolder: "/default" })).toThrow(/is not a full path/);
      expect(() => backupFolder({ settings: {}, defaultFolder: undefined })).toThrow(/Where to put the copies/);
    });
  });

  describe("encrypting one", () => {
    const passphrase = "correct horse battery staple";
    let copy: { path: string; name: string };
    let work: string;

    beforeAll(async () => {
      const { owner } = await read();
      work = join(installation.root, "crypto");
      copy = await makeCopy({ folder: work, connection: owner, now: new Date(2026, 10, 20, 3, 0, 0) });
    });

    it("comes back byte for byte with the passphrase, and the encrypted file shows nothing of the copy", async () => {
      const encrypted = join(work, "copy.enc");
      await encryptFile(copy.path, encrypted, passphrase);
      expect(await isEncrypted(encrypted)).toBe(true);
      expect(await isEncrypted(copy.path)).toBe(false);
      const plain = await readFile(copy.path);
      const secret = await readFile(encrypted);
      expect(secret.length).toBe(plain.length + 10 + 16 + 12 + 16);
      expect(secret.includes(plain.subarray(0, 5))).toBe(false); // "PGDMP", the first bytes of every dump
      await decryptFile(encrypted, join(work, "back.dump"), passphrase);
      expect((await readFile(join(work, "back.dump"))).equals(plain)).toBe(true);
      // The same file encrypted twice is two different files.
      await encryptFile(copy.path, join(work, "copy2.enc"), passphrase);
      expect((await readFile(join(work, "copy2.enc"))).equals(secret)).toBe(false);
    });

    it("a wrong passphrase, a changed byte and a file cut short are refused, and nothing is left of the attempt", async () => {
      const encrypted = join(work, "tamper.enc");
      await encryptFile(copy.path, encrypted, passphrase);
      const target = join(work, "tamper.out");
      expect(await problemOf(decryptFile(encrypted, target, "another passphrase"))).toMatch(/could not be decrypted: the passphrase is not the one/);
      expect(existsSync(target)).toBe(false);

      const bytes = await readFile(encrypted);
      const changed = Buffer.from(bytes);
      changed[bytes.length >> 1]! ^= 1;
      await writeFile(join(work, "changed.enc"), changed);
      expect(await problemOf(decryptFile(join(work, "changed.enc"), target, passphrase))).toMatch(/could not be decrypted/);
      expect(existsSync(target)).toBe(false);

      await writeFile(join(work, "short.enc"), bytes.subarray(0, bytes.length - 100));
      expect(await problemOf(decryptFile(join(work, "short.enc"), target, passphrase))).toMatch(/could not be decrypted/);
      expect(existsSync(target)).toBe(false);

      expect(await problemOf(decryptFile(copy.path, target, passphrase))).toMatch(/is not an encrypted copy of Trucknote/);
      expect(await problemOf(decryptFile(encrypted, target, ""))).toMatch(/needs the passphrase it was made with/);
    });

    it("a passphrase shorter than twelve characters is refused before anything is written", async () => {
      expect(await problemOf(encryptFile(copy.path, join(work, "weak.enc"), "short"))).toMatch(/at least 12 characters/);
      expect(existsSync(join(work, "weak.enc"))).toBe(false);
      expect(() => offsitePlan({ BACKUP_RCLONE_REMOTE: "r:f", BACKUP_PASSPHRASE: "short" })).toThrow(/at least 12 characters/);
    });

    it("a big file is cut into numbered parts and put together again from any one of them; a missing part is said", async () => {
      const size = (await stat(copy.path)).size;
      const parts: string[] = await splitFile(copy.path, work, Math.ceil(size / 3));
      expect(parts.map((part) => part.slice(work.length + 1))).toEqual([1, 2, 3].map((n) => `${copy.name}.part0${n}of03`));
      await joinParts(parts[1], join(work, "joined.dump"));
      expect((await readFile(join(work, "joined.dump"))).equals(await readFile(copy.path))).toBe(true);
      // A file that fits is not cut.
      expect(await splitFile(copy.path, work, size)).toEqual([copy.path]);
      expect(await joinParts(copy.path, join(work, "nothing"))).toBe(false);

      await rm(parts[2]!);
      expect(await problemOf(joinParts(parts[0], join(work, "broken.dump")))).toMatch(/came in 3 parts, and .*part03of03 is not in/);
      expect(existsSync(join(work, "broken.dump"))).toBe(false);
    });
  });

  describe("sending one away", () => {
    type Sent = { method: string; chatId?: string; caption?: string; fileName?: string; bytes?: Buffer; fileId?: string };
    let telegram: Server;
    let apiBase: string;
    let received: Sent[];
    let telegramAnswers: "ok" | "refuse";
    let remote: string;
    let rcloneExe: string;
    let rcloneLog: string;

    beforeAll(async () => {
      // Telegram: sendDocument takes a file, getFile and the download give one back.
      telegram = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk) => chunks.push(chunk));
        request.on("end", async () => {
          const json = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
          const url = request.url ?? "";
          if (url.startsWith(`/file/bot${TEST_BOT_TOKEN}/`)) return response.writeHead(200).end(Buffer.from(`bytes of ${url.split("/").at(-1)}`));
          if (!url.startsWith(`/bot${TEST_BOT_TOKEN}/`)) return json(404, { ok: false, description: "Not Found" });
          const method = url.split("/").at(-1)!;
          const form = await new Request("http://stub", { method: "POST", headers: { "content-type": request.headers["content-type"] ?? "" }, body: Buffer.concat(chunks) }).formData();
          if (telegramAnswers === "refuse") return json(403, { ok: false, description: `Forbidden: bot was blocked by the user (${TEST_BOT_TOKEN})` });
          if (method === "sendDocument") {
            const file = form.get("document") as File;
            received.push({ method, chatId: String(form.get("chat_id")), caption: String(form.get("caption")), fileName: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
            return json(200, { ok: true, result: { message_id: received.length } });
          }
          if (method === "getFile") {
            received.push({ method, fileId: String(form.get("file_id")) });
            return json(200, { ok: true, result: { file_id: form.get("file_id"), file_path: `photos/${form.get("file_id")}.jpg` } });
          }
          return json(404, { ok: false, description: "Not Found" });
        });
      });
      await new Promise<void>((resolve) => telegram.listen(0, "127.0.0.1", resolve));
      const address = telegram.address();
      apiBase = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

      // rclone: a program that copies into a folder of this test and writes down what it was asked.
      remote = join(installation.root, "remote");
      rcloneLog = join(installation.root, "rclone.log");
      rcloneExe = join(installation.root, "rclone-stub.mjs");
      await writeFile(
        rcloneExe,
        `#!/usr/bin/env node
import { appendFileSync, cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(rcloneLog)}, JSON.stringify(args) + "\\n");
if (process.env.RCLONE_STUB_FAIL === "1") { console.error("Failed to copy: googleapi: Error 403: storageQuotaExceeded"); process.exit(1); }
if (args[0] === "--config") args.splice(0, 2);
const local = (target) => join(${JSON.stringify(remote)}, target.replace(/^stub:/, ""));
if (args[0] === "copyto") { mkdirSync(dirname(local(args[2])), { recursive: true }); cpSync(args[1], local(args[2])); }
else if (args[0] === "copy") { mkdirSync(local(args[2]), { recursive: true }); cpSync(args[1], local(args[2]), { recursive: true }); }
else if (args[0] !== "delete") { console.error("unknown command " + args[0]); process.exit(2); }
`,
      );
      await chmod(rcloneExe, 0o755);
    });

    afterAll(async () => {
      await new Promise((resolve) => telegram?.close(resolve));
    });

    const settingsWith = async (lines: string[]) => {
      let text = await readFile(installation.settingsPath, "utf8");
      for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_API_BASE", "BACKUP_TELEGRAM_CHAT_ID", "BACKUP_RCLONE_REMOTE", "BACKUP_RCLONE_EXE", "BACKUP_RCLONE_CONFIG", "BACKUP_PASSPHRASE", "BACKUP_PROOFS", "BACKUP_KEEP_DAYS", "BACKUP_DIR"]) {
        text = text.split("\n").filter((line) => !line.startsWith(`${key}=`)).join("\n");
      }
      await writeFile(installation.settingsPath, `${text.trimEnd()}\n${lines.join("\n")}\n`);
    };
    const reset = async () => {
      received = [];
      telegramAnswers = "ok";
      await rm(remote, { recursive: true, force: true });
      await rm(rcloneLog, { force: true });
    };
    const rcloneCalls = async (): Promise<string[][]> => (existsSync(rcloneLog) ? (await readFile(rcloneLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) : []);
    const backup = (args: string[] = [], env: Record<string, string> = {}) => program("backup.mjs", ["--settings", installation.settingsPath, "--default-folder", installation.backups, ...args], env);
    const madeName = (stdout: string) => /^Copy made: .*[\\/]([^\\/\n]+?\.dump) \(/m.exec(stdout)![1]!;

    it("with nowhere to send to, the daily copy is made and the program says that it stays on the machine", async () => {
      await reset();
      await settingsWith([]);
      const log = join(installation.root, "logs", "backup.log");
      const run = await backup(["--log", log]);
      expect(run.stderr).toBe("");
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/^Copy made: .*\.dump \(\d+\.\d+ MB\)$/m);
      expect(run.stdout).toMatch(/The copy stays on this machine only/);
      expect(existsSync(join(installation.backups, madeName(run.stdout)))).toBe(true);
      expect(await readFile(log, "utf8")).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d {2}OK {6}Copy made: .*\.dump/);
      expect(await lastOffsite(installation.backups)).toBeNull();

      const status = await backup(["--status"]);
      expect(status.code).toBe(0);
      expect(status.stdout).toMatch(/^Newest copy: .*made less than an hour ago/);
      expect((await backup(["--where"])).stdout.trim()).toBe(installation.backups);
    });

    it("to a private Telegram chat and to an rclone remote, encrypted; the new proofs go to the remote with it, once", async () => {
      await reset();
      await settingsWith([
        `TELEGRAM_BOT_TOKEN=${TEST_BOT_TOKEN}`,
        `TELEGRAM_API_BASE=${apiBase}`,
        "BACKUP_TELEGRAM_CHAT_ID=555000111",
        "BACKUP_RCLONE_REMOTE=stub:copies",
        `BACKUP_RCLONE_EXE=${rcloneExe}`,
        `BACKUP_RCLONE_CONFIG=${join(installation.root, "config", "rclone.conf")}`,
        "BACKUP_PASSPHRASE='a long passphrase for the copies'",
      ]);
      const run = await backup();
      expect(run.stderr).toBe("");
      expect(run.code).toBe(0);
      const name = madeName(run.stdout);
      expect(run.stdout).toContain(`Sent to rclone stub:copies: ${name}.enc (encrypted)`);
      expect(run.stdout).toContain(`Sent to Telegram chat 555000111: ${name}.enc (encrypted)`);
      expect(run.stdout).toContain("Proofs of expenses: 1 new file(s) sent, 0 skipped.");
      // The token of the bot is in nothing the program prints.
      expect(run.stdout).not.toContain(TEST_BOT_TOKEN);

      // What is on the remote is the copy, and it opens with the passphrase only.
      const plain = await readFile(join(installation.backups, name));
      const onRemote = join(remote, "copies", `${name}.enc`);
      expect(await isEncrypted(onRemote)).toBe(true);
      await decryptFile(onRemote, join(installation.root, "from-remote.dump"), "a long passphrase for the copies");
      expect((await readFile(join(installation.root, "from-remote.dump"))).equals(plain)).toBe(true);
      // What Telegram got is the same file, sent to the chat named, with a caption that says it is encrypted.
      const documents = received.filter((item) => item.method === "sendDocument");
      expect(documents).toHaveLength(1);
      expect(documents[0]).toMatchObject({ chatId: "555000111", fileName: `${name}.enc`, caption: `Trucknote: копия базы ${installation.database}, ${name}, зашифрована` });
      expect(documents[0]!.bytes!.equals(await readFile(onRemote))).toBe(true);

      // The proof: fetched from Telegram by what the database keeps of it, and put on the remote by company.
      const proof = attachments[0]!;
      expect(received.filter((item) => item.method === "getFile").map((item) => item.fileId)).toEqual(["receipt-l"]);
      expect(await readFile(join(remote, "copies", "proofs", proof.company_id, `${proof.id}-photo.jpg`), "utf8")).toBe("bytes of receipt-l.jpg");
      // Nothing of it stays on this disk, and nothing but the copies of this database is ever deleted on the remote.
      expect(existsSync(join(installation.backups, "proofs"))).toBe(false);
      expect((await readdir(installation.backups)).filter((item) => item.startsWith(".outgoing"))).toEqual([]);
      const calls = await rcloneCalls();
      const config = ["--config", join(installation.root, "config", "rclone.conf")];
      expect(calls).toEqual([
        [...config, "copyto", expect.stringMatching(/\.dump\.enc$/), `stub:copies/${name}.enc`],
        [...config, "delete", "stub:copies", "--max-depth", "1", "--min-age", "30d", "--include", `/${installation.database}-*.dump*`],
        [...config, "copy", join(installation.backups, "proofs"), "stub:copies/proofs"],
      ]);
      expect(await lastOffsite(installation.backups)).toMatchObject({ name, encrypted: true, to: ["rclone stub:copies", "Telegram chat 555000111"] });

      // The next day: the same proof is not fetched again.
      received = [];
      const next = await backup();
      expect(next.code).toBe(0);
      expect(next.stdout).toContain("Proofs of expenses: 0 new file(s) sent, 0 skipped.");
      expect(received.filter((item) => item.method === "getFile")).toEqual([]);
    });

    it("without a passphrase the copy leaves as it is, and the program says so", async () => {
      await reset();
      await settingsWith(["BACKUP_RCLONE_REMOTE=stub:plain", `BACKUP_RCLONE_EXE=${rcloneExe}`, "BACKUP_OFFSITE_KEEP_DAYS=0"]);
      const run = await backup();
      expect(run.code).toBe(0);
      const name = madeName(run.stdout);
      expect(run.stdout).toContain(`Sent to rclone stub:plain: ${name} (NOT encrypted: BACKUP_PASSPHRASE is not set)`);
      expect((await readFile(join(remote, "plain", name))).equals(await readFile(join(installation.backups, name)))).toBe(true);
      // Keeping for 0 days means keeping for ever: nothing is deleted on the remote. No bot, so no proofs either.
      expect((await rcloneCalls()).map((call) => call[0])).toEqual(["copyto"]);
    });

    it("a destination that fails does not stop the other, the copy stays, and the exit code says the copy did not leave", async () => {
      await reset();
      await settingsWith([`TELEGRAM_BOT_TOKEN=${TEST_BOT_TOKEN}`, `TELEGRAM_API_BASE=${apiBase}`, "BACKUP_TELEGRAM_CHAT_ID=555000111", "BACKUP_RCLONE_REMOTE=stub:copies", `BACKUP_RCLONE_EXE=${rcloneExe}`, "BACKUP_PROOFS=0"]);
      const log = join(installation.root, "logs", "failing.log");
      const run = await backup(["--log", log], { RCLONE_STUB_FAIL: "1" });
      expect(run.code).toBe(3);
      const name = madeName(run.stdout);
      expect(existsSync(join(installation.backups, name))).toBe(true);
      expect(run.stdout).toMatch(/NOT sent to rclone stub:copies: rclone failed \(exit code 1\): Failed to copy: googleapi: Error 403: storageQuotaExceeded/);
      expect(run.stdout).toContain(`Sent to Telegram chat 555000111: ${name}`);
      expect(run.stderr).toBe("Error: the copy was made, but it could not be sent everywhere (see above).\n");
      expect(await readFile(log, "utf8")).toMatch(/PARTLY {2}Copy made: .*; NOT SENT: rclone stub:copies: rclone failed/);

      // Telegram refusing: its words are passed on, the token of the bot is not.
      telegramAnswers = "refuse";
      const refused = await backup();
      expect(refused.code).toBe(3);
      expect(refused.stdout).toContain("NOT sent to Telegram chat 555000111: Telegram refused sendDocument: Forbidden: bot was blocked by the user (<token>)");
      expect(refused.stdout + refused.stderr).not.toContain(TEST_BOT_TOKEN);

      // Telegram out of reach, a program that is not there.
      await settingsWith([`TELEGRAM_BOT_TOKEN=${TEST_BOT_TOKEN}`, "TELEGRAM_API_BASE=http://127.0.0.1:9", "BACKUP_TELEGRAM_CHAT_ID=555000111", "BACKUP_RCLONE_REMOTE=stub:copies", `BACKUP_RCLONE_EXE=${join(installation.root, "no-such-rclone")}`, "BACKUP_PROOFS=0"]);
      const unreachable = await backup();
      expect(unreachable.code).toBe(3);
      expect(unreachable.stdout).toMatch(/NOT sent to Telegram chat 555000111: Telegram cannot be reached \(sendDocument\)/);
      expect(unreachable.stdout).toMatch(/NOT sent to rclone stub:copies: rclone could not be started/);
    });

    it("a copy before an update is never sent anywhere, and neither is one made with --no-offsite", async () => {
      await reset();
      await settingsWith(["BACKUP_RCLONE_REMOTE=stub:copies", `BACKUP_RCLONE_EXE=${rcloneExe}`]);
      const labelled = await backup(["--label", "before-update"]);
      expect(labelled.code).toBe(0);
      expect(labelled.stdout).toMatch(/^Copy made: .*-before-update\.dump/m);
      expect((await backup(["--no-offsite"])).code).toBe(0);
      expect(await rcloneCalls()).toEqual([]);
    });

    it("settings that cannot be right are refused before a copy is sent anywhere, and a missing database makes no copy", async () => {
      await reset();
      await settingsWith(["BACKUP_TELEGRAM_CHAT_ID=my chat"]);
      const run = await backup();
      expect(run.code).toBe(3);
      expect(run.stderr).toMatch(/BACKUP_TELEGRAM_CHAT_ID must be the number of a chat/);
      await settingsWith(["BACKUP_KEEP_DAYS=two weeks"]);
      const days = await backup();
      expect(days.code).toBe(1);
      expect(days.stderr).toMatch(/BACKUP_KEEP_DAYS in the settings file must be a whole number, 1 or more, got "two weeks"/);
      expect(() => offsitePlan({ BACKUP_TELEGRAM_CHAT_ID: "123" })).toThrow(/TELEGRAM_BOT_TOKEN is not set/);
      expect(() => offsitePlan({ BACKUP_RCLONE_REMOTE: "just-a-folder" })).toThrow(/must name an rclone remote and a folder/);
      expect((await program("backup.mjs", [])).code).toBe(2);
      expect((await backup(["--label", "Before Update"])).code).toBe(2);
      await settingsWith([]);
    });

    it("a copy too big for one Telegram document goes in numbered parts, each with its number in the caption", async () => {
      await reset();
      const { owner } = await read();
      const folder = join(installation.root, "parts");
      const copy = await makeCopy({ folder, connection: owner, now: new Date(2026, 10, 21, 3, 0, 0) });
      const parts = await splitFile(copy.path, folder, Math.ceil((await stat(copy.path)).size / 2));
      await sendToTelegram({ telegram: { chatId: "555000111", token: TEST_BOT_TOKEN, apiBase }, files: parts, caption: "Safar: копия" });
      expect(received.map((item) => [item.fileName, item.caption])).toEqual([
        [`${copy.name}.part01of02`, "Safar: копия (1/2)"],
        [`${copy.name}.part02of02`, "Safar: копия (2/2)"],
      ]);
      expect(Buffer.concat(received.map((item) => item.bytes!)).equals(await readFile(copy.path))).toBe(true);
    });

    it("sendOffsite reports each destination, and a proof Telegram no longer has is skipped and not asked for again", async () => {
      await reset();
      const { owner } = await read();
      const folder = join(installation.root, "offsite-direct");
      const copy = await makeCopy({ folder, connection: owner, now: new Date(2026, 10, 22, 3, 0, 0) });
      const asked: string[] = [];
      const settings = { TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, BACKUP_RCLONE_REMOTE: "stub:direct/", BACKUP_RCLONE_EXE: rcloneExe };
      const gone: typeof fetch = async (input) => {
        asked.push(String(input));
        return new Response(JSON.stringify({ ok: false, description: "Bad Request: wrong file_id or the file is temporarily unavailable" }), { status: 400 });
      };
      const first = await sendOffsite({ settings, connection: owner, folder, copy, fetch: gone });
      expect(first).toEqual({ configured: true, encrypted: false, sent: [{ to: "rclone stub:direct", ok: true, detail: copy.name }], proofs: { ok: true, fetched: 0, skipped: 1, waiting: 0 } });
      expect(asked).toHaveLength(1);
      const state = JSON.parse(await readFile(join(folder, "offsite-state.json"), "utf8"));
      expect(state.proofs).toEqual({ lastId: attachments[0]!.id, skipped: [{ id: attachments[0]!.id, reason: expect.stringMatching(/Telegram refused getFile: Bad Request/) }] });
      const second = await sendOffsite({ settings, connection: owner, folder, copy, fetch: gone });
      expect(second.proofs).toEqual({ ok: true, fetched: 0, skipped: 0, waiting: 0 });
      expect(asked).toHaveLength(1);
      expect(await sendOffsite({ settings: {}, connection: owner, folder, copy })).toEqual({ configured: false, encrypted: false, sent: [], proofs: null });
    });

    it("the network going away while a proof is being fetched is a failure of the proofs only: the copy is recorded as sent, the proof is asked for again next time, and the token is in no message", async () => {
      await reset();
      const { owner } = await read();
      const folder = join(installation.root, "offsite-cut");
      const copy = await makeCopy({ folder, connection: owner, now: new Date(2026, 10, 23, 3, 0, 0) });
      const settings = { TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, BACKUP_RCLONE_REMOTE: "stub:cut", BACKUP_RCLONE_EXE: rcloneExe };
      // getFile answers; the download of the file itself is cut off, as fetch reports it.
      const cut: typeof fetch = async (input) => {
        if (String(input).includes("/file/bot")) throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ECONNRESET ${String(input)}`), { code: "ECONNRESET" }) });
        return new Response(JSON.stringify({ ok: true, result: { file_id: "x", file_path: "photos/x.jpg" } }), { status: 200 });
      };
      const result = await sendOffsite({ settings, connection: owner, folder, copy, fetch: cut });
      expect(result.sent).toEqual([{ to: "rclone stub:cut", ok: true, detail: copy.name }]);
      expect(result.proofs).toEqual({ ok: false, detail: "Telegram cannot be reached (the file of a proof): ECONNRESET" });
      expect(JSON.stringify(result)).not.toContain(TEST_BOT_TOKEN);
      const state = JSON.parse(await readFile(join(folder, "offsite-state.json"), "utf8"));
      expect(state.lastCopy).toMatchObject({ name: copy.name, to: ["rclone stub:cut"] });
      // Nothing was written down as fetched or skipped: the next run starts from the same proof.
      expect(state.proofs).toBeUndefined();
      const next = await sendOffsite({ settings: { ...settings, TELEGRAM_API_BASE: apiBase }, connection: owner, folder, copy });
      expect(next.proofs).toEqual({ ok: true, fetched: 1, skipped: 0, waiting: 0 });
    });
  });

  describe("the settings files", () => {
    it("the two connections of an installation are read from the two files, and must be two roles of one database", async () => {
      const both = await read();
      expect(both.split).toBe(true);
      expect([both.app.user, both.owner.user, both.owner.database]).toEqual([installation.appRole, installation.ownerRole, installation.database]);
      expect(connectionUrl(both.owner)).toBe(installation.ownerUrl.replace("localhost", "localhost"));

      const elsewhere = join(installation.root, "elsewhere.env");
      await writeFile(elsewhere, "MIGRATION_DATABASE_URL=postgres://a:b@localhost:5432/another\n");
      expect(await problemOf(readInstallation(installation.settingsPath, elsewhere))).toMatch(/name different databases .* they must be two roles of one database/);
      expect(await problemOf(readInstallation(join(installation.root, "missing.env")))).toMatch(/Cannot read the settings file .*: it does not exist/);

      const state = await program("state.mjs", ["split", "--settings", installation.settingsPath]);
      expect(state.stdout).toBe("yes\n");
      const applied = await program("state.mjs", ["applied", "--settings", installation.settingsPath]);
      expect(applied.code).toBe(0);
      expect(applied.stdout.split("\n")[0]).toBe("0001_foundation.sql");
      expect((await program("state.mjs", ["owner-file", "--settings", installation.settingsPath])).stdout.trim()).toBe(installation.ownerSettingsPath);
    });

    it("a setting is replaced where it is, an example in a comment is left alone, and everything else stays byte for byte", () => {
      const text = "# DATABASE_URL=postgres://example\r\nPORT=3100\r\nDATABASE_URL=old\r\n\r\n# end\r\n";
      expect(setSetting(text, "DATABASE_URL", "new")).toBe("# DATABASE_URL=postgres://example\r\nPORT=3100\r\nDATABASE_URL=new\r\n\r\n# end\r\n");
      expect(setSetting("PORT=3100\n", "HOST", "127.0.0.1")).toBe("PORT=3100\nHOST=127.0.0.1\n");
      expect(setSetting("A=1\nA=2\n", "A", "3")).toBe("A=1\nA=3\n");
    });

    it("the program that waits for the application says when it answers and when it does not", async () => {
      const up = await program("check.mjs", ["--wait", app.baseUrl, "--seconds", "20"]);
      expect([up.code, up.stderr]).toEqual([0, ""]);
      const down = await program("check.mjs", ["--wait", "http://127.0.0.1:9", "--seconds", "1"]);
      expect(down.code).toBe(1);
      expect(down.stderr).toMatch(/^http:\/\/127\.0\.0\.1:9\/api\/health: /);
    });
  });
});
