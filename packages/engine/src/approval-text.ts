import { callFields, callValue, type ActionKind, type Locale } from "@teambot/contracts";

/**
 * Approval cards for a CLI agent's own tools (Claude Code, Codex, ACP), in the person's language. The drivers send
 * canonical tool ids (shell, edit, read, search, web-search, web-fetch, subagent, mcp:<server>:<tool>, claude:<name>,
 * acp:<title>); the title says what the call will do with which input, the explanation adds the CLI's own words.
 */
type Text = Record<Locale, string>;

const TEXT = {
  title: { nl: "{agent} wil {action}", en: "{agent} wants to {action}" },
  explanation: {
    nl: '{agent} werkt via een programma op je pc en wil daarvan de tool "{tool}" gebruiken ({kind}). Het programma zegt: {detail}',
    en: '{agent} works through a program on your PC and wants to use its tool "{tool}" ({kind}). The program says: {detail}',
  },
  shell: { nl: "de opdracht “{v}” uitvoeren op je pc", en: "run the command “{v}” on your PC" },
  edit: { nl: "{v} wijzigen", en: "change {v}" },
  read: { nl: "{v} lezen", en: "read {v}" },
  search: { nl: "zoeken naar “{v}”", en: "search for “{v}”" },
  "web-search": { nl: "op het web zoeken naar “{v}”", en: "search the web for “{v}”" },
  "web-fetch": { nl: "{v} ophalen van het web", en: "fetch {v} from the web" },
  subagent: { nl: "een hulpagent starten: “{v}”", en: "start a helper agent: “{v}”" },
  mcp: { nl: "{tool} van {server} gebruiken", en: "use {tool} from {server}" },
  other: { nl: "{tool} gebruiken", en: "use {tool}" },
  withInput: { nl: "{phrase} ({input})", en: "{phrase} ({input})" },
  "kind.read": { nl: "lezen", en: "read" },
  "kind.write": { nl: "schrijven", en: "write" },
  "kind.system-change": { nl: "systeem wijzigen", en: "change the system" },
} satisfies Record<string, Text>;

const fill = (text: Text, locale: Locale, vars: Record<string, string>): string => text[locale].replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "");

const str = (input: Record<string, unknown>, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    const v = input[k];
    const s = Array.isArray(v) && k === "command" ? callValue(v.map(String).join(" ")) : callValue(v);
    if (s) return s;
  }
  return undefined;
};

/** Paths of a Codex file change ({ changes: [{ path }] } or a map keyed by path). */
const changedPaths = (changes: unknown): string | undefined => {
  if (Array.isArray(changes)) return callValue(changes.map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>).path : c)));
  if (changes && typeof changes === "object") return callValue(Object.keys(changes));
  return undefined;
};

/** The verb phrase of the card title for one call of a CLI tool. */
export function cliCallPhrase(toolId: string, input: Record<string, unknown>, locale: Locale): string {
  const one = (key: keyof typeof TEXT, v: string | undefined) => (v ? fill(TEXT[key], locale, { v }) : undefined);
  const phrase =
    toolId === "shell" ? one("shell", str(input, "command", "cmd"))
    : toolId === "edit" ? one("edit", str(input, "file_path", "path", "notebook_path") ?? changedPaths(input.changes))
    : toolId === "read" ? one("read", str(input, "file_path", "path", "notebook_path"))
    : toolId === "search" ? one("search", str(input, "pattern", "query", "glob"))
    : toolId === "web-search" ? one("web-search", str(input, "query", "q"))
    : toolId === "web-fetch" ? one("web-fetch", str(input, "url"))
    : toolId === "subagent" ? one("subagent", str(input, "description", "prompt"))
    : undefined;
  if (phrase) return phrase;
  const mcp = /^mcp:([^:]+):(.+)$/.exec(toolId);
  const base = mcp ? fill(TEXT.mcp, locale, { server: mcp[1]!, tool: mcp[2]! }) : fill(TEXT.other, locale, { tool: toolId.replace(/^(claude|acp):/, "") });
  const detail = callFields(input, 3, ["description", "reason", "justification"]);
  return detail ? fill(TEXT.withInput, locale, { phrase: base, input: detail }) : base;
}

/** Title and explanation of the approval card for a CLI tool call. */
export function cliApprovalText(q: { agent: string; toolId: string; input: Record<string, unknown>; description: string; action: ActionKind; locale: Locale }): { title: string; explanation: string } {
  const kind = TEXT[`kind.${q.action}` as keyof typeof TEXT] as Text | undefined;
  return {
    title: fill(TEXT.title, q.locale, { agent: q.agent, action: cliCallPhrase(q.toolId, q.input, q.locale) }),
    explanation: fill(TEXT.explanation, q.locale, { agent: q.agent, tool: q.toolId, kind: kind ? kind[q.locale] : q.action, detail: q.description || q.toolId }),
  };
}
