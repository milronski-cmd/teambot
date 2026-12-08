// Adapted from shadcn/ui (MIT, Copyright (c) 2023 shadcn), restyled with TeamBot design tokens.
import { cn } from "../../lib/cn.ts";

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn("animate-pulse rounded-lg bg-hover", className)} />;
}
