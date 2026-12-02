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
import { botUsernameOf, publicOriginOf, telegramApiBaseOf, webhookSecretSettingOf } from "../config.js";
import { withTransaction } from "../db.js";
import { createInvite, inviteLinks } from "../invites.js";
import { migrate } from "../migrate.js";
import { cleanName } from "../names.js";
import { parseTelegramId } from "../telegram-auth.js";
import { TelegramError, botClient, webhookSecretOf, webhookUrlOf } from "../telegram-bot.js";

/** A mistake of the person at the command line: shown as one line, without a stack trace. */
export class AdminError extends Error {}

export const USAGE = `Usage: npm run admin -w server -- <command> [options]

Commands:
  migrate                             apply the database migrations that have not run yet
                                      (the server does this at start too)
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
  set-webhook                         tell Telegram to deliver what people send to the bot to this server
                                      (<PUBLIC_ORIGIN>/api/telegram/webhook, with the secret). The server does
                                      this itself at every start; this is the same by hand. Needs
                                      TELEGRAM_BOT_TOKEN and PUBLIC_ORIGIN
  webhook-info                        what Telegram says of the bot: where it delivers, how many updates wait,
                                      the last error of a delivery. Needs TELEGRAM_BOT_TOKEN

The database is DATABASE_URL (see .env.example).`;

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

/** The settings the invite links are made of, as the server reads them. */
export type AdminEnv = { TELEGRAM_BOT_USERNAME?: string; PUBLIC_ORIGIN?: string; TELEGRAM_BOT_TOKEN?: string; TELEGRAM_WEBHOOK_SECRET?: string; TELEGRAM_API_BASE?: string };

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
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      "app-name": { type: "string" },
      company: { type: "string" },
      "telegram-id": { type: "string" },
      role: { type: "string" },
    },
  });
  const command = positionals[0];

  switch (command) {
    case "migrate": {
      const applied = await migrate(pool);
      print(applied.length > 0 ? `Applied migrations: ${applied.join(", ")}` : "The database is up to date");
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
      const { bot, secret } = botOf(env, fetchImpl);
      let origin: string | undefined;
      try {
        origin = publicOriginOf(env);
      } catch (error) {
        throw new AdminError((error as Error).message);
      }
      if (!origin) throw new AdminError("Set PUBLIC_ORIGIN (see .env.example): it is the address Telegram delivers the updates to");
      if (!origin.startsWith("https://")) throw new AdminError(`Telegram delivers only to an https address, and PUBLIC_ORIGIN is ${origin}`);
      const url = webhookUrlOf(origin);
      const me = await askTelegram(async () => {
        await bot.setWebhook(url, secret, ["message"]);
        return bot.getMe();
      });
      print(`Telegram now delivers the updates of @${me.username} to ${url}`);
      break;
    }
    case "webhook-info": {
      const { bot } = botOf(env, fetchImpl);
      const [me, info] = await askTelegram(async () => [await bot.getMe(), await bot.getWebhookInfo()] as const);
      print(`Bot: @${me.username}`);
      print(`Webhook: ${info.url === "" ? "(not set: Telegram delivers nothing)" : info.url}`);
      print(`Updates waiting: ${info.pendingUpdateCount}`);
      print(`Last error: ${info.lastErrorMessage === null ? "none" : `${info.lastErrorMessage}${info.lastErrorAt ? ` (${info.lastErrorAt.toISOString()})` : ""}`}`);
      if (info.allowedUpdates) print(`Updates asked for: ${info.allowedUpdates.join(", ")}`);
      break;
    }
    default:
      throw new AdminError(command === undefined ? USAGE : `Unknown command "${command}"\n\n${USAGE}`);
  }
}
