import type { Lang } from "./accounts.js";
import type { HistoryFields, ReadableDocument } from "./history.js";
import type { DocumentKind } from "./journal.js";
import { formatMinor } from "./proofs.js";

/**
 * The words of the mirrors and of the notifications: what the bot writes into the company's group, what stands in
 * the cells of the Google sheet, and what an owner is told privately. Plain text, in Russian and in Uzbek (Latin
 * script), built from the readable fields the history shows (`ReadableDocument` in history.ts): names and amounts,
 * never ids. Nothing here talks to Telegram, to Google or to the database.
 *
 * A message of the group is short enough for a phone: the first line says what happened, the lines under it name
 * what the entry has (the amount in its currency and, when that is not the dollar, in dollars; the category, the
 * driver, the client, the trip and the truck; the day, when it is not the day the entry was made on; who made it).
 */

type Words = {
  kinds: Record<DocumentKind, string>;
  cancelled: (what: string) => string;
  corrected: (what: string) => string;
  amount: string;
  received: string;
  settled: string;
  given: string;
  got: string;
  fxDifference: string;
  /** A revaluation of the balances of the company at once: its three titles, and the lines of the three kinds of balances. */
  revalued: { month_end: string; repeat: string; balances: string; asOf: string; cash: string; wallets: string; debts: string };
  category: string;
  driver: string;
  client: string;
  trip: string;
  truck: string;
  date: string;
  by: string;
  cancelledBy: string;
  correctedBy: string;
  none: string;
  tripNumber: (number: number) => string;
  tripClosed: (number: number) => string;
  closedBy: string;
  distance: string;
  km: (km: number) => string;
  expensesCount: string;
  proof: Record<"photo" | "video" | "video_note", string>;
  cashTopic: string;
  bind: {
    bound: (company: string) => string;
    topics: string;
    noTopics: string;
    skipped: (count: number) => string;
    notSupergroup: string;
    botNotAdmin: string;
    noTopicRights: string;
    cannotSend: string;
    taken: string;
    several: (list: string) => string;
    unknownCompany: (list: string) => string;
    failed: string;
  };
  sheet: {
    header: readonly string[];
    live: string;
    cancelled: string;
    corrected: string;
    tripClosed: string;
    proof: Record<"photo" | "video" | "video_note", string>;
    settledNote: (money: string) => string;
    gotNote: (money: string) => string;
  };
  notify: {
    tripClosed: (number: number) => string;
    overdrawn: (driver: string, net: string) => string;
    after: (what: string) => string;
    overdue: (client: string, days: number) => string;
    loadOf: (day: string) => string;
    openingDebt: (day: string) => string;
    remainder: (rest: string, amount: string) => string;
    daysOwed: (days: number) => string;
    openTrip: string;
    openDriver: string;
    openClient: string;
    /** Whom and what a request is about: the driver, then what he asks for. */
    asks: (driver: string, what: string) => string;
    coupons: (liters: string) => string;
    fuel: (name: string, liters: string) => string;
    approved: (what: string) => string;
    mayPay: string;
    willBeGiven: (amount: string) => string;
    couponsGiven: (liters: string, count: number, day: string) => string;
    rejected: (what: string) => string;
    issued: (amount: string) => string;
    confirmReceipt: string;
    giveOut: (driver: string, amount: string) => string;
    denied: (driver: string, amount: string) => string;
    restToTake: (driver: string, number: number, amounts: string) => string;
    broughtLess: (driver: string, amounts: string) => string;
    broughtMore: (driver: string, amounts: string) => string;
    moneyTaken: (amounts: string, by: string | null) => string;
    takingCancelled: (amounts: string) => string;
    tripReady: (number: number, plate: string) => string;
    tripConfirmed: (number: number) => string;
    salary: (amount: string) => string;
    departed: (driver: string, number: number, km: string) => string;
    odometerWrong: (number: number, km: string, end: boolean) => string;
    openRequests: string;
    openDesk: string;
    openRoad: string;
    openWallet: string;
    openCoupons: string;
  };
};

const WORDS: Record<Lang, Words> = {
  ru: {
    kinds: {
      load_accrual: "Начислен груз",
      client_payment: "Приход от клиента",
      advance_issue: "Аванс выдан",
      advance_confirm: "Аванс подтверждён водителем",
      exchange: "Обмен валюты",
      driver_expense: "Расход водителя",
      wallet_return: "Возврат в кассу от водителя",
      cash_expense: "Расход из кассы",
      salary_accrual: "Зарплата начислена",
      salary_payout: "Зарплата выплачена из кассы",
      salary_offset: "Зарплата зачтена из кошелька",
      revaluation: "Переоценка остатка",
      owner_contribution: "Взнос владельца",
      owner_withdrawal: "Дивиденд",
      opening_balance: "Начальный остаток",
      diesel_sale: "Продажа солярки",
      coupon_purchase: "Куплены талоны на солярку",
      coupon_use: "Заправка талонами",
      coupon_expired: "Просроченные талоны",
      wallet_setoff: "Зачёт валют при расчёте",
      wallet_difference: "Разница при расчёте с водителем",
      tank_opening: "Начальный остаток ёмкости",
      tank_arrival: "Приход солярки в ёмкость",
      tank_fill: "Заправка из ёмкости",
      tank_measure: "Замер ёмкости",
      supplier_payment: "Оплата поставщику солярки",
      truck_paper: "Оплата документа фуры",
      truck_paper_month: "Расход по документу фуры",
      reversal: "Отмена",
    },
    cancelled: (what) => `Отменено: ${what}`,
    corrected: (what) => `Исправлено: ${what}`,
    amount: "Сумма",
    received: "Получено",
    settled: "Закрыто долга",
    given: "Отдал",
    got: "Получил",
    fxDifference: "Курсовая разница",
    revalued: { month_end: "Месяц закрыт: переоценка остатков", repeat: "Повторная переоценка закрытого месяца", balances: "Переоценка остатков", asOf: "На дату", cash: "Касса", wallets: "Кошельки водителей", debts: "Долги клиентов" },
    category: "Категория",
    driver: "Водитель",
    client: "Клиент",
    trip: "Рейс",
    truck: "Фура",
    date: "Дата",
    by: "Внёс",
    cancelledBy: "Отменил",
    correctedBy: "Исправил",
    none: "нет",
    tripNumber: (number) => `№${number}`,
    tripClosed: (number) => `Рейс №${number} закрыт водителем`,
    closedBy: "Закрыл",
    distance: "Пробег",
    km: (km) => `${formatMinor(String(km), 0)} км`,
    expensesCount: "Расходов",
    proof: { photo: "Фото к расходу", video: "Видео к расходу", video_note: "Видео-кружок к расходу" },
    cashTopic: "Касса",
    bind: {
      bound: (company) => `Группа привязана: сюда будут приходить события компании «${company}».`,
      topics: "У каждой фуры будет своя тема, а всё без фуры пойдёт в тему «Касса».",
      noTopics: "Тем в группе нет, поэтому все события будут в общем чате. Чтобы у каждой фуры была своя тема, включите темы, дайте боту право управлять ими и отправьте /bind ещё раз.",
      skipped: (count) => `Прежние события сюда не отправлены (${count}). Отправить их можно в приложении: Настройки, «Зеркала».`,
      notSupergroup: "Не привязано: это обычная группа. Включите в настройках группы «Темы» (группа станет супергруппой) и отправьте /bind ещё раз.",
      botNotAdmin: "Не привязано: в группе с темами бот должен быть администратором с правом «Управление темами». Назначьте бота администратором и отправьте /bind ещё раз.",
      noTopicRights: "Не привязано: у бота нет права «Управление темами». Включите его в правах администратора и отправьте /bind ещё раз.",
      cannotSend: "Не привязано: бот не может писать в эту группу. Разрешите ему отправлять сообщения и отправьте /bind ещё раз.",
      taken: "Не привязано: эта группа уже привязана к другой компании.",
      several: (list) => `Вы админ в нескольких компаниях. Отправьте /bind и номер компании: ${list}.`,
      unknownCompany: (list) => `Такой компании у вас нет. Отправьте /bind и номер компании: ${list}.`,
      failed: "Не удалось проверить группу. Отправьте /bind ещё раз чуть позже.",
    },
    sheet: {
      header: ["Дата и время", "Кто внёс", "Операция", "Фура", "Рейс", "Водитель", "Клиент", "Категория", "Сумма", "Валюта", "Курс", "Сумма в USD", "Статус", "ID записи"],
      live: "действует",
      cancelled: "отменена",
      corrected: "исправлена",
      tripClosed: "Рейс закрыт водителем",
      proof: { photo: "Доказательство: фото", video: "Доказательство: видео", video_note: "Доказательство: видео-кружок" },
      settledNote: (money) => `закрыто долга ${money}`,
      gotNote: (money) => `получено ${money}`,
    },
    notify: {
      tripClosed: (number) => `Рейс №${number} закрыт водителем и ждёт подтверждения.`,
      overdrawn: (driver, net) => `Перерасход у водителя ${driver}: в кошельке ${net}.`,
      after: (what) => `После операции: ${what}`,
      overdue: (client, days) => `Клиент «${client}» не оплатил груз дольше ${days} дн.`,
      loadOf: (day) => `Груз от ${day}`,
      openingDebt: (day) => `Начальный долг от ${day}`,
      remainder: (rest, amount) => `Остаток: ${rest} из ${amount}`,
      daysOwed: (days) => `Дней с даты груза: ${days}`,
      openTrip: "Открыть рейс",
      openDriver: "Открыть водителя",
      openClient: "Открыть клиента",
      asks: (driver, what) => `${driver}: ${what}. Подтвердите.`,
      coupons: (liters) => `солярка талоном, ${liters} л`,
      fuel: (name, liters) => `${name}, ${liters} л`,
      approved: (what) => `Подтверждено: ${what}.`,
      mayPay: "Можно платить.",
      willBeGiven: (amount) => `Вам выдадут ${amount}.`,
      couponsGiven: (liters, count, day) => `Вам выдали талоны: ${liters} л, талонов: ${count}, до ${day}.`,
      rejected: (what) => `Отказ: ${what}.`,
      issued: (amount) => `Вам выдали ${amount}.`,
      confirmReceipt: "Подтвердите получение.",
      giveOut: (driver, amount) => `Выдайте ${amount}. Водитель: ${driver}.`,
      denied: (driver, amount) => `${driver} не получал ${amount}.`,
      restToTake: (driver, number, amounts) => `Рейс №${number} завершён. ${driver} сдаёт остаток: ${amounts}.`,
      broughtLess: (driver, amounts) => `${driver} сдал не всё, не хватает ${amounts}. Решите, что делать с разницей.`,
      broughtMore: (driver, amounts) => `${driver} сдал больше на ${amounts}. Решите, что делать с разницей.`,
      moneyTaken: (amounts, by) => `Деньги приняты: ${amounts}.${by === null ? "" : ` Принял: ${by}.`}`,
      takingCancelled: (amounts) => `Сдача остатка отменена: ${amounts} снова в вашем кошельке.`,
      tripReady: (number, plate) => `Новый рейс №${number}, фура ${plate}.`,
      tripConfirmed: (number) => `Рейс №${number} подтверждён.`,
      salary: (amount) => `Зарплата: ${amount}`,
      departed: (driver, number, km) => `${driver} выехал, рейс №${number}. Одометр ${km} км. Проверьте.`,
      odometerWrong: (number, km, end) => `Рейс №${number}: одометр ${end ? "в конце" : "на выезде"} ${km} км неверный. Исправьте.`,
      openRequests: "Открыть запросы",
      openDesk: "Открыть кассу",
      openRoad: "Открыть рейс",
      openWallet: "Открыть кошелёк",
      openCoupons: "Открыть талоны",
    },
  },
  uz: {
    kinds: {
      load_accrual: "Yuk hisoblandi",
      client_payment: "Mijozdan tushum",
      advance_issue: "Avans berildi",
      advance_confirm: "Avansni haydovchi tasdiqladi",
      exchange: "Valyuta ayirboshlash",
      driver_expense: "Haydovchi xarajati",
      wallet_return: "Haydovchidan kassaga qaytarildi",
      cash_expense: "Kassadan xarajat",
      salary_accrual: "Ish haqi hisoblandi",
      salary_payout: "Ish haqi kassadan toʻlandi",
      salary_offset: "Ish haqi hamyondan hisobga olindi",
      revaluation: "Qoldiqni qayta baholash",
      owner_contribution: "Egasining kiritmasi",
      owner_withdrawal: "Dividend",
      opening_balance: "Boshlangʻich qoldiq",
      diesel_sale: "Solyarka sotildi",
      coupon_purchase: "Solyarka talonlari sotib olindi",
      coupon_use: "Talon bilan yoqilgʻi quyildi",
      coupon_expired: "Muddati oʻtgan talonlar",
      wallet_setoff: "Hisob-kitobda valyutalar oʻzaro hisobga olindi",
      wallet_difference: "Haydovchi bilan hisob-kitobdagi farq",
      tank_opening: "Sigʻimning boshlangʻich qoldigʻi",
      tank_arrival: "Sigʻimga solyarka keldi",
      tank_fill: "Sigʻimdan yoqilgʻi quyildi",
      tank_measure: "Sigʻim oʻlchovi",
      supplier_payment: "Solyarka yetkazib beruvchiga toʻlov",
      truck_paper: "Fura hujjati uchun toʻlov",
      truck_paper_month: "Fura hujjati xarajati",
      reversal: "Bekor qilish",
    },
    cancelled: (what) => `Bekor qilindi: ${what}`,
    corrected: (what) => `Tuzatildi: ${what}`,
    amount: "Summa",
    received: "Olindi",
    settled: "Qarzdan yopildi",
    given: "Berdi",
    got: "Oldi",
    fxDifference: "Kurs farqi",
    revalued: { month_end: "Oy yopildi: qoldiqlar qayta baholandi", repeat: "Yopilgan oyni takroriy qayta baholash", balances: "Qoldiqlarni qayta baholash", asOf: "Sana holatiga", cash: "Kassa", wallets: "Haydovchilar hamyonlari", debts: "Mijozlar qarzlari" },
    category: "Toifa",
    driver: "Haydovchi",
    client: "Mijoz",
    trip: "Reys",
    truck: "Fura",
    date: "Sana",
    by: "Kiritdi",
    cancelledBy: "Bekor qildi",
    correctedBy: "Tuzatdi",
    none: "yoʻq",
    tripNumber: (number) => `№${number}`,
    tripClosed: (number) => `№${number} reysni haydovchi yopdi`,
    closedBy: "Yopdi",
    distance: "Bosib oʻtilgan yoʻl",
    km: (km) => `${formatMinor(String(km), 0)} km`,
    expensesCount: "Xarajatlar soni",
    proof: { photo: "Xarajat uchun foto", video: "Xarajat uchun video", video_note: "Xarajat uchun dumaloq video" },
    cashTopic: "Kassa",
    bind: {
      bound: (company) => `Guruh bogʻlandi: «${company}» kompaniyasining hodisalari shu yerga keladi.`,
      topics: "Har bir furaning oʻz mavzusi boʻladi, furasiz hodisalar esa «Kassa» mavzusiga tushadi.",
      noTopics: "Guruhda mavzular yoʻq, shuning uchun barcha hodisalar umumiy chatga keladi. Har bir furaga alohida mavzu kerak boʻlsa, mavzularni yoqing, botga ularni boshqarish huquqini bering va /bind ni qayta yuboring.",
      skipped: (count) => `Avvalgi hodisalar bu yerga yuborilmadi (${count}). Ularni ilovada yuborish mumkin: Sozlamalar, «Koʻzgular».`,
      notSupergroup: "Bogʻlanmadi: bu oddiy guruh. Guruh sozlamalarida «Mavzular»ni yoqing (guruh superguruhga aylanadi) va /bind ni qayta yuboring.",
      botNotAdmin: "Bogʻlanmadi: mavzuli guruhda bot «Mavzularni boshqarish» huquqiga ega administrator boʻlishi kerak. Botni administrator qiling va /bind ni qayta yuboring.",
      noTopicRights: "Bogʻlanmadi: botda «Mavzularni boshqarish» huquqi yoʻq. Uni administrator huquqlarida yoqing va /bind ni qayta yuboring.",
      cannotSend: "Bogʻlanmadi: bot bu guruhga yoza olmaydi. Unga xabar yuborishga ruxsat bering va /bind ni qayta yuboring.",
      taken: "Bogʻlanmadi: bu guruh boshqa kompaniyaga bogʻlangan.",
      several: (list) => `Siz bir nechta kompaniyada adminsiz. /bind va kompaniya raqamini yuboring: ${list}.`,
      unknownCompany: (list) => `Sizda bunday kompaniya yoʻq. /bind va kompaniya raqamini yuboring: ${list}.`,
      failed: "Guruhni tekshirib boʻlmadi. /bind ni birozdan soʻng qayta yuboring.",
    },
    sheet: {
      header: ["Sana va vaqt", "Kim kiritdi", "Operatsiya", "Fura", "Reys", "Haydovchi", "Mijoz", "Toifa", "Summa", "Valyuta", "Kurs", "USD dagi summa", "Holat", "Yozuv ID"],
      live: "amalda",
      cancelled: "bekor qilingan",
      corrected: "tuzatilgan",
      tripClosed: "Reysni haydovchi yopdi",
      proof: { photo: "Dalil: foto", video: "Dalil: video", video_note: "Dalil: dumaloq video" },
      settledNote: (money) => `qarzdan yopildi ${money}`,
      gotNote: (money) => `olindi ${money}`,
    },
    notify: {
      tripClosed: (number) => `№${number} reysni haydovchi yopdi, u tasdiqlashni kutmoqda.`,
      overdrawn: (driver, net) => `${driver} haydovchida ortiqcha sarf: hamyonda ${net}.`,
      after: (what) => `Shu operatsiyadan keyin: ${what}`,
      overdue: (client, days) => `«${client}» mijozi yuk uchun ${days} kundan ortiq toʻlamadi.`,
      loadOf: (day) => `${day} dagi yuk`,
      openingDebt: (day) => `${day} dagi boshlangʻich qarz`,
      remainder: (rest, amount) => `Qoldiq: ${rest} / ${amount}`,
      daysOwed: (days) => `Yuk sanasidan beri kunlar: ${days}`,
      openTrip: "Reysni ochish",
      openDriver: "Haydovchini ochish",
      openClient: "Mijozni ochish",
      asks: (driver, what) => `${driver}: ${what}. Tasdiqlang.`,
      coupons: (liters) => `talon bilan solyarka, ${liters} l`,
      fuel: (name, liters) => `${name}, ${liters} l`,
      approved: (what) => `Tasdiqlandi: ${what}.`,
      mayPay: "Toʻlash mumkin.",
      willBeGiven: (amount) => `Sizga ${amount} beriladi.`,
      couponsGiven: (liters, count, day) => `Sizga talonlar berildi: ${liters} l, talonlar: ${count}, ${day} gacha.`,
      rejected: (what) => `Rad etildi: ${what}.`,
      issued: (amount) => `Sizga ${amount} berildi.`,
      confirmReceipt: "Olganingizni tasdiqlang.",
      giveOut: (driver, amount) => `${amount} bering. Haydovchi: ${driver}.`,
      denied: (driver, amount) => `${driver} ${amount} olmagan.`,
      restToTake: (driver, number, amounts) => `№${number} reys tugadi. ${driver} qoldiqni topshiradi: ${amounts}.`,
      broughtLess: (driver, amounts) => `${driver} kam topshirdi: ${amounts}. Qaror qiling.`,
      broughtMore: (driver, amounts) => `${driver} ortiq topshirdi: ${amounts}. Qaror qiling.`,
      moneyTaken: (amounts, by) => `Pul qabul qilindi: ${amounts}.${by === null ? "" : ` Qabul qildi: ${by}.`}`,
      takingCancelled: (amounts) => `Topshirish bekor qilindi: ${amounts} yana hamyoningizda.`,
      tripReady: (number, plate) => `Yangi reys №${number}, fura ${plate}.`,
      tripConfirmed: (number) => `№${number} reys tasdiqlandi.`,
      salary: (amount) => `Oylik: ${amount}`,
      departed: (driver, number, km) => `${driver} yoʻlga chiqdi, reys №${number}. Odometr ${km} km. Tekshiring.`,
      odometerWrong: (number, km, end) => `№${number} reys: ${end ? "oxiridagi" : "yoʻlga chiqishdagi"} odometr ${km} km notoʻgʻri. Tuzating.`,
      openRequests: "Soʻrovlarni ochish",
      openDesk: "Kassani ochish",
      openRoad: "Reysni ochish",
      openWallet: "Hamyonni ochish",
      openCoupons: "Talonlarni ochish",
    },
  },
};

export const wordsOf = (lang: Lang): Words => WORDS[lang] ?? WORDS.ru;

/** The digits after the point of every currency, by its code. A currency that is not in it counts with two. */
export type Exponents = ReadonlyMap<string, number>;

/** "2026-11-26" as "26.11.2026". */
export const formatDay = (day: string): string => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** An amount with its currency: "4 750.00 RUB". */
export const money = (amountMinor: string, currency: string, exponents: Exponents): string => `${formatMinor(amountMinor, exponents.get(currency) ?? 2)} ${currency}`;

const SIGNS: Record<string, string> = { USD: "$", KZT: "₸", RUB: "₽" };
/** An amount as the screens of the driver say it: "500 $", "50 000 ₸", "12.50 $". */
export function shortMoney(amountMinor: string, currency: string, exponents: Exponents, lang: Lang): string {
  const sign = currency === "UZS" ? (lang === "uz" ? "soʻm" : "сум") : (SIGNS[currency] ?? currency);
  return `${formatMinor(amountMinor, exponents.get(currency) ?? 2).replace(/\.0+$/, "")} ${sign}`;
}

/** US cents as dollars: "50.00 USD". */
export const dollars = (usdMinor: string): string => `${formatMinor(usdMinor, 2)} USD`;

type Named = { nameRu: string; nameUz: string };
const nameOf = (named: Named, lang: Lang): string => (lang === "uz" ? named.nameUz : named.nameRu);

/** A category as people read it: "Топливо · Дизель". */
export function categoryText(category: NonNullable<HistoryFields["category"]>, lang: Lang): string {
  return category.parent ? `${nameOf(category.parent, lang)} · ${nameOf(category, lang)}` : nameOf(category, lang);
}

/** A moment as a day and an hour in a time zone: "26.11.2026 12:05". */
export function formatMoment(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("day")}.${part("month")}.${part("year")} ${part("hour")}:${part("minute")}`;
}

/** A line of a message: what it is about (`key`, to set two versions side by side), its label and its value. */
type Fact = { key: string; label: string; value: string };

/**
 * What a document says, line by line. `enteredOn` is the business day it was written on: the day of the operation is
 * told only when it is another one.
 */
function factsOf(doc: ReadableDocument, lang: Lang, exponents: Exponents, enteredOn: string): Fact[] {
  const words = wordsOf(lang);
  const fields = doc.fields;
  const facts: Fact[] = [];
  const add = (key: string, label: string, value: string | null | undefined) => {
    if (value !== null && value !== undefined && value !== "") facts.push({ key, label, value });
  };
  /** The amount, and beside it what the document is worth in dollars when the amount is in another currency. */
  const valued = (amount: { currency: string; amountMinor: string }): string => {
    const text = money(amount.amountMinor, amount.currency, exponents);
    return amount.currency === "USD" || doc.usdMinor === "0" ? text : `${text} (≈ ${dollars(doc.usdMinor)})`;
  };
  if (fields.amount) add("amount", words.amount, valued(fields.amount));
  if (fields.received) add("received", words.received, valued(fields.received));
  // The debt a payment closed is told when it is not the very money that came in.
  if (fields.settled && (fields.settled.currency !== fields.received?.currency || fields.settled.amountMinor !== fields.received?.amountMinor)) add("settled", words.settled, money(fields.settled.amountMinor, fields.settled.currency, exponents));
  if (fields.given) add("given", words.given, valued(fields.given));
  if (fields.got) add("got", words.got, money(fields.got.amountMinor, fields.got.currency, exponents));
  // A gain says so with its sign, as a loss does: "+5.26 USD", "-18.18 USD".
  const signed = (usdMinor: string): string => `${usdMinor.startsWith("-") || usdMinor === "0" ? "" : "+"}${dollars(usdMinor)}`;
  // The balances of the company revalued at once (the end of a month): the day they are valued on, and what the
  // desk, the wallets and the debts gained each, in one message however many balances there were.
  if (doc.revalued) {
    add("asOf", words.revalued.asOf, formatDay(doc.revalued.valueDate));
    for (const group of ["cash", "wallets", "debts"] as const) if (doc.revalued[group].count > 0) add(group, words.revalued[group], signed(doc.revalued[group].usdMinor));
  }
  if (doc.kind === "revaluation") add("fx", words.fxDifference, signed(doc.usdMinor));
  if (fields.category) add("category", words.category, categoryText(fields.category, lang));
  add("driver", words.driver, fields.driver);
  add("client", words.client, fields.client);
  if (doc.trip !== null) add("trip", words.trip, words.tripNumber(doc.trip));
  add("truck", words.truck, doc.truck);
  // (A revaluation of the balances has said its day already.)
  if (doc.docDate !== enteredOn && doc.docDate !== doc.revalued?.valueDate) add("date", words.date, formatDay(doc.docDate));
  return facts;
}

const lineOf = (fact: Fact): string => `${fact.label}: ${fact.value}`;

/** The first line of a message about a document: its kind in words. */
export const kindText = (kind: DocumentKind, lang: Lang): string => wordsOf(lang).kinds[kind];

/** The same for a document in hand: a revaluation of the balances of the company says which run wrote it. */
const titleOf = (doc: ReadableDocument, lang: Lang): string => (doc.revalued ? wordsOf(lang).revalued[doc.revalued.scope] : kindText(doc.kind, lang));

/** A new entry: what it is, what it holds, who made it. */
export function createdText(doc: ReadableDocument, lang: Lang, exponents: Exponents, enteredOn: string): string {
  const words = wordsOf(lang);
  return [titleOf(doc, lang), ...factsOf(doc, lang, exponents, enteredOn).map(lineOf), ...(doc.createdBy ? [`${words.by}: ${doc.createdBy}`] : [])].join("\n");
}

/**
 * A correction: the entry as it stands now, and beside every line that changed what it said before ("было → стало").
 * `before` is the version the new one replaced. `enteredOn` and `beforeEnteredOn` are the days the two were written on.
 */
export function correctedText(doc: ReadableDocument, before: ReadableDocument, lang: Lang, exponents: Exponents, enteredOn: string, beforeEnteredOn: string): string {
  const words = wordsOf(lang);
  const old = new Map(factsOf(before, lang, exponents, beforeEnteredOn).map((fact) => [fact.key, fact]));
  const now = factsOf(doc, lang, exponents, enteredOn);
  const lines = now.map((fact) => {
    const was = old.get(fact.key);
    old.delete(fact.key);
    if (was === undefined) return fact.key === "date" ? lineOf(fact) : `${fact.label}: ${words.none} → ${fact.value}`;
    return was.value === fact.value ? lineOf(fact) : `${fact.label}: ${was.value} → ${fact.value}`;
  });
  // What the old version named and the new one does not (the day apart: it is told only when it differs from the day of writing).
  for (const was of old.values()) if (was.key !== "date") lines.push(`${was.label}: ${was.value} → ${words.none}`);
  return [words.corrected(kindText(doc.kind, lang)), ...lines, ...(doc.createdBy ? [`${words.correctedBy}: ${doc.createdBy}`] : [])].join("\n");
}

/** A cancellation: what was cancelled, in full (the message must read alone when the original is gone), and by whom. */
export function cancelledText(doc: ReadableDocument, lang: Lang, exponents: Exponents, enteredOn: string): string {
  const words = wordsOf(lang);
  return [words.cancelled(kindText(doc.kind, lang)), ...factsOf(doc, lang, exponents, enteredOn).map(lineOf), ...(doc.hiddenBy ? [`${words.cancelledBy}: ${doc.hiddenBy}`] : [])].join("\n");
}

/** What a document is, in one line, for a caption and for a notification: "Расход водителя, 4 750.00 RUB, Топливо · Дизель". */
export function summaryText(doc: ReadableDocument, lang: Lang, exponents: Exponents): string {
  const fields = doc.fields;
  const amount = fields.amount ?? fields.received ?? fields.given;
  return [titleOf(doc, lang), ...(amount ? [money(amount.amountMinor, amount.currency, exponents)] : []), ...(fields.category ? [categoryText(fields.category, lang)] : [])].join(", ");
}

/** A trip its driver closed, as the mirrors tell it. `closedBy` is who pressed the button; `byDriver`: the driver himself. */
export type ClosedTrip = { number: number; plate: string; driver: string; closedBy: string | null; byDriver: boolean; distanceKm: number | null; expenses: number };

export function tripClosedText(trip: ClosedTrip, lang: Lang): string {
  const words = wordsOf(lang);
  return [
    words.tripClosed(trip.number),
    `${words.driver}: ${trip.driver}`,
    `${words.truck}: ${trip.plate}`,
    ...(trip.distanceKm === null ? [] : [`${words.distance}: ${words.km(trip.distanceKm)}`]),
    `${words.expensesCount}: ${trip.expenses}`,
    // Closed for the driver by somebody else: said, as the first line says "by the driver".
    ...(trip.closedBy && !trip.byDriver ? [`${words.closedBy}: ${trip.closedBy}`] : []),
  ].join("\n");
}

/** The caption of a proof forwarded to the group: what kind of file, and of which expense. */
export function proofCaption(kind: "photo" | "video" | "video_note", doc: ReadableDocument | null, lang: Lang, exponents: Exponents): string {
  const words = wordsOf(lang);
  if (doc === null) return words.proof[kind];
  const amount = doc.fields.amount;
  return [words.proof[kind], ...(doc.fields.category ? [categoryText(doc.fields.category, lang)] : []), ...(amount ? [money(amount.amountMinor, amount.currency, exponents)] : [])].join(" · ");
}

// ---------------------------------------------------------------------------------------------------------------
// The Google sheet

/** How many columns a row of the sheet has, and the letters of the last one, of the status and of the id of the record. */
export const SHEET_COLUMNS = 14;
export const SHEET_LAST_COLUMN = "N";
export const SHEET_STATUS_COLUMN = "M";
export const SHEET_ID_COLUMN = "N";

export type SheetStatus = "live" | "cancelled" | "corrected";
export const sheetStatusText = (status: SheetStatus, lang: Lang): string => wordsOf(lang).sheet[status];
export const sheetHeader = (lang: Lang): string[] => [...wordsOf(lang).sheet.header];

/** How many significant digits a cell of a sheet keeps exactly: a sheet counts in doubles, and so does the JSON on the way there. */
const SHEET_EXACT_DIGITS = 15;

/**
 * A decimal ("12800.00000000", "-1234.5") as a cell of the sheet: a number, which the owner can sum and filter, as
 * long as a number holds it exactly. A figure of more than 15 significant digits would be rounded on the way (a sum
 * above 2^53 minor units changes its last digits as a JavaScript number, and a sheet keeps no more itself): such a
 * figure is written as text, digit for digit. The mirror is a second copy of the records, and a copy does not round.
 */
export function sheetNumber(decimal: string): number | string {
  const match = /^(-?)0*([0-9]+)(?:\.([0-9]*?)0*)?$/.exec(decimal);
  if (!match) return decimal;
  const [, sign, whole, fraction = ""] = match;
  const text = `${sign}${whole}${fraction === "" ? "" : `.${fraction}`}`;
  const significant = `${whole}${fraction}`.replace(/^0+/, "");
  return significant.length <= SHEET_EXACT_DIGITS ? Number(text) : text;
}

/** A whole amount of minor units as a cell of the sheet: 1234.5 for "123450" with two digits. See `sheetNumber`. */
function asNumber(amountMinor: string, exponent: number): number | string {
  const negative = amountMinor.startsWith("-");
  const digits = (negative ? amountMinor.slice(1) : amountMinor).padStart(exponent + 1, "0");
  return sheetNumber(`${negative ? "-" : ""}${digits.slice(0, digits.length - exponent)}${exponent > 0 ? `.${digits.slice(-exponent)}` : ""}`);
}

/** What the status cell of a record says: whether it stands, was cancelled, or was replaced by a correction. */
export const sheetStatusOf = (doc: Pick<ReadableDocument, "hiddenAt" | "replacedBy">): SheetStatus => (doc.hiddenAt === null ? "live" : doc.replacedBy === null ? "cancelled" : "corrected");

/**
 * The row of a document: see the header. The amounts and the rate are numbers, so the owner can sum and filter them
 * (`sheetNumber` says when a figure is too long for that). The status is what the document is at the moment the row
 * is written, not "live" whatever happened since: a row that reaches the sheet after its cancellation was handled
 * (it was given up and sent again by the admin) must not show a cancelled record as one that stands.
 */
export function documentRow(doc: ReadableDocument, lang: Lang, exponents: Exponents, timeZone: string): Array<string | number> {
  const words = wordsOf(lang);
  const fields = doc.fields;
  const amount = fields.amount ?? fields.received ?? fields.given;
  let operation = titleOf(doc, lang);
  if (fields.settled && (fields.settled.currency !== fields.received?.currency || fields.settled.amountMinor !== fields.received?.amountMinor)) operation += ` (${words.sheet.settledNote(money(fields.settled.amountMinor, fields.settled.currency, exponents))})`;
  if (fields.got) operation += ` (${words.sheet.gotNote(money(fields.got.amountMinor, fields.got.currency, exponents))})`;
  return [
    formatMoment(doc.createdAt, timeZone),
    doc.createdBy ?? "",
    operation,
    doc.truck ?? "",
    doc.trip ?? "",
    fields.driver ?? "",
    fields.client ?? "",
    fields.category ? categoryText(fields.category, lang) : "",
    amount ? asNumber(amount.amountMinor, exponents.get(amount.currency) ?? 2) : "",
    amount ? amount.currency : "",
    amount && doc.rate !== null ? sheetNumber(doc.rate) : "",
    asNumber(doc.usdMinor, 2),
    sheetStatusText(sheetStatusOf(doc), lang),
    doc.id,
  ];
}

/** The row of a trip its driver closed. `at` is the moment of the closing; the distance stands in the column of the operation. */
export function tripClosedRow(trip: ClosedTrip, id: string, at: Date, lang: Lang, timeZone: string): Array<string | number> {
  const words = wordsOf(lang);
  const operation = trip.distanceKm === null ? words.sheet.tripClosed : `${words.sheet.tripClosed} (${words.km(trip.distanceKm)})`;
  return [formatMoment(at, timeZone), trip.closedBy ?? "", operation, trip.plate, trip.number, trip.driver, "", "", "", "", "", "", words.sheet.live, id];
}

/** The row of a proof of an expense: the file is in Telegram, the row says that it came, when and from whom. */
export function proofRow(kind: "photo" | "video" | "video_note", doc: ReadableDocument | null, id: string, at: Date, sentBy: string | null, lang: Lang, exponents: Exponents, timeZone: string): Array<string | number> {
  const words = wordsOf(lang);
  const amount = doc?.fields.amount;
  return [
    formatMoment(at, timeZone),
    sentBy ?? "",
    words.sheet.proof[kind],
    doc?.truck ?? "",
    doc?.trip ?? "",
    doc?.fields.driver ?? "",
    "",
    doc?.fields.category ? categoryText(doc.fields.category, lang) : "",
    amount ? asNumber(amount.amountMinor, exponents.get(amount.currency) ?? 2) : "",
    amount ? amount.currency : "",
    "",
    "",
    words.sheet.live,
    id,
  ];
}
