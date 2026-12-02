import { describe, expect, it } from "vitest";
import { DICTIONARY, translate } from "./i18n";
import { botBannerOf, botStateOf } from "./proofs";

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

describe("the admin's banner about the bot", () => {
  it("is not there when the webhook is ours, when there is no bot, and before the answer has come", () => {
    expect(botBannerOf({ configured: true, webhookIsOurs: true, lastError: null })).toBeNull();
    // Telegram could not be asked this time, but the last answer said the webhook is ours.
    expect(botBannerOf({ configured: true, webhookIsOurs: true, lastError: "unreachable" })).toBeNull();
    expect(botBannerOf({ configured: false, webhookIsOurs: false, lastError: null })).toBeNull();
    expect(botBannerOf(null)).toBeNull();
  });

  it("says the webhook is not set up and names the command when Telegram answered that it is not ours", () => {
    expect(botBannerOf({ configured: true, webhookIsOurs: false, lastError: null })).toEqual({ title: "telegram.banner.title", reason: null, command: true });
    expect(translate("ru", "telegram.banner.title")).toBe("Бот пока не принимает фото и видео: веб-хук не настроен");
    expect(translate("uz", "telegram.banner.title")).toBe("Bot hozircha foto va videoni qabul qilmayapti: veb-xuk sozlanmagan");
    for (const lang of ["ru", "uz"] as const) {
      expect(translate(lang, "telegram.banner.command")).toBe("node --env-file=C:\\safar\\config\\safar.env server\\dist\\admin\\cli.js set-webhook");
      // The warning about a shared bot is part of the banner in both languages.
      expect(translate(lang, "telegram.banner.shared")).toMatch(/BotFather/);
    }
  });

  it("says why the server could not tell, and then offers no command that would not help", () => {
    expect(botBannerOf({ configured: true, webhookIsOurs: false, lastError: "no_public_origin" })).toEqual({ title: "telegram.banner.title", reason: "telegram.banner.noOrigin", command: false });
    for (const code of ["unreachable", "refused", "forbidden", "rate_limited", "failed"]) {
      expect(botBannerOf({ configured: true, webhookIsOurs: false, lastError: code })).toEqual({ title: "telegram.banner.title", reason: "telegram.banner.unknown", command: false });
    }
  });
});
