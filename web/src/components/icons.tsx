/** The icons of the app, each drawn in a 24 by 24 box with one stroke. */
const ICONS = {
  home: "M4 11l8-7 8 7M6 9.5V19a1 1 0 0 0 1 1h3v-6h4v6h3a1 1 0 0 0 1-1V9.5",
  people: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14.8c1.8.7 3 2.6 3 5.2",
  book: "M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5v-15zM5 19.5A1.5 1.5 0 0 0 6.5 21H19M9 7.5h6M9 11h6",
  settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4",
  chevronRight: "M9 6l6 6-6 6",
  chevronLeft: "M15 6l-6 6 6 6",
  logout: "M9 4H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h3M14 8l4 4-4 4M18 12H9",
  plus: "M12 5v14M5 12h14",
  edit: "M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4",
  copy: "M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  send: "M21 3 10 14M21 3l-6.5 18-4.5-7-7-4.5L21 3z",
  x: "M6 6l12 12M18 6 6 18",
  // A banknote, and the three dots of "more".
  cash: "M4 7h16a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zM12 9.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8zM6.5 10.5v3M17.5 10.5v3",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  history: "M4 12a8 8 0 1 0 2.6-5.9M4 5v4h4M12 8v4.5l3 1.8",
  // A receipt with two lines: what is owed.
  debts: "M6 3h12v18l-3-2-3 2-3-2-3 2V3zM9.5 8.5h5M9.5 12.5h5",
  // A wallet: the body, the flap and the clasp.
  wallet: "M4 7.5A2.5 2.5 0 0 1 6.5 5H17a1 1 0 0 1 1 1v2M4 7.5V17a2 2 0 0 0 2 2h13a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H6.5A2.5 2.5 0 0 1 4 7.5zM16.5 13.5h.01",
  // A truck: the cab, the box and two wheels.
  truck: "M2.5 6.5h11v9.5h-11zM13.5 10h4l3 3.2V16h-7zM6.5 19a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6zM17 19a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6z",
  // A calendar with a tick: the month that is closed. A flag: the day the books start.
  calendar: "M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM4 10h16M8 3v4M16 3v4M9 15.2l2 2 4-4",
  flag: "M5 21V4M5 4.5h12.5l-2.5 4 2.5 4H5",
  // Three bars on a line: the reports. An arrow into a tray: a file to save.
  chart: "M4 20h16M7 20v-7M12 20V5M17 20v-10",
  download: "M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14",
  // A pin on the map. A pump with its hose. Two arrows: one currency for another. A wrench: something to put right.
  pin: "M12 21.5s-7-6.6-7-11.7a7 7 0 0 1 14 0c0 5.1-7 11.7-7 11.7zM12 12.3a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z",
  fuel: "M4 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16M3 21h12M7 7h4v4H7zM14 12h2a2 2 0 0 1 2 2v2.5a1.5 1.5 0 0 0 3 0V9l-3-3",
  swap: "M4 9h15M15.5 5.5 19 9l-3.5 3.5M20 16H5M8.5 12.5 5 16l3.5 3.5",
  wrench: "M14.7 6.3a4 4 0 0 1 5 5l-1-1.1-2 .3-.7-.7.3-2zM16 10.5 7.5 19a2.1 2.1 0 0 1-3-3L13 7.5",
  check: "M5 12.5l4.5 4.5L19 7.5",
  phone: "M6.5 3.5h3l1.5 4-2 1.5a12 12 0 0 0 6 6l1.5-2 4 1.5v3a2 2 0 0 1-2.2 2A17 17 0 0 1 4.5 5.7a2 2 0 0 1 2-2.2z",
  camera: "M4 8h3.2l1.6-2.5h6.4L16.8 8H20a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1zM12 10a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z",
  chevronDown: "M6 9l6 6 6-6",
} as const;

export type IconName = keyof typeof ICONS;

/** An icon in the color of the text around it. It says nothing to a screen reader: the button around it has the name. */
export function Icon({ name, size = 22, stroke = 1.8, className }: { name: IconName; size?: number; stroke?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={{ flex: "none" }}
    >
      <path d={ICONS[name]} />
    </svg>
  );
}
