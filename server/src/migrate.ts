import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

// server/src/migrate.ts and server/dist/migrate.js both sit one level below server/.
const migrationsDir = new URL("../migrations/", import.meta.url);

// Arbitrary constant: makes two instances starting at once apply migrations one at a time.
const LOCK_ID = 7_302_001;

/** The database is not set up the way Trucknote needs: the message is for the person who runs the server. */
export class DatabaseSetupError extends Error {}

/**
 * A migration failed. Each one runs in one transaction, so the one that failed left nothing behind;
 * `applied` are the ones that ran before it in this run.
 */
export class MigrationFailedError extends Error {
  constructor(
    message: string,
    readonly applied: string[],
  ) {
    super(message);
  }
}

/**
 * Names and everything else people type are Russian and Uzbek. A database that stores text in a Windows code page
 * (PostgreSQL on Windows may be set up that way, by the locale of the machine) cannot keep most of it. Better to
 * refuse at the start.
 */
async function assertUtf8(client: pg.ClientBase): Promise<void> {
  const result = await client.query<{ encoding: string; database: string }>(
    "SELECT pg_encoding_to_char(encoding) AS encoding, datname AS database FROM pg_database WHERE datname = current_database()",
  );
  const row = result.rows[0];
  if (row && row.encoding !== "UTF8") {
    throw new DatabaseSetupError(
      `The database "${row.database}" stores text as ${row.encoding}, and Trucknote needs UTF8: ` +
        "names in Russian and Uzbek would fail to save. Create the database with ENCODING 'UTF8' TEMPLATE template0.",
    );
  }
}

const newerVersionMessage = (names: string[]) =>
  `The database was changed by a newer version of Trucknote (${names.join(", ")}) than this one. ` +
  "Restore the copy of the database made before the update, or install the newer version again.";

/**
 * Applies every `migrations/*.sql` file that has not run yet, in name order.
 * Forward-only: each file runs in one transaction and is recorded when done.
 * Returns the names of the files it applied.
 *
 * Refuses a database that a newer version has changed (it has migrations this version has no file for):
 * older code on such a database looks like it works while its numbers can be wrong.
 */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await assertUtf8(client);
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const done = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const applied = new Set(done.rows.map((row) => row.name));
    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();

    const fromNewerVersion = [...applied].filter((name) => !files.includes(name)).sort();
    if (fromNewerVersion.length > 0) {
      throw new DatabaseSetupError(newerVersionMessage(fromNewerVersion));
    }

    const ran: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(new URL(file, migrationsDir), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new MigrationFailedError(`Migration ${file} failed: ${(error as Error).message}`, [...ran]);
      }
      ran.push(file);
    }
    return ran;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    client.release();
  }
}

/** What `migrationState` says of a database and of the role of the connection. */
export type MigrationState = {
  /** The migration files of this version that the database has not got yet, in the order they apply. */
  pending: string[];
  /** Whether the role of the connection could apply them: it may create in the schema and owns the record of the migrations. */
  canApply: boolean;
  /** The role of the connection. */
  role: string;
};

/**
 * Looks, and changes nothing: which migrations wait, and whether the role of this connection could apply them. The
 * application role of an installation with two roles (admin/app-role.ts) cannot; it must not even try, and `migrate`
 * would, with its CREATE TABLE IF NOT EXISTS. Refuses a database a newer version has changed, the way `migrate` does.
 */
export async function migrationState(pool: pg.Pool): Promise<MigrationState> {
  const client = await pool.connect();
  try {
    await assertUtf8(client);
    const found = (
      await client.query<{ role: string; has_table: boolean; can_create: boolean; owns_table: boolean | null }>(
        `SELECT current_user AS role,
                to_regclass('public.schema_migrations') IS NOT NULL AS has_table,
                has_schema_privilege(current_user, 'public', 'CREATE') AS can_create,
                (SELECT pg_has_role(current_user, c.relowner, 'USAGE') FROM pg_class c WHERE c.oid = to_regclass('public.schema_migrations')) AS owns_table`,
      )
    ).rows[0]!;
    const applied = new Set(found.has_table ? (await client.query<{ name: string }>("SELECT name FROM public.schema_migrations")).rows.map((row) => row.name) : []);
    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
    const fromNewerVersion = [...applied].filter((name) => !files.includes(name)).sort();
    if (fromNewerVersion.length > 0) throw new DatabaseSetupError(newerVersionMessage(fromNewerVersion));
    return {
      pending: files.filter((file) => !applied.has(file)),
      canApply: found.can_create && (!found.has_table || found.owns_table === true),
      role: found.role,
    };
  } finally {
    client.release();
  }
}

/** Convenience for the server start-up: connect, migrate, disconnect. */
export async function migrateDatabase(connectionString: string): Promise<string[]> {
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    return await migrate(pool);
  } finally {
    await pool.end();
  }
}
