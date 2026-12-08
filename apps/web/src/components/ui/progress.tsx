// Adapted from shadcn/ui (MIT, Copyright (c) 2023 shadcn), restyled with TeamBot design tokens.
import { Progress as P } from "radix-ui";
import { cn } from "../../lib/cn.ts";

export function Progress({ value, label, className, tone = "accent" }: { value: number; label: string; className?: string; tone?: "accent" | "success" | "warning" }) {
  const pct = Math.max(0, Math.min(100, Math.round(value * 100)));
  const fill = tone === "success" ? "bg-success" : tone === "warning" ? "bg-warning" : "bg-accent";
  return (
    <P.Root value={pct} aria-label={label} className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-hover", className)}>
      <P.Indicator className={cn("h-full rounded-full transition-[width] duration-500", fill)} style={{ width: `${pct}%` }} />
    </P.Root>
  );
}
