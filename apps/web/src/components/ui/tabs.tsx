// Adapted from shadcn/ui (MIT, Copyright (c) 2023 shadcn), restyled with TeamBot design tokens.
import type { ComponentProps } from "react";
import { Tabs as T } from "radix-ui";
import { cn } from "../../lib/cn.ts";

export const Tabs = T.Root;

/** Sections of one page. For switching views or filtering a list, use Segmented. */
export function TabsList({ className, ...props }: ComponentProps<typeof T.List>) {
  return <T.List className={cn("-mx-1 flex items-center gap-1 overflow-x-auto border-b border-line px-1 [scrollbar-width:none]", className)} {...props} />;
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof T.Trigger>) {
  return (
    <T.Trigger
      className={cn(
        "-mb-px inline-flex h-10 shrink-0 items-center gap-1.5 border-b-2 border-transparent px-2.5 text-base text-ink-3 transition-colors hover:text-ink focus-visible:rounded-md focus-visible:outline-offset-[-4px] data-[state=active]:border-accent data-[state=active]:font-medium data-[state=active]:text-ink [&_svg]:size-4",
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({ className, ...props }: ComponentProps<typeof T.Content>) {
  return <T.Content className={cn("pt-6 focus-visible:outline-none", className)} {...props} />;
}
