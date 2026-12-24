import { cn } from "@/lib/utils";

type Option<T extends string> = { value: T; label: string };

/**
 * A segment for a choice of two to four (the theme, the language, the role): a grey capsule, the chosen one filled black (white
 * in the dark theme). A group of buttons, the chosen one pressed. Up to three options share the width alike.
 */
export function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
  size = "md",
  className,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly Option<T>[];
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("flex gap-0.5 rounded-full border border-input-edge bg-muted p-[3px]", className)}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          className={cn(
            "min-w-0 cursor-pointer truncate rounded-full font-semibold whitespace-nowrap text-muted-foreground transition-[background-color,color] duration-200",
            // Four words of different length do not fit in equal parts of a narrow screen.
            options.length > 3 ? "flex-auto px-1.5" : "flex-1 px-3",
            size === "sm" ? "h-8 text-[13px]" : "h-[38px] text-[14px]",
            option.value === value && "bg-primary text-primary-foreground shadow-[0_2px_6px_rgba(10,12,16,0.16)]",
          )}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
