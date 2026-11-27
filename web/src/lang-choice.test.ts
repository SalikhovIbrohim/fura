import { describe, expect, it } from "vitest";
import { chosenLang, forgetChosenLang, langAfterSignIn, rememberChosenLang } from "./lang-choice";

function memory(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

const broken = {
  getItem: () => {
    throw new Error("storage is off");
  },
  setItem: () => {
    throw new Error("storage is off");
  },
  removeItem: () => {
    throw new Error("storage is off");
  },
};

describe("the language chosen before signing in", () => {
  it("is kept until it is forgotten", () => {
    const device = memory();
    expect(chosenLang(device)).toBeNull();

    rememberChosenLang("uz", device);
    expect(chosenLang(device)).toBe("uz");
    rememberChosenLang("ru", device);
    expect(chosenLang(device)).toBe("ru");

    forgetChosenLang(device);
    expect(chosenLang(device)).toBeNull();
  });

  it("is nothing when what was kept is not a language of the app, or nothing can be kept", () => {
    expect(chosenLang(memory({ "safar.lang.chosen": "en" }))).toBeNull();
    expect(chosenLang(memory({ "safar.lang": "uz" }))).toBeNull();
    expect(chosenLang(null)).toBeNull();
    expect(chosenLang(broken)).toBeNull();
    expect(() => rememberChosenLang("uz", broken)).not.toThrow();
    expect(() => forgetChosenLang(broken)).not.toThrow();
  });
});

describe("langAfterSignIn", () => {
  it("keeps a choice made before the sign-in and has it saved, instead of the server's language", () => {
    expect(langAfterSignIn("ru", "uz")).toEqual({ lang: "uz", save: true });
    expect(langAfterSignIn("uz", "ru")).toEqual({ lang: "ru", save: true });
  });

  it("saves nothing when the server already has the chosen language", () => {
    expect(langAfterSignIn("uz", "uz")).toEqual({ lang: "uz", save: false });
  });

  it("lets the language stored on the server win when no choice was made on this device", () => {
    expect(langAfterSignIn("uz", null)).toEqual({ lang: "uz", save: false });
    expect(langAfterSignIn("ru", null)).toEqual({ lang: "ru", save: false });
  });
});
