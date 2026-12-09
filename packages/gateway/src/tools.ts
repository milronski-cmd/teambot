import { describeWith, PLATFORM_TOOLS, ToolFailure, type ToolDescriptor, type ToolEntry, type ToolHandler } from "@teambot/contracts";
import { z } from "zod";
import { promptSections } from "./prompts.ts";
import type { TeamBotNotifier } from "./types.ts";

const NotifyInput = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().max(1000).optional(),
  reason: z.enum(["info", "important-change"]),
  priority: z.enum(["low", "normal", "high"]).optional(),
});

/**
 * Platform tools owned by the gateway, for the composition root to register in the ToolGate. `notify`: an agent
 * tells the person something (info -> daily summary, important-change -> alert). Questions go through ask_user and
 * approvals through the gate, so neither reason is offered here; urgent is not offered either (agents never break
 * through quiet hours). Limits per agent are enforced in the Notifier, not by the description.
 */
export function createGatewayTools(notifier: Pick<TeamBotNotifier, "notifyFromAgent">, opts: { promptsDir?: string } = {}): ToolEntry[] {
  const text = promptSections("tools", opts.promptsDir);
  const say = (key: string) => text[key] ?? key;
  const descriptor: ToolDescriptor = {
    id: "notify",
    name: "notify",
    description: say("notify"),
    inputSchema: z.toJSONSchema(NotifyInput, { io: "input" }) as Record<string, unknown>,
    capabilities: [],
    action: PLATFORM_TOOLS.notify.action,
    source: "core",
    requiresChangeProposal: false,
    deferred: false,
  };
  const handler: ToolHandler = async (input, ctx) => {
    const parsed = NotifyInput.safeParse(input);
    if (!parsed.success) {
      const error = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      throw new ToolFailure(error, { success: false, code: "invalid", error });
    }
    const notice = parsed.data;
    const status = notifier.notifyFromAgent(
      { id: ctx.agent.id, name: ctx.agent.name },
      { title: notice.title, reason: notice.reason, ...(notice.body ? { body: notice.body } : {}), ...(notice.priority ? { priority: notice.priority } : {}) },
      { runId: ctx.runId, ...(ctx.taskId ? { taskId: ctx.taskId } : {}) },
    );
    if (status === "rate-limited") throw new ToolFailure(say("notify.rate-limited"), { success: false, code: "rate-limited", error: say("notify.rate-limited") });
    const capped = status === "summary" && notice.reason === "important-change";
    return { success: true, status, note: say(capped ? "notify.summary-capped" : `notify.${status}`) };
  };
  // Approval-card phrase (ToolCallDescriber): what the call will do, in the person's language.
  const describeCall = describeWith({ nl: "je een melding sturen: “{title}”", en: "send you a notification: “{title}”" });
  return [{ descriptor, handler, describeCall }];
}
