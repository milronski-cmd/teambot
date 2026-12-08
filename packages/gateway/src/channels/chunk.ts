// Design ported from Hermes Agent gateway/platforms (Telegram message chunking), MIT, Copyright (c) 2025 Nous Research.
/**
 * Splits text into pieces of at most `max` UTF-16 code units (Telegram counts message length that way), preferring
 * paragraph, then line, then word boundaries, and never splitting a surrogate pair.
 */
export function chunkText(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max - 2);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max - 1);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max - 1);
    if (cut < max / 2) {
      cut = max;
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
    }
    const piece = rest.slice(0, cut).trimEnd();
    if (piece) out.push(piece);
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  if (rest.trim()) out.push(rest);
  return out;
}
