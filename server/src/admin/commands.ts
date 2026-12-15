import { parseArgs } from "node:util";
import type pg from "pg";
import {
  AccountError,
  NAME_MAX_LENGTH,
  ROLES,
  addMember,
  createCompany,
  isRole,
  listMembers,
  lockCompanyMembers,
  type Role,
} from "../accounts.js";
import { botUsernameOf, googleAddressOf, publicOriginOf, telegramApiBaseOf, webhookSecretSettingOf } from "../config.js";
import { withTransaction } from "../db.js";
import { syncAppRole } from "./app-role.js";
import { createInvite, inviteLinks } from "../invites.js";
import { migrate, migrationState } from "../migrate.js";
import { setSheet, sheetIdOf } from "../mirrors.js";
import { sheetHeader } from "../mirror-texts.js";
import { cleanName } from "../names.js";
import { queueStatus } from "../outbox.js";
import { SHEET_TAB } from "../sheet-mirror.js";
import { SheetsError, readServiceAccountFile, sheetsClient } from "../sheets-api.js";
import { parseTelegramId } from "../telegram-auth.js";
import { TelegramError, botClient, webhookSecretOf, webhookUrlOf } from "../telegram-bot.js";
import { bindGroup, inspectGroup, unbindGroup, type GroupRefusal } from "../telegram-group.js";

/** A mistake of the person at the command line: shown as one line, without a stack trace. */
export class AdminError extends Error {}

export const USAGE = `Usage: npm run admin -w server -- <command> [options]

Commands:
  migrate                             apply the database migrations that have not run yet, as the owner of the
                                      tables (MIGRATION_DATABASE_URL when it is set, else DATABASE_URL), and give
                                      the application role its rights when DATABASE_URL names another role.
                                      A server whose role owns the tables does this at start too
  grant-app-role                      only the second half of migrate: give the role of DATABASE_URL the rights
                                      the application needs, connected as the owner (MIGRATION_DATABASE_URL).
                                      Applies no migration. Safe to run again
  migration-status                    which migrations wait, and whether the role of DATABASE_URL could apply
                                      them. Changes nothing
  create-company --name <name> [--app-name <name>]
                                      a company with its settings, currencies and the starting expense
                                      categories and income types; prints its id.
                                      One installation normally has one company
  add-member     --company <id> --telegram-id <id> --name <name> --role <${ROLES.join("|")}>
                                      let a Telegram account into the company by its numeric id.
                                      The app and create-invite do the same without an id
  create-invite  --company <id> --name <name> --role <${ROLES.join("|")}>
                                      a personal one-time link that lets a person into the company without
                                      anybody typing a Telegram id (the first admin too). Prints the link
                                      for Telegram (needs TELEGRAM_BOT_USERNAME) and the one for a browser
                                      (needs PUBLIC_ORIGIN); the link is good for 7 days
  list-members   --company <id>
  set-webhook    [--force]            tell Telegram to deliver what people send to the bot to this server
                                      (<PUBLIC_ORIGIN>/api/telegram/webhook, with the secret). The server never
                                      does this by itself: a program that reads the same bot by polling
                                      (getUpdates) stops receiving updates once a webhook is set. Prints what
                                      Telegram has now, and refuses to replace a webhook that points at another
                                      address unless --force is given. Needs TELEGRAM_BOT_TOKEN and PUBLIC_ORIGIN
  webhook-info                        what Telegram says of the bot: where it delivers and whether that is this
                                      server, how many updates wait, the last error of a delivery. Changes
                                      nothing. Needs TELEGRAM_BOT_TOKEN
  set-group      --company <id> --chat-id <id>
                                      make a Telegram group the mirror of the company: every money event is
                                      then sent there by the bot. The same as the command /bind an admin sends
                                      in the group itself; the id of a supergroup looks like -1001234567890.
                                      Asks Telegram about the group first (a supergroup; with topics, the bot
                                      must be an admin who may manage them). Needs TELEGRAM_BOT_TOKEN
  unset-group    --company <id>       the company has no mirror group any more
  set-sheet      --company <id> --sheet-id <id or address>
                                      name the Google spreadsheet the money events of the company are copied
                                      to. The spreadsheet must be shared, as an editor, with the service account
                                      whose key file GOOGLE_SERVICE_ACCOUNT_FILE names
  unset-sheet    --company <id>       the company has no Google sheet any more
  check-mirrors  --company <id>       whether the two mirrors of the company work now: asks Telegram about the
                                      group and Google about the sheet, and prints how many events wait, failed
                                      or were skipped. Changes nothing but the header of an empty sheet

The database is DATABASE_URL (see .env.example).`;

/** The commands the command line runs as the owner of the tables: MIGRATION_DATABASE_URL when it is set. */
export const OWNER_COMMANDS: ReadonlySet<string> = new Set(["migrate", "grant-app-role"]);

function required(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim() === "") throw new AdminError(`${flag} is required`);
  return value.trim();
}

function nameOption(value: string | undefined, flag: string): string {
  // The rule of the app for a name a person types: not blank to the eye, and without the NUL character.
  const typed = required(value, flag);
  // PostgreSQL keeps the NUL character in no text; say so before the general rule about readable names.
  if (typed.includes("\u0000")) throw new AdminError(`${flag} must not have the NUL character in it`);
  const name = cleanName(typed);
  if (name === null) throw new AdminError(`${flag} must be a name a person can read`);
  if (name.length > NAME_MAX_LENGTH) throw new AdminError(`${flag} must be at most ${NAME_MAX_LENGTH} characters`);
  return name;
}

function companyOption(value: string | undefined): string {
  const id = required(value, "--company");
  if (!/^[1-9][0-9]{0,15}$/.test(id)) throw new AdminError(`--company must be the id of a company, got "${value}"`);
  return id;
}

function roleOption(value: string | undefined): Role {
  const role = required(value, "--role");
  if (!isRole(role)) throw new AdminError(`--role must be one of ${ROLES.join(", ")}, got "${role}"`);
  return role;
}

/** Said by `set-webhook` every time, before it changes anything. */
export const POLLING_WARNING =
  "Warning: a bot delivers its updates to one place only. If another program reads this bot by polling (getUpdates), it stops receiving updates as soon as the webhook is set. Use a separate bot for Trucknote in that case.";

/** The settings the invite links are made of, as the server reads them. */
export type AdminEnv = {
  DATABASE_URL?: string;
  MIGRATION_DATABASE_URL?: string;
  TELEGRAM_BOT_USERNAME?: string;
  PUBLIC_ORIGIN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_API_BASE?: string;
  GOOGLE_SERVICE_ACCOUNT_FILE?: string;
  GOOGLE_SHEETS_API_BASE?: string;
  GOOGLE_TOKEN_URL?: string;
};

/** Why a group cannot be the mirror, in words for the person at the command line. */
const GROUP_REFUSALS: Record<GroupRefusal, string> = {
  not_supergroup: "The chat is not a supergroup. Switch on Topics in the settings of the group (it becomes a supergroup), then try again",
  bot_not_admin: "The group has topics, and the bot is not an admin of it. Make the bot an admin with the right to manage topics, then try again",
  no_topic_rights: "The bot is an admin of the group but may not manage topics. Give it that right, then try again",
  cannot_send: "The bot cannot write to the group. Let it send messages, then try again",
  group_taken: "The group is the mirror of another company already",
};

/** The Sheets API as the service account of the installation; an `AdminError` when the settings name no key that can be read. */
function sheetsOf(env: AdminEnv, fetchImpl: typeof fetch) {
  const file = env.GOOGLE_SERVICE_ACCOUNT_FILE?.trim();
  if (!file) throw new AdminError("Set GOOGLE_SERVICE_ACCOUNT_FILE (see .env.example): the path of the key file of the Google service account");
  try {
    return sheetsClient({ account: readServiceAccountFile(file), fetch: fetchImpl, apiBase: googleAddressOf("GOOGLE_SHEETS_API_BASE", env.GOOGLE_SHEETS_API_BASE), tokenUrl: googleAddressOf("GOOGLE_TOKEN_URL", env.GOOGLE_TOKEN_URL) });
  } catch (error) {
    throw new AdminError((error as Error).message);
  }
}

/** What is wrong with a sheet, by the code of the failure, in words for the person at the command line. */
const sheetProblem = (code: string, email: string): string =>
  ({
    unauthorized: "Google does not take the key of the service account: it was revoked or the file is not its key. Make a new key and put its file where GOOGLE_SERVICE_ACCOUNT_FILE says",
    forbidden: `the spreadsheet is not shared with ${email} as an editor (or the Google Sheets API is not enabled for the project of the account)`,
    not_found: "there is no spreadsheet by this id",
    rate_limited: "Google asks to slow down; try again in a minute",
    unreachable: "Google cannot be reached from this server",
  })[code] ?? `Google refused the request (${code})`;

/** The bot of the installation as the commands about it need it; an `AdminError` when the settings do not name one. */
function botOf(env: AdminEnv, fetchImpl: typeof fetch) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new AdminError("Set TELEGRAM_BOT_TOKEN (see .env.example): the command talks to Telegram as the bot");
  try {
    return { token, bot: botClient({ token, apiBase: telegramApiBaseOf(env), fetch: fetchImpl }), secret: webhookSecretOf(token, webhookSecretSettingOf(env)) };
  } catch (error) {
    throw new AdminError((error as Error).message);
  }
}

/** Runs a command that asks Telegram; what Telegram refused is one line for the person, never with the token in it. */
async function askTelegram<Result>(work: () => Promise<Result>): Promise<Result> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof TelegramError) throw new AdminError(error.message);
    throw error;
  }
}

/**
 * Runs one admin command against the database of `pool`. `print` gets the lines a person reads; `env` is where the
 * settings come from (the same variables the server has).
 */
export async function runAdminCommand(
  pool: pg.Pool,
  argv: string[],
  print: (line: string) => void,
  env: AdminEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  // The id of a group is a number below zero, which the parser of the options would take for an option of its own:
  // "--chat-id -1001234567890" is read as "--chat-id=-1001234567890".
  const args = argv.flatMap((arg, index) => (arg === "--chat-id" && /^-[0-9]+$/.test(argv[index + 1] ?? "") ? [`--chat-id=${argv[index + 1]}`] : argv[index - 1] === "--chat-id" && /^-[0-9]+$/.test(arg) ? [] : [arg]));
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      "app-name": { type: "string" },
      company: { type: "string" },
      "telegram-id": { type: "string" },
      role: { type: "string" },
      force: { type: "boolean" },
      "chat-id": { type: "string" },
      "sheet-id": { type: "string" },
    },
  });
  const command = positionals[0];

  /** The company a command is about, which must be there. */
  const existingCompany = async (): Promise<string> => {
    const companyId = companyOption(values.company);
    const company = await pool.query("SELECT 1 FROM companies WHERE id = $1", [companyId]);
    if (company.rowCount !== 1) throw new AdminError(`There is no company ${companyId}`);
    return companyId;
  };

  switch (command) {
    case "migrate": {
      const applied = await migrate(pool);
      print(applied.length > 0 ? `Applied migrations: ${applied.join(", ")}` : "The database is up to date");
      // An installation with two roles: `pool` is the owner here, and DATABASE_URL names the application.
      const granted = env.MIGRATION_DATABASE_URL?.trim() ? await syncAppRole(pool, env.DATABASE_URL) : null;
      if (granted) print(`The application role "${granted.appRole}" has its rights on ${granted.tables} tables (owner: "${granted.owner}")`);
      break;
    }
    case "grant-app-role": {
      if (!env.MIGRATION_DATABASE_URL?.trim()) throw new AdminError("Set MIGRATION_DATABASE_URL to the connection of the owner of the tables: DATABASE_URL then names the application role that gets the rights");
      const granted = await syncAppRole(pool, env.DATABASE_URL);
      if (!granted) throw new AdminError("DATABASE_URL and MIGRATION_DATABASE_URL name the same role: there is no separate application role to give rights to");
      print(`The application role "${granted.appRole}" has its rights on ${granted.tables} tables (owner: "${granted.owner}"); it may delete from: ${granted.deleteTables.join(", ") || "nothing"}`);
      break;
    }
    case "migration-status": {
      const state = await migrationState(pool);
      print(state.pending.length === 0 ? "The database is up to date" : `Waiting: ${state.pending.join(", ")}`);
      print(`The role "${state.role}" ${state.canApply ? "may apply migrations (it owns the tables)" : "may not apply migrations (the application role)"}`);
      break;
    }
    case "create-company": {
      const name = nameOption(values.name, "--name");
      const appName = values["app-name"] === undefined ? undefined : nameOption(values["app-name"], "--app-name");
      const company = await createCompany(pool, { name, appName });
      print(`Company ${company.id} created: ${company.name} (the app is called "${company.appName}")`);
      break;
    }
    case "add-member": {
      const companyId = companyOption(values.company);
      const telegramId = parseTelegramId(required(values["telegram-id"], "--telegram-id"));
      if (telegramId === null) throw new AdminError(`--telegram-id must be the number of a Telegram account, got "${values["telegram-id"]}"`);
      const name = nameOption(values.name, "--name");
      const role = roleOption(values.role);
      try {
        // No signed-in user at the command line: the history shows the system.
        const member = await withTransaction(pool, null, async (client) => {
          if (!(await lockCompanyMembers(client, companyId))) throw new AccountError("company_not_found");
          return addMember(client, { companyId, telegramId, name, role, createdBy: null });
        });
        print(`Member added: user ${member.userId}, Telegram ${member.telegramId}, ${member.name}, ${member.role}`);
      } catch (error) {
        if (error instanceof AccountError && error.code === "company_not_found") throw new AdminError(`There is no company ${companyId}`);
        if (error instanceof AccountError && error.code === "already_member") {
          throw new AdminError(`Telegram account ${telegramId} is already a member of company ${companyId}`);
        }
        throw error;
      }
      break;
    }
    case "create-invite": {
      const companyId = companyOption(values.company);
      const name = nameOption(values.name, "--name");
      const role = roleOption(values.role);
      let settings: { botUsername: string | undefined; origin: string | undefined };
      try {
        settings = { botUsername: botUsernameOf(env), origin: publicOriginOf(env) };
      } catch (error) {
        throw new AdminError((error as Error).message);
      }
      // The link is all there is to an invite: without either address there would be nothing to hand over.
      if (!settings.botUsername && !settings.origin) {
        throw new AdminError("Set TELEGRAM_BOT_USERNAME or PUBLIC_ORIGIN (see .env.example): an invite link is made of them");
      }
      const company = await pool.query("SELECT 1 FROM companies WHERE id = $1", [companyId]);
      if (company.rowCount !== 1) throw new AdminError(`There is no company ${companyId}`);
      // No signed-in user at the command line: the history shows the system.
      const invite = await withTransaction(pool, null, (client) => createInvite(client, { companyId, name, role, createdBy: null, at: new Date() }));
      const links = inviteLinks(invite.code, settings);
      print(`Invite ${invite.id} created: ${invite.name}, ${invite.role}, good until ${invite.expires_at.toISOString().slice(0, 10)}, for one person`);
      print(`Telegram: ${links.telegramLink ?? "(TELEGRAM_BOT_USERNAME is not set)"}`);
      print(`Browser:  ${links.webLink ?? "(PUBLIC_ORIGIN is not set)"}`);
      break;
    }
    case "list-members": {
      const companyId = companyOption(values.company);
      const company = await pool.query("SELECT 1 FROM companies WHERE id = $1", [companyId]);
      if (company.rowCount !== 1) throw new AdminError(`There is no company ${companyId}`);
      const members = await listMembers(pool, companyId);
      if (members.length === 0) print("No members yet");
      for (const member of members) {
        print([member.userId, member.telegramId, member.role, member.isActive ? "active" : "inactive", member.name].join("\t"));
      }
      break;
    }
    case "set-webhook": {
      const { bot, secret, token } = botOf(env, fetchImpl);
      let origin: string | undefined;
      try {
        origin = publicOriginOf(env);
      } catch (error) {
        throw new AdminError((error as Error).message);
      }
      if (!origin) throw new AdminError("Set PUBLIC_ORIGIN (see .env.example): it is the address Telegram delivers the updates to");
      if (!origin.startsWith("https://")) throw new AdminError(`Telegram delivers only to an https address, and PUBLIC_ORIGIN is ${origin}`);
      const url = webhookUrlOf(origin);
      // What Telegram has now, before anything is changed: the bot may serve another program.
      const [me, current] = await askTelegram(async () => [await bot.getMe(), await bot.getWebhookInfo()] as const);
      print(`Bot: @${me.username}`);
      // Some programs put the token of the bot into the address of their webhook: it is never printed.
      const shown = current.url.replaceAll(token, "<token>");
      print(`Current webhook: ${current.url === "" ? "(not set)" : shown}`);
      print(POLLING_WARNING);
      if (current.url !== "" && current.url !== url && !values.force) {
        throw new AdminError(
          `The bot already delivers to another address (${shown}): another program uses this bot, and it would stop receiving updates. ` +
            "Nothing was changed. Create a separate bot for Trucknote in @BotFather, or run set-webhook --force to take this bot over",
        );
      }
      await askTelegram(() => bot.setWebhook(url, secret, ["message"]));
      print(`Telegram now delivers the updates of @${me.username} to ${url}`);
      break;
    }
    case "webhook-info": {
      const { bot, token } = botOf(env, fetchImpl);
      const [me, info] = await askTelegram(async () => [await bot.getMe(), await bot.getWebhookInfo()] as const);
      print(`Bot: @${me.username}`);
      print(`Webhook: ${info.url === "" ? "(not set: Telegram delivers nothing)" : info.url.replaceAll(token, "<token>")}`);
      // Whether that is this server: the same comparison the server makes for the banner of the admin.
      let own: string | undefined;
      try {
        own = publicOriginOf(env);
      } catch {
        own = undefined;
      }
      if (own) print(info.url === webhookUrlOf(own) ? "This server: yes, the bot delivers here" : `This server: NO, its address is ${webhookUrlOf(own)} (run set-webhook to take the bot's updates)`);
      else print("This server: unknown, PUBLIC_ORIGIN is not set");
      print(`Updates waiting: ${info.pendingUpdateCount}`);
      print(`Last error: ${info.lastErrorMessage === null ? "none" : `${info.lastErrorMessage}${info.lastErrorAt ? ` (${info.lastErrorAt.toISOString()})` : ""}`}`);
      if (info.allowedUpdates) print(`Updates asked for: ${info.allowedUpdates.join(", ")}`);
      break;
    }
    case "set-group": {
      const companyId = await existingCompany();
      const chatId = required(values["chat-id"], "--chat-id");
      if (!/^-[1-9][0-9]{0,18}$/.test(chatId)) throw new AdminError(`--chat-id must be the id of a group, a number below zero like -1001234567890, got "${values["chat-id"]}"`);
      const { bot } = botOf(env, fetchImpl);
      const inspection = await askTelegram(() => inspectGroup(bot, chatId));
      if (!inspection.ok) throw new AdminError(`${GROUP_REFUSALS[inspection.reason]}. Nothing was changed`);
      const bound = await bindGroup(pool, { companyId, chatId, isForum: inspection.isForum, actor: null });
      if (!bound.bound) throw new AdminError(`${bound.reason === "group_taken" ? GROUP_REFUSALS.group_taken : `There is no company ${companyId}`}. Nothing was changed`);
      print(`Company ${companyId} is mirrored to the group ${chatId}${inspection.title ? ` (${inspection.title})` : ""}`);
      print(inspection.isForum ? "Topics: yes, each truck gets a topic of its own" : "Topics: no, everything goes to the main chat (switch on Topics and run set-group again to get a topic per truck)");
      if (bound.skipped > 0) print(`Events from before were not sent to the group: ${bound.skipped}. The admin sends them from the app (Settings, Mirrors) when they are wanted`);
      break;
    }
    case "unset-group": {
      const companyId = await existingCompany();
      print((await unbindGroup(pool, companyId, null)) ? `Company ${companyId} has no mirror group any more` : `Company ${companyId} had no mirror group`);
      break;
    }
    case "set-sheet": {
      const companyId = await existingCompany();
      const sheetId = sheetIdOf(required(values["sheet-id"], "--sheet-id"));
      if (sheetId === null) throw new AdminError(`--sheet-id must be the id of a Google spreadsheet (the long part of its address between /d/ and /edit) or the address itself, got "${values["sheet-id"]}"`);
      const set = await setSheet(pool, companyId, sheetId, null);
      print(`Company ${companyId} is mirrored to the Google spreadsheet ${sheetId}`);
      if (set && set.skipped > 0) print(`Events from before were not sent to the sheet: ${set.skipped}. The admin sends them from the app (Settings, Mirrors) when they are wanted`);
      if (!env.GOOGLE_SERVICE_ACCOUNT_FILE?.trim()) print("GOOGLE_SERVICE_ACCOUNT_FILE is not set: nothing is written to the sheet until the server has the key of a service account");
      else print("Check it with: check-mirrors --company " + companyId);
      break;
    }
    case "unset-sheet": {
      const companyId = await existingCompany();
      await setSheet(pool, companyId, null, null);
      print(`Company ${companyId} has no Google sheet any more`);
      break;
    }
    case "check-mirrors": {
      const companyId = await existingCompany();
      const settings = (await pool.query<{ group_id: string | null; is_forum: boolean; google_sheet_id: string | null; lang: "ru" | "uz" }>("SELECT telegram_group_id::text AS group_id, telegram_group_is_forum AS is_forum, google_sheet_id, lang FROM company_settings WHERE company_id = $1", [companyId])).rows[0]!;
      const queue = async (channel: "telegram" | "sheets") => {
        const status = await queueStatus(pool, companyId, channel);
        return `waiting ${status.pending}, failed ${status.failed}, skipped ${status.skipped}; last sent ${status.lastSuccessAt ?? "never"}${status.problem ? `; held up by: ${status.problem}` : ""}`;
      };
      // The group: what the settings say, and what Telegram says of it now.
      if (settings.group_id === null) print("Telegram group: not bound (an admin sends /bind in the group, or run set-group)");
      else if (!env.TELEGRAM_BOT_TOKEN?.trim()) print(`Telegram group: ${settings.group_id}, but TELEGRAM_BOT_TOKEN is not set: nothing is sent`);
      else {
        const { bot } = botOf(env, fetchImpl);
        try {
          const inspection = await inspectGroup(bot, settings.group_id);
          if (!inspection.ok) print(`Telegram group: ${settings.group_id}: NOT WORKING. ${GROUP_REFUSALS[inspection.reason]}`);
          else if (inspection.isForum !== settings.is_forum) print(`Telegram group: ${settings.group_id}: works, but its topics were switched ${inspection.isForum ? "on" : "off"} since it was bound: send /bind in the group again`);
          else print(`Telegram group: ${settings.group_id}${inspection.title ? ` (${inspection.title})` : ""}: OK, ${inspection.isForum ? "with topics" : "without topics"}`);
        } catch (error) {
          if (!(error instanceof TelegramError)) throw error;
          print(`Telegram group: ${settings.group_id}: NOT WORKING. ${error.code === "forbidden" ? "The bot is not in the group, or the group is gone" : error.message}`);
        }
      }
      print(`Telegram queue: ${await queue("telegram")}`);
      // The sheet: the key, the id, and whether Google lets the account read the tab.
      if (settings.google_sheet_id === null) print("Google sheet: not named (run set-sheet, or the admin names it in the app)");
      else if (!env.GOOGLE_SERVICE_ACCOUNT_FILE?.trim()) print(`Google sheet: ${settings.google_sheet_id}, but GOOGLE_SERVICE_ACCOUNT_FILE is not set: nothing is written`);
      else {
        const sheets = sheetsOf(env, fetchImpl);
        try {
          const tabs = await sheets.tabs(settings.google_sheet_id);
          // Reading says the sheet is shared; only writing says it is shared as an editor.
          if (!tabs.includes(SHEET_TAB)) await sheets.addTab(settings.google_sheet_id, SHEET_TAB);
          const [first] = await sheets.read(settings.google_sheet_id, SHEET_TAB, "A1:N1");
          // An empty tab gets its header, as the first event would give it; a first row that is there is written back as it is.
          await sheets.write(settings.google_sheet_id, SHEET_TAB, "A1:N1", [first === undefined || first.every((cell) => String(cell ?? "") === "") ? sheetHeader(settings.lang) : first]);
          print(`Google sheet: ${settings.google_sheet_id}: OK, the service account ${sheets.clientEmail} can write to the tab "${SHEET_TAB}"`);
        } catch (error) {
          if (!(error instanceof SheetsError)) throw error;
          print(`Google sheet: ${settings.google_sheet_id}: NOT WORKING, ${sheetProblem(error.code, sheets.clientEmail)}`);
        }
      }
      print(`Sheet queue: ${await queue("sheets")}`);
      break;
    }
    default:
      throw new AdminError(command === undefined ? USAGE : `Unknown command "${command}"\n\n${USAGE}`);
  }
}
