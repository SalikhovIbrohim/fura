import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_APPEND_ONLY_TABLES, APP_DELETE_TABLES, AppRoleError, grantAppRole, migrateAtStart, syncAppRole, userOf } from "../src/admin/app-role.js";
import { DatabaseSetupError, migrate, migrationState } from "../src/migrate.js";
import { get, signInAs } from "./helpers/http.js";
import { RESTRICTED, TEST_APP_ROLE, createBlankDatabase, startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The application role of an installation with two roles (src/admin/app-role.ts): what it is refused, what it may do,
 * and how the server and the command line tell the two connections apart. Every role here is made for the test and
 * dropped after it; `safar_test`, the role of the tests, is a superuser and stands for the PostgreSQL administrator
 * and for the owner of the tables.
 */

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://safar_test:safar_test@localhost:5432/postgres";
const PERMISSION_DENIED = "42501";
const serverDir = fileURLToPath(new URL("../", import.meta.url));

async function asAdmin<Result>(work: (client: pg.Client) => Promise<Result>): Promise<Result> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** A role that may log in and nothing else, with its name as its password. */
async function createRole(options = "LOGIN"): Promise<string> {
  const name = `safar_test_role_${randomBytes(5).toString("hex")}`;
  await asAdmin((client) => client.query(`CREATE ROLE ${name} ${options} PASSWORD '${name}'`));
  return name;
}

const urlAs = (ownerUrl: string, role: string): string => {
  const url = new URL(ownerUrl);
  url.username = role;
  url.password = role;
  return url.toString();
};

/** The code PostgreSQL refuses a statement with, or "accepted". */
async function refusal(db: pg.Pool, sql: string): Promise<string> {
  try {
    await db.query(sql);
    return "accepted";
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}

describe("the application role in the database", () => {
  let app: TestApp;
  let owner: pg.Pool;
  let role: string;
  let restricted: pg.Pool;
  const roles: string[] = [];

  beforeAll(async () => {
    app = await startTestApp();
    owner = new pg.Pool({ connectionString: app.databaseUrl });
    role = await createRole();
    roles.push(role);
    await grantAppRole(owner, role);
    restricted = new pg.Pool({ connectionString: urlAs(app.databaseUrl, role) });
    // Something to refuse to delete: a company, and with it a session of its admin.
    const company = await app.admin.createCompany("Roles Trans");
    await app.admin.addMember(company.id, 7001, "Admin", "admin");
    await signInAs(app, 7001);
  });

  afterAll(async () => {
    await restricted?.end();
    await owner?.end();
    await app?.close();
    // The database is gone, and with it everything the roles were granted in it.
    await asAdmin(async (client) => {
      for (const name of roles) await client.query(`DROP ROLE IF EXISTS ${name}`);
    });
  });

  it("is refused every change of the schema: tables, columns, indexes, triggers, functions, schemas, temporary tables", async () => {
    const statements = [
      "CREATE TABLE intruder (id int)",
      "CREATE TEMPORARY TABLE intruder (id int)",
      "CREATE SCHEMA intruder",
      "ALTER TABLE documents ADD COLUMN intruder int",
      "ALTER TABLE entry_lines DROP CONSTRAINT entry_lines_pkey",
      "DROP TABLE sessions",
      "DROP VIEW live_payment_allocations",
      "CREATE INDEX intruder ON documents (doc_date)",
      "DROP TRIGGER documents_immutable ON documents",
      "CREATE TRIGGER intruder BEFORE INSERT ON documents FOR EACH ROW EXECUTE FUNCTION journal_no_truncate()",
      // The owner of a trigger function may rewrite it into one that lets everything through.
      "CREATE OR REPLACE FUNCTION journal_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$",
      "DROP FUNCTION journal_no_truncate() CASCADE",
      "ALTER TABLE documents OWNER TO CURRENT_USER",
    ];
    for (const sql of statements) expect(await refusal(restricted, sql), sql).toBe(PERMISSION_DENIED);
    // A role without the right to pass a privilege on is answered with a warning, not an error: nothing is granted.
    await restricted.query("GRANT TRUNCATE, DELETE ON documents TO PUBLIC");
    expect((await owner.query("SELECT has_table_privilege($1, 'documents', 'TRUNCATE') OR has_table_privilege($1, 'documents', 'DELETE') AS may", [role])).rows[0].may).toBe(false);
  });

  it("is refused TRUNCATE on every table, by its rights and not only by the triggers of the journal", async () => {
    const tables = (await owner.query<{ name: string }>("SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY 1")).rows.map((row) => row.name);
    expect(tables).toContain("expenses");
    expect(tables).toContain("outbox_messages");
    for (const table of tables) expect(await refusal(restricted, `TRUNCATE ${table} CASCADE`), table).toBe(PERMISSION_DENIED);
  });

  it("is refused DELETE on the journal and on every other table but the ones the application deletes from", async () => {
    const allowed = (await owner.query<{ name: string }>("SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND has_table_privilege($1, c.oid, 'DELETE') ORDER BY 1", [role])).rows.map((row) => row.name);
    expect(allowed).toEqual([...APP_DELETE_TABLES].sort());

    for (const table of ["documents", "entry_lines", "expenses", "payments", "advances", "exchanges", "attachments", "audit_log", "outbox_messages", "memberships", "users", "companies", "schema_migrations"]) {
      expect(await refusal(restricted, `DELETE FROM ${table}`), table).toBe(PERMISSION_DENIED);
    }
    // A session ends by being deleted: that it may.
    expect((await owner.query("SELECT 1 FROM sessions")).rowCount).toBeGreaterThan(0);
    expect(await refusal(restricted, "DELETE FROM sessions")).toBe("accepted");
    expect((await owner.query("SELECT 1 FROM sessions")).rowCount).toBe(0);
  });

  it("cannot switch a trigger off: not on one table, and not for its session", async () => {
    for (const sql of [
      "ALTER TABLE entry_lines DISABLE TRIGGER entry_lines_immutable",
      "ALTER TABLE entry_lines DISABLE TRIGGER ALL",
      "ALTER TABLE documents DISABLE TRIGGER USER",
      "ALTER TABLE documents ENABLE REPLICA TRIGGER documents_immutable",
      "SET session_replication_role = replica",
      "SET LOCAL session_replication_role = replica",
      "SELECT set_config('session_replication_role', 'replica', false)",
      "ALTER ROLE CURRENT_USER SET session_replication_role = replica",
    ]) {
      expect(await refusal(restricted, sql), sql).toBe(PERMISSION_DENIED);
    }
    expect((await restricted.query("SHOW session_replication_role")).rows[0].session_replication_role).toBe("origin");
  });

  it("reads and writes rows, reads the record of the migrations and cannot write it", async () => {
    expect((await restricted.query("SELECT count(*)::int AS n FROM companies")).rows[0].n).toBe(1);
    expect(await refusal(restricted, "UPDATE companies SET name = name")).toBe("accepted");
    expect((await restricted.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n).toBeGreaterThan(0);
    expect(await refusal(restricted, "INSERT INTO schema_migrations (name) VALUES ('9999_intruder.sql')")).toBe(PERMISSION_DENIED);
    expect(await refusal(restricted, "UPDATE schema_migrations SET name = name")).toBe(PERMISSION_DENIED);
  });

  it("adds to the history of changes through the trigger and cannot rewrite it", async () => {
    // The generic trigger writes audit_log with the rights of the role whose statement fired it: that still works.
    const before = (await owner.query("SELECT count(*)::int AS n FROM audit_log")).rows[0].n;
    expect(await refusal(restricted, "UPDATE memberships SET name = name || ' Jr'")).toBe("accepted");
    const rows = (await owner.query<{ id: string }>("SELECT id::text FROM audit_log ORDER BY id")).rows;
    expect(rows.length).toBe(before + 1);
    // No trigger guards these rows: without the right to UPDATE taken away, who changed what could be rewritten.
    expect(await refusal(restricted, "UPDATE audit_log SET user_id = NULL")).toBe(PERMISSION_DENIED);
    expect(await refusal(restricted, `UPDATE audit_log SET before = '{}'::jsonb, after = '{}'::jsonb WHERE id = ${rows.at(-1)!.id}`)).toBe(PERMISSION_DENIED);
    expect(await refusal(restricted, "DELETE FROM audit_log")).toBe(PERMISSION_DENIED);
    expect((await restricted.query("SELECT count(*)::int AS n FROM audit_log")).rows[0].n).toBe(before + 1);
  });

  it("can use a table and a sequence a later migration makes without another step, and still not delete, truncate or own them", async () => {
    await owner.query("CREATE TABLE later_things (id serial PRIMARY KEY, name text NOT NULL)");
    try {
      expect(await refusal(restricted, "INSERT INTO later_things (name) VALUES ('one')")).toBe("accepted");
      expect((await restricted.query("SELECT id, name FROM later_things")).rows).toEqual([{ id: 1, name: "one" }]);
      expect(await refusal(restricted, "UPDATE later_things SET name = 'two'")).toBe("accepted");
      expect(await refusal(restricted, "DELETE FROM later_things")).toBe(PERMISSION_DENIED);
      expect(await refusal(restricted, "TRUNCATE later_things")).toBe(PERMISSION_DENIED);
      expect(await refusal(restricted, "DROP TABLE later_things")).toBe(PERMISSION_DENIED);
    } finally {
      await owner.query("DROP TABLE later_things");
    }
  });

  it("is brought back to exactly its rights by running the grant again, whatever was granted in between", async () => {
    await owner.query(`GRANT DELETE, TRUNCATE, TRIGGER, REFERENCES ON documents TO ${role}`);
    await owner.query(`GRANT CREATE ON SCHEMA public TO ${role}`);
    await owner.query(`REVOKE SELECT ON companies FROM ${role}`);
    expect(await refusal(restricted, "CREATE TABLE intruder (id int)")).toBe("accepted");
    await owner.query("DROP TABLE intruder");

    const granted = await grantAppRole(owner, role);

    expect(granted).toMatchObject({ appRole: role, owner: "safar_test", deleteTables: [...APP_DELETE_TABLES].sort() });
    expect(await refusal(restricted, "CREATE TABLE intruder (id int)")).toBe(PERMISSION_DENIED);
    expect(await refusal(restricted, "TRUNCATE documents CASCADE")).toBe(PERMISSION_DENIED);
    expect(await refusal(restricted, "DELETE FROM documents")).toBe(PERMISSION_DENIED);
    expect(await refusal(restricted, "SELECT 1 FROM companies")).toBe("accepted");
    const rights = await owner.query<{ privilege_type: string }>("SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1 AND table_name = 'documents' ORDER BY 1", [role]);
    expect(rights.rows.map((row) => row.privilege_type)).toEqual(["INSERT", "SELECT", "UPDATE"]);
  });

  it("keeps every other role of the server out of the database", async () => {
    const stranger = await createRole();
    roles.push(stranger);
    const outside = new pg.Pool({ connectionString: urlAs(app.databaseUrl, stranger), max: 1 });
    outside.on("error", () => {});
    try {
      // 42501: permission denied for database (no CONNECT privilege).
      expect(await refusal(outside, "SELECT 1")).toBe(PERMISSION_DENIED);
    } finally {
      await outside.end();
    }
  });

  it("refuses a role that is more than an application: a superuser, a maker of roles or databases, a member of the owner, the owner itself, a role that is not there", async () => {
    const message = async (name: string) =>
      grantAppRole(owner, name).then(
        () => "granted",
        (error: unknown) => {
          expect(error).toBeInstanceOf(AppRoleError);
          return (error as Error).message;
        },
      );
    expect(await message("safar_test")).toMatch(/is the role of this connection, the owner of the tables/);
    expect(await message("safar_test_role_missing")).toMatch(/There is no role "safar_test_role_missing"/);
    for (const options of ["LOGIN SUPERUSER", "LOGIN CREATEDB", "LOGIN CREATEROLE", "LOGIN BYPASSRLS"]) {
      const name = await createRole(options);
      roles.push(name);
      expect(await message(name), options).toMatch(/cannot be the application role/);
    }
    const member = await createRole();
    roles.push(member);
    await asAdmin((client) => client.query(`GRANT safar_test TO ${member}`));
    expect(await message(member)).toMatch(/is a member of "safar_test"/);
    await asAdmin((client) => client.query(`REVOKE safar_test FROM ${member}`));
  });

  it("the application under test runs as the application role in a restricted run, and as the owner otherwise", async () => {
    // Make the application use its pool, then look at who is connected to its database besides the test itself.
    expect((await get(app, "/api/health")).status).toBe(200);
    const users = (await owner.query<{ usename: string }>("SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND usename NOT LIKE 'safar_test_role_%' ORDER BY 1")).rows.map((row) => row.usename);
    if (RESTRICTED) {
      expect(users).toContain(TEST_APP_ROLE);
      expect(userOf(app.appDatabaseUrl)).toBe(TEST_APP_ROLE);
    } else {
      expect(users).toEqual(["safar_test"]);
      expect(app.appDatabaseUrl).toBe(app.databaseUrl);
    }
  });
});

describe("what the application deletes", () => {
  it("is exactly the list the application role is granted DELETE on: every DELETE in the sources and in the functions of the migrations", () => {
    const found = new Set<string>();
    const sources = (dir: string, ext: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(`${dir}/${entry.name}`, ext) : entry.name.endsWith(ext) ? [`${dir}/${entry.name}`] : []));
    for (const file of [...sources(`${serverDir}src`, ".ts"), ...sources(`${serverDir}migrations`, ".sql")]) {
      // Comments say DELETE too; a statement names its table right after FROM.
      const code = readFileSync(file, "utf8").replace(/--.*$/gm, "").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
      for (const match of code.matchAll(/\bDELETE\s+FROM\s+(?:ONLY\s+)?"?([a-z_][a-z0-9_]*)"?/gi)) found.add(match[1]!.toLowerCase());
    }
    expect([...found].sort()).toEqual([...APP_DELETE_TABLES].sort());
    // Nor does anything update what the application role may only add to.
    expect(APP_APPEND_ONLY_TABLES).toEqual(["audit_log"]);
    for (const file of [...sources(`${serverDir}src`, ".ts"), ...sources(`${serverDir}migrations`, ".sql")]) {
      const code = readFileSync(file, "utf8").replace(/--.*$/gm, "").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
      for (const table of APP_APPEND_ONLY_TABLES) expect(new RegExp(`\\bUPDATE\\s+(?:ONLY\\s+)?"?${table}\\b`, "i").test(code), `${file} updates ${table}`).toBe(false);
    }
    // And nothing in the application truncates.
    for (const file of sources(`${serverDir}src`, ".ts")) {
      if (file.endsWith("app-role.ts")) continue;
      expect(/\bTRUNCATE\s+(TABLE\s+)?[a-z_"]/i.test(readFileSync(file, "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")), file).toBe(false);
    }
  });
});

describe("the migrations with two roles", () => {
  let database: Awaited<ReturnType<typeof createBlankDatabase>>;
  let owner: pg.Pool;
  let role: string;
  let appUrl: string;

  beforeAll(async () => {
    database = await createBlankDatabase();
    owner = new pg.Pool({ connectionString: database.url });
    role = await createRole();
    appUrl = urlAs(database.url, role);
    // The role is given its rights in a database that has nothing yet, as on a clean machine.
    await grantAppRole(owner, role);
  });

  afterAll(async () => {
    await owner?.end();
    await database?.drop();
    await asAdmin((client) => client.query(`DROP ROLE IF EXISTS ${role}`));
  });

  const stateAs = async (url: string) => {
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    try {
      return await migrationState(pool);
    } finally {
      await pool.end();
    }
  };

  it("the application role sees that migrations wait and that it cannot apply them; the owner can", async () => {
    const asApp = await stateAs(appUrl);
    expect(asApp.role).toBe(role);
    expect(asApp.canApply).toBe(false);
    expect(asApp.pending.length).toBeGreaterThanOrEqual(13);
    expect(asApp.pending[0]).toBe("0001_foundation.sql");

    expect(await stateAs(database.url)).toMatchObject({ role: "safar_test", canApply: true, pending: asApp.pending });
  });

  it("the server refuses to start on a database that waits for a migration it may not apply, and says how to apply it", async () => {
    const error = await migrateAtStart(appUrl, undefined).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DatabaseSetupError);
    expect((error as Error).message).toMatch(new RegExp(`^The database is behind this version of Trucknote: \\d+ migration\\(s\\) have not been applied \\(0001_foundation\\.sql, .*\\), and the role "${role}" the server connects as may not change the schema`));
    expect((error as Error).message).toContain("server/dist/admin/cli.js migrate");
    // Nothing was made: not even the record of the migrations.
    expect((await owner.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0].t).toBeNull();

    // The same as a program: one line in the log of the service, a failure code, no stack trace.
    const run = spawnSync(process.execPath, ["--import", "tsx", "src/main.ts"], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: appUrl, MIGRATION_DATABASE_URL: "", PORT: "39917", TELEGRAM_BOT_TOKEN: "", NODE_ENV: "production" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/^The server does not start: The database is behind this version of Trucknote: /m);
    expect(run.stderr).not.toMatch(/\n\s+at /);
    expect(run.stdout).toBe("");
  });

  it("with the owner's connection at hand the server migrates as the owner and runs as the application, which then has its rights", async () => {
    const applied = await migrateAtStart(appUrl, database.url);
    expect(applied.length).toBeGreaterThanOrEqual(13);
    expect((await owner.query("SELECT tableowner FROM pg_tables WHERE tablename = 'documents'")).rows[0].tableowner).toBe("safar_test");

    const asApp = new pg.Pool({ connectionString: appUrl, max: 1 });
    try {
      expect(await stateAs(appUrl)).toEqual({ role, canApply: false, pending: [] });
      // Nothing waits: the same start, without the owner's connection, has nothing to refuse.
      expect(await migrateAtStart(appUrl, undefined)).toEqual([]);
      expect(await refusal(asApp, "SELECT 1 FROM companies")).toBe("accepted");
      // DELETE on the two tables comes from the grant after the migration, not from the default privileges.
      expect(await refusal(asApp, "DELETE FROM sessions")).toBe("accepted");
      expect(await refusal(asApp, "DELETE FROM documents")).toBe(PERMISSION_DENIED);
      expect(await refusal(asApp, "CREATE TABLE intruder (id int)")).toBe(PERMISSION_DENIED);
    } finally {
      await asApp.end();
    }
  });

  it("an installation with one role is not given a second: the owner's connection names no other role", async () => {
    expect(await syncAppRole(owner, database.url)).toBeNull();
    expect(await syncAppRole(owner, undefined)).toBeNull();
    expect(userOf("not an address")).toBeUndefined();
  });

  it("the command line migrates as the owner and gives the application role its rights; every other command is the application", async () => {
    const fresh = await createBlankDatabase();
    const freshOwner = new pg.Pool({ connectionString: fresh.url, max: 1 });
    try {
      const freshApp = urlAs(fresh.url, role);
      const cli = (args: string[], env: Record<string, string>) =>
        spawnSync(process.execPath, ["--import", "tsx", "src/admin/cli.ts", ...args], { cwd: serverDir, env: { ...process.env, DATABASE_URL: freshApp, MIGRATION_DATABASE_URL: "", ...env }, encoding: "utf8", timeout: 60_000 });

      // Without the owner's connection `migrate` is the application role, which may not.
      const alone = cli(["migrate"], {});
      expect(alone.status).toBe(1);
      expect(alone.stderr).toMatch(/permission denied/);

      const migrated = cli(["migrate"], { MIGRATION_DATABASE_URL: fresh.url });
      expect(migrated.stderr).toBe("");
      expect(migrated.status).toBe(0);
      expect(migrated.stdout).toMatch(/^Applied migrations: 0001_foundation\.sql, /);
      expect(migrated.stdout).toMatch(new RegExp(`\\nThe application role "${role}" has its rights on \\d+ tables \\(owner: "safar_test"\\)\\n$`));

      const status = cli(["migration-status"], { MIGRATION_DATABASE_URL: fresh.url });
      expect(status.stdout).toBe(`The database is up to date\nThe role "${role}" may not apply migrations (the application role)\n`);

      // The application's commands run as the application, with the owner's connection set or not.
      const created = cli(["create-company", "--name", "Two Roles Trans"], { MIGRATION_DATABASE_URL: fresh.url });
      expect(created.status).toBe(0);
      expect((await freshOwner.query("SELECT 1 FROM companies WHERE name = 'Two Roles Trans'")).rowCount).toBe(1);

      await freshOwner.query(`REVOKE SELECT ON companies FROM ${role}`);
      const again = cli(["grant-app-role"], { MIGRATION_DATABASE_URL: fresh.url });
      expect(again.status).toBe(0);
      expect(again.stdout).toMatch(new RegExp(`^The application role "${role}" has its rights on \\d+ tables \\(owner: "safar_test"\\); it may delete from: payment_allocations, sessions\\n$`));
      expect(cli(["list-members", "--company", "1"], {}).status).toBe(0);

      const noOwner = cli(["grant-app-role"], {});
      expect(noOwner.status).toBe(1);
      expect(noOwner.stderr).toMatch(/^Error: Set MIGRATION_DATABASE_URL/);
      const sameRole = cli(["grant-app-role"], { DATABASE_URL: fresh.url, MIGRATION_DATABASE_URL: fresh.url });
      expect(sameRole.status).toBe(1);
      expect(sameRole.stderr).toMatch(/name the same role/);
    } finally {
      await freshOwner.end();
      await fresh.drop();
    }
  });

  it("a database with one role is migrated by the server itself, as before", async () => {
    const single = await createBlankDatabase();
    try {
      expect((await migrateAtStart(single.url, undefined)).length).toBeGreaterThanOrEqual(13);
      expect(await migrateAtStart(single.url, undefined)).toEqual([]);
      const pool = new pg.Pool({ connectionString: single.url, max: 1 });
      try {
        expect(await migrate(pool)).toEqual([]);
      } finally {
        await pool.end();
      }
    } finally {
      await single.drop();
    }
  });
});
