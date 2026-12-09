import type { KeyboardEvent, ReactNode } from "react";
import { cn } from "../../lib/cn.ts";

export interface SegmentedOption<V extends string> {
  value: V;
  label: ReactNode;
  icon?: ReactNode;
}

/**
 * One choice out of a few: a view switch or a list filter. "toggle" renders pressed buttons in a group (the choice
 * changes what is shown); "radio" renders a radiogroup (the choice is a setting) with one tab stop and arrow keys.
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
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    const next = e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 : step === undefined ? undefined : (i + step + options.length) % options.length;
    if (next === undefined) return;
    e.preventDefault();
    onChange(options[next]!.value);
    (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };
  return (
    <div role={mode === "radio" ? "radiogroup" : "group"} aria-label={label} className={cn("inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-hover p-0.5 [scrollbar-width:none]", className)}>
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            {...(mode === "radio" ? { role: "radio", "aria-checked": on, tabIndex: on ? 0 : -1, onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => onKeyDown(e, i) } : { "aria-pressed": on })}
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
