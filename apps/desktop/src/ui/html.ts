export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

/** Pages the shell renders itself are data: URLs with scripts disabled; links to these URLs are its only actions. */
export const SHELL_ACTION = {
  stop: "teambot-shell://stop",
  retry: "teambot-shell://retry",
} as const;

export const dataUrl = (html: string): string => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

export type ShellTheme = "light" | "dark";

/**
 * The dashboard's colours (apps/web/src/styles.css: --bg, --ink, --accent, --accent-ink) per theme, so the window, the
 * shell's own pages and the dashboard paint the same background and switching between them never flashes.
 */
export const THEME_COLORS: Record<ShellTheme, { bg: string; ink: string; accent: string; accentInk: string }> = {
  light: { bg: "#f9fafb", ink: "#14191f", accent: "#00706d", accentInk: "#ffffff" },
  dark: { bg: "#0c0e12", ink: "#eceff2", accent: "#4cc8bb", accentInk: "#031a1a" },
};

export function placeholderPage(input: { title: string; body: string; action?: { href: string; label: string }; lang: string; theme?: ShellTheme }): string {
  const c = THEME_COLORS[input.theme ?? "light"];
  const action = input.action ? `<div class="act"><a class="btn" href="${escapeHtml(input.action.href)}">${escapeHtml(input.action.label)}</a></div>` : "";
  return `<!doctype html><html lang="${escapeHtml(input.lang)}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escapeHtml(input.title)}</title><style>
:root{color-scheme:${input.theme ?? "light"}}body{font:15px/1.5 "Segoe UI",system-ui,sans-serif;margin:0;display:grid;place-items:center;height:100vh;background:${c.bg};color:${c.ink}}
main{max-width:34rem;padding:2rem}h1{font-size:1.35rem;margin:0 0 .5rem}p{margin:.5rem 0;opacity:.85;white-space:pre-wrap;overflow-wrap:anywhere}
.act{margin:.5rem 0}.btn{display:inline-block;margin-top:.75rem;padding:.45rem 1rem;border-radius:.5rem;background:${c.accent};color:${c.accentInk};font-weight:600;text-decoration:none}
</style></head><body><main><h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.body)}</p>${action}</main></body></html>`;
}

/** Red while an agent has mouse and keyboard, amber while it waits for the user to be idle (dashboard danger and warning, dark enough for white text). */
export const INDICATOR_COLORS = { operate: "#cc3430", waiting: "#a05600" } as const;

export function indicatorPage(input: { text: string; stop: string; hint?: string; lang: string; tone?: keyof typeof INDICATOR_COLORS }): string {
  const hint = input.hint ? `<span class="hint">${escapeHtml(input.hint)}</span>` : "";
  const bg = INDICATOR_COLORS[input.tone ?? "operate"];
  return `<!doctype html><html lang="${escapeHtml(input.lang)}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;height:100%;overflow:hidden;background:${bg};color:#fff;font:600 13px/1 "Segoe UI",system-ui,sans-serif;-webkit-user-select:none;user-select:none}
body{display:flex;align-items:center;gap:10px;padding:0 6px 0 12px;box-sizing:border-box;-webkit-app-region:drag}
.dot{width:10px;height:10px;border-radius:50%;background:#fff;flex:none}
.text{flex:1;min-width:0;line-height:1.2;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.hint{font-weight:400;opacity:.85;white-space:nowrap}
a{-webkit-app-region:no-drag;color:${bg};background:#fff;text-decoration:none;padding:6px 14px;border-radius:5px;font-weight:700;flex:none}
</style></head><body><span class="dot"></span><span class="text">${escapeHtml(input.text)}</span>${hint}<a href="${SHELL_ACTION.stop}">${escapeHtml(input.stop)}</a></body></html>`;
}
