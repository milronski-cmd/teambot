import type { ChatMessage } from "@teambot/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { unreliableTools } from "../src/capture.ts";
import { stemOverlap, keywords } from "../src/text.ts";
import { agent, fact, fakeModels, makeEnv, type Env, type GenerateHandler } from "./helpers.ts";

let env: Env;
afterEach(() => env?.cleanup());

const seo = agent({ teamId: "tem_seo" });

function scripted(items: unknown[], relation = "unrelated"): GenerateHandler {
  return (_req, kind, input) => {
    if (kind === "capture") return { items };
    if (kind === "contradiction") {
      const n = input.split("\n").filter((l) => /^\d+\. /.test(l)).length;
      return { verdicts: Array.from({ length: n }, (_, i) => ({ index: i + 1, relation })) };
    }
    return {};
  };
}

const brief = "Controleer de ISDE-pagina. Doe nog GEEN wijziging op de live site; lever alleen een concepttekst.";
const taskTurn = (author = "agent:agt_chief"): ChatMessage[] => [
  { role: "user", parts: [{ type: "text", text: brief }], author },
  { role: "assistant", parts: [{ type: "text", text: "Concept klaar." }] },
  { role: "user", parts: [{ type: "text", text: "Report with task_report before you finish." }], author: "system:engine" },
];

describe("captureFromTurn: who wrote the turn", () => {
  it("never turns another agent's task brief into a fact about the user or a correction", async () => {
    const models = fakeModels({
      generate: scripted([
        { kind: "profile", content: "De gebruiker wil nog geen wijzigingen op de live site.", confidence: 0.9, fromUser: true, scope: "global" },
        { kind: "lesson", content: "Lever bij ISDE-pagina's eerst een concepttekst op.", confidence: 0.8, fromUser: true, correction: true },
        { kind: "fact", content: "De ISDE-pagina van warmtewijzer.example noemt geen subsidiebedragen.", confidence: 0.8 },
      ]),
    });
    env = makeEnv({ models });
    const items = await env.memory.captureFromTurn(seo, taskTurn(), "run_1");
    const sent = models.calls[0]!.messages[0]!.parts[0]!;
    expect(sent.type === "text" && sent.text).toContain(`TASK BRIEF (from another agent): ${brief}`);
    expect(sent.type === "text" && sent.text).toContain("TEAMBOT (automatic): Report with task_report");
    expect(sent.type === "text" && sent.text).not.toContain("USER:");
    expect(items.map((i) => i.content)).toEqual(["Lever bij ISDE-pagina's eerst een concepttekst op.", "De ISDE-pagina van warmtewijzer.example noemt geen subsidiebedragen."]);
    expect(items.every((i) => i.source.kind === "agent" && !i.tags.includes("about-user") && !i.tags.includes("correction"))).toBe(true);
    expect(items.some((i) => i.scope.level === "global")).toBe(false);
  });

  it("keeps facts about the user from the person's own messages, also in a task the person created", async () => {
    const models = fakeModels({ generate: scripted([{ kind: "profile", content: "De gebruiker wil korte antwoorden.", confidence: 0.9, fromUser: true }]) });
    env = makeEnv({ models });
    const [item] = await env.memory.captureFromTurn(seo, taskTurn("user"), "run_1");
    expect(item).toMatchObject({ scope: { level: "global" }, tags: ["captured", "about-user"], source: { kind: "user" } });
  });

  it("without a model, only a correction the person wrote becomes a lesson", async () => {
    env = makeEnv({ models: fakeModels({ generate: () => new Error("no model") }) });
    const correction: ChatMessage[] = [{ role: "user", parts: [{ type: "text", text: "Nee, zo doen we dat niet: eerst een concept." }], author: "agent:agt_chief" }];
    expect(await env.memory.captureFromTurn(seo, correction, "run_1")).toEqual([]);
    const own: ChatMessage[] = [{ role: "user", parts: [{ type: "text", text: "Nee, zo doen we dat niet: eerst een concept." }] }];
    expect(await env.memory.captureFromTurn(seo, own, "run_2")).toHaveLength(1);
  });
});

describe("captureFromTurn: claims about tools and paraphrased duplicates", () => {
  const toolTurn: ChatMessage[] = [
    { role: "user", parts: [{ type: "text", text: "Lees de pagina /isde/ en vat de bedragen samen." }] },
    { role: "assistant", parts: [{ type: "tool-call", callId: "c1", toolId: "mcp:fixture:site_read", input: { path: "/isde/" } }] },
    { role: "tool", parts: [{ type: "tool-result", callId: "c1", toolId: "mcp:fixture:site_read", output: { title: "ISDE" } }] },
    { role: "assistant", parts: [{ type: "tool-call", callId: "c2", toolId: "web-search", input: { query: "isde" } }] },
    { role: "tool", parts: [{ type: "tool-result", callId: "c2", toolId: "web-search", output: "denied", isError: true }] },
    { role: "assistant", parts: [{ type: "text", text: "De pagina noemt geen bedragen." }] },
  ];

  it("drops an agent's claim about a tool it called once or that failed, and keeps facts about the subject", async () => {
    expect(unreliableTools(toolTurn).sort()).toEqual(["mcp:fixture:site_read", "web-search"]);
    const models = fakeModels({
      generate: scripted([
        { kind: "fact", content: "site_read geeft alleen paginametadata en niet de paginatekst.", confidence: 0.7 },
        { kind: "lesson", content: "Web search is blocked by policy, so do not use web-search.", confidence: 0.7 },
        { kind: "fact", content: "De pagina /isde/ noemt geen subsidiebedragen.", confidence: 0.8 },
      ]),
    });
    env = makeEnv({ models });
    const items = await env.memory.captureFromTurn(seo, toolTurn, "run_1");
    expect(items.map((i) => i.content)).toEqual(["De pagina /isde/ noemt geen subsidiebedragen."]);
  });

  it("asks the model about a paraphrased lesson that shares word forms but not a close vector, and drops it as a duplicate", async () => {
    const models = fakeModels({ generate: scripted([{ kind: "lesson", content: "Verzin nooit subsidiebedragen; noem alleen bedragen uit een bron.", confidence: 0.8 }], "duplicate") });
    env = makeEnv({ models });
    env.memory.write({ ...fact("Geen bedragen verzinnen: subsidiebedragen alleen uit een gecontroleerde bron noemen."), kind: "lesson" }, "user");
    const items = await env.memory.captureFromTurn(seo, [{ role: "user", parts: [{ type: "text", text: "Hoe zit het met de bedragen?" }] }], "run_1");
    expect(items).toEqual([]);
    expect(models.calls.map((c) => c.system ?? "").some((s) => s.includes("compare one NEW memory"))).toBe(true);
  });

  it("stemOverlap matches word forms that jaccard misses", () => {
    const a = keywords("Verzin nooit subsidiebedragen; noem alleen bedragen uit een bron.");
    const b = keywords("Geen bedragen verzinnen: subsidiebedragen alleen uit een gecontroleerde bron noemen.");
    expect(stemOverlap(a, b)).toBeGreaterThanOrEqual(0.6);
    expect(stemOverlap(keywords("De homepage laadt snel."), b)).toBe(0);
  });
});
