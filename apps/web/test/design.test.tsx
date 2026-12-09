import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Inbox } from "lucide-react";
import { describeStep, humanize, resourceLabel } from "../src/lib/step-log.ts";
import { modelName, serviceLabel, taskTypeLabel } from "../src/lib/labels.ts";
import { Segmented } from "../src/components/ui/segmented.tsx";
import { EmptyState } from "../src/components/common.tsx";
import { renderApp } from "./render-app.tsx";

describe("describeStep: engine step outputs as readable lines", () => {
  it("leaves out what the task header already shows in the understand step", () => {
    const output = { title: "SEO-audit", type: "seo-audit", doneWhen: ["Top-10"], requiredEvidence: ["GSC"], workAlone: false, resources: ["site:example.nl/page:/prijzen"] };
    expect(describeStep("understand", output, { title: "SEO-audit", type: "seo-audit", doneWhen: ["Top-10"], requiredEvidence: ["GSC"] })).toEqual([
      { kind: "list", label: "resources", items: ["example.nl /prijzen"] },
    ]);
    expect(describeStep("understand", { ...output, workAlone: true }, {})).toEqual([
      { kind: "note", note: "understood", vars: { title: "SEO-audit" } },
      { kind: "taskType", type: "seo-audit" },
      { kind: "list", label: "doneWhen", items: ["Top-10"] },
      { kind: "list", label: "requiredEvidence", items: ["GSC"] },
      { kind: "note", note: "workAlone" },
      { kind: "list", label: "resources", items: ["example.nl /prijzen"] },
    ]);
  });

  it("turns research evidence into claim: value (source)", () => {
    const lines = describeStep("research", {
      findings: ["Veel vertoningen, weinig klikken"],
      evidence: [{ claim: "Vertoningen", value: "14.200", source: { kind: "api", title: "Google Search Console" }, trust: "official" }],
    });
    expect(lines).toEqual([
      { kind: "list", label: "findings", items: ["Veel vertoningen, weinig klikken"] },
      { kind: "list", label: "evidence", items: ["Vertoningen: 14.200 (Google Search Console)"] },
    ]);
  });

  it("names waiting, delegation, checks and the ladder as notes", () => {
    expect(describeStep("research", { blockedOn: "site:example.nl", heldBy: "tsk_1" })).toEqual([{ kind: "note", note: "blocked", vars: { resource: "example.nl" } }]);
    expect(describeStep("delegate", { subtasks: ["tsk_a", "tsk_b"] })).toEqual([{ kind: "note", note: "delegated", vars: { count: 2 } }]);
    expect(describeStep("delegate", { finished: [{ id: "a", status: "done", outcome: "succeeded" }, { id: "b", status: "failed", outcome: "failed" }] })).toEqual([
      { kind: "note", note: "subtasksDone", vars: { count: 2, ok: 1 } },
    ]);
    expect(describeStep("verify", { pass: false, issues: ["Bewijs ontbreekt"] })).toEqual([
      { kind: "note", note: "verifyFail" },
      { kind: "list", label: "missing", items: ["Bewijs ontbreekt"] },
    ]);
    expect(describeStep("ladder:ask-colleague", { reason: "Geen toegang", colleague: "Sven" })).toEqual([
      { kind: "note", note: "askColleague", vars: { colleague: "Sven" } },
      { kind: "text", text: "Geen toegang" },
    ]);
  });

  it("falls back to readable labels and skips empty values for shapes it does not know", () => {
    expect(describeStep("custom", { pagesChecked: 12, skipped: false, notes: "", tags: ["a", "b"] })).toEqual([
      { kind: "field", label: "Pages checked", value: "12" },
      { kind: "field", label: "Tags", value: "a · b" },
    ]);
    expect(describeStep("report", "Klaar.")).toEqual([{ kind: "text", text: "Klaar." }]);
  });

  it("makes keys and resource keys readable", () => {
    expect(humanize("requiredEvidence")).toBe("Required evidence");
    expect(humanize("work_alone")).toBe("Work alone");
    expect(resourceLabel("site:example.nl/page:/prijzen")).toBe("example.nl /prijzen");
  });
});

describe("labels", () => {
  it("translates known task types, humanises others and hides the general type", () => {
    expect(taskTypeLabel("nl", "seo-audit")).toBe("SEO-audit");
    expect(taskTypeLabel("en", "decision")).toBe("Decision");
    expect(taskTypeLabel("nl", "page-meta")).toBe("Page meta");
    expect(taskTypeLabel("nl", "general")).toBeUndefined();
    expect(taskTypeLabel("nl", undefined)).toBeUndefined();
  });

  it("names a login's service as people know it and drops it when the label already says it", () => {
    expect(serviceLabel("microsoft-365")).toBe("Microsoft 365");
    expect(serviceLabel("google-search-console", "Zakelijk")).toBe("Google Search Console");
    expect(serviceLabel("google-search-console", "Google Search Console")).toBeUndefined();
    expect(serviceLabel("my-crm_portal")).toBe("My crm portal");
    expect(serviceLabel("  ")).toBeUndefined();
  });

  it("resolves role refs through the routing and names the provider", () => {
    const routing = { act: { primary: "fake:agent", fallback: [], pauseInsteadOfWeakerFallback: false } };
    const providers = [{ id: "fake", label: "Scripted model" }] as never;
    expect(modelName("role:act", { routing, providers })).toEqual({ provider: "Scripted model", model: "agent", role: "act", ref: "role:act" });
    expect(modelName("role:critic", { routing })).toEqual({ role: "critic", ref: "role:critic" });
    expect(modelName("anthropic:claude-sonnet-5-5", {})).toMatchObject({ provider: "Anthropic", model: "claude-sonnet-5-5" });
    expect(modelName("cli:claude-code", { providers: [{ id: "cli:claude-code", label: "Claude Code (abonnement)" }] as never })).toEqual({ provider: "Claude Code (abonnement)", ref: "cli:claude-code" });
    expect(modelName("cli:codex", {})).toEqual({ provider: "Codex", ref: "cli:codex" });
    const cli = [{ id: "cli:claude-code", label: "Claude Code" }] as never;
    expect(modelName("cli:claude-code/haiku", { providers: cli })).toEqual({ provider: "Claude Code", model: "Haiku", ref: "cli:claude-code/haiku" });
    expect(modelName("cli:claude-code/claude-sonnet-4-5", {})).toEqual({ provider: "Claude Code", model: "claude-sonnet-4-5", ref: "cli:claude-code/claude-sonnet-4-5" });
    expect(modelName("role:act", { routing: { act: { primary: "cli:claude-code/haiku", fallback: [], pauseInsteadOfWeakerFallback: false } } })).toMatchObject({ provider: "Claude Code", model: "Haiku", role: "act" });
    expect(modelName("openai-compatible:nas#qwen3", { providerLabels: { "openai-compatible": "llama.cpp op de NAS" } })).toMatchObject({ provider: "llama.cpp op de NAS", model: "qwen3" });
  });
});

describe("Segmented", () => {
  function Theme({ onChange }: { onChange: (v: string) => void }) {
    const [v, setV] = useState<"system" | "light" | "dark">("system");
    return (
      <Segmented
        mode="radio"
        label="Thema"
        value={v}
        onChange={(x) => {
          setV(x);
          onChange(x);
        }}
        options={[
          { value: "system", label: "Systeem" },
          { value: "light", label: "Licht" },
          { value: "dark", label: "Donker" },
        ]}
      />
    );
  }

  it("as a radio group has one tab stop and moves with the arrow keys", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Theme onChange={onChange} />);
    expect(screen.getByRole("radiogroup", { name: "Thema" })).toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole("radio", { name: "Systeem" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Licht" })).toHaveFocus();
    expect(screen.getByRole("radio", { name: "Licht" })).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(screen.getByRole("radio", { name: "Donker" })).toHaveAttribute("aria-checked", "true");
    expect(onChange).toHaveBeenLastCalledWith("dark");
    expect(screen.getByRole("radio", { name: "Systeem" })).toHaveAttribute("tabindex", "-1");
  });

  it("as a view switch is a group of pressed buttons", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Segmented label="Weergave" value="list" onChange={onChange} options={[{ value: "chart", label: "Organogram" }, { value: "list", label: "Lijst" }]} />);
    expect(screen.getByRole("group", { name: "Weergave" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Lijst" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Organogram" }));
    expect(onChange).toHaveBeenCalledWith("chart");
  });
});

describe("EmptyState", () => {
  it("compact: one quiet row with title, explanation and action", () => {
    render(<EmptyState compact icon={Inbox} title="Niets nodig" body="Alles is afgehandeld." action={<button type="button">Naar de inbox</button>} />);
    expect(screen.getByText("Niets nodig")).toBeInTheDocument();
    expect(screen.getByText("Alles is afgehandeld.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Naar de inbox" })).toBeInTheDocument();
  });
});

describe("Readable task screen", () => {
  it("shows the step log as sentences and the task type as a label, never raw keys", async () => {
    renderApp("/runs?task=tsk_audit");
    expect(await screen.findByText("Stappen-log")).toBeInTheDocument();
    expect(await screen.findByText("Bevindingen")).toBeInTheDocument();
    expect(screen.getByText("1 deeltaak uitgezet.")).toBeInTheDocument();
    expect(screen.getAllByText("SEO-audit").length).toBeGreaterThan(0);
    expect(screen.queryByText("seo-audit")).not.toBeInTheDocument();
    expect(screen.queryByText(/findings:|requiredEvidence|doneWhen/)).not.toBeInTheDocument();
  });
});
