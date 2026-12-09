import { useState } from "react";
import { ExternalLink, MonitorOff } from "lucide-react";
import { API_PREFIX } from "@teambot/contracts";
import { useServices } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { cn } from "../lib/cn.ts";

/**
 * Where a view URL from the server points: an MJPEG route of this API (shown as <img>, with the access token added)
 * or an external page such as a noVNC viewer (opened in a new tab; it cannot carry our token).
 */
export function resolveViewUrl(viewUrl: string, liveUrl: (path: string) => string | undefined): { kind: "mjpeg"; src: string } | { kind: "external"; href: string } | null {
  if (/^https?:\/\//i.test(viewUrl)) return { kind: "external", href: viewUrl };
  const path = viewUrl.startsWith(`${API_PREFIX}/`) ? viewUrl.slice(API_PREFIX.length) : viewUrl.startsWith("/") ? viewUrl : `/${viewUrl}`;
  const src = liveUrl(path);
  return src ? { kind: "mjpeg", src } : null;
}

/** Live picture of an agent's computer or the login station (MJPEG: the browser keeps the connection open). */
export function LiveView({ viewUrl, label, className }: { viewUrl: string; label: string; className?: string }) {
  const { t } = useI18n();
  const { liveUrl } = useServices();
  const [broken, setBroken] = useState(false);
  const target = resolveViewUrl(viewUrl, liveUrl);
  if (target?.kind === "external") {
    return (
      <a href={target.href} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1.5 text-[13px] text-accent-text hover:underline">
        <ExternalLink className="size-4" aria-hidden="true" />
        {t("computers.openViewer")}
      </a>
    );
  }
  if (!target || broken) {
    return (
      <div className={cn("flex aspect-video flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-line bg-sunken text-center text-[13px] text-ink-3", className)}>
        <MonitorOff className="size-6" aria-hidden="true" />
        {!target ? t("computers.noLiveDemo") : t("computers.liveFailed")}
      </div>
    );
  }
  return <img src={target.src} alt={label} onError={() => setBroken(true)} className={cn("aspect-video w-full rounded-lg border border-line bg-black object-contain", className)} />;
}
