import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { grantAppRole, syncAppRole } from "../../src/admin/app-role.js";
import { migrate } from "../../src/migrate.js";

/**
 * An installation as the scripts of deploy/ meet one on a server: a database owned by an ordinary role, the
 * application role beside it (unless `singleRole`), and the folder with the settings files. `safar_test`, the role of
 * the tests, plays the PostgreSQL administrator ("postgres" on a real server).
 */

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://safar_test:safar_test@localhost:5432/postgres";
const parsedAdmin = new URL(adminUrl);

/** The PostgreSQL administrator of the tests, as the scripts take it (PGUSER and PGPASSWORD). */
export const ADMIN = { user: decodeURIComponent(parsedAdmin.username), password: decodeURIComponent(parsedAdmin.password), host: parsedAdmin.hostname, port: parsedAdmin.port || "5432" };

export async function asAdmin<Result>(work: (client: pg.Client) => Promise<Result>, database = "postgres"): Promise<Result> {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

export const urlOf = (role: string, database: string, password = role): string => {
  const url = new URL(adminUrl);
  url.username = role;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};

/** What deploy/lib/app-role-grant.mjs does on a server, from the sources instead of server/dist. */
export async function grantFromSource(ownerUrl: string, appUrl: string): Promise<void> {
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    await syncAppRole(owner, appUrl);
  } finally {
    await owner.end();
  }
}

export type Installation = {
  /** The folder that stands for C:\safar: config\safar.env, config\safar-owner.env, backups. */
  root: string;
  settingsPath: string;
  ownerSettingsPath: string;
  backups: string;
  database: string;
  ownerRole: string;
  appRole: string;
  ownerUrl: string;
  /** The connection of DATABASE_URL: the application role's, or the owner's with `singleRole`. */
  appUrl: string;
  /** Drops the databases whose names start with the database's, the roles and the folder. */
  remove(): Promise<void>;
};

export async function createInstallation(options: { singleRole?: boolean; migrated?: boolean; extraSettings?: string } = {}): Promise<Installation> {
  const tag = randomBytes(5).toString("hex");
  const ownerRole = `safar_test_own_${tag}`;
  const appRole = `${ownerRole}_app`;
  const database = `safar_test_inst_${tag}`;
  await asAdmin(async (client) => {
    await client.query(`CREATE ROLE ${ownerRole} LOGIN PASSWORD '${ownerRole}'`);
    if (!options.singleRole) await client.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${appRole}'`);
    await client.query(`CREATE DATABASE ${database} OWNER ${ownerRole} ENCODING 'UTF8' TEMPLATE template0`);
  });
  const ownerUrl = urlOf(ownerRole, database);
  const appUrl = options.singleRole ? ownerUrl : urlOf(appRole, database);
  if (options.migrated !== false) {
    const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
    try {
      await migrate(owner);
      if (!options.singleRole) await grantAppRole(owner, appRole);
    } finally {
      await owner.end();
    }
  }
  const root = await mkdtemp(join(tmpdir(), "safar-inst-"));
  const settingsPath = join(root, "config", "safar.env");
  const ownerSettingsPath = join(root, "config", "safar-owner.env");
  await mkdir(join(root, "config"));
  await writeFile(settingsPath, `# Settings of the test installation\nDATABASE_URL=${appUrl}\nPORT=3100\nHOST=127.0.0.1\n${options.extraSettings ?? ""}`);
  if (!options.singleRole) await writeFile(ownerSettingsPath, `MIGRATION_DATABASE_URL=${ownerUrl}\n`);

  return {
    root,
    settingsPath,
    ownerSettingsPath,
    backups: join(root, "backups"),
    database,
    ownerRole,
    appRole,
    ownerUrl,
    appUrl,
    async remove() {
      await asAdmin(async (client) => {
        const databases = await client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1", [`${database}%`]);
        for (const row of databases.rows) await client.query(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
        for (const role of [appRole, ownerRole]) await client.query(`DROP ROLE IF EXISTS ${role}`);
      });
      await rm(root, { recursive: true, force: true });
    },
  };
}
