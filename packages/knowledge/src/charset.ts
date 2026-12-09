const PRESCAN_BYTES = 4096;

function decoderFor(label: string | undefined): TextDecoder | undefined {
  if (!label) return undefined;
  try {
    return new TextDecoder(label.trim().toLowerCase());
  } catch {
    return undefined;
  }
}

function bomEncoding(bytes: Uint8Array): { encoding: string; skip: number } | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { encoding: "utf-8", skip: 3 };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: "utf-16be", skip: 2 };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: "utf-16le", skip: 2 };
  return undefined;
}

export function headerCharset(contentType: string): string | undefined {
  const m = /;\s*charset\s*=\s*("?)([^";,\s]+)\1/i.exec(contentType);
  return m?.[2];
}

/**
 * Charset declared inside the document: the XML declaration (feeds) or a <meta> charset (HTML). Only the first 4 KB
 * are scanned, read as Latin-1 so any ASCII-compatible encoding can be sniffed.
 */
export function documentCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, PRESCAN_BYTES));
  const xml = /^\s*<\?xml\b[^<>]*?\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head);
  if (xml?.[1]) return xml[1];
  const meta = /<meta\b[^<>]*?\bcharset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  const label = meta?.[1];
  // A document cannot really be UTF-16 if its own bytes declared that in ASCII (HTML spec rule): read it as UTF-8.
  return label && /^utf-?16/i.test(label) ? "utf-8" : label;
}

/** Decodes a response body: byte-order mark, then the Content-Type charset, then the document's own declaration, then UTF-8. */
export function decodeBody(bytes: Uint8Array, contentType: string): string {
  const bom = bomEncoding(bytes);
  if (bom) return (decoderFor(bom.encoding) ?? new TextDecoder()).decode(bytes.subarray(bom.skip));
  const decoder = decoderFor(headerCharset(contentType)) ?? decoderFor(documentCharset(bytes)) ?? new TextDecoder("utf-8");
  return decoder.decode(bytes);
}
