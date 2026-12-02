/**
 * The scripts of deploy/ are plain JavaScript modules (they run on a server before anything is built), and the tests
 * call them as they are. What each takes and gives back is described where it is written, not to the compiler: here
 * they are loaded untyped.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
const load = (name: string): Promise<any> => import(new URL(`../../../deploy/lib/${name}.mjs`, import.meta.url).href);

export const { ALWAYS_KEEP, KEEP_LABELED, copyStatus, makeCopy, tidy } = await load("backup");
export const { OWNER_SETTINGS_NAME, Problem, backupFolder, connectionFrom, connectionUrl, findTool, listCopies, readInstallation, readSettings, setSetting, stamp } = await load("common");
export const { decryptFile, encryptFile, isEncrypted } = await load("crypto");
export const { joinParts, lastOffsite, offsitePlan, sendOffsite, sendToTelegram, splitFile } = await load("offsite");
export const { compareCatalogs, snapshotCatalog } = await load("catalog");
export const { applyMigrationFiles, probeJournal, restore, startApplicationOn } = await load("restore");
export const { roleReport, ensureLoginRole } = await load("roles");
export const { changePassword, convertToTwoRoles, describeInstallation, setupDatabase } = await load("database-setup");
export const { formatOpenSteps, formatReport, runChecks } = await load("checks");
