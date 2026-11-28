import { describe, expect, it } from "vitest";
import { get, patchJson, postJson } from "./http.js";
import { NUL_NAMES, UNSEEN_NAMES, codePoints } from "./names.js";
import type { TestApp } from "./test-app.js";

export type Row = { id: number; isActive: boolean } & Record<string, unknown>;

/** A plain reference list: where it is, what a row is made of, and what the API refuses as a row. */
export type PlainList = {
  path: string;
  plural: string;
  singular: string;
  table: string;
  create: Record<string, unknown>;
  /** What a new row is shown as, besides its id. */
  created: Record<string, unknown>;
  change: Record<string, unknown>;
  /** The fields of a row that are names typed by a person (the plate of a truck is one). */
  names: string[];
  /** The body of one more row, when a second row cannot repeat the first (the plate of a truck). */
  another?: () => Record<string, unknown>;
  bad: Array<Record<string, unknown>>;
};

/** Who the tests of a list act as: two companies, the four roles of the first and the admin of the second. */
export type ListContext = {
  app: TestApp;
  companyId: number;
  otherCompanyId: number;
  adminUserId: number;
  admin: string;
  owner: string;
  driver: string;
  office: string;
  otherAdmin: string;
};

/**
 * What every plain reference list does, whatever its rows are: the admin adds, changes, switches off and on; the
 * owner reads; a driver and the office get nothing; another company sees and changes nothing; nothing is deleted;
 * the history names the admin. `context` is read inside the tests, once the suite around them has set it up.
 */
export function describePlainList(list: PlainList, context: () => ListContext) {
  const listOf = async (cookie: string, query = ""): Promise<Row[]> => {
    const response = await get(context().app, `${list.path}${query}`, cookie);
    expect(response.status).toBe(200);
    return (await response.json())[list.plural];
  };
  const add = async (body: Record<string, unknown>, cookie: string): Promise<Row> => {
    const response = await postJson(context().app, list.path, body, cookie);
    expect(response.status).toBe(201);
    return (await response.json())[list.singular];
  };
  const another = () => list.another?.() ?? list.create;

  describe(list.path, () => {
    let row: Row;

    it("the admin adds a row; the admin and the owner see it in the list", async () => {
      const { app, admin, owner } = context();

      const response = await postJson(app, list.path, list.create, admin);

      expect(response.status).toBe(201);
      row = (await response.json())[list.singular];
      expect(row).toEqual({ id: expect.any(Number), ...list.created });
      expect(await listOf(admin)).toContainEqual(row);
      expect(await listOf(owner)).toContainEqual(row);
    });

    it("the admin changes the fields of a row", async () => {
      const { app, admin } = context();

      const response = await patchJson(app, `${list.path}/${row.id}`, list.change, admin);

      expect(response.status).toBe(200);
      const changed: Row = (await response.json())[list.singular];
      // An empty phone is no phone.
      const expected = Object.fromEntries(Object.entries(list.change).map(([name, value]) => [name, value === "" ? null : value]));
      expect(changed).toEqual({ ...row, ...expected });
      expect(await listOf(admin)).toContainEqual(changed);
      row = changed;
    });

    it("the admin switches a row off and on; ?active=1 lists only the rows that are on", async () => {
      const { app, admin, owner } = context();
      const other = await add(another(), admin);

      const off = await patchJson(app, `${list.path}/${row.id}`, { isActive: false }, admin);
      expect(off.status).toBe(200);
      expect((await off.json())[list.singular]).toEqual({ ...row, isActive: false });

      // Nothing is deleted: the row is still in the list, switched off.
      const everything = await listOf(admin);
      expect(everything).toContainEqual({ ...row, isActive: false });
      expect(everything).toContainEqual(other);
      expect(await listOf(admin, "?active=0")).toEqual(everything);
      for (const cookie of [admin, owner]) {
        const active = await listOf(cookie, "?active=1");
        expect(active.map((item) => item.id)).not.toContain(row.id);
        expect(active).toContainEqual(other);
        expect(active.every((item) => item.isActive)).toBe(true);
      }

      const on = await patchJson(app, `${list.path}/${row.id}`, { isActive: true }, admin);
      expect((await on.json())[list.singular]).toEqual(row);
      expect(await listOf(admin, "?active=1")).toContainEqual(row);
    });

    it("the history names the admin for the new row and for every change of it", async () => {
      const { app, companyId, adminUserId } = context();

      const rows = await app.query<{ user_id: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null }>(
        "SELECT user_id, before, after FROM audit_log WHERE company_id = $1 AND table_name = $2 AND row_id = $3 ORDER BY id",
        [companyId, list.table, String(row.id)],
      );

      // Added, changed, switched off, switched on.
      expect(rows).toHaveLength(4);
      expect(rows.map((item) => item.user_id)).toEqual(Array(4).fill(String(adminUserId)));
      expect(rows[0]).toMatchObject({ before: null, after: { company_id: companyId, id: row.id, created_by: adminUserId, is_active: true } });
      expect(rows[2]).toMatchObject({ before: { is_active: true }, after: { is_active: false } });
      expect(rows[3]).toMatchObject({ before: { is_active: false }, after: { is_active: true } });
    });

    it("the owner reads the list and changes nothing", async () => {
      const { app, admin, owner } = context();
      expect((await get(app, list.path, owner)).status).toBe(200);
      const before = await listOf(admin);

      for (const response of [
        await postJson(app, list.path, another(), owner),
        await patchJson(app, `${list.path}/${row.id}`, list.change, owner),
        await patchJson(app, `${list.path}/${row.id}`, { isActive: false }, owner),
        await postJson(app, list.path, { nonsense: true }, owner),
      ]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "forbidden" });
      }
      expect(await listOf(admin)).toEqual(before);
    });

    it.each(["driver", "office"] as const)("a member with the role %s neither reads nor changes the list", async (role) => {
      const { app, admin } = context();
      const cookie = context()[role];
      const before = await listOf(admin);

      for (const response of [
        await get(app, list.path, cookie),
        await get(app, `${list.path}?active=1`, cookie),
        await postJson(app, list.path, another(), cookie),
        await patchJson(app, `${list.path}/${row.id}`, list.change, cookie),
        await patchJson(app, `${list.path}/${row.id}`, { isActive: false }, cookie),
        // Bad input from someone who may not ask at all is still "forbidden": nothing about the route is told.
        await postJson(app, list.path, { nonsense: true }, cookie),
      ]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "forbidden" });
      }
      expect(await listOf(admin)).toEqual(before);
    });

    it("nobody gets anything without signing in", async () => {
      const { app, admin } = context();
      const before = await listOf(admin);

      for (const response of [await get(app, list.path), await postJson(app, list.path, another()), await patchJson(app, `${list.path}/${row.id}`, { isActive: false })]) {
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized" });
      }
      expect(await listOf(admin)).toEqual(before);
    });

    it("the admin of another company does not see the row and cannot change it: to them there is no such row", async () => {
      const { app, admin, otherAdmin, otherCompanyId } = context();
      expect((await listOf(otherAdmin)).map((item) => item.id)).not.toContain(row.id);
      expect((await listOf(otherAdmin, "?active=1")).map((item) => item.id)).not.toContain(row.id);

      for (const body of [list.change, { isActive: false }]) {
        const response = await patchJson(app, `${list.path}/${row.id}`, body, otherAdmin);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
      expect(await listOf(admin)).toContainEqual(row);

      // And what they add is theirs alone.
      const theirs = await add(another(), otherAdmin);
      expect((await listOf(admin)).map((item) => item.id)).not.toContain(theirs.id);
      expect(await app.query(`SELECT company_id::int AS company_id FROM ${list.table} WHERE id = $1`, [theirs.id])).toEqual([{ company_id: otherCompanyId }]);
      const response = await patchJson(app, `${list.path}/${theirs.id}`, { isActive: false }, admin);
      expect(response.status).toBe(404);
      expect(await listOf(otherAdmin)).toContainEqual(theirs);
    });

    it("has no way to delete a row", async () => {
      const { app, admin } = context();

      const response = await fetch(`${app.baseUrl}${list.path}/${row.id}`, { method: "DELETE", headers: { cookie: admin } });

      expect(response.status).toBe(404);
      expect(await listOf(admin)).toContainEqual(row);
    });

    it("answers not_found for a row that is not there and bad_request for what is not an id", async () => {
      const { app, admin } = context();

      const missing = await patchJson(app, `${list.path}/999999`, { isActive: false }, admin);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "not_found" });

      for (const id of ["abc", "0", "-1", "1.5"]) {
        const response = await patchJson(app, `${list.path}/${id}`, { isActive: false }, admin);
        expect(response.status, id).toBe(400);
        expect(await response.json()).toEqual({ error: "bad_request" });
      }
    });

    it.each(list.bad)("refuses the new row %j", async (body) => {
      const { app, admin } = context();
      const before = await listOf(admin);

      const response = await postJson(app, list.path, body, admin);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
      expect(await listOf(admin)).toEqual(before);
    });

    it("refuses a change that changes nothing, names a field it does not know, blanks a name or puts a NUL character in it", async () => {
      const { app, admin, otherCompanyId } = context();
      const [nameField] = Object.keys(list.created);

      for (const body of [{}, { isActive: "no" }, { id: 5 }, { companyId: otherCompanyId }, { createdBy: 1 }, { [nameField!]: "  " }, { [nameField!]: "a\u0000b" }]) {
        const response = await patchJson(app, `${list.path}/${row.id}`, body, admin);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(await response.json()).toEqual({ error: "bad_request" });
      }
      expect(await listOf(admin)).toContainEqual(row);
    });

    it.each(list.names)("refuses a %s that is empty to the eye or has the NUL character in it, in a new row and in a change", async (field) => {
      const { app, admin } = context();
      const before = await listOf(admin);

      for (const name of [...UNSEEN_NAMES, ...NUL_NAMES]) {
        for (const response of [await postJson(app, list.path, { ...another(), [field]: name }, admin), await patchJson(app, `${list.path}/${row.id}`, { [field]: name }, admin)]) {
          expect(await response.json(), codePoints(name)).toEqual({ error: "bad_request" });
          expect(response.status, codePoints(name)).toBe(400);
        }
      }
      expect(await listOf(admin)).toEqual(before);
    });

    it("refuses an unknown value of ?active", async () => {
      const { app, admin } = context();

      const response = await get(app, `${list.path}?active=yes`, admin);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
    });
  });
}
