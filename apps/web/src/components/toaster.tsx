import { useSyncExternalStore } from "react";
import { X } from "lucide-react";
import { cn } from "../lib/cn.ts";
import { useI18n } from "../i18n/i18n.tsx";

export interface Toast {
  id: number;
  title: string;
  body?: string;
  tone: "info" | "success" | "warning" | "danger";
}

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function toast(t: Omit<Toast, "id">, ttlMs = 6000): void {
  const id = nextId++;
  toasts = [...toasts.slice(-3), { ...t, id }];
  emit();
  if (ttlMs > 0) setTimeout(() => dismiss(id), ttlMs);
}

export function dismiss(id: number): void {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export function Toaster() {
  const { t } = useI18n();
  const list = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => toasts,
    () => toasts,
  );
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-4 end-4 z-[60] flex w-[min(360px,calc(100vw-2rem))] flex-col gap-2">
      {list.map((item) => (
        <div
          key={item.id}
          role="status"
          className={cn(
            "pointer-events-auto flex items-start gap-3 rounded-xl border border-line bg-surface px-4 py-3 shadow-float animate-fade-in",
            item.tone === "danger" && "border-s-4 border-s-danger",
            item.tone === "warning" && "border-s-4 border-s-warning",
            item.tone === "success" && "border-s-4 border-s-success",
          )}
        >
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-ink">{item.title}</p>
            {item.body ? <p className="mt-0.5 text-[13px] text-ink-2">{item.body}</p> : null}
          </div>
          <button type="button" onClick={() => dismiss(item.id)} className="rounded-md p-0.5 text-ink-3 hover:bg-hover hover:text-ink" aria-label={t("common.close")}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
