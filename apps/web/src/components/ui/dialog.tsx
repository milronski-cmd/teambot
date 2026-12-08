// Adapted from shadcn/ui (MIT, Copyright (c) 2023 shadcn), restyled with TeamBot design tokens.
import type { ReactNode } from "react";
import { Dialog as D } from "radix-ui";
import { X } from "lucide-react";
import { cn } from "../../lib/cn.ts";

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;

export function DialogContent({
  title,
  description,
  children,
  className,
  closeLabel,
  side,
}: {
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
  closeLabel: string;
  /** "right" renders a side sheet instead of a centred dialog. */
  side?: "right";
}) {
  return (
    <D.Portal>
      <D.Overlay className="fixed inset-0 z-40 bg-black/30 animate-fade-in dark:bg-black/50" />
      <D.Content
        className={cn(
          "fixed z-50 flex flex-col border border-line bg-surface shadow-float animate-fade-in focus:outline-none",
          side === "right"
            ? "inset-y-0 end-0 w-full max-w-xl rounded-s-xl"
            : "start-1/2 top-[12vh] max-h-[80vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 rounded-xl rtl:translate-x-1/2",
          className,
        )}
        {...(description ? {} : { "aria-describedby": undefined })}
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <D.Title className="truncate text-base font-semibold text-ink">{title}</D.Title>
            {description ? <D.Description className="mt-0.5 text-[13px] text-ink-3">{description}</D.Description> : null}
          </div>
          <D.Close className="-me-1 rounded-md p-1 text-ink-3 hover:bg-hover hover:text-ink" aria-label={closeLabel}>
            <X className="size-4" aria-hidden="true" />
          </D.Close>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </D.Content>
    </D.Portal>
  );
}
