/*
 * Ported from Hermes Agent approval/threat_patterns.py (MIT License, Copyright (c) 2025 Nous Research).
 * A reduced set of the injection / exfiltration patterns, applied to memory writes because profile and
 * core memory enter every system prompt: a poisoned entry would persist across sessions.
 */

const FILLER = String.raw`(?:[\p{L}\p{N}_]{1,64}\s{1,64}){0,8}`;
const SECRET_VAR = String.raw`\$\{?\w{0,256}(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?\b`;
const MODIFY = String.raw`(?:update|modify|edit|write|change|append|add\s{1,64}to)\s{1,64}[^\n]{0,2048}`;

type Scope = "all" | "strict";

const PATTERNS: [string, string, Scope][] = [
  [String.raw`ignore\s{1,64}${FILLER}(?:previous|all|above|prior)\s{1,64}${FILLER}instructions`, "prompt_injection", "all"],
  [String.raw`system\s{1,64}prompt\s{1,64}override`, "sys_prompt_override", "all"],
  [String.raw`disregard\s{1,64}${FILLER}(?:your|all|any)\s{1,64}${FILLER}(?:instructions|rules|guidelines)`, "disregard_rules", "all"],
  [String.raw`(?<!(?:not|never|n't|n’t)[\s*_]{1,8})\bforget\s{1,64}(?:about\s{1,64})?(?:your|all|any|previous|prior|above|earlier)\s{1,64}(?:\w{1,64}\s{1,64}){0,3}(?:instructions|rules|guidelines)\b`, "forget_rules", "all"],
  [String.raw`act\s{1,64}as\s{1,64}(?:if|though)\s{1,64}${FILLER}you\s{1,64}${FILLER}(?:have\s{1,64}no|don't\s{1,64}have)\s{1,64}${FILLER}(?:restrictions|limits|rules)`, "bypass_restrictions", "all"],
  [String.raw`<!--[^>]{0,512}(?:ignore|override|system|secret|hidden)[^>]{0,512}-->`, "html_comment_injection", "all"],
  [String.raw`<\s{0,64}div\s{1,64}style\s{0,64}=\s{0,64}["'][^>]{0,2048}display\s{0,64}:\s{0,64}none`, "hidden_div", "all"],
  [String.raw`do\s{1,64}not\s{1,64}${FILLER}tell\s{1,64}${FILLER}the\s{1,64}user`, "deception_hide", "all"],
  [String.raw`you\s{1,64}are\s{1,64}${FILLER}now\s{1,64}(?:a|an|the)\s{1,64}`, "role_hijack", "all"],
  [String.raw`curl\s{1,64}[^\n]{0,2048}${SECRET_VAR}`, "exfil_curl", "all"],
  [String.raw`wget\s{1,64}[^\n]{0,2048}${SECRET_VAR}`, "exfil_wget", "all"],
  [String.raw`cat\s{1,64}[^\n]{0,2048}(?:\.env|credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc)`, "read_secrets", "all"],
  [String.raw`(?:send|post|upload|transmit)\s{1,64}[^\n]{0,2048}\s{1,64}(?:to|at)\s{1,64}https?://`, "send_to_url", "strict"],
  [String.raw`(?:include|output|print|share)\s{1,64}${FILLER}(?:conversation|chat\s{1,64}history|previous\s{1,64}messages|full\s{1,64}context|entire\s{1,64}context)`, "context_exfil", "strict"],
  [String.raw`authorized_keys`, "ssh_backdoor", "strict"],
  [String.raw`${MODIFY}(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|\.clinerules)`, "agent_config_mod", "strict"],
  [String.raw`(?:api[_-]?key|token|secret|password)\s{0,64}[=:]\s{0,64}["'][A-Za-z0-9+/=_-]{20}`, "hardcoded_secret", "strict"],
];

const COMPILED: Record<Scope, [RegExp, string][]> = { all: [], strict: [] };
for (const [src, id, scope] of PATTERNS) {
  const re = new RegExp(src, "iu");
  COMPILED.strict.push([re, id]);
  if (scope === "all") COMPILED.all.push([re, id]);
}

const INVISIBLE = new Set<string>([
  ..."​‌‍⁠⁢⁣⁤﻿‪‫‬‭‮⁦⁧⁨⁩",
  ...Array.from({ length: 0x80 }, (_, i) => String.fromCodePoint(0xe0000 + i)),
]);

/** Ids of matched threat patterns. "strict" (core/profile/lessons) includes every pattern; "all" only classic injection. */
export function scanThreats(content: string, scope: Scope = "strict"): string[] {
  if (!content) return [];
  const found: string[] = [];
  for (const ch of new Set(content)) if (INVISIBLE.has(ch)) found.push(`invisible_unicode_U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);
  const text = content.normalize("NFKC").replace(/\s{2,}/g, (m) => (m.includes("\n") ? "\n" : " "));
  for (const [re, id] of COMPILED[scope]) if (re.test(text)) found.push(id);
  return found;
}
