// What is wrong with an installation, said to the admin in Russian: deploy/check.mjs prints it, deploy\windows\verify.ps1
// adds what only Windows knows (the service, who listens where, who may read the settings) as `facts`, and update.ps1
// prints the open steps at its end.
//
// Every check is one result: { code, level, text, fix }. `level` is "ok", "warn" or "fail"; `fix` is the command (or
// the line of the settings file) that puts it right, when there is one; `step` marks the optional steps that harden an
// installation, the ones update.ps1 lists as still open.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { copyStatus } from "./backup.mjs";
import { Problem, backupFolder } from "./common.mjs";
import { lastOffsite, offsitePlan } from "./offsite.mjs";
import { clientFor, roleReport } from "./roles.mjs";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const TWO_DAYS_HOURS = 48;
const script = (name, rest = "") => `powershell -ExecutionPolicy Bypass -File deploy\\windows\\${name}${rest ? ` ${rest}` : ""}`;

const hours = (value) => (value < 1 ? "меньше часа" : value < 48 ? `${Math.floor(value)} ч` : `${Math.floor(value / 24)} дн`);

/** Asks Telegram where the bot delivers. Returns the address ("" when none is set); a `Problem` when Telegram cannot be asked. */
async function webhookOf(settings, fetchImpl) {
  const token = settings.TELEGRAM_BOT_TOKEN.trim();
  const base = (settings.TELEGRAM_API_BASE?.trim() || "https://api.telegram.org").replace(/\/+$/, "");
  let response;
  try {
    response = await fetchImpl(`${base}/bot${token}/getWebhookInfo`, { signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Problem(String(error.cause?.code ?? error.message).replaceAll(token, "<token>"));
  }
  const answer = await response.json().catch(() => null);
  if (!response.ok || !answer?.ok) throw new Problem(String(answer?.description ?? `status ${response.status}`).replaceAll(token, "<token>"));
  return String(answer.result?.url ?? "");
}

/**
 * Looks at an installation and returns the results, in the order a person reads them.
 *
 *   installation  lib/common.mjs readInstallation
 *   appDir        the checkout (server/migrations is read from it)
 *   defaultBackupFolder  where the copies go when BACKUP_DIR is not set
 *   facts         what only Windows knows, or {} (then those checks are not made):
 *                   service  { name, exists, status, startMode, account }
 *                   listeners [{ port, address }]         who listens on the application's and the database's port
 *                   firewall [string]                     inbound rules that open either port
 *                   acl      [{ path, broad: [string] }]  secret files and the wide groups that may read them
 *                   task     { name, exists, state, lastResult }
 */
export async function runChecks({ installation, appDir, defaultBackupFolder, facts: givenFacts = {}, fetch: fetchImpl = fetch, now = new Date() }) {
  const facts = plainFacts(givenFacts);
  const { settings, app, split } = installation;
  const results = [];
  const add = (code, level, text, extra = {}) => results.push({ code, level, text, ...extra });
  const port = Number(settings.PORT?.trim() || 3000);
  const serviceName = facts.service?.name ?? "SafarApp";

  // The service.
  if (facts.service) {
    if (!facts.service.exists) add("service", "fail", `Служба ${serviceName} не установлена.`, { fix: script("install.ps1") });
    else if (facts.service.status !== "Running") add("service", "fail", `Служба ${serviceName} не запущена (состояние: ${facts.service.status}).`, { fix: `Start-Service ${serviceName}` });
    else add("service", "ok", `Служба ${serviceName} запущена.`);
    if (facts.service.exists && facts.service.startMode && !/^auto/i.test(facts.service.startMode)) {
      add("service-start", "fail", `Служба ${serviceName} не запускается сама после перезагрузки (тип запуска: ${facts.service.startMode}).`, { fix: `sc.exe config ${serviceName} start= delayed-auto` });
    }
  }

  // The application answers.
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(10_000) });
    const body = await response.json().catch(() => ({}));
    if (response.status === 200 && body.status === "ok") add("health", "ok", `Приложение отвечает на 127.0.0.1:${port}, база доступна.`);
    else add("health", "fail", `Приложение на 127.0.0.1:${port} отвечает, но база недоступна (ответ ${response.status}).`);
  } catch {
    add("health", "fail", `Приложение не отвечает на 127.0.0.1:${port}. Последние строки журнала службы: C:\\safar\\logs\\${serviceName}.err.log`);
  }

  // Who can reach the application and the database from outside the machine.
  const host = (settings.HOST ?? "127.0.0.1").trim();
  if (!LOOPBACK.has(host)) add("listen", "fail", `Приложение слушает не только эту машину: в файле настроек HOST=${host}.`, { fix: "HOST=127.0.0.1" });
  else {
    const open = (facts.listeners ?? []).filter((listener) => Number(listener.port) === port && !LOOPBACK.has(listener.address));
    if (open.length > 0) add("listen", "fail", `Порт приложения ${port} открыт наружу (слушает ${open.map((listener) => listener.address).join(", ")}).`, { fix: "HOST=127.0.0.1" });
    else add("listen", "ok", `Приложение слушает только саму машину (${host}:${port}).`);
  }
  if (!LOOPBACK.has(app.host)) add("database-host", "warn", `База на другой машине (${app.host}): соединение должно быть закрыто от посторонних.`);
  const databaseOpen = (facts.listeners ?? []).filter((listener) => Number(listener.port) === Number(app.port) && !LOOPBACK.has(listener.address));
  if (databaseOpen.length > 0) {
    add("database-listen", "warn", `PostgreSQL слушает не только саму машину (порт ${app.port}: ${databaseOpen.map((listener) => listener.address).join(", ")}). Это общий сервер баз: проверьте, что pg_hba.conf и брандмауэр не пускают чужих.`);
  }
  if ((facts.firewall ?? []).length > 0) {
    add("firewall", "fail", `Брандмауэр открывает наружу порт приложения (${port}) или базы (${app.port}): ${facts.firewall.join(", ")}. Наружу должны быть открыты только 80 и 443.`);
  } else if (facts.firewall) add("firewall", "ok", `Брандмауэр не открывает наружу порты приложения (${port}) и базы (${app.port}).`);

  // Who may read the secrets.
  if (facts.acl) {
    const wide = facts.acl.filter((item) => (item.broad ?? []).length > 0);
    if (wide.length > 0) {
      add("secrets", "fail", `Файлы с секретами читают все пользователи машины: ${wide.map((item) => `${item.path} (${item.broad.join(", ")})`).join("; ")}.`, { fix: script("protect-secrets.ps1"), step: true });
    } else add("secrets", "ok", "Файлы с секретами доступны только администраторам и службе.");
  }

  // The database: migrations, and the role the application runs as.
  let db;
  try {
    db = clientFor(app);
    await db.connect();
    const hasTable = (await db.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS yes")).rows[0].yes;
    const applied = new Set(hasTable ? (await db.query("SELECT name FROM schema_migrations")).rows.map((row) => row.name) : []);
    const files = (await readdir(join(appDir, "server", "migrations"))).filter((name) => name.endsWith(".sql")).sort();
    const pending = files.filter((name) => !applied.has(name));
    const newer = [...applied].filter((name) => !files.includes(name)).sort();
    if (newer.length > 0) add("migrations", "fail", `База изменена более новой версией Trucknote, чем установлена (${newer.join(", ")}): приложение на ней не запустится.`, { fix: "cd C:\\safar\\app; git pull; " + script("update.ps1") });
    else if (pending.length > 0) add("migrations", "fail", `Не применены миграции: ${pending.join(", ")}.`, { fix: "cd C:\\safar\\app; git pull; " + script("update.ps1") });
    else add("migrations", "ok", `Миграции применены все (${files.length}).`);

    const role = await roleReport(db);
    if (role.superuser) add("role", "fail", `Приложение подключается к базе суперпользователем (${role.role}): защита журнала против него не действует.`, { fix: script("harden-database.ps1"), step: true });
    else if (!role.restricted) {
      add("role", "warn", `Приложение работает под ролью ${role.role}, которая владеет таблицами: она может менять схему и выключать триггеры журнала. Ограниченная роль не используется.`, { fix: script("harden-database.ps1"), step: true });
    } else add("role", "ok", `Приложение работает под ограниченной ролью ${role.role}: менять схему, очищать таблицы и удалять записи журнала она не может.`);
    if (split && !installation.ownerPath) {
      add("owner-file", "warn", "Строка владельца таблиц (MIGRATION_DATABASE_URL) лежит в том же файле, что читает служба: вынесите её в отдельный файл safar-owner.env.", { step: true });
    }
  } catch (error) {
    add("database", "fail", `Не удалось подключиться к базе как ${app.user}: ${error.message}`);
  } finally {
    await db?.end().catch(() => {});
  }

  // The copies: made, fresh, and leaving the machine.
  try {
    const folder = backupFolder({ settings, defaultFolder: defaultBackupFolder });
    if (facts.task && !facts.task.exists) add("backup-task", "fail", "Ежедневная копия базы не настроена: задачи в планировщике нет.", { fix: script("schedule-backup.ps1"), step: true });
    else if (facts.task && /disabled/i.test(String(facts.task.state))) add("backup-task", "fail", `Задача ежедневной копии «${facts.task.name}» отключена.`, { fix: `Enable-ScheduledTask -TaskName "${facts.task.name}"` });
    else if (facts.task) add("backup-task", "ok", `Ежедневная копия настроена: задача «${facts.task.name}» в планировщике.`);
    const status = await copyStatus({ folder, database: installation.owner.database, now });
    if (!status.newest) add("backup", "fail", `Копий базы нет (папка ${folder}).`, { fix: script("backup.ps1") });
    else if (status.ageHours > TWO_DAYS_HOURS) add("backup", "fail", `Последняя копия базы сделана ${hours(status.ageHours)} назад (${status.newest.name}): старше двух дней.`, { fix: script("backup.ps1") });
    else add("backup", "ok", `Последняя копия базы: ${status.newest.name}, ${hours(status.ageHours)} назад; всего копий: ${status.count} (${folder}).`);

    const plan = offsitePlan(settings);
    if (!plan.configured) {
      add("offsite", "warn", "Копии не уходят с этой машины: если пропадёт диск, пропадут и они. Задайте в файле настроек, куда их отправлять.", { fix: "BACKUP_TELEGRAM_CHAT_ID=<ваш Telegram ID>   или   BACKUP_RCLONE_REMOTE=<хранилище>:<папка>", step: true });
    } else {
      const last = await lastOffsite(folder);
      const age = last ? (now.getTime() - new Date(last.at).getTime()) / 3_600_000 : null;
      if (!last) add("offsite", "warn", "Отправка копий настроена, но ещё ни одна не ушла: она уйдёт со следующей ежедневной копией.", { fix: script("backup.ps1") });
      else if (age > TWO_DAYS_HOURS) add("offsite", "fail", `Копия последний раз ушла с машины ${hours(age)} назад (${last.name}): см. C:\\safar\\logs\\backup.log.`, { fix: script("backup.ps1") });
      else add("offsite", "ok", `Копия ушла с машины ${hours(age)} назад: ${last.to.join(", ")}.`);
      if (!plan.passphrase) add("offsite-encryption", "warn", "Копии уходят с машины незашифрованными: в них весь учёт. Задайте пароль шифрования в файле настроек.", { fix: "BACKUP_PASSPHRASE=<длинная фраза, не короче 12 знаков>", step: true });
    }
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    add("backup", "fail", `Настройки копий неверны: ${error.message}`);
  }

  // The bot delivers to this server.
  const origin = settings.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "");
  if (settings.TELEGRAM_BOT_TOKEN?.trim() && origin) {
    try {
      const url = await webhookOf(settings, fetchImpl);
      const own = `${origin}/api/telegram/webhook`;
      if (url === own) add("webhook", "ok", "Веб-хук бота указывает на этот сервер.");
      else if (url === "") add("webhook", "warn", "Веб-хук бота не задан: бот не принимает фото и видео от водителей.", { fix: "node --env-file=C:\\safar\\config\\safar.env server\\dist\\admin\\cli.js set-webhook" });
      else add("webhook", "warn", `Веб-хук бота указывает не на этот сервер (${url.replaceAll(settings.TELEGRAM_BOT_TOKEN.trim(), "<token>")}): сообщения бота получает другая программа. См. раздел инструкции про бота.`, { fix: "node --env-file=C:\\safar\\config\\safar.env server\\dist\\admin\\cli.js webhook-info" });
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      add("webhook", "warn", `Не удалось спросить Telegram о веб-хуке бота: ${error.message}`);
    }
  } else add("webhook", "warn", "Бот не настроен полностью (нет TELEGRAM_BOT_TOKEN или PUBLIC_ORIGIN): вход через Telegram и приём доказательств не работают.");

  return results;
}

/** The results as lines for the console: every result, then how many failed. */
/**
 * The facts as plain arrays and objects. Windows PowerShell 5.1 (ConvertTo-Json) writes an array as
 * {"value": [...], "Count": n} when the array object was touched by its type system, and an array of one item may
 * arrive as the item itself; neither must turn "the port is open" into "nothing found".
 */
export function plainFacts(facts) {
  const plain = (value) => {
    if (Array.isArray(value)) return value.map(plain);
    if (value === null || typeof value !== "object") return value;
    const keys = Object.keys(value);
    if (keys.length === 2 && Array.isArray(value.value) && typeof value.Count === "number") return value.value.map(plain);
    return Object.fromEntries(keys.map((key) => [key, plain(value[key])]));
  };
  const list = (value) => (value === undefined || value === null ? value : Array.isArray(value) ? value : [value]);
  const result = plain(facts ?? {});
  for (const key of ["listeners", "firewall", "acl"]) if (key in result) result[key] = list(result[key]);
  if (Array.isArray(result.acl)) result.acl = result.acl.map((item) => (item && typeof item === "object" ? { ...item, broad: list(item.broad) ?? [] } : item));
  return result;
}

export function formatReport(results) {
  const mark = { ok: "ok  ", warn: "ВНИМАНИЕ", fail: "ОШИБКА" };
  const lines = [];
  for (const result of results) {
    lines.push(`${mark[result.level]}  ${result.text}`);
    if (result.level !== "ok" && result.fix) lines.push(`          Исправить: ${result.fix}`);
  }
  const failed = results.filter((result) => result.level === "fail").length;
  const warned = results.filter((result) => result.level === "warn").length;
  lines.push("");
  lines.push(failed > 0 ? `Ошибок: ${failed}, предупреждений: ${warned}.` : `Ошибок нет, предупреждений: ${warned}.`);
  return lines;
}

/** The optional steps that are still open, as lines for the end of update.ps1; empty when none is. */
export function formatOpenSteps(results) {
  const open = results.filter((result) => result.step && result.level !== "ok");
  if (open.length === 0) return ["Необязательные шаги защиты выполнены все."];
  const lines = ["Что ещё можно сделать (необязательно, приложение работает и без этого):"];
  open.forEach((result, index) => {
    lines.push(`  ${index + 1}. ${result.text}`);
    if (result.fix) lines.push(`     ${result.fix}`);
  });
  return lines;
}
