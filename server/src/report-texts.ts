import type { Lang } from "./accounts.js";

/**
 * The words of the Excel files of the reports, in the two languages of the app. The screens have their words in the
 * dictionary of the web app; a file is made by the server, so its words live here, as those of the mirrors live in
 * mirror-texts.ts. Typed so that a word missing in one language does not compile.
 */

const ru = {
  "report.summary": "Сводка",
  "report.trucks": "Прибыль по фурам",
  "report.trips": "Рейсы",
  "report.expenses": "Расходы по категориям",
  "report.debts": "Долги клиентов",
  "sheet.tripRows": "Грузы и расходы",
  "title.period": "{from} – {to}",
  "title.asOf": "на {day}",
  "title.generated": "сформирован {at}",
  "title.truck": "фура {plate}",
  "title.driver": "из кошелька: {name}",
  "total": "Итого",

  "summary.section": "Раздел",
  "summary.item": "Показатель",
  "summary.profit": "Прибыль за {from} – {to}",
  "summary.income": "Доходы",
  "summary.truckExpenses": "Расходы по фурам",
  "summary.companyExpenses": "Расходы компании",
  "summary.tripFx": "Курсовая разница рейсов",
  "summary.companyFx": "Курсовая разница компании",
  "summary.profitLine": "Прибыль",
  "summary.period": "Закрытый период",
  "summary.closedThrough": "Месяц закрыт по {day}",
  "summary.closedNone": "Закрытых месяцев пока нет",
  "summary.cash": "Касса",
  "summary.cashTotal": "Итого в кассе",
  "summary.drivers": "У водителей",
  "summary.driversTotal": "Итого у водителей",
  "summary.pending": "Выдано, не подтверждено",
  "summary.pendingTotal": "Итого выдано и не подтверждено",
  "summary.debts": "Долги клиентов",
  "summary.debtsTotal": "Итого долги клиентов",
  "summary.total": "Касса, водители и долги клиентов",

  "column.truck": "Фура",
  "column.driver": "Водитель",
  "column.trip": "Рейс №",
  "column.started": "Выезд",
  "column.income": "Доходы, $",
  "column.tripExpenses": "Расходы рейсов, $",
  "column.expenses": "Расходы, $",
  "column.salary": "Зарплата, $",
  "column.fx": "Курсовая разница, $",
  "column.truckExpenses": "Расходы вне рейсов, $",
  "column.profit": "Прибыль, $",
  "column.currency": "Валюта",
  "column.amount": "Сумма",
  "column.usd": "В долларах, $",
  "column.date": "Дата",
  "column.kind": "Вид",
  "column.description": "Описание",
  "column.incomeUsd": "Доход, $",
  "column.expenseUsd": "Расход, $",
  "column.category": "Категория",
  "column.subcategory": "Подкатегория",
  "column.client": "Клиент",
  "column.accrued": "Начислено",
  "column.paid": "Оплачено",
  "column.balance": "Остаток",
  "column.unpaid": "Не оплачено по грузам",
  "column.prepaid": "Предоплата",
  "column.age0": "До 30 дней",
  "column.age31": "31–60 дней",
  "column.age61": "61–90 дней",
  "column.age91": "Больше 90 дней",
  "column.overdue": "Просрочено",
  "column.oldest": "Старейший неоплаченный груз",
  "column.days": "Дней",
  "column.balanceUsd": "Остаток, $",

  "trucks.total": "Итого по фурам",
  "trucks.inactive": "{plate} (не используется)",
  "trucks.companyExpenses": "Расходы компании",
  "trucks.companyFx": "Курсовая разница компании",
  "trucks.profit": "Прибыль компании за период",

  "rows.load": "Груз",
  "rows.expense": "Расход",
  "rows.salary": "Зарплата",
  "rows.exchange": "Курсовая разница обмена",
  "rows.storno": "{kind}: исправление записи от {day}",
  "rows.route": "{client}: {from} → {to}",
  "rows.fromWallet": "{category}, из кошелька: {driver}",
  "rows.exchangeText": "{from} → {to}",

  "expenses.none": "Без подкатегории",
  "debts.clientTotal": "{client}: итого",
} as const;

export type ReportTextKey = keyof typeof ru;

const uz: Record<ReportTextKey, string> = {
  "report.summary": "Xulosa",
  "report.trucks": "Furalar boʻyicha foyda",
  "report.trips": "Reyslar",
  "report.expenses": "Toifalar boʻyicha xarajatlar",
  "report.debts": "Mijozlar qarzlari",
  "sheet.tripRows": "Yuklar va xarajatlar",
  "title.period": "{from} – {to}",
  "title.asOf": "{day} holatiga",
  "title.generated": "{at} da tuzilgan",
  "title.truck": "fura {plate}",
  "title.driver": "hamyondan: {name}",
  "total": "Jami",

  "summary.section": "Boʻlim",
  "summary.item": "Koʻrsatkich",
  "summary.profit": "{from} – {to} uchun foyda",
  "summary.income": "Daromadlar",
  "summary.truckExpenses": "Furalar xarajatlari",
  "summary.companyExpenses": "Kompaniya xarajatlari",
  "summary.tripFx": "Reyslarning kurs farqi",
  "summary.companyFx": "Kompaniyaning kurs farqi",
  "summary.profitLine": "Foyda",
  "summary.period": "Yopilgan davr",
  "summary.closedThrough": "Oy {day} gacha yopilgan",
  "summary.closedNone": "Hozircha yopilgan oy yoʻq",
  "summary.cash": "Kassa",
  "summary.cashTotal": "Kassada jami",
  "summary.drivers": "Haydovchilarda",
  "summary.driversTotal": "Haydovchilarda jami",
  "summary.pending": "Berilgan, tasdiqlanmagan",
  "summary.pendingTotal": "Berilgan va tasdiqlanmagan jami",
  "summary.debts": "Mijozlar qarzlari",
  "summary.debtsTotal": "Mijozlar qarzlari jami",
  "summary.total": "Kassa, haydovchilar va mijozlar qarzlari",

  "column.truck": "Fura",
  "column.driver": "Haydovchi",
  "column.trip": "Reys №",
  "column.started": "Joʻnagan",
  "column.income": "Daromadlar, $",
  "column.tripExpenses": "Reys xarajatlari, $",
  "column.expenses": "Xarajatlar, $",
  "column.salary": "Ish haqi, $",
  "column.fx": "Kurs farqi, $",
  "column.truckExpenses": "Reysdan tashqari xarajatlar, $",
  "column.profit": "Foyda, $",
  "column.currency": "Valyuta",
  "column.amount": "Summa",
  "column.usd": "Dollarda, $",
  "column.date": "Sana",
  "column.kind": "Turi",
  "column.description": "Tavsif",
  "column.incomeUsd": "Daromad, $",
  "column.expenseUsd": "Xarajat, $",
  "column.category": "Toifa",
  "column.subcategory": "Kichik toifa",
  "column.client": "Mijoz",
  "column.accrued": "Hisoblangan",
  "column.paid": "Toʻlangan",
  "column.balance": "Qoldiq",
  "column.unpaid": "Yuklar boʻyicha toʻlanmagan",
  "column.prepaid": "Oldindan toʻlangan",
  "column.age0": "30 kungacha",
  "column.age31": "31–60 kun",
  "column.age61": "61–90 kun",
  "column.age91": "90 kundan ortiq",
  "column.overdue": "Muddati oʻtgan",
  "column.oldest": "Eng eski toʻlanmagan yuk",
  "column.days": "Kun",
  "column.balanceUsd": "Qoldiq, $",

  "trucks.total": "Furalar boʻyicha jami",
  "trucks.inactive": "{plate} (ishlatilmaydi)",
  "trucks.companyExpenses": "Kompaniya xarajatlari",
  "trucks.companyFx": "Kompaniyaning kurs farqi",
  "trucks.profit": "Kompaniyaning davr uchun foydasi",

  "rows.load": "Yuk",
  "rows.expense": "Xarajat",
  "rows.salary": "Ish haqi",
  "rows.exchange": "Ayirboshlashning kurs farqi",
  "rows.storno": "{kind}: {day} dagi yozuvni tuzatish",
  "rows.route": "{client}: {from} → {to}",
  "rows.fromWallet": "{category}, hamyondan: {driver}",
  "rows.exchangeText": "{from} → {to}",

  "expenses.none": "Kichik toifasiz",
  "debts.clientTotal": "{client}: jami",
};

const TEXTS: Record<Lang, Record<ReportTextKey, string>> = { ru, uz };

/** The words of a language: `t(key, values)` puts the values into the places the text names in braces. */
export function reportTexts(lang: Lang): (key: ReportTextKey, values?: Record<string, string | number>) => string {
  const texts = TEXTS[lang];
  return (key, values = {}) => texts[key].replace(/\{([a-z]+)\}/gi, (whole, name: string) => (name in values ? String(values[name]) : whole));
}

/** A day as people of both languages write it: 26.11.2026. */
export const dayText = (day: string): string => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** A moment by the clock of a time zone: "26.11.2026 14:05". */
export function momentText(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const part = (type: string) => parts.find((item) => item.type === type)!.value;
  return `${part("day")}.${part("month")}.${part("year")} ${part("hour")}:${part("minute")}`;
}
