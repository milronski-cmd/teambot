import "./styles.css";
import "@xyflow/react/dist/style.css";
import { createDashboard } from "./app/dashboard.tsx";
import { createApiClient, httpTransport } from "./api/client.ts";
import { createSseEvents } from "./live/events.ts";

/**
 * Token for the HTTP API. The server (or the desktop shell) can provide it in a
 * <meta name="teambot-token"> tag; otherwise a token saved after pairing is used.
 */
function readToken(): string | undefined {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="teambot-token"]')?.content;
  if (meta) return meta;
  try {
    return localStorage.getItem("teambot.token") ?? undefined;
  } catch {
    return undefined;
  }
}

async function start() {
  const el = document.getElementById("root");
  if (!el) return;
  const history = location.protocol === "file:" ? "hash" : "browser";
  if (import.meta.env.VITE_MOCK === "1") {
    const { createMockBackend } = await import("./mock/backend.ts");
    const mock = createMockBackend({ latencyMs: 150, streamDelayMs: 45, ambient: true });
    createDashboard({ api: mock.api, events: mock.events, demo: true, history }).mount(el);
    return;
  }
  const baseUrl = import.meta.env.VITE_API_BASE ?? "";
  const api = createApiClient({ transport: httpTransport({ baseUrl, token: readToken }) });
  const events = createSseEvents({ baseUrl, token: readToken });
  createDashboard({ api, events, history }).mount(el);
}

void start();
