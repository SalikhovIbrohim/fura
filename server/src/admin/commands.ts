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
} from "../accounts.js";
import { withTransaction } from "../db.js";
import { migrate } from "../migrate.js";
import { parseTelegramId } from "../telegram-auth.js";

/** A mistake of the person at the command line: shown as one line, without a stack trace. */
export class AdminError extends Error {}

export const USAGE = `Usage: npm run admin -w server -- <command> [options]

Commands:
  migrate                             apply the database migrations that have not run yet
                                      (the server does this at start too)
  create-company --name <name> [--app-name <name>]
                                      a company with its settings and currencies; prints its id.
                                      One installation normally has one company
  add-member     --company <id> --telegram-id <id> --name <name> --role <${ROLES.join("|")}>
                                      let a Telegram account into the company. The first admin is added
                                      this way; after that the admin adds people in the app
  list-members   --company <id>

The database is DATABASE_URL (see .env.example).`;

function required(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim() === "") throw new AdminError(`${flag} is required`);
  return value.trim();
}

function nameOption(value: string | undefined, flag: string): string {
  const name = required(value, flag);
  if (name.length > NAME_MAX_LENGTH) throw new AdminError(`${flag} must be at most ${NAME_MAX_LENGTH} characters`);
  return name;
}

function companyOption(value: string | undefined): string {
  const id = required(value, "--company");
  if (!/^[1-9][0-9]{0,15}$/.test(id)) throw new AdminError(`--company must be the id of a company, got "${value}"`);
  return id;
}

/** Runs one admin command against the database of `pool`. `print` gets the lines a person reads. */
export async function runAdminCommand(pool: pg.Pool, argv: string[], print: (line: string) => void): Promise<void> {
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
      const role = required(values.role, "--role");
      if (!isRole(role)) throw new AdminError(`--role must be one of ${ROLES.join(", ")}, got "${role}"`);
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
    default:
      throw new AdminError(command === undefined ? USAGE : `Unknown command "${command}"\n\n${USAGE}`);
  }
}
