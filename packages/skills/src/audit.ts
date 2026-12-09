// Dynamic-loading audit ported from Hermes Agent tools/skills_ast_audit.py (MIT License, Copyright (c) 2025 Nous
// Research). Hermes walks the Python AST; Node has no Python or JS parser, so this works on a token stream that
// skips comments and string contents, which is what the checks need: a call name and whether an argument is a
// plain string literal. See THIRD_PARTY_NOTICES.md. The JavaScript checks are our own addition.

export type AuditLanguage = "python" | "js";

export interface AuditHint {
  line: number;
  id: string;
  severity: "high" | "low";
  description: string;
  excerpt: string;
}

interface Token {
  kind: "name" | "string" | "template" | "number" | "punct";
  text: string;
  line: number;
}

const PY_PREFIX = /^(?:[rRbBuUfF]{1,2})(?=['"])/;

function tokenize(src: string, lang: AuditLanguage): Token[] {
  const out: Token[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  const push = (kind: Token["kind"], text: string, at: number) => out.push({ kind, text, line: at });
  while (i < n) {
    const c = src[i]!;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (lang === "python" && c === "#") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (lang === "js" && c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (lang === "js" && c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (src[k] === "\n") line++;
      i = stop;
      continue;
    }
    const prefix = lang === "python" ? PY_PREFIX.exec(src.slice(i, i + 3))?.[0] ?? "" : "";
    const q = src[i + prefix.length];
    if (q === '"' || q === "'" || (lang === "js" && q === "`")) {
      const start = line;
      let j = i + prefix.length;
      const triple = lang === "python" && src.startsWith(q.repeat(3), j);
      const close = triple ? q.repeat(3) : q;
      j += close.length;
      let interpolated = false;
      while (j < n && !src.startsWith(close, j)) {
        if (src[j] === "\\") {
          if (src[j + 1] === "\n") line++;
          j++;
        } else if (src[j] === "\n") {
          line++;
          if (!triple && q !== "`") break;
        } else if (q === "`" && src[j] === "$" && src[j + 1] === "{") interpolated = true;
        j++;
      }
      const isF = /[fF]/.test(prefix);
      push(interpolated || (isF && /\{[^}]/.test(src.slice(i, j))) ? "template" : "string", src.slice(i, j + close.length), start);
      i = j + close.length;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(src[j]!)) j++;
      push("name", src.slice(i, j), line);
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(src[j]!)) j++;
      push("number", src.slice(i, j), line);
      i = j;
      continue;
    }
    push("punct", c, line);
    i++;
  }
  return out;
}

/** Tokens of the argument at `index` of the call whose "(" is at `open`; undefined when the call has fewer args. */
function argument(tokens: Token[], open: number, index: number): Token[] | undefined {
  let depth = 0;
  let arg = 0;
  let current: Token[] = [];
  for (let k = open + 1; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === "punct" && "([{".includes(t.text)) depth++;
    else if (t.kind === "punct" && ")]}".includes(t.text)) {
      if (depth === 0) return arg === index && current.length ? current : undefined;
      depth--;
    } else if (t.kind === "punct" && t.text === "," && depth === 0) {
      if (arg === index) return current;
      arg++;
      current = [];
      continue;
    }
    if (arg === index) current.push(t);
  }
  return undefined;
}

const literal = (arg: Token[] | undefined): boolean => !!arg && arg.length === 1 && (arg[0]!.kind === "string" || arg[0]!.kind === "number");

const is = (t: Token | undefined, kind: Token["kind"], text?: string): boolean => !!t && t.kind === kind && (text === undefined || t.text === text);

/**
 * Review hints for code that loads modules or code by computed name. Every pattern has legitimate uses, so most
 * are "low" (informational); building code from a string at run time (eval, new Function, exec) is "high".
 */
export function auditCode(src: string, lang: AuditLanguage): AuditHint[] {
  const tokens = tokenize(src, lang);
  const lines = src.split(/\r?\n/);
  const hints: AuditHint[] = [];
  const hit = (t: Token, id: string, severity: AuditHint["severity"], description: string) =>
    hints.push({ line: t.line, id, severity, description, excerpt: (lines[t.line - 1] ?? "").trim() });
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    const prev = tokens[k - 1];
    const next = tokens[k + 1];
    const call = is(next, "punct", "(");
    const member = is(prev, "punct", ".");
    if (lang === "python") {
      if (call && !member && t.text === "__import__" && !literal(argument(tokens, k + 1, 0))) hit(t, "dynamic_import_computed", "low", "__import__ with a non-literal module name");
      else if (call && !member && t.text === "getattr" && !literal(argument(tokens, k + 1, 1)) && argument(tokens, k + 1, 1)) hit(t, "dynamic_getattr", "low", "getattr with a non-literal attribute name");
      else if (call && member && t.text === "import_module") hit(t, "dynamic_import", "low", "importlib.import_module() loads arbitrary modules at run time");
      else if (call && !member && (t.text === "exec" || t.text === "eval") && !literal(argument(tokens, k + 1, 0))) hit(t, `python_${t.text}_computed`, "high", `${t.text}() runs code built at run time`);
      else if (t.kind === "name" && t.text === "importlib" && (is(prev, "name", "import") || is(prev, "name", "from"))) hit(t, "importlib_import", "low", "imports importlib (enables dynamic module loading)");
      else if (t.kind === "name" && t.text === "__dict__" && member && is(next, "punct", "[") && !literal(argument(tokens, k + 1, 0))) hit(t, "dict_access", "low", "__dict__[<computed>] (dynamic attribute access)");
    } else {
      if (t.kind === "name" && t.text === "Function" && is(prev, "name", "new") && call) hit(t, "js_new_function", "high", "new Function() builds code from a string");
      else if (call && !member && t.text === "eval" && !literal(argument(tokens, k + 1, 0))) hit(t, "js_eval_computed", "high", "eval() runs code built at run time");
      else if (call && !member && t.text === "import" && !literal(argument(tokens, k + 1, 0))) hit(t, "js_dynamic_import", "low", "import() with a computed module name");
      else if (call && !member && t.text === "require" && !literal(argument(tokens, k + 1, 0))) hit(t, "js_dynamic_require", "low", "require() with a computed module name");
    }
  }
  return hints;
}

const LANG_BY_EXT: Record<string, AuditLanguage> = { ".py": "python", ".js": "js", ".mjs": "js", ".cjs": "js", ".ts": "js" };
const LANG_BY_FENCE: Record<string, AuditLanguage> = { python: "python", py: "python", python3: "python", js: "js", javascript: "js", mjs: "js", ts: "js", typescript: "js", node: "js" };

/** Hints for a code file, or for the fenced python/js code blocks of a Markdown file (line numbers of the file). */
export function auditFile(text: string, ext: string): AuditHint[] {
  const lang = LANG_BY_EXT[ext];
  if (lang) return auditCode(text, lang);
  if (ext !== ".md") return [];
  const out: AuditHint[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const open = /^\s*(`{3,}|~{3,})\s*([\w+-]+)?/.exec(lines[i]!);
    if (!open) continue;
    const fence = open[1]!;
    const fenceLang = LANG_BY_FENCE[(open[2] ?? "").toLowerCase()];
    let j = i + 1;
    while (j < lines.length && !lines[j]!.trimStart().startsWith(fence)) j++;
    if (fenceLang) for (const h of auditCode(lines.slice(i + 1, j).join("\n"), fenceLang)) out.push({ ...h, line: h.line + i + 1 });
    i = j;
  }
  return out;
}
