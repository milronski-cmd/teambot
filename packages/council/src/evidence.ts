import { Trust, type Evidence, type ToolContext } from "@teambot/contracts";
import { z } from "zod";

/**
 * Evidence as an agent writes it in a tool call. There is no `at`: the handler stamps it (see verifyEvidence).
 * Tool evidence references the id of the gated call it came from in `source.ref`.
 */
export const EvidenceInput = z.object({
  claim: z.string().min(1),
  value: z.union([z.string(), z.number()]).optional(),
  source: z.object({
    kind: z.enum(["tool", "api", "web", "document", "user", "agent"]),
    ref: z.string().optional(),
    title: z.string().optional(),
    url: z.string().optional(),
  }),
  trust: Trust.optional(),
});
export type EvidenceInput = z.infer<typeof EvidenceInput>;

export interface VerifiedEvidence {
  evidence: Evidence[];
  /** Claims whose tool reference did not resolve to a successful gated call; they now count as the agent's own claim. */
  downgraded: string[];
}

/**
 * Implements the evidence rule from common.ts (Provenance): an item whose `ref` is a successful gated call of this
 * run or task becomes tool evidence dated by that call; an item that claims kind "tool" without such a call is
 * downgraded to kind "agent" (not data); every other item is dated now. Agents never set evidence times.
 */
export function verifyEvidence(items: readonly EvidenceInput[], ctx: Pick<ToolContext, "lookupCall">, now: Date): VerifiedEvidence {
  const downgraded: string[] = [];
  const at = now.toISOString();
  const evidence = items.map((item): Evidence => {
    const { kind, ref, title, url } = item.source;
    const call = ref ? ctx.lookupCall(ref) : undefined;
    const base = {
      claim: item.claim,
      ...(item.value === undefined ? {} : { value: String(item.value) }),
    };
    if (call?.ok) {
      return {
        ...base,
        source: { kind: "tool", ref: call.id, title: title ?? call.toolId, ...(url ? { url } : {}), at: call.at },
        trust: item.trust ?? "unverified",
      };
    }
    const source = { ...(ref ? { ref } : {}), ...(title ? { title } : {}), ...(url ? { url } : {}), at };
    if (kind === "tool") {
      downgraded.push(item.claim);
      return { ...base, source: { kind: "agent", ...source }, trust: "unverified" };
    }
    return { ...base, source: { kind, ...source }, trust: item.trust ?? "unverified" };
  });
  return { evidence, downgraded };
}
