import pg from "pg";
import { DatabaseSetupError, migrate, migrationState } from "../migrate.js";

/**
 * The two roles of an installation (docs/data-model.md, 5.4, "Роль приложения в базе").
 *
 *   the owner         owns the tables and applies the migrations. `MIGRATION_DATABASE_URL` names it; only the admin
 *                     command `migrate` and the scripts of deploy/ connect as it.
 *   the application   what the server and every other admin command connect as (`DATABASE_URL`). It reads and writes
 *                     rows and nothing more: no DDL, no TRUNCATE, no trigger switched off, DELETE only where the
 *                     application really deletes (APP_DELETE_TABLES), and no UPDATE of what is only ever added to
 *                     (APP_APPEND_ONLY_TABLES).
 *
 * An installation with one role (DATABASE_URL names the owner, MIGRATION_DATABASE_URL is not set) works as before:
 * the server applies the migrations itself when it starts. Role names are a matter of each installation, so nothing
 * of this is a numbered migration: `grantAppRole` is run by `migrate` every time, and is safe to run again.
 */

/**
 * The tables the application deletes rows from. `sessions`: signing out, and sessions that ran out (auth.ts,
 * accounts.ts). `payment_allocations`: the functions allocate_payment and release_load_allocations of migration 0008
 * replace the allocations of a payment, and they run with the rights of the role that calls them.
 * server/test/app-role.test.ts reads the sources and the migrations and fails when this list and they disagree.
 */
export const APP_DELETE_TABLES: readonly string[] = ["payment_allocations", "sessions"];

/** What the application only reads: the record of the migrations is written by the owner alone. */
const APP_READ_ONLY_TABLES: readonly string[] = ["schema_migrations"];

/**
 * What the application only adds to. `audit_log`: its rows are written by the generic trigger (an INSERT with the
 * rights of the role whose statement fired it) and never changed by anything; no trigger guards them, so the right
 * to UPDATE is what would let the history of who changed what be rewritten. server/test/app-role.test.ts fails when
 * the sources or a migration start to update one of these.
 */
export const APP_APPEND_ONLY_TABLES: readonly string[] = ["audit_log"];

/** The application role cannot be given its rights: the message is for the person who runs the server. */
export class AppRoleError extends Error {}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The user a connection string names, or undefined when it names none (or is not an address at all). */
export function userOf(connectionString: string | undefined): string | undefined {
  if (!connectionString) return undefined;
  try {
    return decodeURIComponent(new URL(connectionString).username) || undefined;
  } catch {
    return undefined;
  }
}

export type AppRoleGrant = { owner: string; appRole: string; database: string; tables: number; deleteTables: string[] };

/**
 * Gives `appRole` exactly what the application needs in the database of `owner` (a connection of the owner of the
 * tables), and takes away everything else it may have had there. One transaction: the role never has less than it
 * needs, and a failure changes nothing. Safe to run again, and run after every migration: a table a migration made
 * gets its rights from the default privileges set here, the DELETE of APP_DELETE_TABLES only from this.
 */
export async function grantAppRole(owner: pg.Pool, appRole: string): Promise<AppRoleGrant> {
  const client = await owner.connect();
  try {
    const who = (await client.query<{ owner: string; database: string }>("SELECT current_user AS owner, current_database() AS database")).rows[0]!;
    const role = (
      await client.query<{ rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolreplication: boolean; rolbypassrls: boolean; member: boolean }>(
        `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, pg_has_role(rolname, current_user, 'MEMBER') AS member
           FROM pg_roles WHERE rolname = $1`,
        [appRole],
      )
    ).rows[0];
    if (!role) throw new AppRoleError(`There is no role "${appRole}" in PostgreSQL. Create it first (deploy/database-roles.mjs does)`);
    if (appRole === who.owner) throw new AppRoleError(`"${appRole}" is the role of this connection, the owner of the tables: the application role must be another one`);
    if (role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolreplication || role.rolbypassrls) {
      throw new AppRoleError(`The role "${appRole}" is a superuser or may create databases or roles: it cannot be the application role. Take those rights away first (ALTER ROLE ... NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS)`);
    }
    if (role.member) throw new AppRoleError(`The role "${appRole}" is a member of "${who.owner}", the owner of the tables, and so may do all the owner may. Take the membership away first (REVOKE ${quoted(who.owner)} FROM ${quoted(appRole)})`);

    const app = quoted(appRole);
    const database = quoted(who.database);
    const existing = async (names: readonly string[]) =>
      (await client.query<{ name: string }>("SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname = ANY($1) ORDER BY 1", [names])).rows.map((row) => row.name);

    await client.query("BEGIN");
    try {
      // Nobody but the owner and the application gets into this database, makes a table in it or keeps a temporary one.
      await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
      await client.query(`REVOKE ALL ON DATABASE ${database} FROM ${app}`);
      await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${app}`);
      await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
      await client.query(`REVOKE ALL ON SCHEMA public FROM ${app}`);
      await client.query(`GRANT USAGE ON SCHEMA public TO ${app}`);

      // Rows may be read, added and changed; what a row may become is the business of the triggers and constraints.
      await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${app}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO ${app}`);
      for (const table of await existing(APP_READ_ONLY_TABLES)) await client.query(`REVOKE INSERT, UPDATE ON ${quoted(table)} FROM ${app}`);
      for (const table of await existing(APP_APPEND_ONLY_TABLES)) await client.query(`REVOKE UPDATE ON ${quoted(table)} FROM ${app}`);
      const deleteTables = await existing(APP_DELETE_TABLES);
      for (const table of deleteTables) await client.query(`GRANT DELETE ON ${quoted(table)} TO ${app}`);
      await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${app}`);
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${app}`);

      // What the owner creates from now on (a later migration) is usable by the application without another step.
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${app}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO ${app}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${app}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${app}`);

      // What must be true now, whoever owns the schema and whatever was granted before this ran.
      const check = (
        await client.query<{ create_schema: boolean; create_database: boolean; temporary: boolean; foreign_tables: number; tables: number }>(
          `SELECT has_schema_privilege($1, 'public', 'CREATE') AS create_schema,
                  has_database_privilege($1, current_database(), 'CREATE') AS create_database,
                  has_database_privilege($1, current_database(), 'TEMPORARY') AS temporary,
                  (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT pg_has_role(current_user, c.relowner, 'USAGE')) AS foreign_tables,
                  (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')) AS tables`,
          [appRole],
        )
      ).rows[0]!;
      if (check.foreign_tables > 0) throw new AppRoleError(`${check.foreign_tables} table(s) of the database "${who.database}" are not owned by "${who.owner}": connect as the role that owns the tables (the one that applies the migrations)`);
      if (check.create_schema) throw new AppRoleError(`The role "${appRole}" may still create tables in the schema public of "${who.database}": the schema is not owned by "${who.owner}". As the PostgreSQL administrator, in that database: REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
      if (check.create_database || check.temporary) throw new AppRoleError(`The role "${appRole}" may still create schemas or temporary tables in "${who.database}": the database is not owned by "${who.owner}". As the PostgreSQL administrator: REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
      await client.query("COMMIT");
      return { owner: who.owner, appRole, database: who.database, tables: check.tables, deleteTables };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    client.release();
  }
}

/**
 * After the owner has migrated: when `appDatabaseUrl` (DATABASE_URL) names another role than the owner's connection,
 * that role is the application's and gets its rights. Returns what was granted, or null when the installation has one
 * role only.
 */
export async function syncAppRole(owner: pg.Pool, appDatabaseUrl: string | undefined): Promise<AppRoleGrant | null> {
  const appRole = userOf(appDatabaseUrl);
  if (!appRole) return null;
  const current = (await owner.query<{ role: string }>("SELECT current_user AS role")).rows[0]!.role;
  if (current === appRole) return null;
  return grantAppRole(owner, appRole);
}

/**
 * What the server does about the migrations when it starts. Returns the names of the ones it applied.
 *
 *   nothing waits                          nothing is done, whatever the role.
 *   MIGRATION_DATABASE_URL is set          the owner applies them, and the application role gets its rights.
 *   the role of DATABASE_URL owns the      it applies them itself: an installation with one role, a developer's
 *   tables and may create in the schema    machine.
 *   otherwise                              the server REFUSES TO START: it would run on a schema older than its code.
 */
export async function migrateAtStart(databaseUrl: string, migrationDatabaseUrl: string | undefined): Promise<string[]> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const state = await migrationState(pool);
    if (state.pending.length === 0) return [];
    if (migrationDatabaseUrl !== undefined && migrationDatabaseUrl !== databaseUrl) {
      const owner = new pg.Pool({ connectionString: migrationDatabaseUrl, max: 1 });
      try {
        const applied = await migrate(owner);
        await syncAppRole(owner, databaseUrl);
        return applied;
      } finally {
        await owner.end();
      }
    }
    if (state.canApply) return await migrate(pool);
    throw new DatabaseSetupError(
      `The database is behind this version of Trucknote: ${state.pending.length} migration(s) have not been applied (${state.pending.join(", ")}), ` +
        `and the role "${state.role}" the server connects as may not change the schema (it is the application role, and that is how it should be). ` +
        "Apply them as the owner of the tables, then start the server again: " +
        "node --env-file=<settings file> --env-file=<owner settings file> server/dist/admin/cli.js migrate " +
        "(deploy\\windows\\update.ps1 does this by itself).",
    );
  } finally {
    await pool.end();
  }
}
