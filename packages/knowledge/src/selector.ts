/**
 * The part of a page a web-page watcher compares, chosen with a small CSS selector subset: type, #id and .class
 * (compounded, e.g. `div#main.content`), descendant chains (`main .changelog`) and alternatives (`#a, .b`). Anything
 * else (child/sibling combinators, attributes, pseudo-classes) is refused by parseSelector, so a watcher never runs
 * with a selector that silently means something else.
 *
 * Security invariant: runs on untrusted HTML up to the fetch size cap. The scan is one forward pass over the tags
 * (tag bodies use [^<>], like text.ts), with a bounded open-element stack.
 */

interface Compound {
  tag?: string;
  id?: string;
  classes: string[];
}

/** Alternatives, each a descendant chain of compounds. */
export type Selector = Compound[][];

export class SelectorError extends Error {
  constructor(selector: string, reason: string) {
    super(`Unsupported selector "${selector}": ${reason}`);
    this.name = "SelectorError";
  }
}

const IDENT = "-?[_a-zA-Z][-_a-zA-Z0-9]*";
const COMPOUND = new RegExp(`^(${IDENT}|\\*)?((?:[#.]${IDENT})*)$`);

export function parseSelector(input: string): Selector {
  const source = input.trim();
  if (!source) throw new SelectorError(input, "empty");
  if (source.length > 300) throw new SelectorError(input.slice(0, 40), "too long");
  return source.split(",").map((alt) => {
    const parts = alt.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) throw new SelectorError(input, "empty alternative");
    if (parts.length > 8) throw new SelectorError(input, "more than 8 levels");
    return parts.map((part) => {
      const m = COMPOUND.exec(part);
      if (!m) throw new SelectorError(input, `only tag, #id, .class and descendant chains are supported (at "${part}")`);
      const compound: Compound = { classes: [] };
      if (m[1] && m[1] !== "*") compound.tag = m[1].toLowerCase();
      for (const s of (m[2] ?? "").match(/[#.][^#.]+/g) ?? []) {
        if (s[0] === "#") {
          if (compound.id !== undefined && compound.id !== s.slice(1)) throw new SelectorError(input, "two different ids");
          compound.id = s.slice(1);
        } else compound.classes.push(s.slice(1));
      }
      if (!compound.tag && compound.id === undefined && compound.classes.length === 0) throw new SelectorError(input, `"*" alone selects everything`);
      return compound;
    });
  });
}

interface Open {
  tag: string;
  id?: string;
  classes: string[];
  /** Index just after the start tag. */
  innerStart: number;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
/** Elements whose content is raw text: a "<div" inside a script is not a tag. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);
const MAX_DEPTH = 512;

const attrRe = (name: string) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i");
const ATTR = { id: attrRe("id"), class: attrRe("class") };

function attr(attrs: string, name: keyof typeof ATTR): string | undefined {
  const m = ATTR[name].exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

const matchesCompound = (el: Open, c: Compound) =>
  (c.tag === undefined || el.tag === c.tag) && (c.id === undefined || el.id === c.id) && c.classes.every((k) => el.classes.includes(k));

/** The last compound matches `el`; the earlier ones match ancestors in order (descendant combinator). */
function matchesChain(stack: Open[], el: Open, chain: Compound[]): boolean {
  if (!matchesCompound(el, chain[chain.length - 1]!)) return false;
  let need = chain.length - 2;
  for (let i = stack.length - 1; i >= 0 && need >= 0; i--) if (matchesCompound(stack[i]!, chain[need]!)) need--;
  return need < 0;
}

/**
 * Inner HTML of every element the selector matches, in document order. Matches inside an earlier match are part of
 * it and not returned again. An element left open runs to the end of the document, as in a browser.
 */
export function selectHtml(html: string, selector: Selector): string[] {
  const tagRe = /<!--|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^<>]*)>/g;
  const stack: Open[] = [];
  const out: string[] = [];
  let capture: { depth: number; start: number } | undefined;

  const closeTo = (depth: number, at: number) => {
    if (capture && depth <= capture.depth) {
      out.push(html.slice(capture.start, at));
      capture = undefined;
    }
    stack.length = depth;
  };

  for (let m = tagRe.exec(html); m; m = tagRe.exec(html)) {
    if (m[0] === "<!--") {
      const end = html.indexOf("-->", m.index + 4);
      tagRe.lastIndex = end < 0 ? html.length : end + 3;
      continue;
    }
    const tag = m[2]!.toLowerCase();
    if (m[1]) {
      let i = stack.length - 1;
      while (i >= 0 && stack[i]!.tag !== tag) i--;
      if (i >= 0) closeTo(i, m.index);
      continue;
    }
    const attrs = m[3] ?? "";
    const id = attr(attrs, "id");
    const el: Open = { tag, classes: (attr(attrs, "class") ?? "").split(/\s+/).filter(Boolean), innerStart: tagRe.lastIndex, ...(id !== undefined ? { id } : {}) };
    const selfClosing = VOID.has(tag) || /\/\s*$/.test(attrs);
    if (!capture && selector.some((chain) => matchesChain(stack, el, chain))) {
      if (selfClosing) out.push("");
      else capture = { depth: stack.length, start: el.innerStart };
    }
    if (selfClosing) continue;
    if (RAW_TEXT.has(tag)) {
      const close = new RegExp(`</${tag}\\s*>`, "gi");
      close.lastIndex = tagRe.lastIndex;
      const c = close.exec(html);
      const end = c ? c.index : html.length;
      if (capture && capture.depth === stack.length) {
        out.push(html.slice(capture.start, end));
        capture = undefined;
      }
      tagRe.lastIndex = c ? c.index + c[0].length : html.length;
      continue;
    }
    if (stack.length < MAX_DEPTH || capture?.start === el.innerStart) stack.push(el);
  }
  if (capture) out.push(html.slice(capture.start));
  return out;
}
