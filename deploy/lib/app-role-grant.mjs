// The bridge from the scripts of deploy/ to the application's own code for the rights of the application role
// (server/src/admin/app-role.ts, built into server/dist). The scripts do not repeat the list of rights: one place
// says what the application may do, and the admin command `migrate` uses the same.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { Problem } from "./common.mjs";

const built = fileURLToPath(new URL("../../server/dist/admin/app-role.js", import.meta.url));

/** Gives the role of `appUrl` the rights of the application in its database, connected as the owner (`ownerUrl`). */
export async function grantAppRole(ownerUrl, appUrl) {
  if (!existsSync(built)) throw new Problem("The application is not built (server/dist is missing): run npm ci and npm run build first.");
  const { syncAppRole } = await import(pathToFileURL(built).href);
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    await syncAppRole(owner, appUrl);
  } catch (error) {
    throw new Problem(`The application role could not be given its rights: ${error.message}`);
  } finally {
    await owner.end().catch(() => {});
  }
}
