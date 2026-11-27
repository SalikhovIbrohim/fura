/**
 * Every text the app shows, in Russian and in Uzbek (Latin script). The Russian object names the keys; the Uzbek one
 * must have exactly the same, or the build fails. `{word}` in a text is filled in by `translate`.
 */
export const LANGS = ["ru", "uz"] as const;
export type Lang = (typeof LANGS)[number];

const ru = {
  "app.name": "Safar",
  "app.tagline": "Учёт автопарка",

  "lang.ru": "Русский",
  "lang.uz": "Oʻzbekcha",
  "lang.label": "Язык",

  "common.close": "Закрыть",
  "common.choose": "Выберите…",
  "common.loading": "Загружаем…",
  "common.retry": "Повторить",
  "common.save": "Сохранить",
  "common.saving": "Сохраняем…",

  "role.admin": "Админ",
  "role.owner": "Владелец",
  "role.driver": "Водитель",
  "role.office": "Офис",

  "section.home": "Главная",
  "section.people": "Люди",
  "section.settings": "Настройки",
  "nav.sections": "Разделы",
  "nav.tabs": "Основные разделы",

  "signIn.title": "Вход",
  "signIn.lead": "Вход только через Telegram, паролей нет.",
  "signIn.inProgress": "Входим через Telegram…",
  "signIn.viaTelegram": "Войти через Telegram",
  "signIn.widgetHint": "Нажмите кнопку Telegram и подтвердите вход.",
  "signIn.noBot": "Вход через Telegram на этом сервере ещё не настроен. Откройте приложение из Telegram.",
  "signIn.dev.title": "Вход для разработки",
  "signIn.dev.hint": "Только на локальном сервере: вход по Telegram ID без проверки.",
  "signIn.dev.id": "Telegram ID",
  "signIn.dev.submit": "Войти",
  "signIn.dev.badId": "Введите Telegram ID цифрами.",

  "noAccess.title": "Доступ ещё не открыт",
  "noAccess.text": "Ваш Telegram-аккаунт пока не добавлен в приложение. Попросите администратора добавить вас, после этого вход заработает сам.",
  "noAccess.idLabel": "Ваш Telegram ID",
  "noAccess.idHint": "Передайте этот номер администратору: по нему он вас добавит.",
  "noAccess.copy": "Скопировать",
  "noAccess.copied": "Скопировано",
  "noAccess.copyFailed": "Не получилось скопировать. Перепишите номер вручную.",
  "noAccess.retry": "Проверить снова",

  "home.greeting": "Здравствуйте, {name}!",
  "home.company": "Компания",
  "home.role": "Ваша роль",
  "home.later.title": "Что появится позже",
  "home.later.admin": "Справочники, категории, курсы валют, рейсы, касса и отчёты.",
  "home.later.owner": "Рейсы и грузы, касса, авансы водителям, долги клиентов и отчёты.",
  "home.later.driver": "Ваш текущий рейс, кошелёк, расходы и обмены, зарплата.",
  "home.later.office": "В первой версии разделов для офиса нет. Они появятся позже.",

  "settings.allSections": "Все разделы",
  "settings.other": "Другие настройки",
  "settings.theme": "Тема",
  "settings.theme.system": "Авто",
  "settings.theme.light": "Светлая",
  "settings.theme.dark": "Тёмная",
  "settings.signOut": "Выйти",
  "settings.langSaveFailed": "Язык не сохранился. Попробуйте ещё раз.",

  "people.lead": "Кто входит в приложение и с какой ролью. Человек входит через свой Telegram-аккаунт.",
  "people.add": "Добавить",
  "people.add.title": "Новый человек",
  "people.add.lead": "Telegram ID человек видит на экране «Доступ ещё не открыт», когда открывает приложение.",
  "people.add.submit": "Добавить",
  "people.edit.title": "Изменить",
  "people.editOf": "Изменить: {name}",
  "people.field.telegramId": "Telegram ID",
  "people.field.name": "Имя",
  "people.field.role": "Роль",
  "people.field.active": "Доступ открыт",
  "people.field.activeHint": "Без доступа человек не сможет войти, его записи сохранятся.",
  "people.inactive": "Нет доступа",
  "people.you": "Это вы",
  "people.empty": "Пока никого нет.",
  "people.loadFailed": "Не удалось загрузить список. Проверьте связь и попробуйте ещё раз.",
  "people.added": "Добавлен: {name}",
  "people.saved": "Сохранено",
  "people.badTelegramId": "Telegram ID состоит только из цифр.",
  "people.badName": "Введите имя.",

  "error.bad_signature": "Telegram не подтвердил вход. Откройте приложение заново.",
  "error.expired": "Данные входа устарели. Закройте приложение и откройте его снова.",
  "error.no_access": "Ваш аккаунт ещё не добавлен. Обратитесь к администратору.",
  "error.unauthorized": "Нужно войти заново.",
  "error.forbidden": "Это действие доступно только администратору.",
  "error.bad_request": "Проверьте поля: что-то заполнено неверно.",
  "error.not_found": "Не найдено. Обновите страницу.",
  "error.already_member": "Человек с таким Telegram ID уже добавлен.",
  "error.last_admin": "Это единственный администратор с доступом. Сначала назначьте другого администратора, иначе управлять людьми будет некому.",
  "error.network": "Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.",
  "error.unknown": "Что-то пошло не так. Попробуйте ещё раз.",
} as const;

export type TextKey = keyof typeof ru;

const uz: Record<TextKey, string> = {
  "app.name": "Safar",
  "app.tagline": "Avtopark hisobi",

  "lang.ru": "Русский",
  "lang.uz": "Oʻzbekcha",
  "lang.label": "Til",

  "common.close": "Yopish",
  "common.choose": "Tanlang…",
  "common.loading": "Yuklanmoqda…",
  "common.retry": "Qayta urinish",
  "common.save": "Saqlash",
  "common.saving": "Saqlanmoqda…",

  "role.admin": "Admin",
  "role.owner": "Egasi",
  "role.driver": "Haydovchi",
  "role.office": "Ofis",

  "section.home": "Bosh sahifa",
  "section.people": "Odamlar",
  "section.settings": "Sozlamalar",
  "nav.sections": "Boʻlimlar",
  "nav.tabs": "Asosiy boʻlimlar",

  "signIn.title": "Kirish",
  "signIn.lead": "Kirish faqat Telegram orqali, parol yoʻq.",
  "signIn.inProgress": "Telegram orqali kirilmoqda…",
  "signIn.viaTelegram": "Telegram orqali kirish",
  "signIn.widgetHint": "Telegram tugmasini bosing va kirishni tasdiqlang.",
  "signIn.noBot": "Bu serverda Telegram orqali kirish hali sozlanmagan. Ilovani Telegram ichidan oching.",
  "signIn.dev.title": "Ishlab chiquvchi uchun kirish",
  "signIn.dev.hint": "Faqat mahalliy serverda: Telegram ID boʻyicha tekshiruvsiz kirish.",
  "signIn.dev.id": "Telegram ID",
  "signIn.dev.submit": "Kirish",
  "signIn.dev.badId": "Telegram ID ni raqamlar bilan kiriting.",

  "noAccess.title": "Ruxsat hali ochilmagan",
  "noAccess.text": "Telegram akkauntingiz ilovaga hali qoʻshilmagan. Administratordan sizni qoʻshishini soʻrang, shundan keyin kirish oʻzi ishlaydi.",
  "noAccess.idLabel": "Sizning Telegram ID",
  "noAccess.idHint": "Bu raqamni administratorga yuboring: u sizni shu raqam boʻyicha qoʻshadi.",
  "noAccess.copy": "Nusxa olish",
  "noAccess.copied": "Nusxa olindi",
  "noAccess.copyFailed": "Nusxa olib boʻlmadi. Raqamni qoʻlda yozib oling.",
  "noAccess.retry": "Qayta tekshirish",

  "home.greeting": "Assalomu alaykum, {name}!",
  "home.company": "Kompaniya",
  "home.role": "Sizning rolingiz",
  "home.later.title": "Keyinroq nima qoʻshiladi",
  "home.later.admin": "Maʼlumotnomalar, toifalar, valyuta kurslari, reyslar, kassa va hisobotlar.",
  "home.later.owner": "Reyslar va yuklar, kassa, haydovchilarga avanslar, mijozlar qarzlari va hisobotlar.",
  "home.later.driver": "Joriy reysingiz, hamyon, xarajatlar va valyuta ayirboshlash, ish haqi.",
  "home.later.office": "Birinchi versiyada ofis uchun boʻlimlar yoʻq. Ular keyinroq qoʻshiladi.",

  "settings.allSections": "Barcha boʻlimlar",
  "settings.other": "Boshqa sozlamalar",
  "settings.theme": "Mavzu",
  "settings.theme.system": "Avto",
  "settings.theme.light": "Yorugʻ",
  "settings.theme.dark": "Qorongʻi",
  "settings.signOut": "Chiqish",
  "settings.langSaveFailed": "Til saqlanmadi. Qayta urinib koʻring.",

  "people.lead": "Ilovaga kim va qaysi rol bilan kiradi. Har kim oʻz Telegram akkaunti orqali kiradi.",
  "people.add": "Qoʻshish",
  "people.add.title": "Yangi odam",
  "people.add.lead": "Telegram ID ni odam ilovani ochganda «Ruxsat hali ochilmagan» ekranida koʻradi.",
  "people.add.submit": "Qoʻshish",
  "people.edit.title": "Oʻzgartirish",
  "people.editOf": "Oʻzgartirish: {name}",
  "people.field.telegramId": "Telegram ID",
  "people.field.name": "Ism",
  "people.field.role": "Rol",
  "people.field.active": "Ruxsat ochiq",
  "people.field.activeHint": "Ruxsatsiz odam kira olmaydi, uning yozuvlari saqlanib qoladi.",
  "people.inactive": "Ruxsat yoʻq",
  "people.you": "Bu siz",
  "people.empty": "Hozircha hech kim yoʻq.",
  "people.loadFailed": "Roʻyxatni yuklab boʻlmadi. Aloqani tekshirib, qayta urinib koʻring.",
  "people.added": "Qoʻshildi: {name}",
  "people.saved": "Saqlandi",
  "people.badTelegramId": "Telegram ID faqat raqamlardan iborat.",
  "people.badName": "Ismni kiriting.",

  "error.bad_signature": "Telegram kirishni tasdiqlamadi. Ilovani qaytadan oching.",
  "error.expired": "Kirish maʼlumotlari eskirgan. Ilovani yopib, qaytadan oching.",
  "error.no_access": "Akkauntingiz hali qoʻshilmagan. Administratorga murojaat qiling.",
  "error.unauthorized": "Qaytadan kirish kerak.",
  "error.forbidden": "Bu amal faqat administratorga ruxsat etilgan.",
  "error.bad_request": "Maydonlarni tekshiring: nimadir notoʻgʻri toʻldirilgan.",
  "error.not_found": "Topilmadi. Sahifani yangilang.",
  "error.already_member": "Bunday Telegram ID li odam allaqachon qoʻshilgan.",
  "error.last_admin": "Bu ruxsati bor yagona administrator. Avval boshqa administrator tayinlang, aks holda odamlarni boshqaradigan hech kim qolmaydi.",
  "error.network": "Server bilan aloqa yoʻq. Internetni tekshirib, qayta urinib koʻring.",
  "error.unknown": "Nimadir xato ketdi. Qayta urinib koʻring.",
};

export const DICTIONARY: Record<Lang, Record<TextKey, string>> = { ru, uz };

/** The text under `key` in `lang`, with every `{word}` replaced by `params.word`. */
export function translate(lang: Lang, key: TextKey, params?: Record<string, string | number>): string {
  const text = DICTIONARY[lang][key];
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, word: string) => (word in params ? String(params[word]) : whole));
}

export type Translate = (key: TextKey, params?: Record<string, string | number>) => string;

export const isLang = (value: unknown): value is Lang => value === "ru" || value === "uz";

/**
 * The language to start in, before the server has said which one the person chose: the first of the hints that names a
 * language the app has ("uz", "uz-UZ", "uz-Latn" are Uzbek; "ru-RU" is Russian). Russian when none does.
 */
export function guessLang(hints: ReadonlyArray<string | null | undefined>): Lang {
  for (const hint of hints) {
    const code = hint?.toLowerCase().split(/[-_]/)[0];
    if (isLang(code)) return code;
  }
  return "ru";
}
