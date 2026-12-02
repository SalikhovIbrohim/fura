import pg from "pg";

/**
 * Runs once before a restricted run of the tests (vitest.restricted.config.ts): makes the application role every
 * throwaway database of the run gives rights to (test/helpers/test-app.ts). An ordinary role that may log in and
 * nothing else, as deploy/database-roles.mjs makes it on a server. The role stays after the run: it holds nothing.
 */
export default async function setup(): Promise<void> {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL ?? "postgres://safar_test:safar_test@localhost:5432/postgres" });
  await admin.connect();
  try {
    const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'safar_test_app'")).rowCount === 1;
    await admin.query(`${exists ? "ALTER" : "CREATE"} ROLE safar_test_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'safar_test_app'`);
  } finally {
    await admin.end();
  }
}
