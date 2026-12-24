import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedCompanyDefaults } from "../src/accounts.js";
import { get, patchJson, postJson, signInAs } from "./helpers/http.js";
import { NUL_NAMES, UNSEEN_NAMES, codePoints } from "./helpers/names.js";
import { describePlainList, type PlainList } from "./helpers/plain-list.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const ADMIN = 1001;
const OWNER = 1002;
const DRIVER = 1003;
const OFFICE = 1004;
const OTHER_ADMIN = 2001;

type Settings = {
  allowDriver: boolean;
  allowOwner: boolean;
  scopeTrip: boolean;
  scopeTruck: boolean;
  scopeCompany: boolean;
  proof: string;
  hasFuelFields: boolean;
  hasLoadField: boolean;
  driverMode: string;
  countries: string[];
  noteRequired: boolean;
};
type Category = Settings & { id: number; parentId: number | null; nameRu: string; nameUz: string; systemCode: string | null; isActive: boolean };
type Node = Category & { subcategories: Category[] };

/** who, scope and the rest of a seeded category, in short: "driver+owner", "trip+truck", proof, "fuel"/"load"/"". */
const settings = (who: string, scope: string, proof: string, extra = ""): Settings => ({
  allowDriver: who.includes("driver"),
  allowOwner: who.includes("owner"),
  scopeTrip: scope.includes("trip"),
  scopeTruck: scope.includes("truck"),
  scopeCompany: scope.includes("company"),
  proof,
  hasFuelFields: extra === "fuel",
  hasLoadField: extra === "load",
  driverMode: "wallet",
  countries: [],
  noteRequired: false,
});

/** The starting set of a company, in the order of the list. */
const SEED: Array<{ ru: string; uz: string; settings: Settings; systemCode: string | null; subs: Array<[string, string]> }> = [
  { ru: "Топливо", uz: "Yoqilgʻi", settings: settings("driver+owner", "trip+truck", "photo_or_video", "fuel"), systemCode: null, subs: [["Дизель", "Dizel"], ["AdBlue", "AdBlue"]] },
  {
    ru: "Ремонт",
    uz: "Taʼmirlash",
    settings: settings("driver+owner", "trip+truck", "photo"),
    systemCode: null,
    subs: [["Двигатель", "Dvigatel"], ["Ходовая", "Yurish qismi"], ["Тормоза", "Tormozlar"], ["Электрика", "Elektr jihozlari"], ["Кузов и прицеп", "Kuzov va tirkama"]],
  },
  { ru: "Шины", uz: "Shinalar", settings: settings("driver+owner", "trip+truck", "photo"), systemCode: null, subs: [] },
  { ru: "Масло и фильтры", uz: "Moy va filtrlar", settings: settings("driver+owner", "trip+truck", "photo"), systemCode: null, subs: [] },
  { ru: "Дорога и граница", uz: "Yoʻl va chegara", settings: settings("driver+owner", "trip", "none"), systemCode: null, subs: [["Платные дороги", "Pullik yoʻllar"], ["Граница", "Chegara"], ["Стоянка", "Avtoturargoh"]] },
  { ru: "Питание", uz: "Ovqatlanish", settings: settings("driver", "trip", "none"), systemCode: null, subs: [] },
  { ru: "Страховка", uz: "Sugʻurta", settings: settings("owner", "truck", "none"), systemCode: null, subs: [] },
  { ru: "Комиссия диспетчера", uz: "Dispetcher komissiyasi", settings: settings("driver+owner", "trip", "none", "load"), systemCode: null, subs: [] },
  { ru: "Штрафы", uz: "Jarimalar", settings: settings("driver+owner", "trip+truck", "photo"), systemCode: null, subs: [] },
  { ru: "Связь и офис", uz: "Aloqa va ofis", settings: settings("owner", "company", "none"), systemCode: null, subs: [] },
  { ru: "Зарплата", uz: "Ish haqi", settings: settings("", "trip", "none"), systemCode: "salary", subs: [] },
  { ru: "Другое", uz: "Boshqa", settings: settings("driver+owner", "trip+truck+company", "none"), systemCode: "other", subs: [] },
];

const INCOME_TYPES: PlainList = {
  path: "/api/income-types",
  plural: "incomeTypes",
  singular: "incomeType",
  table: "income_types",
  names: ["nameRu", "nameUz"],
  create: { nameRu: " Возврат ", nameUz: " Qaytarim " },
  created: { nameRu: "Возврат", nameUz: "Qaytarim", isActive: true },
  change: { nameRu: "Возврат поставщика", nameUz: "Taʼminotchi qaytarimi" },
  bad: [
    {},
    { nameRu: "Аванс" },
    { nameUz: "Avans" },
    { nameRu: "", nameUz: "Avans" },
    { nameRu: "Аванс", nameUz: "   " },
    { nameRu: "x".repeat(101), nameUz: "Avans" },
    { nameRu: "Аванс", nameUz: "Avans", onecCode: "7" },
    // The NUL character: PostgreSQL keeps it in no text.
    { nameRu: "Ава\u0000нс", nameUz: "Avans" },
    { nameRu: "Аванс", nameUz: "Ava\u0000ns" },
  ],
};

describe("expense categories and income types", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let companyId: number;
  let otherCompanyId: number;
  let adminUserId: number;
  let admin: string;
  let owner: string;
  let driver: string;
  let office: string;
  let otherAdmin: string;

  const tree = async (cookie = admin, query = ""): Promise<Node[]> => {
    const response = await get(app, `/api/expense-categories${query}`, cookie);
    expect(response.status).toBe(200);
    return (await response.json()).categories;
  };
  const flat = async (cookie = admin): Promise<Category[]> => (await tree(cookie)).flatMap(({ subcategories, ...category }) => [category, ...subcategories]);
  const byName = async (nameRu: string, cookie = admin): Promise<Node> => (await tree(cookie)).find((item) => item.nameRu === nameRu)!;
  const add = async (body: Record<string, unknown>, cookie = admin): Promise<Category> => {
    const response = await postJson(app, "/api/expense-categories", body, cookie);
    expect(response.status).toBe(201);
    return (await response.json()).category;
  };
  const refused = async (response: Response, status: number, error: string) => {
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  };
  const history = (id: number) =>
    app.query<{ user_id: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null }>(
      "SELECT user_id, before, after FROM audit_log WHERE company_id = $1 AND table_name = 'expense_categories' AND row_id = $2 ORDER BY id",
      [companyId, String(id)],
    );

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    companyId = (await app.admin.createCompany("Fleet")).id;
    otherCompanyId = (await app.admin.createCompany("Other fleet")).id;
    adminUserId = (await app.admin.addMember(companyId, ADMIN, "Ibrohim", "admin")).userId;
    await app.admin.addMember(companyId, OWNER, "Akmal", "owner");
    await app.admin.addMember(companyId, DRIVER, "Sardor", "driver");
    await app.admin.addMember(companyId, OFFICE, "Dilnoza", "office");
    await app.admin.addMember(otherCompanyId, OTHER_ADMIN, "Admin Two", "admin");
    admin = await signInAs(app, ADMIN);
    owner = await signInAs(app, OWNER);
    driver = await signInAs(app, DRIVER);
    office = await signInAs(app, OFFICE);
    otherAdmin = await signInAs(app, OTHER_ADMIN);
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("the starting set of a new company", () => {
    it("is the twelve categories with their subcategories and settings, in order, the two system ones last", async () => {
      const categories = await tree();

      expect(
        categories.map(({ id: _id, isActive: _on, parentId: _top, subcategories, ...category }) => ({
          ...category,
          subs: subcategories.map((sub) => [sub.nameRu, sub.nameUz]),
        })),
      ).toEqual(SEED.map((item) => ({ nameRu: item.ru, nameUz: item.uz, ...item.settings, systemCode: item.systemCode, subs: item.subs })));
      expect(categories.every((category) => category.isActive && category.parentId === null)).toBe(true);
    });

    it("gives every subcategory the settings of its category, and no system code", async () => {
      for (const category of await tree()) {
        const { id, nameRu: _ru, nameUz: _uz, subcategories, parentId: _top, systemCode: _code, ...inherited } = category;
        for (const sub of subcategories) {
          expect(sub, `${category.nameRu} / ${sub.nameRu}`).toEqual({ ...inherited, id: expect.any(Number), parentId: id, nameRu: sub.nameRu, nameUz: sub.nameUz, systemCode: null });
        }
      }
    });

    it("has the two income types", async () => {
      const response = await get(app, "/api/income-types", admin);

      expect((await response.json()).incomeTypes).toEqual([
        { id: expect.any(Number), nameRu: "Наличные", nameUz: "Naqd pul", isActive: true },
        { id: expect.any(Number), nameRu: "Поступление на счёт", nameUz: "Hisob raqamiga tushum", isActive: true },
      ]);
    });

    it("names everything in Russian and in Uzbek written in Latin script", async () => {
      const incomeTypes: Array<{ nameRu: string; nameUz: string }> = (await (await get(app, "/api/income-types", admin)).json()).incomeTypes;

      for (const item of [...(await flat()), ...incomeTypes]) {
        // AdBlue is a trade name, the same in both.
        if (item.nameRu !== "AdBlue") expect(item.nameRu).toMatch(/^[А-Яа-яЁё ]+$/);
        expect(item.nameUz).toMatch(/^[A-Za-zʻʼ ]+$/);
      }
    });

    it("is the system's: nobody is named as its author, in the rows or in the history", async () => {
      expect(await app.query("SELECT DISTINCT created_by FROM expense_categories WHERE company_id = $1", [companyId])).toEqual([{ created_by: null }]);
      expect(await app.query("SELECT DISTINCT created_by FROM income_types WHERE company_id = $1", [companyId])).toEqual([{ created_by: null }]);
      const written = await app.query<{ table_name: string; n: number; users: number }>(
        `SELECT table_name, count(*)::int AS n, count(user_id)::int AS users FROM audit_log
          WHERE company_id = $1 AND table_name IN ('expense_categories', 'income_types') GROUP BY table_name ORDER BY table_name`,
        [companyId],
      );
      // 12 categories and 10 subcategories; 2 income types.
      expect(written).toEqual([
        { table_name: "expense_categories", n: 22, users: 0 },
        { table_name: "income_types", n: 2, users: 0 },
      ]);
    });

    it("is the same for every company, each with rows of its own", async () => {
      const mine = await flat();
      const theirs = await flat(otherAdmin);

      const names = (list: Category[]) => list.map((item) => item.nameRu);
      expect(names(theirs)).toEqual(names(mine));
      expect(theirs.map((item) => item.id).filter((id) => mine.some((item) => item.id === id))).toEqual([]);
    });

    it("is not given twice: seeding a company again changes nothing", async () => {
      // A company of its own: the other tests of this file change the lists of theirs.
      const fresh = (await app.admin.createCompany("Seeded once")).id;
      const snapshot = async () => ({
        categories: await app.query("SELECT * FROM expense_categories WHERE company_id = $1 ORDER BY id", [fresh]),
        incomeTypes: await app.query("SELECT * FROM income_types WHERE company_id = $1 ORDER BY id", [fresh]),
        history: (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1", [fresh]))[0]!.n,
      });
      const before = await snapshot();
      expect(before.categories).toHaveLength(22);
      expect(before.incomeTypes).toHaveLength(2);

      await seedCompanyDefaults(pool, fresh);
      await pool.query("SELECT seed_company_defaults($1)", [fresh]);

      expect(await snapshot()).toEqual(before);
    });

    it("is not given again to a company whose admin has switched off or renamed what it started with", async () => {
      const fresh = (await app.admin.createCompany("Changed its lists")).id;
      await pool.query("UPDATE expense_categories SET is_active = false WHERE company_id = $1 AND system_code IS NULL", [fresh]);
      await pool.query("UPDATE income_types SET is_active = false, name_ru = 'Старое' WHERE company_id = $1", [fresh]);

      await seedCompanyDefaults(pool, fresh);

      expect(await app.query("SELECT count(*)::int AS n FROM expense_categories WHERE company_id = $1", [fresh])).toEqual([{ n: 22 }]);
      expect(await app.query("SELECT name_ru, is_active FROM income_types WHERE company_id = $1", [fresh])).toEqual([
        { name_ru: "Старое", is_active: false },
        { name_ru: "Старое", is_active: false },
      ]);
    });

    it("fills only the list that is empty", async () => {
      const fresh = (await app.admin.createCompany("Half empty")).id;
      // What no application code does: the income types are gone, the categories are there.
      await pool.query("DELETE FROM income_types WHERE company_id = $1", [fresh]);

      await seedCompanyDefaults(pool, fresh);

      expect(await app.query("SELECT count(*)::int AS n FROM expense_categories WHERE company_id = $1", [fresh])).toEqual([{ n: 22 }]);
      expect(await app.query("SELECT name_ru FROM income_types WHERE company_id = $1 ORDER BY id", [fresh])).toEqual([{ name_ru: "Наличные" }, { name_ru: "Поступление на счёт" }]);
    });

    it("refuses a company that does not exist", async () => {
      await expect(seedCompanyDefaults(pool, 999999)).rejects.toMatchObject({ code: "23503" });
    });
  });

  describe("GET /api/expense-categories", () => {
    it("gives the admin and the owner the same tree", async () => {
      expect(await tree(owner)).toEqual(await tree(admin));
      expect(await tree(owner, "?active=1")).toEqual(await tree(admin, "?active=1"));
    });

    it.each([
      ["driver", () => driver],
      ["office", () => office],
    ])("gives a member with the role %s nothing, and lets them change nothing", async (_role, cookieOf) => {
      const cookie = cookieOf();
      const fuel = await byName("Топливо");
      const before = await tree();

      for (const response of [
        await get(app, "/api/expense-categories", cookie),
        await get(app, "/api/expense-categories?active=1", cookie),
        await postJson(app, "/api/expense-categories", { nameRu: "Мойка", nameUz: "Yuvish" }, cookie),
        await postJson(app, "/api/expense-categories", { nameRu: "Газ", nameUz: "Gaz", parentId: fuel.id }, cookie),
        await patchJson(app, `/api/expense-categories/${fuel.id}`, { isActive: false }, cookie),
        await postJson(app, "/api/expense-categories", { nonsense: true }, cookie),
      ]) {
        await refused(response, 403, "forbidden");
      }
      expect(await tree()).toEqual(before);
    });

    it("lets the owner read and change nothing", async () => {
      const fuel = await byName("Топливо");
      const before = await tree();

      for (const response of [
        await postJson(app, "/api/expense-categories", { nameRu: "Мойка", nameUz: "Yuvish" }, owner),
        await postJson(app, "/api/expense-categories", { nameRu: "Газ", nameUz: "Gaz", parentId: fuel.id }, owner),
        await patchJson(app, `/api/expense-categories/${fuel.id}`, { nameRu: "Горючее" }, owner),
        await patchJson(app, `/api/expense-categories/${fuel.id}`, { isActive: false }, owner),
      ]) {
        await refused(response, 403, "forbidden");
      }
      expect(await tree()).toEqual(before);
    });

    it("gives nothing to a request that is not signed in", async () => {
      const fuel = await byName("Топливо");

      await refused(await get(app, "/api/expense-categories"), 401, "unauthorized");
      await refused(await postJson(app, "/api/expense-categories", { nameRu: "Мойка", nameUz: "Yuvish" }), 401, "unauthorized");
      await refused(await patchJson(app, `/api/expense-categories/${fuel.id}`, { isActive: false }), 401, "unauthorized");
    });

    it("refuses an unknown value of ?active", async () => {
      await refused(await get(app, "/api/expense-categories?active=yes", admin), 400, "bad_request");
    });
  });

  describe("POST /api/expense-categories", () => {
    it("adds a category that a driver and an owner pick for a trip without proof, unless the request says otherwise", async () => {
      const category = await add({ nameRu: "  Мойка ", nameUz: " Yuvish  " });

      expect(category).toEqual({
        id: expect.any(Number),
        parentId: null,
        nameRu: "Мойка",
        nameUz: "Yuvish",
        ...settings("driver+owner", "trip", "none"),
        systemCode: null,
        isActive: true,
      });
      // After the starting set, before the two system categories.
      expect((await tree()).map((item) => item.nameRu).slice(-3)).toEqual(["Мойка", "Зарплата", "Другое"]);
      expect(await byName("Мойка")).toEqual({ ...category, subcategories: [] });
    });

    it("adds a category with every setting the request gives", async () => {
      const given = { ...settings("owner", "truck+company", "photo_or_video", "fuel"), hasLoadField: true };

      const category = await add({ nameRu: "Газ", nameUz: "Gaz", ...given });

      expect(category).toMatchObject(given);
      expect(await byName("Газ")).toMatchObject(given);
    });

    it("adds a subcategory under a category, with the settings of the category unless the request says otherwise", async () => {
      const repair = await byName("Ремонт");

      const inherited = await add({ nameRu: "Сцепление", nameUz: "Ilashish muftasi", parentId: repair.id });
      const own = await add({ nameRu: "Стекло", nameUz: "Oyna", parentId: repair.id, proof: "none", allowDriver: false });

      expect(inherited).toMatchObject({ parentId: repair.id, ...settings("driver+owner", "trip+truck", "photo"), systemCode: null, isActive: true });
      expect(own).toMatchObject({ parentId: repair.id, ...settings("owner", "trip+truck", "none") });
      expect((await byName("Ремонт")).subcategories.slice(-2)).toEqual([inherited, own]);
    });

    it("takes parentId null for a category", async () => {
      expect((await add({ nameRu: "Аренда", nameUz: "Ijara", parentId: null })).parentId).toBeNull();
    });

    it("refuses a third level: a subcategory has no subcategories", async () => {
      const diesel = (await byName("Топливо")).subcategories[0]!;
      const before = await tree();

      await refused(await postJson(app, "/api/expense-categories", { nameRu: "Зимний", nameUz: "Qishki", parentId: diesel.id }, admin), 409, "too_deep");

      expect(await tree()).toEqual(before);
    });

    it("refuses a subcategory under a system category: the system writes to the category itself", async () => {
      const before = await tree();
      const system = before.filter((item) => item.systemCode !== null);
      expect(system.map((item) => item.systemCode)).toEqual(["salary", "other"]);

      for (const parent of system) {
        await refused(await postJson(app, "/api/expense-categories", { nameRu: "Премия", nameUz: "Mukofot", parentId: parent.id }, admin), 409, "system_parent");
        // Whatever settings come with it.
        await refused(await postJson(app, "/api/expense-categories", { nameRu: "Премия", nameUz: "Mukofot", parentId: parent.id, allowOwner: true, scopeTruck: true }, admin), 409, "system_parent");
      }

      expect(await tree()).toEqual(before);
      // Said by the database too, should the code be passed by.
      for (const parent of system) {
        await expect(
          pool.query(
            `INSERT INTO expense_categories (company_id, parent_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company)
             VALUES ($1, $2, 'Премия', 'Mukofot', true, true, true, false, false)`,
            [companyId, parent.id],
          ),
        ).rejects.toMatchObject({ code: "23514", constraint: "expense_categories_system_parent" });
      }
      expect(await tree()).toEqual(before);
    });

    it("says not_found, not what the category is, for a system category of another company", async () => {
      const theirs = (await tree(otherAdmin)).find((item) => item.systemCode === "other")!;

      await refused(await postJson(app, "/api/expense-categories", { nameRu: "Премия", nameUz: "Mukofot", parentId: theirs.id }, admin), 404, "not_found");
    });

    it("refuses a parent that is not there, or is a category of another company", async () => {
      const theirs = await byName("Топливо", otherAdmin);
      const before = await tree(otherAdmin);

      await refused(await postJson(app, "/api/expense-categories", { nameRu: "Газ", nameUz: "Gaz", parentId: 999999 }, admin), 404, "not_found");
      await refused(await postJson(app, "/api/expense-categories", { nameRu: "Газ", nameUz: "Gaz", parentId: theirs.id }, admin), 404, "not_found");

      expect(await tree(otherAdmin)).toEqual(before);
    });

    it("refuses a category tied to nothing, and one nobody may pick", async () => {
      const road = await byName("Дорога и граница");
      const before = await tree();

      for (const body of [
        { nameRu: "Пусто", nameUz: "Boʻsh", scopeTrip: false },
        { nameRu: "Пусто", nameUz: "Boʻsh", scopeTrip: false, scopeTruck: false, scopeCompany: false },
        { nameRu: "Пусто", nameUz: "Boʻsh", allowDriver: false, allowOwner: false },
        // The category is tied to trips only: without the trip the subcategory is tied to nothing.
        { nameRu: "Пусто", nameUz: "Boʻsh", parentId: road.id, scopeTrip: false },
        { nameRu: "Пусто", nameUz: "Boʻsh", parentId: road.id, allowDriver: false, allowOwner: false },
      ]) {
        await refused(await postJson(app, "/api/expense-categories", body, admin), 400, "bad_request");
      }
      expect(await tree()).toEqual(before);
    });

    it.each([
      {},
      { nameRu: "Мойка" },
      { nameUz: "Yuvish" },
      { nameRu: "", nameUz: "Yuvish" },
      { nameRu: "   ", nameUz: "Yuvish" },
      { nameRu: "Мойка", nameUz: "   " },
      { nameRu: "x".repeat(101), nameUz: "Yuvish" },
      { nameRu: "Мойка", nameUz: "Yuvish", proof: "video" },
      { nameRu: "Мойка", nameUz: "Yuvish", allowDriver: "yes" },
      { nameRu: "Мойка", nameUz: "Yuvish", scopeTrip: 1 },
      { nameRu: "Мойка", nameUz: "Yuvish", parentId: "1" },
      { nameRu: "Мойка", nameUz: "Yuvish", parentId: 0 },
      // Integers to JSON, but beyond any id: the second is one more than the largest bigint.
      { nameRu: "Мойка", nameUz: "Yuvish", parentId: 1e30 },
      { nameRu: "Мойка", nameUz: "Yuvish", parentId: 2 ** 63 },
      // The NUL character: PostgreSQL keeps it in no text.
      { nameRu: "Мой\u0000ка", nameUz: "Yuvish" },
      { nameRu: "Мойка", nameUz: "Yu\u0000vish" },
      { nameRu: "Мойка", nameUz: "Yuvish", systemCode: "salary" },
      { nameRu: "Мойка", nameUz: "Yuvish", isActive: false },
      { nameRu: "Мойка", nameUz: "Yuvish", note: "free text" },
    ])("refuses %j", async (body) => {
      const before = await tree();

      await refused(await postJson(app, "/api/expense-categories", body, admin), 400, "bad_request");

      expect(await tree()).toEqual(before);
    });
  });

  describe("the names of a category", () => {
    it.each(["nameRu", "nameUz"])("refuses a %s that is empty to the eye or has the NUL character in it, in a new category, a new subcategory and a change", async (field) => {
      const fuel = await byName("Топливо");
      const before = await tree();

      for (const name of [...UNSEEN_NAMES, ...NUL_NAMES]) {
        for (const response of [
          await postJson(app, "/api/expense-categories", { nameRu: "Мойка", nameUz: "Yuvish", [field]: name }, admin),
          await postJson(app, "/api/expense-categories", { nameRu: "Газ", nameUz: "Gaz", parentId: fuel.id, [field]: name }, admin),
          await patchJson(app, `/api/expense-categories/${fuel.id}`, { [field]: name }, admin),
          await patchJson(app, `/api/expense-categories/${fuel.subcategories[0]!.id}`, { [field]: name }, admin),
        ]) {
          expect(await response.json(), codePoints(name)).toEqual({ error: "bad_request" });
          expect(response.status, codePoints(name)).toBe(400);
        }
      }
      expect(await tree()).toEqual(before);
    });

    it("stores a name without the blanks and the characters of no width around it", async () => {
      const category = await add({ nameRu: "\u{FEFF} Мойка кабины\u{200B}", nameUz: "\u{A0}Kabinani yuvish " });

      expect(category).toMatchObject({ nameRu: "Мойка кабины", nameUz: "Kabinani yuvish" });
    });
  });

  describe("PATCH /api/expense-categories/:id", () => {
    it("changes the names and every setting, of a category and of a subcategory", async () => {
      const category = await add({ nameRu: "Парковка", nameUz: "Parkovka" });
      const sub = await add({ nameRu: "Ночная", nameUz: "Tungi", parentId: category.id });
      const change = { nameRu: " Паркинг ", nameUz: " Parking ", ...settings("owner", "truck+company", "photo", "load"), hasFuelFields: true };

      for (const item of [category, sub]) {
        const response = await patchJson(app, `/api/expense-categories/${item.id}`, change, admin);

        expect(response.status).toBe(200);
        expect((await response.json()).category).toEqual({ ...item, ...change, nameRu: "Паркинг", nameUz: "Parking" });
      }
      const node = (await tree()).find((item) => item.id === category.id)!;
      expect(node).toEqual({ ...category, ...change, nameRu: "Паркинг", nameUz: "Parking", subcategories: [{ ...sub, ...change, nameRu: "Паркинг", nameUz: "Parking" }] });
    });

    it("changes one setting and leaves the others", async () => {
      const category = await add({ nameRu: "Весы", nameUz: "Tarozi", ...settings("driver+owner", "trip+truck", "photo") });

      const response = await patchJson(app, `/api/expense-categories/${category.id}`, { proof: "photo_or_video" }, admin);

      expect((await response.json()).category).toEqual({ ...category, proof: "photo_or_video" });
    });

    it("switches a category and a subcategory off and on; ?active=1 gives the tree of what is on", async () => {
      const on = await add({ nameRu: "Включена", nameUz: "Yoqilgan" });
      const onSubOn = await add({ nameRu: "Под включена", nameUz: "Ost yoqilgan", parentId: on.id });
      const onSubOff = await add({ nameRu: "Под выключена", nameUz: "Ost oʻchirilgan", parentId: on.id });
      const off = await add({ nameRu: "Выключена", nameUz: "Oʻchirilgan" });
      const offSub = await add({ nameRu: "Под выключенной", nameUz: "Oʻchirilgan ostida", parentId: off.id });

      for (const item of [onSubOff, off]) {
        const response = await patchJson(app, `/api/expense-categories/${item.id}`, { isActive: false }, admin);
        expect(response.status).toBe(200);
        expect((await response.json()).category).toEqual({ ...item, isActive: false });
      }

      // Everything is still in the full tree.
      const all = await tree();
      expect(all.find((item) => item.id === on.id)).toEqual({ ...on, subcategories: [onSubOn, { ...onSubOff, isActive: false }] });
      expect(all.find((item) => item.id === off.id)).toEqual({ ...off, isActive: false, subcategories: [offSub] });
      expect(await tree(admin, "?active=0")).toEqual(all);
      // The active tree: no category that is off (its subcategories go with it), no subcategory that is off.
      for (const cookie of [admin, owner]) {
        const active = await tree(cookie, "?active=1");
        expect(active.find((item) => item.id === on.id)).toEqual({ ...on, subcategories: [onSubOn] });
        expect(active.map((item) => item.id)).not.toContain(off.id);
        expect(active.flatMap((item) => item.subcategories).map((item) => item.id)).not.toContain(offSub.id);
        expect(active.every((item) => item.isActive && item.subcategories.every((sub) => sub.isActive))).toBe(true);
      }

      const back = await patchJson(app, `/api/expense-categories/${off.id}`, { isActive: true }, admin);
      expect((await back.json()).category).toEqual(off);
      expect((await tree(admin, "?active=1")).find((item) => item.id === off.id)).toEqual({ ...off, subcategories: [offSub] });
    });

    it("does not take parentId: the place of a row in the tree never changes", async () => {
      const repair = await byName("Ремонт");
      const tires = await byName("Шины");
      const brakes = repair.subcategories.find((item) => item.nameRu === "Тормоза")!;
      const before = await tree();

      for (const [id, parentId] of [[tires.id, repair.id], [brakes.id, tires.id], [brakes.id, null], [brakes.id, repair.id]] as const) {
        await refused(await patchJson(app, `/api/expense-categories/${id}`, { parentId }, admin), 400, "bad_request");
        await refused(await patchJson(app, `/api/expense-categories/${id}`, { nameRu: "Переехала", parentId }, admin), 400, "bad_request");
      }
      expect(await tree()).toEqual(before);
    });

    it.each(["Зарплата", "Другое"])("refuses to switch off the system category %s", async (nameRu) => {
      const category = await byName(nameRu);

      await refused(await patchJson(app, `/api/expense-categories/${category.id}`, { isActive: false }, admin), 409, "system_category");
      // Nothing of the refused change is kept, the new name sent with it included.
      await refused(await patchJson(app, `/api/expense-categories/${category.id}`, { nameRu: "Иное", isActive: false }, admin), 409, "system_category");

      expect(await byName(nameRu)).toEqual(category);
    });

    it("lets the names and the settings of a system category change, and its code stay", async () => {
      const other = await byName("Другое");

      const response = await patchJson(app, `/api/expense-categories/${other.id}`, { nameUz: "Boshqa xarajat", proof: "photo", isActive: true }, admin);

      expect(response.status).toBe(200);
      expect((await response.json()).category).toMatchObject({ nameUz: "Boshqa xarajat", proof: "photo", systemCode: "other", isActive: true });
      await refused(await patchJson(app, `/api/expense-categories/${other.id}`, { systemCode: null }, admin), 400, "bad_request");
      await patchJson(app, `/api/expense-categories/${other.id}`, { nameUz: "Boshqa", proof: "none" }, admin);
    });

    it("lets nobody pick the salary, and refuses that for any other category, the system's 'other' included", async () => {
      const salary = await byName("Зарплата");
      const other = await byName("Другое");
      const food = await byName("Питание");

      // The salary is already picked by nobody; it can be changed and stay so.
      const response = await patchJson(app, `/api/expense-categories/${salary.id}`, { scopeTruck: true, allowDriver: false, allowOwner: false }, admin);
      expect(response.status).toBe(200);
      expect((await response.json()).category).toMatchObject({ allowDriver: false, allowOwner: false, scopeTruck: true });
      await patchJson(app, `/api/expense-categories/${salary.id}`, { scopeTruck: false }, admin);

      await refused(await patchJson(app, `/api/expense-categories/${other.id}`, { allowDriver: false, allowOwner: false }, admin), 400, "bad_request");
      // Only the driver picks food: without the driver nobody does.
      await refused(await patchJson(app, `/api/expense-categories/${food.id}`, { allowDriver: false }, admin), 400, "bad_request");
      expect(await byName("Другое")).toEqual(other);
      expect(await byName("Питание")).toEqual(food);
    });

    it("refuses to leave a category tied to nothing", async () => {
      const food = await byName("Питание");
      const salary = await byName("Зарплата");

      // Both are tied to trips only.
      for (const id of [food.id, salary.id]) {
        await refused(await patchJson(app, `/api/expense-categories/${id}`, { scopeTrip: false }, admin), 400, "bad_request");
      }
      expect(await byName("Питание")).toEqual(food);
      // With another tie in the same request it is a move, not a loss.
      const moved = await patchJson(app, `/api/expense-categories/${food.id}`, { scopeTrip: false, scopeCompany: true }, admin);
      expect(moved.status).toBe(200);
      await patchJson(app, `/api/expense-categories/${food.id}`, { scopeTrip: true, scopeCompany: false }, admin);
    });

    it("answers not_found for a category of another company, which stays as it was", async () => {
      const theirs = await byName("Топливо", otherAdmin);
      const theirSalary = await byName("Зарплата", otherAdmin);
      const before = await tree(otherAdmin);

      for (const body of [{ nameRu: "Чужое" }, { isActive: false }, { proof: "none" }, { scopeTrip: false, scopeTruck: false }]) {
        await refused(await patchJson(app, `/api/expense-categories/${theirs.id}`, body, admin), 404, "not_found");
      }
      // Not even what is wrong with the request is told about a row of another company.
      await refused(await patchJson(app, `/api/expense-categories/${theirSalary.id}`, { isActive: false }, admin), 404, "not_found");
      await refused(await patchJson(app, "/api/expense-categories/999999", { isActive: false }, admin), 404, "not_found");

      expect(await tree(otherAdmin)).toEqual(before);
    });

    it("keeps the trees of two companies apart: what one adds the other never sees", async () => {
      const mine = await add({ nameRu: "Только наша", nameUz: "Faqat bizniki" });
      const theirs = await add({ nameRu: "Только их", nameUz: "Faqat ularniki" }, otherAdmin);

      expect((await flat()).map((item) => item.id)).not.toContain(theirs.id);
      expect((await flat(otherAdmin)).map((item) => item.id)).not.toContain(mine.id);
      expect(await app.query("SELECT company_id::int AS company_id FROM expense_categories WHERE id = ANY($1) ORDER BY id", [[mine.id, theirs.id]])).toEqual([
        { company_id: companyId },
        { company_id: otherCompanyId },
      ]);
    });

    it.each([{}, { nameRu: "" }, { nameUz: "  " }, { nameRu: "Ши\u0000ны" }, { nameUz: "Shi\u0000nalar" }, { proof: "video" }, { isActive: "no" }, { hasFuelFields: 1 }, { id: 5 }, { companyId: 2 }, { createdBy: 1 }])(
      "refuses the change %j",
      async (body) => {
        const tires = await byName("Шины");

        await refused(await patchJson(app, `/api/expense-categories/${tires.id}`, body, admin), 400, "bad_request");

        expect(await byName("Шины")).toEqual(tires);
      },
    );

    it("refuses what is not an id, and has no way to delete", async () => {
      const tires = await byName("Шины");

      for (const id of ["abc", "0", "-1"]) {
        await refused(await patchJson(app, `/api/expense-categories/${id}`, { isActive: false }, admin), 400, "bad_request");
      }
      const response = await fetch(`${app.baseUrl}/api/expense-categories/${tires.id}`, { method: "DELETE", headers: { cookie: admin } });
      expect(response.status).toBe(404);
      expect(await byName("Шины")).toEqual(tires);
    });
  });

  describe("the history of changes", () => {
    it("names the admin who added a category and a subcategory, and who changed and switched them off", async () => {
      const category = await add({ nameRu: "История", nameUz: "Tarix" });
      const sub = await add({ nameRu: "Глава", nameUz: "Bob", parentId: category.id });
      await patchJson(app, `/api/expense-categories/${category.id}`, { proof: "photo" }, admin);
      await patchJson(app, `/api/expense-categories/${sub.id}`, { isActive: false }, admin);

      const ofCategory = await history(category.id);
      const ofSub = await history(sub.id);

      expect(ofCategory.map((row) => row.user_id)).toEqual([String(adminUserId), String(adminUserId)]);
      expect(ofCategory[0]).toMatchObject({ before: null, after: { company_id: companyId, parent_id: null, name_ru: "История", created_by: adminUserId } });
      expect(ofCategory[1]).toMatchObject({ before: { proof: "none" }, after: { proof: "photo" } });
      expect(ofSub.map((row) => row.user_id)).toEqual([String(adminUserId), String(adminUserId)]);
      expect(ofSub[0]).toMatchObject({ before: null, after: { parent_id: category.id, created_by: adminUserId } });
      expect(ofSub[1]).toMatchObject({ before: { is_active: true }, after: { is_active: false } });
    });

    it("keeps nothing of a change that changed nothing, or of one that was refused", async () => {
      const tires = await byName("Шины");
      const before = await history(tires.id);

      expect((await patchJson(app, `/api/expense-categories/${tires.id}`, { nameRu: "Шины", proof: "photo" }, admin)).status).toBe(200);
      await patchJson(app, `/api/expense-categories/${tires.id}`, { nameRu: "Колёса", scopeTrip: false, scopeTruck: false }, admin);

      expect(await history(tires.id)).toEqual(before);
    });
  });

  describePlainList(INCOME_TYPES, () => ({ app, companyId, otherCompanyId, adminUserId, admin, owner, driver, office, otherAdmin }));
});
