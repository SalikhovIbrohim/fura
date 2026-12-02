import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.js";

/**
 * The same tests with every application connected as the restricted application role of an installation with two
 * roles (src/admin/app-role.ts): `npm run test:restricted -w server`. What passes here is what the application can
 * do without owning its tables.
 */
export default mergeConfig(
  base,
  defineConfig({
    test: {
      env: { SAFAR_TEST_APP_ROLE: "1" },
      globalSetup: ["test/helpers/restricted-setup.ts"],
    },
  }),
);
