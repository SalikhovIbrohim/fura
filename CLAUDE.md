# Trucknote

Management accounting for a small trucking fleet: trucks, round trips with loads, driver wallets under report, one double-entry journal, USD as the reporting currency. Opens as a Telegram Mini App and in a browser. The app is called "Logistics" in the first installation; the product is Trucknote, the code name is Safar (paths, services, the database and identifiers keep it).

- What it does: [docs/spec.md](./docs/spec.md).
- Tables and every relationship (1:1, 1:N, M:N) with how each is enforced: [docs/data-model.md](./docs/data-model.md). This document is the law for the schema; when code needs something it does not describe, update the document in the same change.
- Work is tracked in GitHub Issues of `SalikhovIbrohim/fura`, numbered 01 to 20 in dependency order.

## Layout

- `server/`: Fastify 5, TypeScript, `pg`, forward-only numbered SQL migrations in `server/migrations`, vitest against a real PostgreSQL.
- `web/`: React 19, Vite, Tailwind 4, shadcn-style components in `web/src/components/ui`, one dictionary `web/src/i18n.ts`.
- `deploy/windows/`: scripts for the Windows server.

## Commands (from the repository root)

- `npm run typecheck`, `npm test`, `npm run build`: all three must pass before a change is done.
- `npm run test:restricted -w server` runs the whole server suite with the application connected as the restricted database role (see `server/src/admin/app-role.ts`); run it after a migration or any new `DELETE`/DDL in application code. A new table the application must delete from goes into `APP_DELETE_TABLES` there.
- Tests need PostgreSQL: role `safar_test` / `safar_test` on localhost. If it is down: `pg_ctlcluster 16 main start`.
- Local run: `NODE_ENV=development DEV_LOGIN=1 DATABASE_URL=... node server/dist/main.js` after a build; the admin command line is `node server/dist/admin/cli.js`.

## Rules

- **A migration that is in `main` is never edited.** The production server (PostgreSQL 18; tests run on 16, so use nothing newer than 16) is updated from `main` at any moment, so every file already there counts as deployed. A schema change is a new numbered file, and it must apply cleanly on top of a database that holds real rows.
- **Every relationship is enforced in the database** the way docs/data-model.md says: composite `(company_id, ...)` foreign keys, people referenced through `memberships`, currencies through `company_currencies`, text plus CHECK for enumerations. Prove each constraint with a test that tries to break it.
- **Nothing is deleted.** Reference rows have `is_active`. No `DELETE` in application code.
- **No free text in accounting forms.** Everything a person picks comes from a list the admin keeps. Names of reference items are the only typed text.
- **Money is whole numbers** in minor units (`bigint`); read `bigint` as strings or `BigInt` in Node, never as a JS number when it can exceed 2^53.
- **Every tenant table has `company_id`** and every query filters by the session's company. A test must show that another company's admin cannot see or change the rows.
- **Changes to reference tables and settings are written to `audit_log`** by the generic trigger; the acting user comes from the transaction-local setting the existing helper sets.
- **API**: JSON, errors are `{"error": "<code>"}` with a machine code, never human text. State-changing routes pass the existing Origin check. Roles are checked on the server for every route.
- **Web**: every visible string comes from the dictionary in both `ru` and `uz` (Uzbek in Latin script), typed so a missing key does not compile. Works at 360px wide, inputs at least 16px, no horizontal scroll. Sections by role are declared in `web/src/sections.ts`.
- **Tests** are real: PostgreSQL without mocks on the server; external services (Telegram, the central bank, Google) are replaced by a stub.
- Code, comments and identifiers in English; user-facing documents in `docs/` in Russian. No secrets in the repository.
