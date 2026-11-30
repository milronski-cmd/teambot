/**
 * TeamBot's logo (4.18.12, chosen by the owner on 27 Nov 2026 from four drafts: "A, bot met antenne"): an orange bot
 * head with two pill eyes and an antenna, TeamBot orange on black (4.18.14; first white). Refreshed on 29 Nov 2026
 * (owner chose "A · Glans"): bigger head, bolder antenna and eyes, warm gradient with a soft gloss on the app icon.
 * One recipe for the menu (NavRail), the app icon files (scripts/make-logo.mjs) and anything else that draws the logo.
 */

/** The flat mark alone, in a 512 × 512 box; `fg` is the head, `cut` the eyes (the background colour). */
export function logoMark(fg = '#ff8a3d', cut = '#000'): string {
  return (
    `<rect x="244" y="96" width="24" height="60" rx="12" fill="${fg}"/>` +
    `<circle cx="256" cy="88" r="30" fill="${fg}"/>` +
    `<rect x="96" y="142" width="320" height="276" rx="112" fill="${fg}"/>` +
    `<rect x="178" y="226" width="44" height="98" rx="22" fill="${cut}"/>` +
    `<rect x="290" y="226" width="44" height="98" rx="22" fill="${cut}"/>`
  );
}

/** The glossy mark of the app icon: the same shapes as logoMark with a warm gradient, gloss and eye highlights. */
function glossMark(): string {
  return (
    `<rect x="244" y="96" width="24" height="60" rx="12" fill="#e5631c"/>` +
    `<circle cx="256" cy="88" r="30" fill="url(#tbBall)"/>` +
    `<rect x="96" y="142" width="320" height="276" rx="112" fill="url(#tbHead)"/>` +
    `<rect x="124" y="156" width="264" height="96" rx="48" fill="url(#tbGloss)"/>` +
    `<rect x="178" y="226" width="44" height="98" rx="22" fill="#140a04"/>` +
    `<rect x="290" y="226" width="44" height="98" rx="22" fill="#140a04"/>` +
    `<circle cx="207" cy="246" r="9" fill="#fff" fill-opacity=".85"/>` +
    `<circle cx="319" cy="246" r="9" fill="#fff" fill-opacity=".85"/>`
  );
}

const DEFS =
  `<defs>` +
  `<radialGradient id="tbBg" cx="50%" cy="42%" r="70%"><stop offset="0" stop-color="#2a1608"/><stop offset=".55" stop-color="#0c0806"/><stop offset="1" stop-color="#000"/></radialGradient>` +
  `<linearGradient id="tbHead" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffb070"/><stop offset=".5" stop-color="#ff8a3d"/><stop offset="1" stop-color="#e5631c"/></linearGradient>` +
  `<linearGradient id="tbGloss" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".45"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>` +
  `<radialGradient id="tbBall" cx="40%" cy="35%" r="65%"><stop offset="0" stop-color="#ffd2a8"/><stop offset=".6" stop-color="#ff8a3d"/><stop offset="1" stop-color="#e5631c"/></radialGradient>` +
  `</defs>`;

/**
 * The app icon: the glossy mark on black with a faint warm glow. `round`: corner radius in a 512 box (0 = full bleed,
 * iOS and Android round it themselves). `pad`: extra share of the canvas around the mark (maskable icons keep it
 * inside the safe zone).
 */
export function logoSvg(o: { round?: number; pad?: number } = {}): string {
  const round = o.round ?? 116;
  const pad = o.pad ?? 0;
  const s = 1 - pad * 2;
  const r = round ? ` rx="${round}"` : '';
  const edge = round ? `<rect x="1" y="1" width="510" height="510" rx="${round - 1}" fill="none" stroke="#fff" stroke-opacity=".12" stroke-width="2"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${DEFS}<rect width="512" height="512"${r} fill="url(#tbBg)"/>${edge}<g transform="translate(${512 * pad} ${512 * pad}) scale(${s})">${glossMark()}</g></svg>`;
}
