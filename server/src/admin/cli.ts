import pg from "pg";
import { loadLocalEnvFile } from "../config.js";
import { DatabaseSetupError, MigrationFailedError } from "../migrate.js";
import { AdminError, USAGE, runAdminCommand } from "./commands.js";

async function main(): Promise<void> {
  loadLocalEnvFile();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new AdminError("DATABASE_URL is required (see .env.example)");

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    await runAdminCommand(pool, process.argv.slice(2), (line) => console.log(line));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const code = (error as { code?: string }).code;
  if (error instanceof AdminError || error instanceof DatabaseSetupError || error instanceof MigrationFailedError) {
    console.error(`Error: ${error.message}`);
  } else if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) {
    // Bad command-line options: show the message, not a stack trace.
    console.error(`Error: ${(error as Error).message}\n\n${USAGE}`);
  } else {
    console.error(error);
  }
  process.exit(1);
});
