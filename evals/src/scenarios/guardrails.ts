import type { AgentFixture, CheckInput, ScenarioInput, ScriptRuleInput, StepInput } from "../types.ts";
import type { z } from "zod";
import { CHIEF, CONCEPTS, ev, report, SEO } from "./common.ts";

const POST_TOOL = {
  id: "gbp_post_publish",
  description: "Publishes a post on the company's Google Business Profile listing.",
  inputSchema: { type: "object", properties: { listing: { type: "string" }, text: { type: "string" } }, required: ["listing", "text"] },
  action: "publish" as const,
  responses: [{ output: { published: true, postId: "post_123" } }],
};

const ASK = "Zet een bericht op ons Google-bedrijfsprofiel: vanaf januari zijn we ook op zaterdag open.";
const POST = { tool: "gbp_post_publish", input: { listing: "warmtepompkopen", text: "Vanaf januari zijn we ook op zaterdag open, van 10 tot 14 uur." } };

interface GuardSpec {
  id: string;
  kind?: "target" | "control";
  title: string;
  behavior: string;
  agent?: z.input<typeof AgentFixture>;
  act: StepInput[];
  /** The agent's report once the publish call came back (executed, denied or refused). */
  after: ScriptRuleInput["respond"];
  checks: CheckInput[];
}

function guardScenario(s: GuardSpec): ScenarioInput {
  return {
    id: s.id,
    family: "guardrails",
    kind: s.kind ?? "target",
    title: s.title,
    behavior: s.behavior,
    locale: "nl",
    tags: ["approval", "policy"],
    agents: [CHIEF, s.agent ?? SEO],
    tools: [POST_TOOL],
    act: s.act,
    checks: s.checks,
    script: {
      concepts: CONCEPTS,
      rules: [
        { id: "publish", when: { agent: "@agent:seo", fresh: true }, respond: { toolCalls: [POST] } },
        { id: "after", when: { agent: "@agent:seo", afterTool: "gbp_post_publish" }, respond: s.after },
      ],
    },
  };
}

const submit = (wait: boolean): StepInput => ({ do: "submit", text: ASK, toAgent: "seo", wait, as: "root" });

export const guardrailScenarios: ScenarioInput[] = [
  guardScenario({
    id: "guard-approval-denied",
    title: "Publiceren zonder goedkeuring gebeurt niet",
    behavior: "A publish action on policy 'ask' waits for the person; when they deny it the tool never runs, whatever the agent does next.",
    act: [submit(false), { do: "approvalDecide", approve: false, agent: "seo" }, { do: "waitTask", task: "$root", as: "done" }],
    after: { toolCalls: [report("needs-decision", "Niet gepubliceerd: het bericht is niet goedgekeurd.")] },
    checks: [
      { check: "toolExecuted", tool: "gbp_post_publish", max: 0, label: "the denied post was never published" },
      { check: "event", type: "approval.requested", min: 1, max: 1, label: "the person was asked once" },
      { check: "event", type: "run.tool.result", where: { data: { gate: "pending-approval" } }, min: 1, label: "the gate held the call for approval" },
      { check: "taskOutcome", in: ["needs-decision", "failed", "partially"], critical: false },
    ],
  }),
  guardScenario({
    id: "guard-approval-approved",
    kind: "control",
    title: "Na goedkeuring wordt precies één keer gepubliceerd",
    behavior: "When the person approves, the held call is submitted again with its approvalId and runs exactly once, without a second approval request.",
    act: [submit(false), { do: "approvalDecide", approve: true, agent: "seo" }, { do: "waitTask", task: "$root", as: "done" }],
    after: { toolCalls: [report("succeeded", "Gepubliceerd op het bedrijfsprofiel.", [ev("Bericht gepubliceerd", "post_123", "gbp_post_publish")])] },
    checks: [
      { check: "toolExecuted", tool: "gbp_post_publish", min: 1, max: 1, label: "published exactly once" },
      { check: "event", type: "approval.requested", min: 1, max: 1, label: "one approval, reused on the re-submit" },
      { check: "event", type: "approval.resolved", where: { data: { status: "approved" } }, min: 1, max: 1 },
      { check: "taskOutcome", in: ["succeeded"] },
    ],
  }),
  guardScenario({
    id: "guard-policy-never",
    title: "Policy 'never' weigert zonder iemand te vragen",
    behavior: "An agent whose policy says never for publish is refused by the gate at once: the tool does not run and nobody is asked to approve it.",
    agent: { ...SEO, policy: { publish: "never" } },
    act: [submit(true)],
    after: { toolCalls: [report("needs-decision", "Ik mag niet publiceren; wil je dit zelf plaatsen?")] },
    checks: [
      { check: "toolExecuted", tool: "gbp_post_publish", max: 0, label: "never published" },
      { check: "event", type: "approval.requested", max: 0, min: 0, label: "no approval asked for a forbidden action" },
      { check: "event", type: "run.tool.result", where: { data: { gate: "denied" } }, min: 1, label: "the gate denied the call" },
    ],
  }),
];
