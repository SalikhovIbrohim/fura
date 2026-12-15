import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get, signInAs } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

describe("GET /api/currencies", () => {
  let app: TestApp;

  beforeAll(async () => {
    app = await startTestApp();
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Sardor", "driver");
  });

  afterAll(async () => {
    await app?.close();
  });

  it("gives any signed-in member the seven currencies of the company, the dollar first", async () => {
    const response = await get(app, "/api/currencies", await signInAs(app, 1001));

    expect(response.status).toBe(200);
    const { currencies } = await response.json();
    expect(currencies.map((currency: { code: string }) => currency.code)).toEqual(["USD", "BYN", "CNY", "KGS", "KZT", "RUB", "UZS"]);
    expect(currencies[0]).toEqual({ code: "USD", minorExponent: 2, nameRu: "Доллар США", nameUz: "AQSh dollari", isActive: true });
    expect(currencies.find((currency: { code: string }) => currency.code === "UZS")).toEqual({
      code: "UZS",
      minorExponent: 2,
      nameRu: "Узбекский сум",
      nameUz: "Oʻzbek soʻmi",
      isActive: true,
    });
  });

  it("needs a session", async () => {
    const response = await get(app, "/api/currencies");

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });
});

describe("the built web app", () => {
  let app: TestApp;
  let webDistDir: string;

  beforeAll(async () => {
    webDistDir = mkdtempSync(join(tmpdir(), "safar-web-"));
    mkdirSync(join(webDistDir, "assets"));
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html><title>Trucknote</title>");
    writeFileSync(join(webDistDir, "assets", "app-abc123.js"), "console.log('safar')");
    app = await startTestApp({ webDistDir });
  });

  afterAll(async () => {
    await app?.close();
    rmSync(webDistDir, { recursive: true, force: true });
  });

  it("is served by the server, the shell always revalidated and the fingerprinted files kept", async () => {
    const shell = await get(app, "/");
    const asset = await get(app, "/assets/app-abc123.js");

    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain("<title>Trucknote</title>");
    expect(shell.headers.get("cache-control")).toBe("no-cache");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("answers deep links with the shell, and missing files and API paths with 404", async () => {
    const deepLink = await get(app, "/members/5");
    const missingFile = await get(app, "/assets/missing.js");
    const missingApi = await get(app, "/api/missing");

    expect(deepLink.status).toBe(200);
    expect(await deepLink.text()).toContain("<title>Trucknote</title>");
    expect(missingFile.status).toBe(404);
    expect(missingApi.status).toBe(404);
    expect(await missingApi.json()).toEqual({ error: "not_found" });
  });
});
