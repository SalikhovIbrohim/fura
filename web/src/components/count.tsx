import { cn } from "@/lib/utils";

/** How many matters wait: a small red number beside a word or over an icon. */
export const Count = ({ count, className }: { count: number; className?: string }) => (
  <span aria-hidden="true" className={cn("grid h-[17px] min-w-[17px] place-items-center rounded-full bg-destructive px-1 text-[10.5px] leading-none font-bold text-white", className)} data-count={count}>
    {count > 99 ? "99+" : count}
  </span>
);
