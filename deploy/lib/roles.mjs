// The PostgreSQL roles of an installation, as the scripts that set them up need them: making a role that may log in
// and nothing else, and saying what the role of a connection is able to do. What the application role is GRANTED
// lives with the application: server/src/admin/app-role.ts (the admin commands `migrate` and `grant-app-role`).
//
// `db` is anything with the `query` of the pg module; `escapeIdentifier` and `escapeLiteral` are the pg module's own.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { Problem } from "./common.mjs";

/** Lower-case letters, digits and underscores: what goes into a connection address without escaping. */
export const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** A password that needs no escaping in a connection address: 32 characters of A-Z, a-z, 0-9, - and _. */
export const newPassword = () => randomBytes(24).toString("base64url");

/** A connection of the pg module from the parts of an address (lib/common.mjs), to `database` when another one is meant. */
export function clientFor(connection, database) {
  return new pg.Client({ host: connection.host, port: Number(connection.port), user: connection.user, password: connection.password, database: database ?? connection.database, connectionTimeoutMillis: 15_000 });
}

/**
 * The statements that carry a password must not reach PostgreSQL's own log, which would get the whole statement if
 * one failed, or every one with log_statement set to ddl or all, or with log_min_duration_statement set to 0.
 */
export async function keepStatementsOutOfTheLog(admin) {
  for (const statement of ["SET log_min_error_statement = 'panic'", "SET log_statement = 'none'", "SET log_min_duration_statement = -1"]) {
    await admin.query(statement).catch(() => {});
  }
}

/**
 * Makes sure there is a role `name` that may log in with `password` and may do nothing else by itself: no superuser,
 * no creating of databases or roles. A role that is there is brought to the same state and given the password.
 * `admin` is a connection that may create roles (the PostgreSQL administrator). Returns "created" or "updated".
 */
export async function ensureLoginRole(admin, name, password) {
  if (!ROLE_NAME.test(name)) throw new Problem(`The name of a role must be lower-case letters, digits and underscores, got "${name}"`);
  await keepStatementsOutOfTheLog(admin);
  const found = await admin.query("SELECT rolsuper FROM pg_roles WHERE rolname = $1", [name]);
  if (found.rowCount === 1 && found.rows[0].rolsuper) throw new Problem(`The role "${name}" is a superuser: Trucknote does not use such a role, and this script does not change one.`);
  const role = pg.escapeIdentifier(name);
  await admin.query(`${found.rowCount === 1 ? "ALTER" : "CREATE"} ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${pg.escapeLiteral(password)}`);
  return found.rowCount === 1 ? "updated" : "created";
}

/**
 * What the role of a connection may do in its database: the answer to "does the application run as the restricted
 * role?". `restricted` is true when the role owns no table, may not create in the schema or the database, may not
 * truncate or delete from the journal, and is no superuser.
 */
export async function roleReport(db) {
  const row = (
    await db.query(`
      SELECT current_user AS role,
             (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
             has_schema_privilege(current_user, 'public', 'CREATE') AS creates_in_schema,
             has_database_privilege(current_user, current_database(), 'CREATE') AS creates_in_database,
             (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')) AS tables,
             (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND pg_has_role(current_user, c.relowner, 'USAGE')) AS owned_tables,
             (SELECT COALESCE(array_agg(c.relname::text ORDER BY c.relname), '{}') FROM pg_class c
               WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND has_table_privilege(current_user, c.oid, 'TRUNCATE')) AS truncates,
             (SELECT COALESCE(array_agg(c.relname::text ORDER BY c.relname), '{}') FROM pg_class c
               WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND has_table_privilege(current_user, c.oid, 'DELETE')) AS deletes`)
  ).rows[0];
  const restricted = !row.superuser && !row.creates_in_schema && !row.creates_in_database && row.owned_tables === 0 && row.truncates.length === 0;
  return { role: row.role, superuser: row.superuser, createsInSchema: row.creates_in_schema, createsInDatabase: row.creates_in_database, tables: row.tables, ownedTables: row.owned_tables, truncates: row.truncates, deletes: row.deletes, restricted };
}
