import "@xyflow/react/dist/style.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { createDashboard } from "./app/dashboard.tsx";
import { ApiError, createApiClient, httpTransport, type Transport } from "./api/client.ts";
import { forgetDeviceToken, resolveCredential, streamUrl, type Credential } from "./api/session.ts";
import { createSseEvents } from "./live/events.ts";

async function start() {
  const el = document.getElementById("root");
  if (!el) return;
  const history = location.protocol === "file:" ? "hash" : "browser";
  if (import.meta.env.VITE_MOCK === "1") {
    const { createMockBackend } = await import("./mock/backend.ts");
    const mock = createMockBackend({ latencyMs: 150, streamDelayMs: 45, ambient: true, downloadStepMs: 1200 });
    createDashboard({ api: mock.api, events: mock.events, demo: true, history }).mount(el);
    return;
  }
  const baseUrl = import.meta.env.VITE_API_BASE ?? "";
  const credential = await resolveCredential({ baseUrl });
  if (!credential) {
    const { PairScreen } = await import("./app/pair-screen.tsx");
    createRoot(el).render(<PairScreen baseUrl={baseUrl} onPaired={() => location.reload()} />);
    return;
  }
  const token = () => credential.token;
  const http = httpTransport({ baseUrl, token });
  const transport: Transport = async (req) => {
    try {
      return await http(req);
    } catch (err) {
      if (revoked(credential, err)) {
        forgetDeviceToken();
        location.reload();
      }
      throw err;
    }
  };
  const api = createApiClient({ transport });
  const events = createSseEvents({ baseUrl, token });
  // A paired device's page came with the device cookie, which also opens the live views: no token in the URL.
  const liveUrl = (path: string) => streamUrl(baseUrl, path, credential.kind === "session" ? credential.token : undefined);
  createDashboard({ api, events, history, liveUrl }).mount(el);
}

/** A paired browser whose device was revoked gets 401 on every call: it has to pair again. */
function revoked(credential: Credential, err: unknown): boolean {
  return credential.kind === "device" && err instanceof ApiError && err.kind === "http" && err.status === 401;
}

void start();
