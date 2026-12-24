import { describe, expect, it } from "vitest";
import type { Category, CategoryNode, Member } from "./api";
import { changesOf, cleanPhone, linkableMembers, localName, newestOnly, otherName, settingsProblem, withCategory } from "./reference";

const member = (userId: number, role: Member["role"], isActive = true): Member => ({ userId, telegramId: String(1000 + userId), name: `Member ${userId}`, role, isActive });

describe("the name of a row named in both languages", () => {
  const city = { nameRu: "Ташкент", nameUz: "Toshkent" };

  it("is the one of the language of the screen, with the other beside it", () => {
    expect(localName(city, "ru")).toBe("Ташкент");
    expect(otherName(city, "ru")).toBe("Toshkent");
    expect(localName(city, "uz")).toBe("Toshkent");
    expect(otherName(city, "uz")).toBe("Ташкент");
  });
});

describe("the members a driver's card can be linked to", () => {
  const members = [member(1, "admin"), member(2, "driver"), member(3, "driver"), member(4, "owner"), member(5, "driver", false), member(6, "office")];

  it("are those with the role driver who have no card yet", () => {
    const drivers = [
      { id: 10, userId: 2 },
      { id: 11, userId: null },
    ];

    expect(linkableMembers(members, drivers, null).map((item) => item.userId)).toEqual([3, 5]);
  });

  it("include the member the card itself is linked to", () => {
    const drivers = [
      { id: 10, userId: 2 },
      { id: 11, userId: 3 },
    ];

    expect(linkableMembers(members, drivers, 10).map((item) => item.userId)).toEqual([2, 5]);
    expect(linkableMembers(members, drivers, 11).map((item) => item.userId)).toEqual([3, 5]);
  });

  it("are every driver while there are no cards, and nobody when nobody is a driver", () => {
    expect(linkableMembers(members, [], null).map((item) => item.userId)).toEqual([2, 3, 5]);
    expect(linkableMembers([member(1, "admin"), member(4, "owner")], [], null)).toEqual([]);
  });
});

describe("the settings of a category", () => {
  const fine = { allowDriver: true, allowOwner: false, scopeTrip: false, scopeTruck: true, scopeCompany: false };

  it("are fine when it is tied to something and somebody picks it", () => {
    expect(settingsProblem(fine, null)).toBeNull();
    expect(settingsProblem({ ...fine, allowDriver: false, allowOwner: true }, "other")).toBeNull();
  });

  it("are wrong when it is tied to nothing, the salary included", () => {
    expect(settingsProblem({ ...fine, scopeTruck: false }, null)).toBe("scope");
    expect(settingsProblem({ ...fine, scopeTruck: false }, "salary")).toBe("scope");
  });

  it("are wrong when nobody picks it, unless it is the salary", () => {
    const nobody = { ...fine, allowDriver: false };
    expect(settingsProblem(nobody, null)).toBe("who");
    expect(settingsProblem(nobody, "other")).toBe("who");
    expect(settingsProblem(nobody, "salary")).toBeNull();
  });
});

describe("cleanPhone", () => {
  it("drops the spaces around, and is no phone when nothing was typed", () => {
    expect(cleanPhone(" +998 90 123-45-67 ")).toBe("+998 90 123-45-67");
    expect(cleanPhone("+7 (999) 123-45-67")).toBe("+7 (999) 123-45-67");
    expect(cleanPhone("")).toBeNull();
    expect(cleanPhone("   ")).toBeNull();
  });

  it("refuses letters and what is longer than the server takes", () => {
    expect(cleanPhone("call me")).toBe(false);
    expect(cleanPhone("+998 90 123 45 67 доб. 5")).toBe(false);
    expect(cleanPhone("9".repeat(32))).toBe("9".repeat(32));
    expect(cleanPhone("9".repeat(33))).toBe(false);
  });
});

describe("changesOf", () => {
  it("is only what differs", () => {
    expect(changesOf({ name: "A", phone: null as string | null, salary: 100 }, { name: "B", phone: null, salary: 100 })).toEqual({ name: "B" });
    expect(changesOf({ name: "A", phone: "1" as string | null }, { name: "A", phone: null })).toEqual({ phone: null });
    expect(changesOf({ on: true, proof: "none" }, { on: false, proof: "photo" })).toEqual({ on: false, proof: "photo" });
  });

  it("is null when nothing does", () => {
    expect(changesOf({ name: "A", salary: 0 }, { name: "A", salary: 0 })).toBeNull();
  });
});

describe("withCategory", () => {
  const row = (id: number, parentId: number | null, systemCode: Category["systemCode"] = null): Category => ({
    id,
    parentId,
    nameRu: `Категория ${id}`,
    nameUz: `Toifa ${id}`,
    allowDriver: true,
    allowOwner: true,
    scopeTrip: true,
    scopeTruck: false,
    scopeCompany: false,
    proof: "none",
    hasFuelFields: false,
    hasLoadField: false,
    driverMode: "wallet",
    countries: [],
    noteRequired: false,
    systemCode,
    isActive: true,
  });
  const tree: CategoryNode[] = [
    { ...row(1, null), subcategories: [row(11, 1), row(12, 1)] },
    { ...row(2, null), subcategories: [] },
    { ...row(8, null, "salary"), subcategories: [] },
    { ...row(9, null, "other"), subcategories: [] },
  ];
  const ids = (nodes: CategoryNode[]) => nodes.map((node) => [node.id, ...node.subcategories.map((sub) => sub.id)]);

  it("puts a new category before the system ones, which stay last", () => {
    expect(ids(withCategory(tree, row(20, null)))).toEqual([[1, 11, 12], [2], [20], [8], [9]]);
    expect(ids(withCategory([], row(20, null)))).toEqual([[20]]);
    expect(ids(withCategory(tree.slice(0, 2), row(20, null)))).toEqual([[1, 11, 12], [2], [20]]);
  });

  it("puts a new subcategory at the end of its category", () => {
    expect(ids(withCategory(tree, row(13, 1)))).toEqual([[1, 11, 12, 13], [2], [8], [9]]);
    expect(ids(withCategory(tree, row(21, 2)))).toEqual([[1, 11, 12], [2, 21], [8], [9]]);
  });

  it("replaces a category that is there and keeps its subcategories", () => {
    const changed = { ...row(1, null), nameRu: "Новое имя", isActive: false };

    const next = withCategory(tree, changed);

    expect(ids(next)).toEqual(ids(tree));
    expect(next[0]).toEqual({ ...changed, subcategories: tree[0]!.subcategories });
  });

  it("replaces a subcategory that is there, in its place", () => {
    const changed = { ...row(11, 1), proof: "photo" as const };

    const next = withCategory(tree, changed);

    expect(ids(next)).toEqual(ids(tree));
    expect(next[0]!.subcategories[0]).toEqual(changed);
    expect(next[0]!.subcategories[1]).toBe(tree[0]!.subcategories[1]);
  });

  it("leaves the tree as it is for a subcategory of a category that is not in it, and never changes the tree given", () => {
    const before = JSON.stringify(tree);

    expect(ids(withCategory(tree, row(99, 77)))).toEqual(ids(tree));
    withCategory(tree, row(20, null));
    withCategory(tree, row(13, 1));

    expect(JSON.stringify(tree)).toBe(before);
  });
});

describe("answers that come back out of order", () => {
  const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("only the answer of the newest request is shown: one asked for earlier that comes back later is dropped", async () => {
    const begin = newestOnly();
    const shown: string[] = [];
    // What a screen does: marks the request, waits for the server, and shows the answer if it is still the newest.
    const read = async (day: string, ms: number) => {
      const newest = begin();
      await after(ms);
      if (newest()) shown.push(day);
    };

    // The 20th is picked and is slow; the 27th is picked right after it and answers first.
    await Promise.all([read("2026-11-20", 40), read("2026-11-27", 5)]);

    expect(shown).toEqual(["2026-11-27"]);
  });

  it("an answer that comes back in order is shown, and each screen counts its own requests", async () => {
    const begin = newestOnly();
    const first = begin();
    expect(first()).toBe(true);
    const second = begin();
    expect(first()).toBe(false);
    expect(second()).toBe(true);

    const other = newestOnly()();
    expect(other()).toBe(true);
    expect(second()).toBe(true);
  });
});
