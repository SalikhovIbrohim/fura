import { describe, expect, it } from "vitest";
import { DICTIONARY, translate } from "./i18n";
import { botStateOf, botTakesFiles } from "./proofs";

describe("what a driver is told about the bot", () => {
  const works = { configured: true, link: "https://t.me/safar_bot", webhookIsOurs: true };

  it("the bot works and has written to him: he sends it the proof", () => {
    expect(botStateOf(works, true)).toBe("ready");
  });

  it("the bot works but could not write to him: he has to press Start", () => {
    expect(botStateOf(works, false)).toBe("start");
  });

  it("the webhook is not this installation's: proofs through the bot are not switched on, whatever else is true", () => {
    expect(botStateOf({ ...works, webhookIsOurs: false }, true)).toBe("off");
    expect(botStateOf({ ...works, webhookIsOurs: false }, false)).toBe("off");
  });

  it("no bot at all, or nothing known yet: nothing is promised", () => {
    expect(botStateOf({ configured: false, link: null, webhookIsOurs: false }, false)).toBe("off");
    expect(botStateOf(null, true)).toBe("off");
    expect(botStateOf(undefined, false)).toBe("off");
  });

  it("the hint says so in both languages, and sends nobody to the bot", () => {
    expect(translate("ru", "proof.botOff")).toBe("Доказательства через бота пока не включены. Фото приложите здесь, кнопкой «Приложить фото». Видео можно будет отправить боту позже.");
    expect(translate("uz", "proof.botOff")).toContain("hali yoqilmagan");
    for (const lang of ["ru", "uz"] as const) {
      for (const key of ["expense.proof.needPhoto", "expense.proof.needPhotoOrVideo"] as const) expect(DICTIONARY[lang][key].toLowerCase()).not.toMatch(/бот|bot/);
    }
  });
});

describe("what the admin's settings say of the bot", () => {
  it("whether it takes files, and nothing when that is not known", () => {
    expect(botTakesFiles({ configured: true, webhookIsOurs: true, lastError: null })).toBe(true);
    // Telegram could not be asked this time, but the last answer said the webhook is ours.
    expect(botTakesFiles({ configured: true, webhookIsOurs: true, lastError: "unreachable" })).toBe(true);
    expect(botTakesFiles({ configured: true, webhookIsOurs: false, lastError: null })).toBe(false);
    expect(botTakesFiles({ configured: true, webhookIsOurs: false, lastError: "unreachable" })).toBeNull();
    expect(botTakesFiles({ configured: false, webhookIsOurs: false, lastError: null })).toBeNull();
    expect(botTakesFiles(null)).toBeNull();
  });
});

describe("what the screens say", () => {
  it("holds no command and no name of a setting of the server", () => {
    for (const lang of ["ru", "uz"] as const) {
      for (const [key, text] of Object.entries(DICTIONARY[lang])) expect(text, key).not.toMatch(/--env|cli\.js|npm run|веб-хук|veb-xuk|webhook|[A-Z]+_[A-Z_]+/i);
    }
  });
});
