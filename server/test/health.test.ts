import { afterEach, describe, expect, it } from "vitest";
import { get } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

describe("GET /api/health", () => {
  let app: TestApp | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("reports ok when the database is reachable", async () => {
    app = await startTestApp();

    const response = await get(app, "/api/health");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", database: "up" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("reports an error with status 503 when the database is unreachable", async () => {
    // Nothing listens on port 1, so the connection is refused.
    app = await startTestApp({ databaseUrl: "postgres://safar_test:safar_test@127.0.0.1:1/none" });

    const response = await get(app, "/api/health");

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "error", database: "down" });
  });

  it("answers an unknown API path with a machine code, not with words", async () => {
    app = await startTestApp();

    const response = await get(app, "/api/no-such-thing");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });
});
