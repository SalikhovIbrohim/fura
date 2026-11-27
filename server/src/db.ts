import pg from "pg";

export type Database = {
  pool: pg.Pool;
  /** True when the database answers a trivial query, false otherwise. Never throws. */
  ping(): Promise<boolean>;
  close(): Promise<void>;
};

export function createDatabase(connectionString: string): Database {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: 2_000,
  });

  // An idle client dropping must not crash the process.
  pool.on("error", () => {});

  return {
    pool,
    async ping() {
      try {
        await pool.query("SELECT 1");
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * Runs `work` in one transaction and names who is acting in it.
 *
 * The audit trigger (`audit_row` in migrations/0001_foundation.sql) reads the acting user from the transaction-local
 * setting `safar.user_id`. `actorUserId` is the id of the signed-in user, or null for the system (the admin command
 * line, a background job): the history then shows no user. The setting ends with the transaction, so a pooled
 * connection never carries one request's user into the next. A change to the global `users` table is history only
 * when the transaction also names the company it was made from, in `safar.company_id` (PATCH /api/me does).
 */
export async function withTransaction<Result>(
  pool: pg.Pool,
  actorUserId: string | number | null,
  work: (client: pg.PoolClient) => Promise<Result>,
): Promise<Result> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('safar.user_id', $1, true)", [actorUserId === null ? "" : String(actorUserId)]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
