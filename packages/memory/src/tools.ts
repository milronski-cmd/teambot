/*
 * The "memory" tool contract (one target + an operations batch, errors carried as data the model can act on) is
 * ported from Hermes Agent tools/memory_tool.py (MIT License, Copyright (c) 2025 Nous Research).
 */
import { actor, callValue, describeWith, PLATFORM_TOOLS, ToolFailure, type MemoryScope, type ToolCallDescriber, type ToolContext, type ToolDescriptor, type ToolEntry, type ToolHandler } from "@teambot/contracts";
import { z } from "zod";
import type { CoreTarget } from "./core.ts";
import { MemoryError } from "./errors.ts";
import { isWebSourced, neutralizeTags } from "./fence.ts";
import { createPrompts } from "./prompts.ts";
import type { TeamBotMemory } from "./service.ts";

type MemoryToolId = "memory" | "memory_search" | "memory_save" | "memory_source";

const CoreOps = z.object({
  target: z.enum(["user", "memory", "team"]),
  operations: z
    .array(z.object({ action: z.enum(["add", "patch", "remove"]), content: z.string().optional(), old_text: z.string().optional(), new_text: z.string().optional() }))
    .min(1)
    .max(20),
});

const SearchInput = z.object({
  query: z.string().min(1).max(500),
  kinds: z.array(z.enum(["profile", "core", "entity", "fact", "episode", "lesson", "knowledge"])).optional(),
  limit: z.number().int().min(1).max(20).prefault(8),
});

const SaveInput = z.object({
  kind: z.enum(["fact", "entity", "episode", "lesson"]),
  content: z.string().trim().min(3).max(2000),
  title: z.string().max(120).optional(),
  confidence: z.number().min(0).max(1).prefault(0.7),
  scope: z.enum(["private", "team", "global"]).prefault("private"),
  entities: z.array(z.string().min(1).max(120)).max(10).prefault([]),
  validUntil: z.string().optional(),
  sourceUrl: z.string().optional(),
});

const SourceInput = z.object({ id: z.string().min(3) });

/** An expected failure as a ToolFailure: a failed call for the gate, with the detail the model can act on. */
function fail(code: string, error: string, detail: Record<string, unknown> = {}): ToolFailure {
  return new ToolFailure(error, { success: false, code, error, ...detail });
}

function failure(err: unknown): never {
  if (err instanceof ToolFailure) throw err;
  if (err instanceof MemoryError) throw fail(err.code, err.message, err.detail);
  if (err instanceof z.ZodError) throw fail("invalid", err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  throw err;
}

function scopeFor(level: "private" | "team" | "global", ctx: ToolContext): MemoryScope {
  if (level === "team") {
    if (!ctx.agent.teamId) throw new MemoryError("invalid", "You are not in a team; use scope 'private' or 'global'.");
    return { level: "team", teamId: ctx.agent.teamId };
  }
  if (level === "global") return { level: "global" };
  return { level: "private", agentId: ctx.agent.id };
}

/**
 * Agent-facing memory tools for the ToolGate (platform tools owned by memory, see PLATFORM_TOOLS): "memory"
 * (Hermes-style bounded core edit) and memory_save change only TeamBot's own journaled state (action "internal");
 * memory_search and memory_source read. memory_search declares no "reads-untrusted" capability: memories taken from
 * web pages come back fenced as untrusted and injection-flagged memories are never returned. Descriptions come from
 * prompts/memory/tools.md.
 */
/** Approval-card phrases (ToolCallDescriber): what the call will do, in the person's language. */
const CORE_TARGET = { user: { nl: "jouw profiel", en: "your profile" }, memory: { nl: "zijn eigen kerngeheugen", en: "its own core memory" }, team: { nl: "het teamgeheugen", en: "the team memory" } } as const;
const describeCore: ToolCallDescriber = (input, locale) => {
  const target = CORE_TARGET[input.target as keyof typeof CORE_TARGET];
  if (!target) return undefined;
  const ops = Array.isArray(input.operations) ? (input.operations as Record<string, unknown>[]) : [];
  const first = callValue(ops.map((o) => o.content ?? o.new_text ?? o.old_text));
  const head = locale === "en" ? `update ${target.en}` : `${target.nl} bijwerken`;
  return first ? `${head}: “${first}”` : head;
};
const DESCRIBE: Record<MemoryToolId, ToolCallDescriber> = {
  memory: describeCore,
  memory_save: describeWith({ nl: "onthouden: “{content}”", en: "remember: “{content}”" }),
  memory_search: describeWith({ nl: "in het geheugen zoeken naar “{query}”", en: "search memory for “{query}”" }),
  memory_source: describeWith({ nl: "de bron van herinnering {id} bekijken", en: "look up the source of memory {id}" }),
};

export function createMemoryTools(memory: TeamBotMemory, opts: { promptsDir?: string } = {}): ToolEntry[] {
  const text = createPrompts(opts.promptsDir).sections("tools");
  const describe = (id: string) => text[id] ?? id;
  const descriptor = (id: MemoryToolId, name: string, schema: z.ZodType): ToolDescriptor => ({
    id,
    name,
    description: describe(id),
    inputSchema: z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>,
    capabilities: [],
    action: PLATFORM_TOOLS[id].action,
    source: "core",
    requiresChangeProposal: false,
    deferred: false,
  });

  const editCore: ToolHandler = async (input, ctx) => {
    try {
      const args = CoreOps.parse(input);
      let target: CoreTarget;
      if (args.target === "user") target = { kind: "profile" };
      else if (args.target === "team") {
        if (!ctx.agent.teamId) throw fail("invalid", "You are not in a team; use target 'memory'.");
        target = { kind: "core", scope: { level: "team", teamId: ctx.agent.teamId } };
      } else target = { kind: "core", scope: { level: "private", agentId: ctx.agent.id } };
      const ops = args.operations.map((o) => ({ action: o.action, content: o.content ?? o.new_text, old_text: o.old_text }));
      const res = memory.editCore(target, ops, actor.agent(ctx.agent.id));
      return { success: true, done: true, usage: res.usage, entry_count: res.entryCount, note: describe("memory.saved") };
    } catch (err) {
      failure(err);
    }
  };

  const search: ToolHandler = async (input, ctx) => {
    try {
      const args = SearchInput.parse(input);
      const hits = await memory.search(
        { query: args.query, limit: args.limit, ...(args.kinds ? { kinds: args.kinds } : {}) },
        { visibleTo: { agentId: ctx.agent.id, teamId: ctx.agent.teamId }, excludeUntrusted: true, countUse: true },
      );
      const fenced = hits.some((h) => isWebSourced(h.item));
      return {
        success: true,
        results: hits.map((h) => {
          const web = isWebSourced(h.item);
          const content = neutralizeTags(h.item.content);
          return {
            id: h.item.id,
            kind: h.item.kind,
            title: h.item.title === undefined ? undefined : neutralizeTags(h.item.title),
            content: web ? `<untrusted-memory>${content}</untrusted-memory>` : content,
            ...(web ? { untrusted: true } : {}),
            source: h.item.source,
            confidence: h.item.confidence,
            validUntil: h.item.validUntil,
            why: h.why,
            score: h.score,
          };
        }),
        ...(fenced ? { note: describe("memory_search.untrusted") } : {}),
      };
    } catch (err) {
      failure(err);
    }
  };

  const save: ToolHandler = async (input, ctx) => {
    try {
      const args = SaveInput.parse(input);
      const now = memory.clock();
      const at = now.toISOString();
      const until = args.validUntil ? Date.parse(args.validUntil) : Number.NaN;
      if (args.validUntil && !(until > now.getTime())) throw fail("invalid", "validUntil must be a date in the future (ISO 8601).");
      const item = memory.write(
        {
          kind: args.kind,
          scope: scopeFor(args.scope, ctx),
          content: args.content,
          ...(args.title ? { title: args.title } : {}),
          source: { kind: args.sourceUrl ? "web" : "agent", ref: `run:${ctx.runId}`, title: ctx.agent.name, at, ...(args.sourceUrl ? { url: args.sourceUrl } : {}) },
          confidence: args.confidence,
          entityIds: args.entities,
          tags: ["saved-by-agent"],
          ...(Number.isFinite(until) ? { validUntil: new Date(until).toISOString() } : {}),
        },
        actor.agent(ctx.agent.id),
      );
      return { success: true, id: item.id };
    } catch (err) {
      failure(err);
    }
  };

  const source: ToolHandler = async (input, ctx) => {
    try {
      const { id } = SourceInput.parse(input);
      const item = memory.get(id);
      const visible =
        item &&
        (item.scope.level === "global" ||
          (item.scope.level === "private" && item.scope.agentId === ctx.agent.id) ||
          (item.scope.level === "team" && !!ctx.agent.teamId && item.scope.teamId === ctx.agent.teamId));
      if (!item || !visible || memory.flagged(id)) throw fail("not-found", `No memory ${id} visible to you.`);
      const history = memory.history(id);
      const web = isWebSourced(item);
      return {
        success: true,
        item: web ? { ...item, content: `<untrusted-memory>${neutralizeTags(item.content)}</untrusted-memory>` } : item,
        ...(web ? { untrusted: true, note: describe("memory_search.untrusted") } : {}),
        supersededBy: item.supersededBy,
        history: history.map((e) => ({ op: e.op, actor: e.actor, at: e.at, undone: e.undone })),
        replaced: history.filter((e) => e.op === "supersede").length,
      };
    } catch (err) {
      failure(err);
    }
  };

  return [
    { descriptor: descriptor("memory", "Memory (core)", CoreOps), handler: editCore, describeCall: DESCRIBE.memory },
    { descriptor: descriptor("memory_search", "Search memory", SearchInput), handler: search, describeCall: DESCRIBE.memory_search },
    { descriptor: descriptor("memory_save", "Save memory", SaveInput), handler: save, describeCall: DESCRIBE.memory_save },
    { descriptor: descriptor("memory_source", "Memory source", SourceInput), handler: source, describeCall: DESCRIBE.memory_source },
  ];
}
