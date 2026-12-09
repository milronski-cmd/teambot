#!/usr/bin/env node
// Boots the real engine on the scripted loopback model (no paid model) and prints the agents, templates and the tools
// each agent sees, so the practice test (praktijktest.ts) can be set up with what the engine really offers.
//
//   node apps/server/test/e2e/praktijk/explore.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition } from "@teambot/contracts";
import { bootEngine, guardNetwork } from "../harness.ts";
import { startFakeModel } from "../fake-model.ts";

const net = guardNetwork();
const model = await startFakeModel();
const home = mkdtempSync(join(tmpdir(), "tb5-explore-"));
const e = await bootEngine(model, { home });
try {
  const agents = await e.api<{ agent: AgentDefinition }[]>("/agents");
  console.log("agents:", agents.map((a) => `${a.agent.slug} (${a.agent.id}) chief=${a.agent.isChiefOfStaff}`));
  console.log("templates:", (await e.api<{ slug: string }[]>("/templates")).map((t) => t.slug));
  const seo = await e.api<AgentDefinition>("/templates/seo/install", { json: {} });
  for (const a of [...agents.map((x) => x.agent), seo]) {
    const tools = e.services.toolGate.toolsFor(a);
    console.log(`\n${a.slug}:`, tools.map((t) => `${t.id}[${t.action}${t.deferred ? ",deferred" : ""}${t.requiresChangeProposal ? ",cp" : ""}]`).join(" "));
  }
  console.log("\nskills:", (await e.api<{ meta: { id: string; requiredForTaskTypes?: string[] } }[]>("/skills")).map((s) => s.meta.id));
  console.log("settings.routing:", JSON.stringify((await e.api<{ routing: unknown }>("/settings")).routing));
  console.log("providers:", JSON.stringify(await e.api("/providers")).slice(0, 600));
} finally {
  await e.stop();
  await model.close();
  net.restore();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
