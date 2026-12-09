import type { ReactNode } from "react";
import { cn } from "../../lib/cn.ts";

export interface SegmentedOption<V extends string> {
  value: V;
  label: ReactNode;
  icon?: ReactNode;
}

/**
 * One choice out of a few: a view switch or a list filter. "toggle" renders pressed buttons in a group (the choice
 * changes what is shown); "radio" renders a radiogroup (the choice is a setting).
 */
export function Segmented<V extends string>({
  options,
  value,
  onChange,
  label,
  mode = "toggle",
  size = "md",
  className,
}: {
  options: SegmentedOption<V>[];
  value: V;
  onChange: (v: V) => void;
  label: string;
  mode?: "toggle" | "radio";
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <div role={mode === "radio" ? "radiogroup" : "group"} aria-label={label} className={cn("inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-hover p-0.5 [scrollbar-width:none]", className)}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            {...(mode === "radio" ? { role: "radio", "aria-checked": on } : { "aria-pressed": on })}
            onClick={() => onChange(o.value)}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 font-medium text-ink-3 transition-colors hover:text-ink focus-visible:outline-offset-0 [&_svg]:size-4 [&_svg]:shrink-0",
              size === "sm" ? "h-7 text-sm" : "h-8 text-sm",
              on && "bg-surface text-ink shadow-raised",
            )}
          >
            {o.icon}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
