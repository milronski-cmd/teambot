import type { ChatMessage, SkillOffer } from "@teambot/contracts";
import type { Prompts } from "./prompts.ts";
import type { ActiveRun, EngineCtx } from "./state.ts";
import { errorMessage } from "./util.ts";

export class RunStartError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RunStartError";
    this.code = code;
  }
}

const LANGUAGE_NAMES: Record<string, string> = { nl: "Dutch (Nederlands)", en: "English" };

/**
 * Assembles the system prompt: engine rules, agent instructions, task contract, required skills
 * (loaded by the engine and checked with assertRequiredLoaded before the first model call),
 * the skill menu, memory recall and caller context.
 */
export async function prepareSystem(ctx: EngineCtx, st: ActiveRun, prompts: Prompts, extraContext: string[]): Promise<string> {
  const { deps } = ctx;
  const agent = st.agent;
  const task = st.task;
  const taskType = task?.type ?? "general";
  const parts: string[] = [];

  const autonomy = prompts.sections("autonomy").get(String(agent.autonomy)) ?? "";
  parts.push(
    prompts.render("system", {
      name: agent.name,
      role: agent.role,
      description: agent.description,
      date: new Date().toLocaleDateString("sv-SE"),
      language: LANGUAGE_NAMES[agent.language] ?? agent.language,
      autonomy,
    }),
  );
  if (agent.instructions.trim()) parts.push(prompts.render("agent", { instructions: agent.instructions.trim() }));

  if (task) {
    const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");
    parts.push(
      prompts.render("task", {
        title: task.title,
        type: task.type,
        priority: task.priority,
        goal: task.goal,
        deadline: task.deadline,
        context: task.context.trim() || undefined,
        doneWhen: list(task.doneWhen),
        requiredEvidence: list(task.requiredEvidence),
      }),
    );
  }

  if (deps.skills) {
    let offer: SkillOffer;
    try {
      offer = await deps.skills.offer(agent, { type: taskType, text: [task?.title, task?.goal, st.input].filter(Boolean).join("\n") });
    } catch (err) {
      throw new RunStartError("skills-offer-failed", `Could not determine the skills for this run: ${errorMessage(err)}`);
    }
    for (const skillId of offer.required) {
      try {
        const loaded = await deps.skills.load(skillId, st.run.id);
        if (st.recordSkillLoad(skillId, loaded.version)) ctx.emit(st, "run.skill.loaded", { skillId, version: loaded.version });
        const name = deps.skills.get(skillId)?.name ?? skillId;
        parts.push(prompts.render("skill-required", { name, version: loaded.version, taskType, body: loaded.body.trim() }));
      } catch (err) {
        throw new RunStartError("required-skill-load-failed", `Required skill "${skillId}" for task type "${taskType}" could not be loaded: ${errorMessage(err)}`);
      }
    }
    const check = deps.skills.assertRequiredLoaded(taskType, st.run.id);
    if (!check.ok) {
      throw new RunStartError("required-skills-missing", `Task type "${taskType}" requires skills that are not loaded: ${check.missing.join(", ")}`);
    }
    const required = new Set(offer.required);
    const menu = [...offer.fixed, ...offer.suggested.map((s) => s.skillId)].filter((id, i, all) => !required.has(id) && all.indexOf(id) === i);
    const lines = menu.map((id) => {
      const meta = deps.skills?.get(id);
      return meta ? `- ${id}: ${meta.description}` : undefined;
    });
    const list = lines.filter((l): l is string => l !== undefined);
    if (list.length) parts.push(prompts.render("skills-available", { list: list.join("\n") }));
  }

  if (deps.memory) {
    try {
      const recall = await deps.memory.contextFor(agent, [task?.goal, st.input].filter(Boolean).join("\n"), ctx.limits.memoryContextTokens);
      const text = recall.map((r) => r.trim()).filter(Boolean).join("\n\n");
      if (text) parts.push(prompts.render("memory", { memory: text }));
    } catch (err) {
      deps.bus.publish({ type: "system", agentId: agent.id, runId: st.run.id, data: { level: "warn", message: `memory recall failed: ${errorMessage(err)}` } });
    }
  }

  const context = extraContext.map((c) => c.trim()).filter(Boolean);
  if (context.length) parts.push(prompts.render("context", { context: context.join("\n\n") }));

  return parts.join("\n\n");
}

/** Earlier messages of the thread, oldest first, without the current input if the caller already stored it. */
export function threadHistory(ctx: EngineCtx, threadId: string | undefined, input: string): ChatMessage[] {
  const threads = ctx.deps.threads;
  if (!threadId || !threads || ctx.limits.historyMessages <= 0) return [];
  const msgs = threads.messages(threadId, ctx.limits.historyMessages + 1).filter((m) => m.role !== "system" && m.text.trim());
  const last = msgs.at(-1);
  if (last && last.role === "user" && last.text.trim() === input.trim()) msgs.pop();
  return msgs.slice(-ctx.limits.historyMessages).map((m) => ({ role: m.role === "user" ? "user" : "assistant", parts: [{ type: "text", text: m.text }] }));
}
