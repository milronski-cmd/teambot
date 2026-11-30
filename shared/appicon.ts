/**
 * TeamBot's app icon: the orange 3D robot (the figure of shared/botface.ts, the same face as the logo in the app) on a
 * near-black background with a soft light from above — the icon of the first versions (0.4.x), which the owner asked
 * back on 30 Nov 2026 ("het 3d logo van een paar versies terug, eentje van de eersten"). One recipe for every place the
 * icon is drawn: the app's icon files (scripts/make-icons.mjs, `npm run icons`), the iPhone app
 * (mobile/ios/tools/gen-icons.mjs) and the website's favicon (website/build.mjs).
 *
 * `inner`: the figure's SVG content (without its own <svg> element), drawn in a 100 × 100 box. `round`: the corner
 * radius (0 = full bleed: iOS and Android round it themselves). `pad`: the share of the canvas left around the figure.
 */
export function appIconSvg(inner: string, o: { round?: number; pad?: number; id?: string } = {}): string {
  const round = o.round ?? 0;
  const pad = o.pad ?? 0.16;
  const id = o.id || 'tb';
  const s = 1 - pad * 2;
  const off = 1024 * pad;
  const r = round ? ` rx="${round}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><defs><radialGradient id="bg${id}" cx="50%" cy="38%" r="75%"><stop offset="0" stop-color="#1b1b21"/><stop offset="1" stop-color="#0b0b0e"/></radialGradient></defs><rect width="1024" height="1024"${r} fill="url(#bg${id})"/><g transform="translate(${off} ${off + 1024 * 0.02}) scale(${(1024 * s) / 100})">${inner}</g></svg>`;
}
