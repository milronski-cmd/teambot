import { ServiceError, type ChatMessage, type Run, type SkillOffer } from "@teambot/contracts";
import { sanitizeTranscript } from "./compaction.ts";
import type { Prompts } from "./prompts.ts";
import type { ActiveRun, EngineCtx } from "./state.ts";
import { errorMessage } from "./util.ts";

const LANGUAGE_NAMES: Record<string, string> = { nl: "Dutch (Nederlands)", en: "English" };

/**
 * The prompt of a run in two parts. `stable` (engine rules, autonomy, the agent's own instructions) is the same for
 * every run of the agent, so CLI sessions and prompt caches keep it. `volatile` is per run: date, task contract,
 * required skills, skill menu, memory recall and caller context. Native runs send both as the system prompt; CLI
 * drivers get `volatile` as DriverRunRequest.context.
 */
export interface PreparedPrompt {
  stable: string;
  volatile: string[];
}

export function systemPrompt(p: PreparedPrompt): string {
  return [p.stable, ...p.volatile].join("\n\n");
}

/**
 * Builds the prompt. Required skills are loaded by the engine (SkillService.load records them and publishes
 * run.skill.loaded) and, for task runs, SkillService.assertRequiredLoaded must pass before the first model call.
 */
export async function preparePrompt(ctx: EngineCtx, st: ActiveRun, prompts: Prompts, extraContext: string[]): Promise<PreparedPrompt> {
  const { deps } = ctx;
  const agent = st.agent;
  const task = st.task;
  const taskType = task?.type ?? "general";

  const stable: string[] = [
    prompts.render("system", {
      name: agent.name,
      role: agent.role,
      description: agent.description,
      language: LANGUAGE_NAMES[agent.language] ?? agent.language,
      autonomy: prompts.sections("autonomy").get(String(agent.autonomy)) ?? "",
    }),
  ];
  if (agent.instructions.trim()) stable.push(prompts.render("agent", { instructions: agent.instructions.trim() }));

  const volatile: string[] = [prompts.render("today", { date: ctx.clock().toLocaleDateString("sv-SE") })];
  if (task) {
    const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");
    volatile.push(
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
    const skills = deps.skills;
    let offer: SkillOffer;
    try {
      offer = await skills.offer(agent, { type: taskType, text: [task?.title, task?.goal, st.input].filter(Boolean).join("\n") });
    } catch (err) {
      throw new ServiceError("skills-offer-failed", 503, ctx.text("skills.offerFailed", { error: errorMessage(err) }));
    }
    st.signal.throwIfAborted();
    for (const skillId of offer.required) {
      try {
        const loaded = await skills.load(skillId, st.run.id, agent.id);
        const name = skills.get(skillId)?.name ?? skillId;
        volatile.push(prompts.render("skill-required", { name, version: loaded.version, taskType, body: loaded.body.trim() }));
      } catch (err) {
        throw new ServiceError("required-skill-load-failed", 409, ctx.text("skills.requiredLoadFailed", { skill: skillId, type: taskType, error: errorMessage(err) }));
      }
    }
    ctx.syncSkills(st);
    if (task) {
      const check = skills.assertRequiredLoaded(taskType, st.run.id);
      if (!check.ok) throw new ServiceError("required-skills-missing", 409, ctx.text("skills.requiredMissing", { type: taskType, skills: check.missing.join(", ") }));
    }
    const required = new Set(offer.required);
    const menu = [...offer.fixed, ...offer.suggested.map((s) => s.skillId)].filter((id, i, all) => !required.has(id) && all.indexOf(id) === i);
    const list = menu.flatMap((id) => {
      const meta = skills.get(id);
      return meta ? [`- ${id}: ${meta.description}`] : [];
    });
    if (list.length) volatile.push(prompts.render("skills-available", { list: list.join("\n") }));
  }

  if (deps.memory) {
    try {
      const sessionId = task?.id ?? st.threadId;
      const recall = await deps.memory.contextFor(agent, [task?.goal, st.input].filter(Boolean).join("\n"), {
        maxTokens: ctx.limits.memoryContextTokens,
        ...(sessionId ? { sessionId } : {}),
      });
      const text = recall.map((r) => r.trim()).filter(Boolean).join("\n\n");
      if (text) volatile.push(prompts.render("memory", { memory: text }));
    } catch (err) {
      ctx.system(st, "warn", ctx.text("warn.memoryRecall", { error: errorMessage(err) }));
    }
  }

  const context = extraContext.map((c) => c.trim()).filter(Boolean);
  if (context.length) volatile.push(prompts.render("context", { context: context.join("\n\n") }));

  return { stable: stable.join("\n\n"), volatile };
}

/**
 * The earlier run of the same task this run continues, if any: the work goes on in a new run after the agent asked
 * the user, was paused (budget, model, usage limit, stop), or delegated and now combines the results.
 */
export function continuedRun(ctx: EngineCtx, st: ActiveRun): Run | undefined {
  if (!st.task) return undefined;
  const prev = ctx.store.previousForTask(st.task.id, st.run.id);
  if (!prev || prev.agentId !== st.agent.id) return undefined;
  return prev.status === "paused" || prev.report?.outcome === "delegate" ? prev : undefined;
}

/**
 * Messages before this run's input: the transcript of the run it continues, otherwise the thread's earlier
 * messages (oldest first, without the current input if the caller already stored it).
 */
export function conversationHistory(ctx: EngineCtx, st: ActiveRun, continued: Run | undefined): ChatMessage[] {
  if (continued) return sanitizeTranscript(ctx.store.transcript(continued.id));
  const threads = ctx.deps.threads;
  if (!st.threadId || !threads || ctx.limits.historyMessages <= 0) return [];
  const msgs = threads.messages(st.threadId, ctx.limits.historyMessages + 1).filter((m) => m.role !== "system" && m.text.trim());
  const last = msgs.at(-1);
  if (last && last.role === "user" && last.text.trim() === st.input.trim()) msgs.pop();
  return msgs.slice(-ctx.limits.historyMessages).map((m) => ({ role: m.role === "user" ? "user" : "assistant", parts: [{ type: "text", text: m.text }] }));
}

const NEWS_WINDOW = 100;
const NEWS_MAX = 15;
const NEWS_CHARS = 1500;

/**
 * Thread messages a resumed CLI session has not seen: those after this agent's last reply in the thread (task results,
 * task questions, colleagues), without this run's own input. Nothing when that reply is not among the last messages.
 */
export function threadNews(ctx: EngineCtx, st: ActiveRun, prompts: Prompts): string | undefined {
  const threads = ctx.deps.threads;
  if (!st.threadId || !threads) return undefined;
  const msgs = threads.messages(st.threadId, NEWS_WINDOW);
  const from = msgs.findLastIndex((m) => m.runId !== undefined && m.runId !== st.run.id && m.agentId === st.agent.id);
  if (from < 0) return undefined;
  const news = msgs.slice(from + 1).filter((m) => m.role !== "system" && m.text.trim());
  const last = news.at(-1);
  if (last?.role === "user" && last.text.trim() === st.input.trim()) news.pop();
  if (!news.length) return undefined;
  const lines = news.slice(-NEWS_MAX).map((m) => {
    const who = m.role === "user" ? "User" : m.agentId === st.agent.id ? "You" : `Colleague ${m.agentId ?? ""}`.trim();
    const card = m.cards.find((c) => c.type === "task-result" || c.type === "task-question");
    const about = card ? ` (${card.type === "task-result" ? `result of task ${String(card.data.taskId)}: ${String(card.data.outcome)}` : `question of task ${String(card.data.taskId)}`})` : "";
    const text = m.text.trim();
    return `${who}${about}: ${text.length > NEWS_CHARS ? `${text.slice(0, NEWS_CHARS - 1)}…` : text}`;
  });
  return prompts.render("thread-news", { messages: lines.join("\n\n") });
}

/** Thread history as one context block, for a CLI session that starts fresh in an existing conversation. */
export function historyAsContext(history: ChatMessage[], prompts: Prompts): string | undefined {
  const lines = history.flatMap((m) => {
    const text = m.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
    return text && (m.role === "user" || m.role === "assistant") ? [`${m.role === "user" ? "User" : "You"}: ${text}`] : [];
  });
  return lines.length ? prompts.render("history", { history: lines.join("\n\n") }) : undefined;
}
