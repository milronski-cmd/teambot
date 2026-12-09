import { z } from "zod";
import { newId, type KnowledgeItem, type LearningProposal } from "@teambot/contracts";
import type { Ctx } from "./context.ts";
import { looksLikeFeed, parseFeed } from "./feed.ts";
import { HttpError } from "./http.ts";
import { t } from "./i18n.ts";
import { generateJson } from "./model.ts";
import { acceptDrafts, expireOldProposals, ProposalDraft, skillBodies, validDrafts } from "./reflect.ts";
import { searchKnowledge } from "./search.ts";
import { parseRepo } from "./sources.ts";
import { clip, contentHash, hostOf, htmlToText, pageToText, tokens } from "./text.ts";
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
const SKILLS_SHOWN = 2;
const SKILL_BODY_CHARS = 5000;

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

/** The agent's own skills that the forwarded text is most about (share of a skill's name/description words found in it). */
function skillsAbout(ctx: Ctx, skillIds: string[], text: string): string[] {
  const skills = ctx.deps.skills;
  if (!skills) return [];
  const words = new Set(tokens(text));
  return skillIds
    .flatMap((id) => {
      const meta = skills.get(id);
      if (!meta) return [];
      const own = [...new Set(tokens(`${meta.name} ${meta.description}`))];
      const score = own.length ? own.filter((w) => words.has(w)).length / own.length : 0;
      return score >= 0.2 ? [{ id, score }] : [];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, SKILLS_SHOWN)
    .map((s) => s.id);
}

export async function evaluateForwardedLink(
  ctx: Ctx,
  url: string,
  agentId: string,
): Promise<{ verdict: "useful" | "not-useful" | "unsure"; reasoning: string; proposals: LearningProposal[] }> {
  const agent = ctx.agent(agentId);
  // The verdict, its reasoning and the proposals are shown to the person who forwarded the link.
  const lang = ctx.personLanguage();
  let doc: ForwardedDoc;
  try {
    doc = await readForwarded(ctx, url);
  } catch (err) {
    if (err instanceof HttpError && err.reason === "blocked") return { verdict: "unsure", reasoning: t(lang, "forwarded.blocked", { url }), proposals: [] };
    return { verdict: "unsure", reasoning: t(lang, "forwarded.fetchFailed", { url, error: err instanceof Error ? err.message : String(err) }), proposals: [] };
  }
  if (doc.text.replace(/\s+/g, "").length < 40) return { verdict: "unsure", reasoning: t(lang, "forwarded.empty", { url }), proposals: [] };

  const known = await searchKnowledge(ctx, `${doc.title} ${clip(doc.text, 300)}`, agentId, 5);
  const material = `${doc.title}\n${doc.text}`;
  const bodies = await skillBodies(ctx, skillsAbout(ctx, agent?.skills ?? [], material));
  const out = await generateJson(ctx.deps.models, {
    role: ctx.role("evaluate"),
    name: "knowledge_forwarded",
    system: ctx.prompt("evaluate-forwarded", { language: lang === "nl" ? "Dutch" : "English", maxProposals: String(ctx.limits.maxProposalsPerRun) }),
    input: {
      agent: agent ? { name: agent.name, role: agent.role, description: clip(agent.description || agent.instructions, 800), skills: agent.skills, inTeam: Boolean(agent.teamId) } : { id: agentId },
      alreadyKnown: known.map((k) => ({ title: k.title, summary: k.summary, url: k.url, trust: k.trust })),
      skills: [...bodies].map(([id, body]) => ({ id, body: clip(body, SKILL_BODY_CHARS) })),
      forwarded: { url, kind: doc.kind, title: doc.title, text: doc.text },
    },
    schema: EvaluateOut,
    accept: EvaluateAccept,
    agentId,
  });

  if (out.verdict !== "useful") return { verdict: out.verdict, reasoning: out.reasoning, proposals: [] };

  const hash = contentHash(doc.title, doc.text);
  if (!ctx.store.hasHash(hash) && !ctx.store.hasUrl(url)) {
    const trust = initialTrust(doc.kind === "github-repo" ? "github" : "user-forwarded", url, ctx.deps.officialHosts ?? []);
    const item: KnowledgeItem = {
      id: newId("kno"),
      url,
      title: clip(doc.title, 300),
      summary: clip(out.summary.trim() || out.reasoning, 1200),
      sourceKind: "user-forwarded",
      trust,
      sourceTrust: trust,
      confirmations: [],
      relevance: { [agentId]: 1 },
      fetchedAt: ctx.nowIso(),
      contentHash: hash,
    };
    const emb = await ctx.embed([`${item.title}\n${item.summary}`], "passage");
    const vector = emb?.vectors[0];
    const saved = ctx.store.insertItem(item, undefined, vector && emb ? { vector, model: emb.model } : undefined);
    if (saved) ctx.publish({ type: "knowledge.added", data: { itemId: saved.id, agentIds: [agentId] } });
  }

  expireOldProposals(ctx);
  const proposals = acceptDrafts(ctx, validDrafts(out.proposals), { agentId, material, skills: bodies, sourceUrl: url });
  return { verdict: "useful", reasoning: out.reasoning, proposals };
}
