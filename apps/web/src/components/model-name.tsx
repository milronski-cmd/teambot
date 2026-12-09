import type { ProviderSettings } from "@teambot/contracts";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { cn } from "../lib/cn.ts";
import { modelName } from "../lib/labels.ts";

/** A model ref shown as provider and model ("Anthropic · claude-sonnet-5-5"), with the routing role it came from. */
export function ModelName({ refId, className }: { refId: string; className?: string }) {
  const { t } = useI18n();
  const settings = useApiQuery("settings");
  const providers = useApiQuery("providers");
  const labels = Object.fromEntries(Object.entries(settings.data?.providers ?? {}).map(([id, p]: [string, ProviderSettings]) => [id, p.label]));
  const m = modelName(refId, {
    ...(settings.data ? { routing: settings.data.routing } : {}),
    ...(providers.data ? { providers: providers.data } : {}),
    providerLabels: labels,
  });
  return (
    <span className={cn("inline-flex min-w-0 flex-col", className)} title={refId}>
      <span className="truncate text-ink">
        {m.provider && m.model ? (
          <>
            {m.provider} <span className="text-ink-3">·</span> {m.model}
          </>
        ) : (
          (m.provider ?? m.model ?? (m.role ? t("modelName.routed") : refId))
        )}
      </span>
      {m.role ? <span className="text-xs text-ink-3">{t("modelName.viaRole", { role: t(`modelRole.${m.role}`) })}</span> : null}
    </span>
  );
}
