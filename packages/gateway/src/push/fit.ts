/**
 * Builds a push payload with `make(body)` and shortens the body until the payload fits in `maxBytes` of UTF-8
 * (APNs: 4096 bytes; Web Push: one encrypted record). A lock screen shows a few lines anyway.
 */
export function fitPayload(make: (body: string) => string, body: string, maxBytes: number): string {
  let out = make(body);
  let b = body;
  while (Buffer.byteLength(out) > maxBytes && b.length) {
    b = b.slice(0, Math.floor(b.length * 0.75));
    const last = b.charCodeAt(b.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) b = b.slice(0, -1);
    out = make(b ? `${b}…` : "");
  }
  return out;
}
