import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get, patchJson, postJson, signInAs } from "./helpers/http.js";
import { describePlainList, type PlainList, type Row } from "./helpers/plain-list.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const ADMIN = 1001;
const OWNER = 1002;
const DRIVER = 1003;
const OFFICE = 1004;
const OTHER_ADMIN = 2001;
const OTHER_DRIVER = 2003;

let plateNumber = 100;
/** A plate no truck has yet. */
const newPlate = () => `10 T ${plateNumber++} TT`;

const LISTS: PlainList[] = [
  {
    path: "/api/trucks",
    plural: "trucks",
    singular: "truck",
    table: "trucks",
    names: ["plate"],
    create: { plate: "  01 A 111 AA ", trailerType: "tent" },
    created: { plate: "01 A 111 AA", trailerType: "tent", tankLiters: null, make: null, year: null, normL100km: null, fridgeTankLiters: null, insuranceUntil: null, inspectionUntil: null, isActive: true },
    change: { plate: "01 A 112 AA", trailerType: "ref" },
    another: () => ({ plate: newPlate(), trailerType: "tent" }),
    bad: [
      {},
      { plate: "01 B 222 BB" },
      { trailerType: "tent" },
      { plate: "", trailerType: "tent" },
      { plate: "   ", trailerType: "tent" },
      { plate: "x".repeat(21), trailerType: "tent" },
      { plate: "01 B 222 BB", trailerType: "flatbed" },
      { plate: 123, trailerType: "tent" },
      { plate: "01 B 222 BB", trailerType: "tent", driverId: 1 },
      { plate: "01 B 222 BB", trailerType: "tent", telegramThreadId: 5 },
      // The NUL character: PostgreSQL keeps it in no text.
      { plate: "01 B\u0000222 BB", trailerType: "tent" },
    ],
  },
  {
    path: "/api/drivers",
    plural: "drivers",
    singular: "driver",
    table: "drivers",
    names: ["name"],
    create: { name: " Sardor Aliev ", phone: " +998 90 123-45-67 ", defaultSalaryMinor: 30000 },
    created: { name: "Sardor Aliev", phone: "+998 90 123-45-67", defaultSalaryMinor: 30000, userId: null, userName: null, isActive: true },
    change: { name: "Sardor aka", phone: null, defaultSalaryMinor: 45050 },
    bad: [
      {},
      { phone: "+998901234567" },
      { name: "" },
      { name: "   " },
      { name: "x".repeat(101) },
      { name: "A", phone: "call me maybe" },
      { name: "A", phone: "9".repeat(33) },
      { name: "A", defaultSalaryMinor: -1 },
      { name: "A", defaultSalaryMinor: 100.5 },
      { name: "A", defaultSalaryMinor: "300" },
      { name: "A", defaultSalaryMinor: 10_000_000_001 },
      { name: "A", userId: 0 },
      { name: "A", userId: "7" },
      // Integers to JSON, but beyond any id: the second is one more than the largest bigint.
      { name: "A", userId: 1e30 },
      { name: "A", userId: 2 ** 63 },
      { name: "A\u0000B" },
      { name: "A", truckId: 1 },
    ],
  },
  {
    path: "/api/clients",
    plural: "clients",
    singular: "client",
    table: "clients",
    names: ["name"],
    create: { name: " Mega Trade ", phone: "+7 (999) 123-45-67" },
    created: { name: "Mega Trade", phone: "+7 (999) 123-45-67", isActive: true },
    change: { name: "Mega Trade LLC", phone: "" },
    bad: [{}, { phone: "+79991234567" }, { name: "" }, { name: "  " }, { name: "x".repeat(101) }, { name: "A", phone: "abc" }, { name: "A", note: "free text" }, { name: "A\u0000B" }],
  },
  {
    path: "/api/cities",
    plural: "cities",
    singular: "city",
    table: "cities",
    names: ["nameRu", "nameUz"],
    create: { nameRu: " Ташкент ", nameUz: " Toshkent " },
    created: { nameRu: "Ташкент", nameUz: "Toshkent", isActive: true },
    change: { nameUz: "Toshkent shahri" },
    bad: [{}, { nameRu: "Самарканд" }, { nameUz: "Samarqand" }, { nameRu: "", nameUz: "Samarqand" }, { nameRu: "Самарканд", nameUz: "   " }, { nameRu: "Самарканд", nameUz: "Samarqand", name: "x" }, { nameRu: "Самар\u0000канд", nameUz: "Samarqand" }, { nameRu: "Самарканд", nameUz: "Samar\u0000qand" }],
  },
];

describe("the reference lists of the fleet and its people", () => {
  let app: TestApp;
  let companyId: number;
  let otherCompanyId: number;
  let adminUserId: number;
  let driverUserId: number;
  let ownerUserId: number;
  let otherDriverUserId: number;
  let admin: string;
  let owner: string;
  let driver: string;
  let office: string;
  let otherAdmin: string;
  let nextTelegramId = 7000;

  const listOf = async (list: Pick<PlainList, "path" | "plural">, cookie: string, query = ""): Promise<Row[]> => {
    const response = await get(app, `${list.path}${query}`, cookie);
    expect(response.status).toBe(200);
    return (await response.json())[list.plural];
  };
  const add = async (list: Pick<PlainList, "path" | "singular">, body: Record<string, unknown>, cookie = admin): Promise<Row> => {
    const response = await postJson(app, list.path, body, cookie);
    expect(response.status).toBe(201);
    return (await response.json())[list.singular];
  };
  const history = (table: string, id: number) =>
    app.query<{ user_id: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null }>(
      "SELECT user_id, before, after FROM audit_log WHERE company_id = $1 AND table_name = $2 AND row_id = $3 ORDER BY id",
      [companyId, table, String(id)],
    );
  /** A new member with the role, added by the admin; the Telegram id signs them in. */
  const newMember = async (role: string, name = "Member"): Promise<{ userId: number; telegramId: string }> => {
    const response = await postJson(app, "/api/members", { telegramId: nextTelegramId++, name, role }, admin);
    expect(response.status).toBe(201);
    return (await response.json()).member;
  };

  const TRUCKS = LISTS[0]!;
  const DRIVERS = LISTS[1]!;

  beforeAll(async () => {
    app = await startTestApp();
    companyId = (await app.admin.createCompany("Fleet")).id;
    otherCompanyId = (await app.admin.createCompany("Other fleet")).id;
    adminUserId = (await app.admin.addMember(companyId, ADMIN, "Ibrohim", "admin")).userId;
    ownerUserId = (await app.admin.addMember(companyId, OWNER, "Akmal", "owner")).userId;
    driverUserId = (await app.admin.addMember(companyId, DRIVER, "Sardor", "driver")).userId;
    await app.admin.addMember(companyId, OFFICE, "Dilnoza", "office");
    await app.admin.addMember(otherCompanyId, OTHER_ADMIN, "Admin Two", "admin");
    otherDriverUserId = (await app.admin.addMember(otherCompanyId, OTHER_DRIVER, "Driver Two", "driver")).userId;
    admin = await signInAs(app, ADMIN);
    owner = await signInAs(app, OWNER);
    driver = await signInAs(app, DRIVER);
    office = await signInAs(app, OFFICE);
    otherAdmin = await signInAs(app, OTHER_ADMIN);
  });

  afterAll(async () => {
    await app?.close();
  });

  for (const list of LISTS) {
    describePlainList(list, () => ({ app, companyId, otherCompanyId, adminUserId, admin, owner, driver, office, otherAdmin }));
  }

  describe("trucks", () => {
    it("refuses a plate the company has already, whatever the case of the letters and the spaces around", async () => {
      const truck = await add(TRUCKS, { plate: "30 z 777 za", trailerType: "ref" });

      for (const plate of ["30 z 777 za", "30 Z 777 ZA", "  30 Z 777 zA  "]) {
        const response = await postJson(app, "/api/trucks", { plate, trailerType: "tent" }, admin);
        expect(response.status, plate).toBe(409);
        expect(await response.json()).toEqual({ error: "duplicate" });
      }
      expect((await listOf(TRUCKS, admin)).filter((item) => String(item.plate).toUpperCase() === "30 Z 777 ZA")).toEqual([truck]);
    });

    it("takes a plate for the same whatever blanks stand in it: one truck, however its plate is typed", async () => {
      const truck = await add(TRUCKS, { plate: "01 A 123 BC", trailerType: "tent" });
      // Shown as it was typed.
      expect(truck.plate).toBe("01 A 123 BC");

      for (const plate of ["01  A 123 BC", "01a123bc", "01A123BC", "0 1 A 1 2 3 B C", "01\tA\t123\tBC", "01\u{A0}A\u{A0}123\u{A0}BC", "01\u{200B}A 123\u{2009}BC", " 01 a 123 bc "]) {
        const response = await postJson(app, "/api/trucks", { plate, trailerType: "ref" }, admin);
        expect(await response.json(), JSON.stringify(plate)).toEqual({ error: "duplicate" });
        expect(response.status, JSON.stringify(plate)).toBe(409);
      }
      expect((await listOf(TRUCKS, admin)).filter((item) => String(item.plate).replace(/\s/g, "").toUpperCase() === "01A123BC")).toEqual([truck]);

      // By renaming another truck as well; and a truck may be retyped with other blanks, which is then how it shows.
      const other = await add(TRUCKS, { plate: "01 A 124 BC", trailerType: "tent" });
      const taken = await patchJson(app, `/api/trucks/${other.id}`, { plate: "01a  123bc" }, admin);
      expect(taken.status).toBe(409);
      expect(await taken.json()).toEqual({ error: "duplicate" });
      const retyped = await patchJson(app, `/api/trucks/${truck.id}`, { plate: "01A 123BC" }, admin);
      expect(retyped.status).toBe(200);
      expect((await retyped.json()).truck).toEqual({ ...truck, plate: "01A 123BC" });
      // A plate that differs by a character that is seen is another truck.
      expect((await postJson(app, "/api/trucks", { plate: "01-A-123-BC", trailerType: "tent" }, admin)).status).toBe(201);
    });

    it("refuses to rename a truck to the plate of another, and lets a truck keep its own plate in another case", async () => {
      const first = await add(TRUCKS, { plate: "40 A 001 AA", trailerType: "tent" });
      const second = await add(TRUCKS, { plate: "40 A 002 AA", trailerType: "tent" });

      const taken = await patchJson(app, `/api/trucks/${second.id}`, { plate: "40 a 001 aa" }, admin);
      expect(taken.status).toBe(409);
      expect(await taken.json()).toEqual({ error: "duplicate" });
      expect(await listOf(TRUCKS, admin)).toContainEqual(second);

      const own = await patchJson(app, `/api/trucks/${first.id}`, { plate: "40 a 001 aa" }, admin);
      expect(own.status).toBe(200);
      expect((await own.json()).truck.plate).toBe("40 a 001 aa");
    });

    it("adds one truck when the same plate is sent twice at the same moment", async () => {
      const body = { plate: "50 C 500 CC", trailerType: "tent" };

      const responses = await Promise.all([postJson(app, "/api/trucks", body, admin), postJson(app, "/api/trucks", body, admin)]);

      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      expect((await listOf(TRUCKS, admin)).filter((item) => item.plate === "50 C 500 CC")).toHaveLength(1);
    });

    it("lets another company have a truck with the same plate", async () => {
      await add(TRUCKS, { plate: "60 D 600 DD", trailerType: "tent" });

      expect((await postJson(app, "/api/trucks", { plate: "60 D 600 DD", trailerType: "ref" }, otherAdmin)).status).toBe(201);
    });

    it("shows nothing but the plate, the trailer and whether the truck works: no driver belongs to a truck", async () => {
      const truck = await add(TRUCKS, { plate: newPlate(), trailerType: "ref" });

      expect(Object.keys(truck).sort()).toEqual(["fridgeTankLiters", "id", "inspectionUntil", "insuranceUntil", "isActive", "make", "normL100km", "plate", "tankLiters", "trailerType", "year"]);
    });
  });

  describe("drivers", () => {
    it("a card needs only a name: no phone, no salary, no Telegram account", async () => {
      const card = await add(DRIVERS, { name: "Bobur" });

      expect(card).toEqual({ id: expect.any(Number), name: "Bobur", phone: null, defaultSalaryMinor: 0, userId: null, userName: null, isActive: true });
    });

    it("keeps the salary in whole cents, exactly", async () => {
      const card = await add(DRIVERS, { name: "Rich", defaultSalaryMinor: 10_000_000_000 });

      expect(card.defaultSalaryMinor).toBe(10_000_000_000);
      expect(await app.query("SELECT default_salary_minor FROM drivers WHERE id = $1", [card.id])).toEqual([{ default_salary_minor: "10000000000" }]);
      const changed = await patchJson(app, `/api/drivers/${card.id}`, { defaultSalaryMinor: 12345 }, admin);
      expect((await changed.json()).driver.defaultSalaryMinor).toBe(12345);
    });

    it("links a card to a member with the role driver and shows that member's name", async () => {
      const member = await newMember("driver", "Jasur in Telegram");
      const card = await add(DRIVERS, { name: "Jasur" });

      const response = await patchJson(app, `/api/drivers/${card.id}`, { userId: member.userId }, admin);

      expect(response.status).toBe(200);
      const linked = { ...card, userId: member.userId, userName: "Jasur in Telegram" };
      expect((await response.json()).driver).toEqual(linked);
      expect(await listOf(DRIVERS, admin)).toContainEqual(linked);
      expect(await listOf(DRIVERS, owner)).toContainEqual(linked);

      // Linking the same member again changes nothing; null takes the link off.
      expect((await patchJson(app, `/api/drivers/${card.id}`, { userId: member.userId }, admin)).status).toBe(200);
      const unlinked = await patchJson(app, `/api/drivers/${card.id}`, { userId: null }, admin);
      expect(unlinked.status).toBe(200);
      expect((await unlinked.json()).driver).toEqual(card);
    });

    it("links a new card as it is added", async () => {
      const member = await newMember("driver", "Aziz in Telegram");

      const card = await add(DRIVERS, { name: "Aziz", userId: member.userId });

      expect(card).toMatchObject({ name: "Aziz", userId: member.userId, userName: "Aziz in Telegram" });
    });

    it.each(["admin", "owner", "office"])("refuses to link a member whose role is %s", async (role) => {
      const member = await newMember(role);
      const card = await add(DRIVERS, { name: "Card" });

      const response = await patchJson(app, `/api/drivers/${card.id}`, { userId: member.userId }, admin);

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "not_a_driver" });
      expect(await listOf(DRIVERS, admin)).toContainEqual(card);
      const added = await postJson(app, "/api/drivers", { name: "New card", userId: member.userId }, admin);
      expect(added.status).toBe(409);
      expect(await added.json()).toEqual({ error: "not_a_driver" });
      expect((await listOf(DRIVERS, admin)).some((item) => item.name === "New card")).toBe(false);
    });

    it("refuses to link a member who has a card already", async () => {
      const member = await newMember("driver");
      const first = await add(DRIVERS, { name: "First card", userId: member.userId });
      const second = await add(DRIVERS, { name: "Second card" });

      const response = await patchJson(app, `/api/drivers/${second.id}`, { userId: member.userId }, admin);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "already_linked" });
      const added = await postJson(app, "/api/drivers", { name: "Third card", userId: member.userId }, admin);
      expect(added.status).toBe(409);
      expect(await added.json()).toEqual({ error: "already_linked" });

      // Free again once the first card lets go.
      await patchJson(app, `/api/drivers/${first.id}`, { userId: null }, admin);
      expect((await patchJson(app, `/api/drivers/${second.id}`, { userId: member.userId }, admin)).status).toBe(200);
    });

    it("links a member to one card only when two cards ask for them at the same moment", async () => {
      const member = await newMember("driver");
      const cards = [await add(DRIVERS, { name: "Race one" }), await add(DRIVERS, { name: "Race two" })];

      const responses = await Promise.all(cards.map((card) => patchJson(app, `/api/drivers/${card.id}`, { userId: member.userId }, admin)));

      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect((await listOf(DRIVERS, admin)).filter((item) => item.userId === member.userId)).toHaveLength(1);
    });

    it("refuses to link a member of another company, or nobody at all: from here there is no such member", async () => {
      const card = await add(DRIVERS, { name: "Lonely" });

      for (const userId of [otherDriverUserId, 999999]) {
        const response = await patchJson(app, `/api/drivers/${card.id}`, { userId }, admin);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
      expect(await listOf(DRIVERS, admin)).toContainEqual(card);
    });

    it("refuses to link a number that is no id of anything: it is a bad request, not an error of the server", async () => {
      const card = await add(DRIVERS, { name: "Unlinked" });

      // Both are integers to JSON; neither fits the bigint an id is kept in.
      for (const userId of [1e30, 2 ** 63]) {
        const response = await patchJson(app, `/api/drivers/${card.id}`, { userId }, admin);
        expect(response.status, String(userId)).toBe(400);
        expect(await response.json()).toEqual({ error: "bad_request" });
      }
      expect(await listOf(DRIVERS, admin)).toContainEqual(card);
    });

    it("says not_found, not what is wrong with the link, for a card of another company", async () => {
      const theirs = await add(DRIVERS, { name: "Their card" }, otherAdmin);

      // The first company's owner is not a driver, and its driver exists: neither is told to the asker.
      for (const userId of [ownerUserId, driverUserId]) {
        const response = await patchJson(app, `/api/drivers/${theirs.id}`, { userId }, admin);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
      expect(await listOf(DRIVERS, otherAdmin)).toContainEqual(theirs);
    });

    it("the history shows who linked the card", async () => {
      const member = await newMember("driver");
      const card = await add(DRIVERS, { name: "Audited" });
      await patchJson(app, `/api/drivers/${card.id}`, { userId: member.userId }, admin);

      const rows = await history("drivers", card.id);

      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ user_id: String(adminUserId), before: { user_id: null }, after: { user_id: member.userId } });
    });

    it("has no truck on a driver's card", async () => {
      const card = await add(DRIVERS, { name: "No truck" });

      expect(Object.keys(card).sort()).toEqual(["defaultSalaryMinor", "id", "isActive", "name", "phone", "userId", "userName"]);
    });
  });

  describe("the role of a member a card is linked to", () => {
    it("cannot be changed away from driver until the card is unlinked", async () => {
      const member = await newMember("driver", "Linked");
      const card = await add(DRIVERS, { name: "Linked card", userId: member.userId });

      for (const role of ["owner", "admin", "office"]) {
        const response = await patchJson(app, `/api/members/${member.userId}`, { role }, admin);
        expect(response.status, role).toBe(409);
        expect(await response.json()).toEqual({ error: "driver_card_linked" });
      }
      // Nothing of a refused change is kept, the name sent with it included.
      const mixed = await patchJson(app, `/api/members/${member.userId}`, { name: "Renamed", role: "owner" }, admin);
      expect(mixed.status).toBe(409);
      const members = async () => (await (await get(app, "/api/members", admin)).json()).members as Array<{ userId: number; name: string; role: string; isActive: boolean }>;
      expect((await members()).find((item) => item.userId === member.userId)).toMatchObject({ name: "Linked", role: "driver" });

      await patchJson(app, `/api/drivers/${card.id}`, { userId: null }, admin);
      const response = await patchJson(app, `/api/members/${member.userId}`, { role: "owner" }, admin);
      expect(response.status).toBe(200);
      expect((await response.json()).member.role).toBe("owner");
    });

    it("leaves the name and the access of that member free to change", async () => {
      const member = await newMember("driver", "Before");
      const card = await add(DRIVERS, { name: "Card", userId: member.userId });

      expect((await patchJson(app, `/api/members/${member.userId}`, { name: "After", role: "driver" }, admin)).status).toBe(200);
      expect((await patchJson(app, `/api/members/${member.userId}`, { isActive: false }, admin)).status).toBe(200);
      expect((await patchJson(app, `/api/members/${member.userId}`, { isActive: true }, admin)).status).toBe(200);

      expect(await listOf(DRIVERS, admin)).toContainEqual({ ...card, userName: "After" });
    });

    it("does not stand in the way of a member who has no card", async () => {
      const member = await newMember("driver");

      expect((await patchJson(app, `/api/members/${member.userId}`, { role: "office" }, admin)).status).toBe(200);
    });

    it("is not changed behind a card that is being linked at the same moment", async () => {
      const member = await newMember("driver");
      const card = await add(DRIVERS, { name: "Racing the role" });

      const [linked, changed] = await Promise.all([
        patchJson(app, `/api/drivers/${card.id}`, { userId: member.userId }, admin),
        patchJson(app, `/api/members/${member.userId}`, { role: "owner" }, admin),
      ]);

      // Whichever came first, the other was refused: a card is never linked to a member who is not a driver.
      expect([linked.status, changed.status].sort()).toEqual([200, 409]);
      const rows = await app.query<{ role: string }>(
        "SELECT m.role FROM drivers d JOIN memberships m ON m.company_id = d.company_id AND m.user_id = d.user_id WHERE d.company_id = $1",
        [companyId],
      );
      expect(rows.every((row) => row.role === "driver")).toBe(true);
    });

    it("an invite into another role takes the link off the card of a driver who comes back by it", async () => {
      const member = await newMember("driver", "Was a driver");
      const card = await add(DRIVERS, { name: "Old card", userId: member.userId });
      await patchJson(app, `/api/members/${member.userId}`, { isActive: false }, admin);
      const invite = (await (await postJson(app, "/api/invites", { name: "Now an owner", role: "owner" }, admin)).json()).invite;
      const code = new URL(invite.webLink).searchParams.get("invite");

      const joined = await postJson(app, "/api/auth/dev", { telegramId: member.telegramId, invite: code });

      expect(joined.status).toBe(200);
      expect(await joined.json()).toMatchObject({ user: { id: member.userId, name: "Now an owner" }, role: "owner" });
      // The card stays, without the account; the history names the admin who invited.
      expect(await listOf(DRIVERS, admin)).toContainEqual({ ...card, userId: null, userName: null });
      expect((await history("drivers", card.id)).at(-1)).toMatchObject({ user_id: String(adminUserId), before: { user_id: member.userId }, after: { user_id: null } });
    });

    it("an invite into the role of a driver keeps the card of a driver who comes back by it", async () => {
      const member = await newMember("driver", "Still a driver");
      const card = await add(DRIVERS, { name: "Kept card", userId: member.userId });
      await patchJson(app, `/api/members/${member.userId}`, { isActive: false }, admin);
      const invite = (await (await postJson(app, "/api/invites", { name: "Back again", role: "driver" }, admin)).json()).invite;
      const code = new URL(invite.webLink).searchParams.get("invite");

      expect((await postJson(app, "/api/auth/dev", { telegramId: member.telegramId, invite: code })).status).toBe(200);

      expect(await listOf(DRIVERS, admin)).toContainEqual({ ...card, userName: "Back again" });
    });
  });
});
