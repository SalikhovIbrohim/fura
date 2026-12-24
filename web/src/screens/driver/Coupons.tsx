import { useEffect, useMemo, useRef, useState } from "react";
import qrcode from "qrcode-generator";
import { couponsSeen, type MyCoupon } from "@/api";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { couponTerm } from "@/driver";
import { formatLiters } from "@/expenses";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText } from "@/rates";

/**
 * The coupons a driver holds (docs/spec.md, section 23), one to a page, the code as large as the phone is wide: the
 * station reads it from the screen. The number of a coupon is never written: he calls them "coupon 1, 2, 3".
 */

/** The black squares of a code as one path, with the quiet margin a reader needs around them. */
export function qrPath(code: string): { path: string; size: number } {
  const qr = qrcode(0, "M");
  qr.addData(code);
  qr.make();
  const count = qr.getModuleCount();
  let path = "";
  for (let y = 0; y < count; y++) {
    for (let x = 0; x < count; x++) {
      if (!qr.isDark(y, x)) continue;
      let width = 1;
      while (x + width < count && qr.isDark(y, x + width)) width++;
      path += `M${x + 4} ${y + 4}h${width}v1h-${width}z`;
      x += width;
    }
  }
  return { path, size: count + 8 };
}

function Qr({ code, label }: { code: string; label: string }) {
  const { path, size } = useMemo(() => qrPath(code), [code]);
  return (
    <svg viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label={label} className="mx-auto block w-full max-w-[340px]">
      <rect width="100%" height="100%" fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** How a coupon's term reads: "сегодня последний день", "до завтра", "до 27.12.2026". */
export function useTerm() {
  const t = useT();
  return (validUntil: string, today: string) => {
    const term = couponTerm(validUntil, today);
    return { soon: term !== "later", text: term === "today" ? t("drv.coupons.today") : term === "tomorrow" ? t("drv.coupons.tomorrow") : t("drv.coupons.until", { date: dayText(validUntil) }) };
  };
}

export function CouponsView({ coupons, today, onSeen, onFill }: { coupons: readonly MyCoupon[]; today: string; onSeen: () => void; onFill: () => void }) {
  const t = useT();
  const termOf = useTerm();
  const strip = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  const fresh = coupons.some((coupon) => coupon.isNew);
  useEffect(() => {
    // Without a connection the red dot simply stays until the next time.
    if (fresh) void couponsSeen().then(onSeen, () => {});
    // Once, when he opens them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const go = (by: 1 | -1) => strip.current?.scrollBy({ left: by * strip.current.clientWidth, behavior: "smooth" });
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <DialogTitle className="text-[24px]">{t("drv.coupons")}</DialogTitle>
      <DialogDescription className="sr-only">{t("drv.coupons.count", { count: coupons.length })}</DialogDescription>
      <div
        ref={strip}
        className="-mx-1 flex snap-x snap-mandatory gap-3 overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onScroll={(event) => setAt(Math.round(event.currentTarget.scrollLeft / Math.max(1, event.currentTarget.scrollWidth / coupons.length)))}
      >
        {coupons.map((coupon, index) => {
          const term = termOf(coupon.validUntil, today);
          return (
            <div key={coupon.id} className="w-full flex-none snap-center rounded-[26px] border border-input-edge bg-white p-3.5 text-center text-[#0e0f12]" data-coupon={index + 1}>
              <Qr code={coupon.code} label={t("drv.coupons.one", { number: index + 1 })} />
              <p className="flex flex-wrap items-baseline justify-center gap-x-3">
                <b className="text-[30px] leading-tight tabular-nums">{t("expense.liters", { value: formatLiters(coupon.litersMilli) })}</b>
                <span className={cn("text-[16px] text-[#41444c]", term.soon && "font-semibold text-[#a14a00]")}>{term.text}</span>
              </p>
            </div>
          );
        })}
      </div>
      {coupons.length > 1 && (
        <div className="flex items-center justify-center gap-4">
          <Button type="button" variant="outline" size="icon" aria-label={t("drv.coupons.previous")} disabled={at === 0} onClick={() => go(-1)}>
            <Icon name="chevronLeft" size={24} />
          </Button>
          <b className="min-w-[84px] text-center text-[17px] tabular-nums" role="status">
            {t("drv.coupons.of", { number: at + 1, count: coupons.length })}
          </b>
          <Button type="button" variant="outline" size="icon" aria-label={t("drv.coupons.next")} disabled={at >= coupons.length - 1} onClick={() => go(1)}>
            <Icon name="chevronRight" size={24} />
          </Button>
        </div>
      )}
      <Button type="button" size="lg" className="mt-auto h-[60px] text-[19px]" onClick={onFill} data-action="fill">
        <Icon name="fuel" size={22} />
        {t("drv.filled")}
      </Button>
    </div>
  );
}
