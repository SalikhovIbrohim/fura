import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTransaction } from "../src/db.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const FOREIGN_KEY = "23503";
const UNIQUE = "23505";
const CHECK = "23514";
const NOT_NULL = "23502";
const LOCK_NOT_AVAILABLE = "55P03";

/** What the database itself refuses in the reference lists, whatever the code above it does. */
describe("the database of the reference lists", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let firstId: number;
  let secondId: number;
  let adminUserId: number;
  let driverUserId: number;
  let outsiderUserId: number;

  /** The code and the constraint of the refusal, or "accepted". */
  const rejected = async (sql: string, params: unknown[] = [], db: pg.Pool | pg.PoolClient = pool) => {
    try {
      await db.query(sql, params);
    } catch (error) {
      return { code: (error as { code?: string }).code, constraint: (error as { constraint?: string }).constraint };
    }
    return { code: "accepted", constraint: undefined };
  };
  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query<{ id: string }>(sql, params)).rows[0]!.id);

  /** A category (or, with a parent, a subcategory) written straight into the table. */
  const CATEGORY = "INSERT INTO expense_categories (company_id, parent_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company)";
  const category = (companyId: number, parentId: number | null, name = "Категория") =>
    idOf(`${CATEGORY} VALUES ($1, $2, $3, 'Toifa', true, true, true, false, false) RETURNING id`, [companyId, parentId, name]);
  const seeded = (companyId: number, nameRu: string) => idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = $2", [companyId, nameRu]);
  /** Rows that hang on a subcategory: the third level that must never exist. */
  const thirdLevel = async () =>
    (
      await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM expense_categories c JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id WHERE p.parent_id IS NOT NULL",
      )
    ).rows[0]!.n;

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    firstId = (await app.admin.createCompany("First")).id;
    secondId = (await app.admin.createCompany("Second")).id;
    adminUserId = (await app.admin.addMember(firstId, 1001, "Admin One", "admin")).userId;
    driverUserId = (await app.admin.addMember(firstId, 1002, "Driver One", "driver")).userId;
    outsiderUserId = (await app.admin.addMember(secondId, 2001, "Driver Two", "driver")).userId;
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("every reference table", () => {
    const TABLES = ["trucks", "drivers", "clients", "cities", "expense_categories", "income_types"];
    const INSERTS: Record<string, { columns: string; values: string }> = {
      trucks: { columns: "plate, trailer_type", values: "'90 A 900 AA', 'tent'" },
      drivers: { columns: "name", values: "'Driver'" },
      clients: { columns: "name", values: "'Client'" },
      cities: { columns: "name_ru, name_uz", values: "'Город', 'Shahar'" },
      expense_categories: { columns: "name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company", values: "'Категория', 'Toifa', true, true, true, false, false" },
      income_types: { columns: "name_ru, name_uz", values: "'Тип', 'Tur'" },
    };

    it.each(TABLES)("%s has UNIQUE (company_id, id), for the composite foreign keys of the tables to come", async (table) => {
      const rows = await pool.query(
        `SELECT 1 FROM pg_constraint c
          WHERE c.conrelid = $1::regclass AND c.contype = 'u'
            AND (SELECT array_agg(a.attname::text ORDER BY k.position)
                   FROM unnest(c.conkey) WITH ORDINALITY AS k (attnum, position)
                   JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) = ARRAY['company_id', 'id']`,
        [table],
      );

      expect(rows.rowCount).toBe(1);
    });

    it.each(TABLES)("%s refuses a row of no company, of a company that is not there, and an author from another company", async (table) => {
      const { columns, values } = INSERTS[table]!;

      expect((await rejected(`INSERT INTO ${table} (company_id, ${columns}) VALUES (NULL, ${values})`)).code).toBe(NOT_NULL);
      expect((await rejected(`INSERT INTO ${table} (company_id, ${columns}) VALUES (999999, ${values})`)).code).toBe(FOREIGN_KEY);
      // A real user, but a member of the other company.
      expect((await rejected(`INSERT INTO ${table} (company_id, created_by, ${columns}) VALUES ($1, $2, ${values})`, [firstId, outsiderUserId])).code).toBe(FOREIGN_KEY);
      expect((await rejected(`INSERT INTO ${table} (company_id, created_by, ${columns}) VALUES ($1, $2, ${values})`, [firstId, adminUserId])).code).toBe("accepted");
    });

    it.each(TABLES)("%s writes its changes into the history, with the user of the transaction", async (table) => {
      const { columns, values } = INSERTS[table]!;
      const id = await withTransaction(pool, adminUserId, async (client) => {
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO ${table} (company_id, ${columns}) VALUES ($1, ${values.replace("'90 A 900 AA'", "'90 A 901 AA'")}) RETURNING id`,
          [firstId],
        );
        return inserted.rows[0]!.id;
      });
      await withTransaction(pool, driverUserId, (client) => client.query(`UPDATE ${table} SET is_active = false WHERE id = $1`, [id]));
      // Outside a transaction that names anyone: the system.
      await pool.query(`UPDATE ${table} SET is_active = true WHERE id = $1`, [id]);

      const rows = await pool.query("SELECT company_id::int AS company_id, user_id::int AS user_id, before, after FROM audit_log WHERE table_name = $1 AND row_id = $2 ORDER BY id", [table, id]);

      expect(rows.rows).toHaveLength(3);
      expect(rows.rows[0]).toMatchObject({ company_id: firstId, user_id: adminUserId, before: null, after: { id: Number(id), is_active: true } });
      expect(rows.rows[1]).toMatchObject({ user_id: driverUserId, before: { is_active: true }, after: { is_active: false } });
      expect(rows.rows[2]).toMatchObject({ user_id: null, before: { is_active: false }, after: { is_active: true } });
    });

    it.each(TABLES)("%s refuses a change by a user who is not a member of the company it changes", async (table) => {
      const { columns, values } = INSERTS[table]!;

      await expect(
        withTransaction(pool, outsiderUserId, (client) =>
          client.query(`INSERT INTO ${table} (company_id, ${columns}) VALUES ($1, ${values.replace("'90 A 900 AA'", "'90 A 902 AA'")})`, [firstId]),
        ),
      ).rejects.toMatchObject({ code: FOREIGN_KEY });
    });
  });

  describe("trucks", () => {
    it("refuses a second truck with the plate of another, also when only the case or the spaces around differ", async () => {
      await pool.query("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 a 123 bc', 'tent')", [firstId]);

      for (const plate of ["01 a 123 bc", "01 A 123 BC", "01 A 123 bc", "  01 a 123 BC\t"]) {
        expect(await rejected("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'ref')", [firstId, plate]), plate).toEqual({
          code: UNIQUE,
          constraint: "trucks_plate_key",
        });
      }
      // By renaming another truck too.
      const other = await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 124 BC', 'tent') RETURNING id", [firstId]);
      expect(await rejected("UPDATE trucks SET plate = '01 A 123 BC' WHERE id = $1", [other])).toEqual({ code: UNIQUE, constraint: "trucks_plate_key" });
      // Another company may have a truck with that plate.
      expect((await rejected("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent')", [secondId])).code).toBe("accepted");
    });

    it("takes a plate for the same whatever blanks stand in it and whatever the case of its letters", async () => {
      await pool.query("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '05 B 555 BB', 'tent')", [firstId]);

      const same = ["05  B 555 BB", "05b555bb", "05B555BB", "0 5 B 5 5 5 B B", "05\tB\n555\rBB", "05\u{A0}B\u{A0}555\u{A0}BB", "05\u{2009}B\u{202F}555\u{3000}BB", "05\u{200B}B\u{200D}555\u{2060}BB\u{FEFF}"];
      for (const plate of same) {
        expect(await rejected("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'ref')", [firstId, plate]), JSON.stringify(plate)).toEqual({
          code: UNIQUE,
          constraint: "trucks_plate_key",
        });
      }
      const other = await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '05 B 556 BB', 'tent') RETURNING id", [firstId]);
      expect(await rejected("UPDATE trucks SET plate = '05b 555bb' WHERE id = $1", [other])).toEqual({ code: UNIQUE, constraint: "trucks_plate_key" });
      // A character that is seen makes another plate; and the plate is kept as it was typed.
      expect((await rejected("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '05-B-555-BB', 'tent')", [firstId])).code).toBe("accepted");
      expect((await rejected("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '05b555bb', 'tent')", [secondId])).code).toBe("accepted");
      expect((await pool.query("SELECT plate FROM trucks WHERE company_id = $1 AND plate ILIKE '05%' ORDER BY id", [firstId])).rows).toEqual([
        { plate: "05 B 555 BB" },
        { plate: "05 B 556 BB" },
        { plate: "05-B-555-BB" },
      ]);
    });

    it("refuses a trailer that is neither a tent nor a refrigerator, a truck without one, and a blank plate", async () => {
      expect((await rejected("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '02 A 222 AA', 'flatbed')", [firstId])).code).toBe(CHECK);
      expect((await rejected("INSERT INTO trucks (company_id, plate) VALUES ($1, '02 A 222 AA')", [firstId])).code).toBe(NOT_NULL);
      expect((await rejected("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '   ', 'tent')", [firstId])).code).toBe(CHECK);
      expect((await rejected("INSERT INTO trucks (company_id, trailer_type) VALUES ($1, 'tent')", [firstId])).code).toBe(NOT_NULL);
      expect((await rejected("UPDATE trucks SET trailer_type = 'open' WHERE company_id = $1", [firstId])).code).toBe(CHECK);
    });

    it("has no driver on a truck and no truck on a driver: a trip is what joins them", async () => {
      const columns = async (table: string) =>
        (await pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY column_name", [table])).rows.map(
          (row) => row.column_name,
        );

      expect(await columns("trucks")).toEqual([
        "company_id", "created_at", "created_by", "fridge_tank_liters", "id", "inspection_until", "insurance_until", "is_active", "make", "norm_l_100km", "onec_code", "plate", "tank_liters",
        "telegram_thread_id", "trailer_type", "year",
      ]);
      expect(await columns("drivers")).toEqual(["company_id", "created_at", "created_by", "default_salary_minor", "id", "is_active", "name", "onec_code", "phone", "user_id"]);
    });
  });

  describe("drivers", () => {
    it("refuses a second card for one membership", async () => {
      await pool.query("INSERT INTO drivers (company_id, name, user_id) VALUES ($1, 'Card one', $2)", [firstId, driverUserId]);

      expect(await rejected("INSERT INTO drivers (company_id, name, user_id) VALUES ($1, 'Card two', $2)", [firstId, driverUserId])).toEqual({
        code: UNIQUE,
        constraint: "drivers_member_key",
      });
      // By linking a card that is there already, too.
      const loose = await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, 'Loose card') RETURNING id", [firstId]);
      expect(await rejected("UPDATE drivers SET user_id = $2 WHERE id = $1", [loose, driverUserId])).toEqual({ code: UNIQUE, constraint: "drivers_member_key" });
    });

    it("lets any number of cards go without an account", async () => {
      for (const name of ["No account one", "No account two", "No account three"]) {
        expect((await rejected("INSERT INTO drivers (company_id, name) VALUES ($1, $2)", [firstId, name])).code).toBe("accepted");
      }
    });

    it("refuses a card linked to a membership of another company, or to nobody's", async () => {
      // A real user and a real company, but not together.
      expect(await rejected("INSERT INTO drivers (company_id, name, user_id) VALUES ($1, 'Foreign', $2)", [firstId, outsiderUserId])).toEqual({
        code: FOREIGN_KEY,
        constraint: "drivers_member_fkey",
      });
      expect((await rejected("INSERT INTO drivers (company_id, name, user_id) VALUES ($1, 'Nobody', 999999)", [firstId])).code).toBe(FOREIGN_KEY);
      // Together, it is accepted; and the card cannot be moved to the other company afterwards.
      const card = await idOf("INSERT INTO drivers (company_id, name, user_id) VALUES ($1, 'Theirs', $2) RETURNING id", [secondId, outsiderUserId]);
      expect((await rejected("UPDATE drivers SET company_id = $2 WHERE id = $1", [card, firstId])).code).toBe(FOREIGN_KEY);
      // Nor can an existing card of the first company take the other company's member.
      const mine = await idOf("INSERT INTO drivers (company_id, name) VALUES ($1, 'Mine') RETURNING id", [firstId]);
      expect(await rejected("UPDATE drivers SET user_id = $2 WHERE id = $1", [mine, outsiderUserId])).toEqual({ code: FOREIGN_KEY, constraint: "drivers_member_fkey" });
    });

    it("lets one person have a card in each company they are a member of", async () => {
      // The driver of the first company also drives for the second.
      await app.admin.addMember(secondId, 1002, "Driver One there", "driver");

      expect((await rejected("INSERT INTO drivers (company_id, name, user_id) VALUES ($1, 'Second job', $2)", [secondId, driverUserId])).code).toBe("accepted");
    });

    it("refuses a negative salary, a blank name and a blank phone", async () => {
      expect((await rejected("INSERT INTO drivers (company_id, name, default_salary_minor) VALUES ($1, 'A', -1)", [firstId])).code).toBe(CHECK);
      expect((await rejected("INSERT INTO drivers (company_id, name) VALUES ($1, '  ')", [firstId])).code).toBe(CHECK);
      expect((await rejected("INSERT INTO drivers (company_id) VALUES ($1)", [firstId])).code).toBe(NOT_NULL);
      expect((await rejected("INSERT INTO drivers (company_id, name, phone) VALUES ($1, 'A', ' ')", [firstId])).code).toBe(CHECK);
      expect((await rejected("UPDATE drivers SET default_salary_minor = -100 WHERE company_id = $1", [firstId])).code).toBe(CHECK);
    });

    it("keeps a salary beyond 2^53 cents exact, and hands it to the server as text", async () => {
      const card = await idOf("INSERT INTO drivers (company_id, name, default_salary_minor) VALUES ($1, 'Exact', '9007199254740993') RETURNING id", [firstId]);

      expect((await pool.query("SELECT default_salary_minor FROM drivers WHERE id = $1", [card])).rows).toEqual([{ default_salary_minor: "9007199254740993" }]);
    });
  });

  describe("clients, cities and income types", () => {
    it("refuse a blank name, and a row without one", async () => {
      expect((await rejected("INSERT INTO clients (company_id, name) VALUES ($1, ' ')", [firstId])).code).toBe(CHECK);
      expect((await rejected("INSERT INTO clients (company_id) VALUES ($1)", [firstId])).code).toBe(NOT_NULL);
      expect((await rejected("INSERT INTO clients (company_id, name, phone) VALUES ($1, 'A', '')", [firstId])).code).toBe(CHECK);
      for (const table of ["cities", "income_types"]) {
        expect((await rejected(`INSERT INTO ${table} (company_id, name_ru, name_uz) VALUES ($1, ' ', 'Nom')`, [firstId])).code, table).toBe(CHECK);
        expect((await rejected(`INSERT INTO ${table} (company_id, name_ru, name_uz) VALUES ($1, 'Имя', '')`, [firstId])).code, table).toBe(CHECK);
        expect((await rejected(`INSERT INTO ${table} (company_id, name_ru) VALUES ($1, 'Имя')`, [firstId])).code, table).toBe(NOT_NULL);
        expect((await rejected(`INSERT INTO ${table} (company_id, name_uz) VALUES ($1, 'Nom')`, [firstId])).code, table).toBe(NOT_NULL);
      }
    });
  });

  describe("expense categories: exactly two levels", () => {
    it("refuses a third level by insert", async () => {
      const top = await category(firstId, null);
      const sub = await category(firstId, top);

      expect(await rejected(`${CATEGORY} VALUES ($1, $2, 'Третий уровень', 'Uchinchi daraja', true, true, true, false, false)`, [firstId, sub])).toEqual({
        code: CHECK,
        constraint: "expense_categories_two_levels",
      });
      // Under a subcategory of the starting set as well.
      expect((await rejected(`${CATEGORY} VALUES ($1, $2, 'Зимний', 'Qishki', true, true, true, false, false)`, [firstId, await seeded(firstId, "Дизель")])).constraint).toBe(
        "expense_categories_two_levels",
      );
      expect(await thirdLevel()).toBe(0);
    });

    it("refuses a third level by an update of parent_id: the parent of a row never changes", async () => {
      const first = await category(firstId, null);
      const second = await category(firstId, null);
      const subOfFirst = await category(firstId, first);
      const subOfSecond = await category(firstId, second);
      const fixed = { code: CHECK, constraint: "expense_categories_parent_fixed" };

      // A subcategory under another subcategory: three levels.
      expect(await rejected("UPDATE expense_categories SET parent_id = $2 WHERE id = $1", [subOfFirst, subOfSecond])).toEqual(fixed);
      // A category that has subcategories under another category: its subcategories would be the third level.
      expect(await rejected("UPDATE expense_categories SET parent_id = $2 WHERE id = $1", [first, second])).toEqual(fixed);
      // Any other move, though it would keep two levels: to another category, up to the top, down from the top.
      expect(await rejected("UPDATE expense_categories SET parent_id = $2 WHERE id = $1", [subOfFirst, second])).toEqual(fixed);
      expect(await rejected("UPDATE expense_categories SET parent_id = NULL WHERE id = $1", [subOfFirst])).toEqual(fixed);
      expect(await rejected("UPDATE expense_categories SET parent_id = $2 WHERE id = $1", [await category(firstId, null), second])).toEqual(fixed);
      // Together with other columns too; and an update that leaves the parent alone goes through.
      expect(await rejected("UPDATE expense_categories SET name_ru = 'Новое имя', parent_id = $2 WHERE id = $1", [subOfFirst, second])).toEqual(fixed);
      expect((await rejected("UPDATE expense_categories SET name_ru = 'Новое имя', parent_id = $2 WHERE id = $1", [subOfFirst, first])).code).toBe("accepted");
      expect(await thirdLevel()).toBe(0);
    });

    it("refuses a third level by two inserts at the same moment", async () => {
      const top = await category(firstId, null);
      // A gate for this test alone: the racing insert below stops at it after the rule of two levels has looked at
      // its parent (triggers fire in the order of their names) and before the foreign key does.
      const GATE = 730_2004;
      await pool.query(`
        CREATE FUNCTION test_gate() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(${GATE});
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER zz_test_gate BEFORE INSERT ON expense_categories
          FOR EACH ROW WHEN (NEW.name_ru = 'Гонка') EXECUTE FUNCTION test_gate()`);
      const one = await pool.connect();
      const two = await pool.connect();
      const gate = await pool.connect();
      try {
        // The first transaction adds a subcategory and does not commit yet.
        await one.query("BEGIN");
        const pending = Number(
          (await one.query<{ id: string }>(`${CATEGORY} VALUES ($1, $2, 'Ждёт', 'Kutmoqda', true, true, true, false, false) RETURNING id`, [firstId, top])).rows[0]!.id,
        );

        // While it is open, the category it hangs on is locked: nobody changes that row under it.
        expect((await rejected("SELECT 1 FROM expense_categories WHERE id = $1 FOR UPDATE NOWAIT", [top], two)).code).toBe(LOCK_NOT_AVAILABLE);
        // But another subcategory of the same category is not held up.
        expect((await rejected(`${CATEGORY} VALUES ($1, $2, 'Рядом', 'Yonida', true, true, true, false, false)`, [firstId, top], two)).code).toBe("accepted");

        // The second transaction hangs a row on the subcategory that is not committed yet. Its parent cannot be seen,
        // so nothing can be checked about it. Were that left to the foreign key, the insert would wait at the gate,
        // the first transaction would commit, the foreign key would then find the parent, and a third level would be
        // there. The rule refuses it at once instead.
        await gate.query("SELECT pg_advisory_lock($1)", [GATE]);
        const racing = rejected(`${CATEGORY} VALUES ($1, $2, 'Гонка', 'Poyga', true, true, true, false, false)`, [firstId, pending], two);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await one.query("COMMIT");
        await gate.query("SELECT pg_advisory_unlock($1)", [GATE]);
        expect(await racing).toEqual({ code: FOREIGN_KEY, constraint: "expense_categories_parent_fkey" });

        // Once the subcategory is committed, the refusal is the rule of two levels itself, gate or no gate.
        for (const name of ["Гонка", "После"]) {
          expect(await rejected(`${CATEGORY} VALUES ($1, $2, $3, 'Keyin', true, true, true, false, false)`, [firstId, pending, name], two)).toEqual({
            code: CHECK,
            constraint: "expense_categories_two_levels",
          });
        }
      } finally {
        await one.query("ROLLBACK").catch(() => {});
        await gate.query("SELECT pg_advisory_unlock_all()").catch(() => {});
        one.release();
        two.release();
        gate.release();
        await pool.query("DROP TRIGGER zz_test_gate ON expense_categories; DROP FUNCTION test_gate()");
      }
      expect(await thirdLevel()).toBe(0);
    });

    it("refuses a third level whichever of many inserts at once comes first", async () => {
      const top = await category(firstId, null);
      const subs = await Promise.all(Array.from({ length: 6 }, (_unused, index) => category(firstId, top, `Под ${index}`)));

      // Each subcategory gets a row hung on it while more subcategories are added beside it.
      const outcomes = await Promise.all([
        ...subs.map((sub) => rejected(`${CATEGORY} VALUES ($1, $2, 'Глубже', 'Chuqurroq', true, true, true, false, false)`, [firstId, sub])),
        ...subs.map((_sub, index) => rejected(`${CATEGORY} VALUES ($1, $2, $3, 'Yana', true, true, true, false, false)`, [firstId, top, `Ещё ${index}`])),
      ]);

      expect(outcomes.slice(0, 6).map((outcome) => outcome.constraint)).toEqual(Array(6).fill("expense_categories_two_levels"));
      expect(outcomes.slice(6).map((outcome) => outcome.code)).toEqual(Array(6).fill("accepted"));
      expect(await thirdLevel()).toBe(0);
    });

    it("refuses a parent in another company, a parent that is not there, and a row that is its own parent", async () => {
      const theirs = await category(secondId, null);
      const mine = await category(firstId, null);

      expect(await rejected(`${CATEGORY} VALUES ($1, $2, 'Чужая', 'Begona', true, true, true, false, false)`, [firstId, theirs])).toEqual({
        code: FOREIGN_KEY,
        constraint: "expense_categories_parent_fkey",
      });
      expect((await rejected(`${CATEGORY} VALUES ($1, $2, 'Чужая', 'Begona', true, true, true, false, false)`, [secondId, mine])).code).toBe(FOREIGN_KEY);
      expect((await rejected(`${CATEGORY} VALUES ($1, 999999, 'Ничья', 'Hech kimniki', true, true, true, false, false)`, [firstId])).code).toBe(FOREIGN_KEY);
      // Its own parent: only an id given by hand can say so. The rule of two levels refuses it first (the row is not
      // there yet to be anybody's parent); with that rule out of the way, the CHECK does.
      const own =
        "INSERT INTO expense_categories (id, company_id, parent_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company) OVERRIDING SYSTEM VALUE VALUES (777777, $1, 777777, 'Сама', 'Oʻzi', true, true, true, false, false)";
      expect((await rejected(own, [firstId])).code).toBe(FOREIGN_KEY);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("ALTER TABLE expense_categories DISABLE TRIGGER expense_categories_two_levels");
        expect(await rejected(own, [firstId], client)).toEqual({ code: CHECK, constraint: "expense_categories_parent_check" });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
      // A subcategory cannot be carried into another company either.
      const sub = await category(firstId, mine);
      expect((await rejected("UPDATE expense_categories SET company_id = $2 WHERE id = $1", [sub, secondId])).code).toBe(FOREIGN_KEY);
    });
  });

  describe("expense categories: the system rows", () => {
    it("refuses a subcategory under a system row, and lets the other categories have theirs", async () => {
      const count = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM expense_categories WHERE company_id = $1", [firstId])).rows[0]!.n;
      const before = await count();

      for (const name of ["Зарплата", "Другое"]) {
        expect(await rejected(`${CATEGORY} VALUES ($1, $2, 'Под системной', 'Tizim ostida', true, true, true, false, false)`, [firstId, await seeded(firstId, name)]), name).toEqual({
          code: CHECK,
          constraint: "expense_categories_system_parent",
        });
      }
      expect(await count()).toBe(before);
      expect((await rejected(`${CATEGORY} VALUES ($1, $2, 'Летние', 'Yozgi', true, true, true, false, false)`, [firstId, await seeded(firstId, "Шины")])).code).toBe("accepted");
      // Nor can a category that has subcategories be made a system one afterwards: the code of a row never changes.
      expect(await rejected("UPDATE expense_categories SET system_code = 'other' WHERE id = $1", [await seeded(firstId, "Шины")])).toEqual({
        code: CHECK,
        constraint: "expense_categories_system_code_fixed",
      });
    });

    it("refuses to switch a system row off, and to add one that is off", async () => {
      for (const code of ["salary", "other"]) {
        expect(await rejected("UPDATE expense_categories SET is_active = false WHERE company_id = $1 AND system_code = $2", [firstId, code]), code).toEqual({
          code: CHECK,
          constraint: "expense_categories_system_active_check",
        });
      }
      expect((await pool.query("SELECT is_active FROM expense_categories WHERE company_id = $1 AND system_code IS NOT NULL", [firstId])).rows).toEqual([
        { is_active: true },
        { is_active: true },
      ]);
      // A plain row is switched off freely.
      expect((await rejected("UPDATE expense_categories SET is_active = false WHERE id = $1", [await category(firstId, null)])).code).toBe("accepted");
    });

    it("refuses to change a system code: to another, to none, or from none", async () => {
      const fixed = { code: CHECK, constraint: "expense_categories_system_code_fixed" };
      const plain = await category(firstId, null);

      expect(await rejected("UPDATE expense_categories SET system_code = NULL WHERE company_id = $1 AND system_code = 'salary'", [firstId])).toEqual(fixed);
      expect(await rejected("UPDATE expense_categories SET system_code = NULL, is_active = false WHERE company_id = $1 AND system_code = 'other'", [firstId])).toEqual(fixed);
      expect(await rejected("UPDATE expense_categories SET system_code = 'other' WHERE id = $1", [plain])).toEqual(fixed);
      expect((await pool.query("SELECT system_code FROM expense_categories WHERE company_id = $1 AND system_code IS NOT NULL ORDER BY id", [firstId])).rows).toEqual([
        { system_code: "salary" },
        { system_code: "other" },
      ]);
    });

    it("refuses a second row with a system code of the company, and a code the system does not know", async () => {
      const SYSTEM = "INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, system_code)";

      for (const code of ["salary", "other"]) {
        expect(await rejected(`${SYSTEM} VALUES ($1, 'Вторая', 'Ikkinchi', true, true, true, false, false, $2)`, [firstId, code]), code).toEqual({
          code: UNIQUE,
          constraint: "expense_categories_system_code_key",
        });
      }
      expect((await rejected(`${SYSTEM} VALUES ($1, 'Бонус', 'Bonus', true, true, true, false, false, 'bonus')`, [firstId])).code).toBe(CHECK);
    });
  });

  describe("expense categories: the settings", () => {
    it("refuses a row tied to nothing", async () => {
      const scope = { code: CHECK, constraint: "expense_categories_scope_check" };

      expect(await rejected(`${CATEGORY} VALUES ($1, NULL, 'Пусто', 'Boʻsh', true, true, false, false, false)`, [firstId])).toEqual(scope);
      expect(await rejected("UPDATE expense_categories SET scope_trip = false WHERE company_id = $1 AND name_ru = 'Питание'", [firstId])).toEqual(scope);
      expect(await rejected("UPDATE expense_categories SET scope_trip = false WHERE company_id = $1 AND system_code = 'salary'", [firstId])).toEqual(scope);
      // Any one tie is enough.
      for (const ties of [[true, false, false], [false, true, false], [false, false, true]]) {
        const outcome = await rejected("UPDATE expense_categories SET scope_trip = $2, scope_truck = $3, scope_company = $4 WHERE id = $1", [await category(firstId, null), ...ties]);
        expect(outcome.code, String(ties)).toBe("accepted");
      }
    });

    it("refuses a row nobody may pick, the system's 'other' included, and lets the salary be picked by nobody", async () => {
      const allow = { code: CHECK, constraint: "expense_categories_allow_check" };

      expect(await rejected(`${CATEGORY} VALUES ($1, NULL, 'Ничья', 'Hech kimniki', false, false, true, false, false)`, [firstId])).toEqual(allow);
      expect(await rejected("UPDATE expense_categories SET allow_driver = false WHERE company_id = $1 AND name_ru = 'Питание'", [firstId])).toEqual(allow);
      expect(await rejected("UPDATE expense_categories SET allow_driver = false, allow_owner = false WHERE company_id = $1 AND system_code = 'other'", [firstId])).toEqual(allow);
      expect((await pool.query("SELECT allow_driver, allow_owner FROM expense_categories WHERE company_id = $1 AND system_code = 'salary'", [firstId])).rows).toEqual([
        { allow_driver: false, allow_owner: false },
      ]);
      expect((await rejected("UPDATE expense_categories SET allow_owner = true WHERE company_id = $1 AND system_code = 'salary'", [firstId])).code).toBe("accepted");
      expect((await rejected("UPDATE expense_categories SET allow_owner = false WHERE company_id = $1 AND system_code = 'salary'", [firstId])).code).toBe("accepted");
    });

    it("refuses a proof it does not know, a blank name, and a row that does not say who picks it or what it is tied to", async () => {
      const id = await category(firstId, null);

      expect((await rejected("UPDATE expense_categories SET proof = 'video' WHERE id = $1", [id])).code).toBe(CHECK);
      expect((await rejected("UPDATE expense_categories SET name_ru = ' ' WHERE id = $1", [id])).code).toBe(CHECK);
      expect((await rejected("UPDATE expense_categories SET name_uz = '' WHERE id = $1", [id])).code).toBe(CHECK);
      expect((await rejected("INSERT INTO expense_categories (company_id, name_ru, name_uz, scope_trip, scope_truck, scope_company) VALUES ($1, 'А', 'A', true, false, false)", [firstId])).code).toBe(NOT_NULL);
      expect((await rejected("INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner) VALUES ($1, 'А', 'A', true, true)", [firstId])).code).toBe(NOT_NULL);
      for (const proof of ["none", "photo", "photo_or_video"]) {
        expect((await rejected("UPDATE expense_categories SET proof = $2 WHERE id = $1", [id, proof])).code, proof).toBe("accepted");
      }
    });
  });
});
