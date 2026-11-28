import * as React from "react";
import { cn } from "@/lib/utils";

type Props = Omit<React.ComponentProps<"button">, "onChange" | "role" | "type"> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
};

/**
 * A switch for what is on or off at once, without a "save" (a row of a list in use or not): a capsule with a knob, black
 * when on (white in the dark theme). Name it with `aria-label`. Wider than it looks to a finger: the strip around it
 * takes the press too.
 */
function Switch({ checked, onCheckedChange, className, ...props }: Props) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-slot="switch"
      className={cn(
        "relative h-[30px] w-[52px] flex-none cursor-pointer rounded-full border border-input-edge transition-colors duration-200 before:absolute before:-inset-x-1 before:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45",
        checked ? "bg-primary" : "bg-muted",
        className,
      )}
      onClick={() => onCheckedChange(!checked)}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          "absolute top-[2px] left-[2px] size-6 rounded-full transition-transform duration-200 motion-reduce:transition-none",
          checked ? "translate-x-[22px] bg-primary-foreground" : "bg-muted-foreground",
        )}
      />
    </button>
  );
}

export { Switch };
