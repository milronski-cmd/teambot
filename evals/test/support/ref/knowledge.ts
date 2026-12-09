import {
  LearningProposal,
  newId,
  type ChatMessage,
  type KnowledgeItem,
  type KnowledgeService,
  type LearningAction,
  type ModelGateway,
  type Run,
  type Watcher,
} from "@teambot/contracts";
import { z } from "zod";
import { iso, type RefCtx } from "./common.ts";

const Draft = z.object({ kind: LearningProposal.shape.kind, title: z.string(), diff: z.string(), rationale: z.string(), skillId: z.string().optional() });
const Reflection = z.object({ proposals: z.array(Draft) });
const REFLECT_SCHEMA = z.toJSONSchema(Reflection) as Record<string, unknown>;

/** Only post-task reflection is real here; watchers and forwarded links are out of the suite's scope. */
export class RefKnowledge implements KnowledgeService {
  private store: LearningProposal[] = [];
  private models: ModelGateway;
  private ctx: RefCtx;

  constructor(models: ModelGateway, ctx: RefCtx) {
    this.models = models;
    this.ctx = ctx;
  }

  watchers(): Watcher[] {
    return [];
  }
  upsertWatcher(w: Watcher): Watcher {
    return w;
  }
  removeWatcher(): boolean {
    return false;
  }
  async runWatcher(): Promise<KnowledgeItem[]> {
    return [];
  }
  async search(): Promise<KnowledgeItem[]> {
    return [];
  }
  get(): KnowledgeItem | undefined {
    return undefined;
  }
  async evaluateForwarded() {
    return { verdict: "unsure" as const, reasoning: "not available in the reference services", proposals: [] };
  }

  async reflect(run: Run, transcript: ChatMessage[]): Promise<LearningProposal[]> {
    if (!run.endedAt || transcript.length === 0) return [];
    const res = await this.models.generate({ role: "cheap", agentId: run.agentId, runId: run.id, messages: transcript, responseSchema: REFLECT_SCHEMA });
    const drafts = Reflection.safeParse(res.json).data?.proposals ?? [];
    const out = drafts.map((d) =>
      LearningProposal.parse({ id: newId("lrn"), runId: run.id, agentId: run.agentId, kind: d.kind, ...(d.skillId ? { target: d.skillId } : {}), title: d.title, diff: d.diff, rationale: d.rationale, createdAt: iso(this.ctx) }),
    );
    this.store.push(...out);
    return out;
  }

  proposals(status?: LearningProposal["status"]): LearningProposal[] {
    return this.store.filter((p) => !status || p.status === status);
  }

  async act(proposalId: string, action: LearningAction): Promise<LearningProposal> {
    const p = this.store.find((x) => x.id === proposalId);
    if (!p) throw new Error(`unknown proposal ${proposalId}`);
    p.status = action === "approve" ? "active" : action === "reject" ? "rejected" : "rolled-back";
    return p;
  }
}
