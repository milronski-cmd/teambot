// Adapted from OpenMausBot src/lib/markdown-stream-blocks.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors),
// which adapts T3 Code's chat timeline (MIT, Copyright (c) 2026 T3 Tools Inc.). Kept: block splitting and the open-fence
// check; dropped: list/table piece streaming and fence-closing helpers.

// Reference definitions and footnotes are resolved across the whole text.
const DOCUMENT_WIDE_SYNTAX = /^ {0,3}\[[^\]\n]+\]:|\[\^/m;
const FENCE_OPENER = /^ {0,3}(`{3,}|~{3,})/;
const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const BLANK = /^[ \t]*$/;
// CommonMark 0.31 HTML blocks of kinds 1 to 5 run past blank lines until their own end marker.
const LONG_HTML = /^ {0,3}<(?:(script|pre|style|textarea)(?=[\s>]|$)|(!--)|(\?)|(!\[CDATA\[)|(![A-Za-z]))/i;
const LONG_HTML_ENDS = [/<\/(?:script|pre|style|textarea)>/i, /-->/, /\?>/, /\]\]>/, />/];
const SHORT_HTML = /^ {0,3}<[A-Za-z/]/;
const MATH_DELIMITER = /\$\$|\\[[\]()]/;
const MATH_UNSAFE = /\$\$|\\[[\]()]|`|~~~|\]\(/;
const ONE_LINE_MATH = /^(?:\$\$(?!\$)(.+)(?<!\$)\$\$|\\\[(.+)\\\])$/;

/** Whether math normalization could change `text`: without these it is returned as it came. */
export function mayHoldMath(text: string): boolean {
  return text.includes("$") || text.includes("\\(") || text.includes("\\[") || text.includes("\u0000");
}

/** A line whose only math delimiters are `\(…\)` pairs that open and close on it. */
function inlineMathOnly(line: string): boolean {
  return !/\$\$|\\[[\]]|`|\]\(/.test(line) && !/\\[()]/.test(line.replace(/\\\(.*?\\\)/g, ""));
}

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it would inside the whole
 * text. Null when the text uses syntax that spans blocks. Display math is cut around only when it stands alone from
 * column one (`$$` or `\[` lines, or one line holding both ends); after any other display delimiter nothing is cut.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  if (text.includes("\r") || DOCUMENT_WIDE_SYNTAX.test(text)) return null;
  const blocks: string[] = [];
  let blockStart = 0;
  let lineStart = 0;
  let fence: string | null = null;
  let fenceIndent = 0;
  let htmlEnd: RegExp | null = null;
  let mathEnd: string | null = null;
  let afterBlankLine = true;
  let listLike = false;
  let maybeHtml = false;
  let afterCode = false;
  for (const line of text.split("\n")) {
    const opener = FENCE_OPENER.exec(line)?.[1];
    if (fence !== null) {
      // A line left of an indented fence may end the list item holding it, which is not tracked.
      if (/\S/.test(line.slice(0, fenceIndent))) break;
      if (opener && opener[0] === fence[0] && opener.length >= fence.length && line.trim() === opener) fence = null;
    } else if (mathEnd !== null) {
      if (line === mathEnd) mathEnd = null;
      else if (MATH_UNSAFE.test(line)) break;
    } else if (htmlEnd !== null) {
      if (MATH_DELIMITER.test(line)) break;
      if (htmlEnd.test(line)) htmlEnd = null;
    } else if (BLANK.test(line)) {
      afterBlankLine = true;
      maybeHtml = false;
    } else {
      // Up to its blank line an HTML block holds fence lines as text, and whether a tag opens one is not tracked.
      // A tag line inside an HTML block is its text, not the start of one that runs past blank lines.
      if (maybeHtml && LONG_HTML.test(line)) break;
      maybeHtml ||= SHORT_HTML.test(line);
      if (maybeHtml && opener) break;
      const marker = LIST_MARKER.test(line);
      // micromark 4 reads the line after indented code as interrupting it, which changes what a quote, a tag or a
      // table row there opens.
      const continues = marker ? listLike : /^[ \t]/.test(line) || (afterCode && /^>|[<|]/.test(line));
      if (afterBlankLine && lineStart > blockStart && !continues) {
        blocks.push(text.slice(blockStart, lineStart));
        blockStart = lineStart;
        listLike = false;
      }
      if (MATH_DELIMITER.test(line)) {
        const opensBlock = afterBlankLine && lineStart === blockStart;
        if (opensBlock && (line === "$$" || line === "\\[")) mathEnd = line === "$$" ? "$$" : "\\]";
        else if (opensBlock && ONE_LINE_MATH.test(line)) {
          const inner = ONE_LINE_MATH.exec(line)!;
          if (MATH_UNSAFE.test(inner[1] ?? inner[2]!)) break;
        } else if (!inlineMathOnly(line)) break;
      }
      listLike ||= marker || /^[ \t]/.test(line);
      afterCode = /^(?: {4}|\t)/.test(line);
      afterBlankLine = false;
      fence = opener ?? null;
      if (opener) fenceIndent = line.indexOf(opener);
      const html = fence === null && mathEnd === null ? LONG_HTML.exec(line) : null;
      if (html) {
        const end = LONG_HTML_ENDS[html.slice(1).findIndex((kind) => kind !== undefined)]!;
        if (!end.test(line.slice(html[0].length))) htmlEnd = end;
      }
    }
    lineStart += line.length + 1;
  }
  blocks.push(text.slice(blockStart));
  return blocks;
}

/** A block that is one code fence still being written, from its first column: its info string and code so far. */
export function openFence(block: string): { info: string; code: string } | null {
  const newline = block.indexOf("\n");
  const first = newline < 0 ? block : block.slice(0, newline);
  const opener = /^(`{3,}|~{3,})(.*)$/.exec(first);
  if (!opener || (opener[1]![0] === "`" && opener[2]!.includes("`"))) return null;
  const code = newline < 0 ? "" : block.slice(newline + 1);
  const closing = new RegExp(`^ {0,3}${opener[1]![0] === "`" ? "`" : "~"}{${opener[1]!.length},}[ \\t]*$`, "m");
  if (closing.test(code)) return null;
  return { info: opener[2]!.trim(), code: code.replace(/\n$/, "") };
}
