import { CHANGE_PROPOSAL_FIELD, callFields, resourceLabel, type ChangeRecord, type Locale, type ToolCallDescriber, type ToolDescriptor } from "@teambot/contracts";
import { t } from "./i18n.ts";

const MAX_PHRASE = 160;

const clip = (s: string): string => (s.length > MAX_PHRASE ? `${s.slice(0, MAX_PHRASE - 1).trimEnd()}…` : s);

function described(describeCall: ToolCallDescriber | undefined, input: Record<string, unknown>, locale: Locale): string | undefined {
  if (!describeCall) return undefined;
  try {
    const phrase = describeCall(input, locale)?.replace(/\s+/g, " ").trim();
    return phrase ? phrase : undefined;
  } catch {
    return undefined; // a describer is a nicety: a bug in one never blocks the approval
  }
}

/**
 * The verb phrase of an approval card's title, completing "{agent} wil …" / "{agent} wants to …": the change it
 * carries out when the call comes with a change proposal, else the tool's own describer, else the tool's action and
 * its main input fields.
 */
export function callPhrase(q: { descriptor: Pick<ToolDescriptor, "name" | "action">; input: Record<string, unknown>; locale: Locale; record?: ChangeRecord; describeCall?: ToolCallDescriber }): string {
  const { descriptor: d, input, locale } = q;
  if (q.record) return clip(t(locale, `change.${q.record.kind}`, { resource: resourceLabel(q.record.resource), tool: d.name }));
  const own = described(q.describeCall, input, locale);
  if (own) return clip(own);
  const phrase = t(locale, `phrase.${d.action}`, { tool: d.name });
  const detail = callFields(input, 3, [CHANGE_PROPOSAL_FIELD]);
  return clip(detail ? t(locale, "phrase.withInput", { phrase, input: detail }) : phrase);
}
