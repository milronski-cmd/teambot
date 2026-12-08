import { z } from "zod";
import { newId, type KnowledgeItem, type LearningProposal } from "@teambot/contracts";
import type { Ctx } from "./context.ts";
import { looksLikeFeed, parseFeed } from "./feed.ts";
import { t } from "./i18n.ts";
import { generateJson } from "./model.ts";
import { acceptDrafts, expireOldProposals, ProposalDraft, validDrafts } from "./reflect.ts";
import { searchKnowledge } from "./search.ts";
import { parseRepo } from "./sources.ts";
import { clip, contentHash, hostOf, htmlToText, pageToText, sha256 } from "./text.ts";
import { initialTrust } from "./trust.ts";

const EvaluateOut = z.object({
  verdict: z.enum(["useful", "not-useful", "unsure"]),
  reasoning: z.string().min(1).max(4000),
  summary: z.string().max(1500).default(""),
  proposals: z.array(ProposalDraft).max(10).default([]),
});
const EvaluateAccept = EvaluateOut.extend({ proposals: z.array(z.unknown()).prefault([]) });

export interface ForwardedDoc {
  title: string;
  text: string;
  kind: "github-repo" | "feed" | "page";
}

const MAX_TEXT = 12_000;

export async function readForwarded(ctx: Ctx, url: string): Promise<ForwardedDoc> {
  const repo = hostOf(url) === "github.com" ? parseRepo(url) : undefined;
  if (repo && /^https?:\/\/(www\.)?github\.com\/[\w.-]+\/[\w.-]+\/?$/i.test(url.trim())) {
    const headers = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
    const meta = await ctx.http.getJson<{ full_name?: string; description?: string | null; stargazers_count?: number; pushed_at?: string; license?: { spdx_id?: string } | null; topics?: string[]; archived?: boolean }>(
      `https://api.github.com/repos/${repo.owner}/${repo.repo}`,
      { headers },
    );
    let readme = "";
    try {
      readme = (await ctx.http.getText(`https://api.github.com/repos/${repo.owner}/${repo.repo}/readme`, { headers: { ...headers, accept: "application/vnd.github.raw+json" } })).text;
    } catch {
      readme = "";
    }
    const facts = [
      meta.description ?? "",
      `stars: ${meta.stargazers_count ?? 0}`,
      `last push: ${meta.pushed_at ?? "unknown"}`,
      `licence: ${meta.license?.spdx_id ?? "none"}`,
      meta.archived ? "archived: yes" : "",
      meta.topics?.length ? `topics: ${meta.topics.join(", ")}` : "",
    ].filter(Boolean);
    return { title: meta.full_name ?? `${repo.owner}/${repo.repo}`, text: clip(`${facts.join("\n")}\n\nREADME:\n${readme}`, MAX_TEXT), kind: "github-repo" };
  }
  const res = await ctx.http.getText(url, { headers: { accept: "text/html, application/xhtml+xml, text/plain, application/xml;q=0.9, */*;q=0.5" } });
  if (looksLikeFeed(res.text)) {
    const feed = parseFeed(res.text);
    return { title: feed.title || url, text: clip(feed.entries.map((e) => `- ${e.title}: ${clip(e.text, 300)}`).join("\n"), MAX_TEXT), kind: "feed" };
  }
  if (/html/i.test(res.contentType) || /<html|<body/i.test(res.text.slice(0, 3000))) {
    const page = pageToText(res.text);
    return { title: page.title || url, text: clip(page.text, MAX_TEXT), kind: "page" };
  }
  return { title: url, text: clip(htmlToText(res.text), MAX_TEXT), kind: "page" };
}

export async function evaluateForwardedLink(
  ctx: Ctx,
  url: string,
  agentId: string,
): Promise<{ verdict: "useful" | "not-useful" | "unsure"; reasoning: string; proposals: LearningProposal[] }> {
  const agent = ctx.agent(agentId);
  const lang = ctx.language([agent]);
  let doc: ForwardedDoc;
  try {
    doc = await readForwarded(ctx, url);
  } catch (err) {
    return { verdict: "unsure", reasoning: t(lang, "forwarded.fetchFailed", { url, error: err instanceof Error ? err.message : String(err) }), proposals: [] };
  }
  if (doc.text.replace(/\s+/g, "").length < 40) return { verdict: "unsure", reasoning: t(lang, "forwarded.empty", { url }), proposals: [] };

  const known = await searchKnowledge(ctx, `${doc.title} ${clip(doc.text, 300)}`, agentId, 5);
  const material = `${doc.title}\n${doc.text}`;
  const out = await generateJson(ctx.deps.models, {
    role: ctx.role("evaluate"),
    name: "knowledge_forwarded",
    system: ctx.prompt("evaluate-forwarded", { language: lang === "nl" ? "Dutch" : "English", maxProposals: String(ctx.limits.maxProposalsPerRun) }),
    input: {
      agent: agent ? { name: agent.name, role: agent.role, description: clip(agent.description || agent.instructions, 800), skills: agent.skills } : { id: agentId },
      alreadyKnown: known.map((k) => ({ title: k.title, summary: k.summary, url: k.url, trust: k.trust })),
      forwarded: { url, kind: doc.kind, title: doc.title, text: doc.text },
    },
    schema: EvaluateOut,
    accept: EvaluateAccept,
    agentId,
  });

  if (out.verdict !== "useful") return { verdict: out.verdict, reasoning: out.reasoning, proposals: [] };

  const hash = contentHash(doc.title, doc.text);
  if (!ctx.store.hasHash(hash) && !ctx.store.hasUrl(url)) {
    const item: KnowledgeItem = {
      id: newId("kno"),
      url,
      title: clip(doc.title, 300),
      summary: clip(out.summary.trim() || out.reasoning, 1200),
      sourceKind: "user-forwarded",
      trust: initialTrust(doc.kind === "github-repo" ? "github" : "user-forwarded", url, ctx.deps.officialHosts ?? []),
      confirmations: [],
      relevance: { [agentId]: 1 },
      fetchedAt: ctx.now().toISOString(),
      contentHash: hash,
    };
    const embedding = (await ctx.embed([`${item.title}\n${item.summary}`]))?.[0];
    ctx.store.insertItem(item, undefined, embedding);
  }

  expireOldProposals(ctx);
  // CONTRACT-PROPOSAL: LearningProposal.runId is required, but a forwarded link has no run. We use a stable
  // pseudo run id "fwd_<hash of url>" until the contract gets an optional runId plus a source field.
  const proposals = acceptDrafts(ctx, validDrafts(out.proposals), { runId: `fwd_${sha256(url).slice(0, 20)}`, agentId, material, loadedSkills: agent?.skills ?? [] });
  return { verdict: "useful", reasoning: out.reasoning, proposals };
}
