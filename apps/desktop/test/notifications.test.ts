import { describe, expect, it } from "vitest";
import { createNeedsYouNotifier, type DesktopNotice } from "../src/index.ts";
import { ev, manualClock, nl } from "./helpers.ts";

const note = (reason: string, priority = "normal", extra: Record<string, unknown> = {}) =>
  ev("notification", { title: `T ${reason}`, body: "B", priority, reason, ...extra });

describe("createNeedsYouNotifier", () => {
  const make = (focused = false) => {
    const clock = manualClock(10_000);
    const shown: DesktopNotice[] = [];
    const n = createNeedsYouNotifier({ t: nl, show: (x) => shown.push(x), isDashboardFocused: () => focused, ...clock });
    return { n, shown, clock };
  };

  it("stays silent for summaries, info and low-priority changes (doing nothing is right)", () => {
    const { n, shown } = make();
    n.handle(note("summary", "low"));
    n.handle(note("info", "normal"));
    n.handle(note("important-change", "normal"));
    n.handle(ev("approval.requested", {}));
    expect(shown).toEqual([]);
  });

  it("shows needs-you and high important changes, with link, once per event id", () => {
    const { n, shown } = make();
    const e = note("needs-you", "high", { link: "/approvals/apr_1" });
    n.handle(e);
    n.handle(e);
    n.handle(note("important-change", "high"));
    expect(shown).toEqual([
      { title: "T needs-you", body: "B", urgent: false, link: "/approvals/apr_1" },
      { title: "T important-change", body: "B", urgent: false },
    ]);
  });

  it("does not toast what the focused dashboard already shows, unless urgent", () => {
    const { n, shown } = make(true);
    n.handle(note("needs-you"));
    n.handle(note("needs-you", "urgent"));
    expect(shown.map((s) => s.urgent)).toEqual([true]);
  });

  it("collapses a burst into one summary toast", () => {
    const { n, shown, clock } = make();
    for (let i = 0; i < 8; i++) n.handle(note("needs-you"));
    expect(shown).toHaveLength(3);
    clock.advance(60_000);
    expect(shown).toHaveLength(4);
    expect(shown[3]).toEqual({ title: "TeamBot heeft je nodig", body: "5 meldingen wachten op je in het dashboard.", urgent: false });
  });
});
