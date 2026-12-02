import pg from "pg";
import { loadLocalEnvFile } from "../config.js";
import { DatabaseSetupError, MigrationFailedError } from "../migrate.js";
import { AppRoleError } from "./app-role.js";
import { AdminError, OWNER_COMMANDS, USAGE, runAdminCommand } from "./commands.js";

async function main(): Promise<void> {
  loadLocalEnvFile();
  const appUrl = process.env.DATABASE_URL;
  if (!appUrl) throw new AdminError("DATABASE_URL is required (see .env.example)");
  // The commands that change the schema or the rights of the application role connect as the owner of the tables,
  // when the installation keeps the two apart (MIGRATION_DATABASE_URL); every other command is the application.
  const databaseUrl = OWNER_COMMANDS.has(process.argv[2] ?? "") ? process.env.MIGRATION_DATABASE_URL?.trim() || appUrl : appUrl;

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    await runAdminCommand(pool, process.argv.slice(2), (line) => console.log(line));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const code = (error as { code?: string }).code;
  if (error instanceof AdminError || error instanceof AppRoleError || error instanceof DatabaseSetupError || error instanceof MigrationFailedError) {
    console.error(`Error: ${error.message}`);
  } else if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) {
    // Bad command-line options: show the message, not a stack trace.
    console.error(`Error: ${(error as Error).message}\n\n${USAGE}`);
  } else {
    console.error(error);
  }
  process.exit(1);
});
