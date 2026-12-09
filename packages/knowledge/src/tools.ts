import { z } from "zod";
import { describeWith, PLATFORM_TOOLS, ToolFailure, type ToolDescriptor, type ToolEntry, type ToolHandler } from "@teambot/contracts";
import { createPromptLoader, promptSections } from "./model.ts";
import type { KnowledgeServiceImpl } from "./service.ts";

const SearchInput = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(20).prefault(8),
});

export const KNOWLEDGE_SEARCH = "knowledge_search" as const;

/**
 * Platform tool knowledge_search (read, base). Its capability is reads-untrusted: the knowledge base is summaries of
 * web pages, forums and feeds, so the gate's Rule of Two treats a run that read it like one that browsed the web.
 * The description comes from prompts/knowledge/tools.md.
 */
export function createKnowledgeTools(knowledge: KnowledgeServiceImpl, opts: { promptsDir?: string } = {}): ToolEntry[] {
  const text = promptSections(createPromptLoader(opts.promptsDir)("tools"));
  const doc = (key: string) => text.get(key) ?? key;
  const descriptor: ToolDescriptor = {
    id: KNOWLEDGE_SEARCH,
    name: KNOWLEDGE_SEARCH,
    description: doc(KNOWLEDGE_SEARCH),
    inputSchema: z.toJSONSchema(SearchInput, { io: "input" }) as Record<string, unknown>,
    capabilities: ["reads-untrusted"],
    action: PLATFORM_TOOLS.knowledge_search.action,
    source: "core",
    requiresChangeProposal: false,
    deferred: false,
  };
  const handler: ToolHandler = async (input, ctx) => {
    const parsed = SearchInput.safeParse(input);
    if (!parsed.success) {
      const error = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      throw new ToolFailure(error, { success: false, code: "invalid", error });
    }
    const hits = await knowledge.searchDetailed(parsed.data.query, ctx.agent.id, parsed.data.limit);
    return {
      success: true,
      note: doc(`${KNOWLEDGE_SEARCH}.note`),
      results: hits.map(({ item, disputes }) => ({
        id: item.id,
        title: item.title,
        summary: item.summary,
        url: item.url,
        source: item.sourceKind,
        trust: item.trust,
        confirmedBy: item.confirmations.length,
        ...(disputes > 0 ? { disputedBy: disputes } : {}),
        ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
        fetchedAt: item.fetchedAt,
      })),
    };
  };
  // Approval-card phrase (ToolCallDescriber): what the call will do, in the person's language.
  const describeCall = describeWith({ nl: "in de kennisbank zoeken naar “{query}”", en: "search the knowledge base for “{query}”" });
  return [{ descriptor, handler, describeCall }];
}
