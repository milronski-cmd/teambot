import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { serve } from "@hono/node-server";
import type { NetworkAddress, NetworkStatus } from "@teambot/contracts";

export type AddressKind = NetworkAddress["kind"];
export interface PhoneAddress {
  address: string;
  kind: AddressKind;
}

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

/** Hypervisor and container adapters: private addresses no phone can reach. */
const VIRTUAL_ADAPTER = /vEthernet|Hyper-V|WSL|VirtualBox|vboxnet|VMware|VMnet|Docker|virbr|Npcap|Loopback Pseudo/i;

/** "lan" for the private IPv4 ranges, "tailscale" for 100.64.0.0/10, undefined for everything else. */
export function classifyAddress(address: string): AddressKind | undefined {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return undefined;
  const [a, b] = parts.map(Number) as [number, number];
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "lan";
  return undefined;
}

/**
 * The addresses of this PC a phone can use: IPv4 on a private LAN range (not a hypervisor adapter) or on Tailscale.
 * LAN first, because a phone pairs next to the PC, usually on the same Wi-Fi. Never loopback, link-local or public.
 */
export function phoneAddresses(ifaces: Interfaces = networkInterfaces()): PhoneAddress[] {
  const out: PhoneAddress[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const i of list ?? []) {
      if (i.internal || i.family !== "IPv4") continue;
      const kind = classifyAddress(i.address);
      if (!kind || (kind === "lan" && VIRTUAL_ADAPTER.test(name))) continue;
      if (!out.some((o) => o.address === i.address)) out.push({ address: i.address, kind });
    }
  }
  return out.sort((x, y) => (x.kind === y.kind ? 0 : x.kind === "lan" ? -1 : 1));
}

export interface Listener {
  close(): Promise<void>;
}

type FetchHandler = Parameters<typeof serve>[0]["fetch"];

/** Listens on one address with the engine's fetch handler; rejects with the listen error (EADDRNOTAVAIL, EADDRINUSE). */
export function listenOn(fetch: FetchHandler, host: string, port: number): Promise<Listener> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch, port, hostname: host }, () => {
      server.off("error", reject);
      resolve({
        close: () =>
          new Promise<void>((done) => {
            // Open keep-alive and SSE connections of phones end with the listener: off means off at once.
            (server as { closeAllConnections?: () => void }).closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
    server.once("error", reject);
  });
}

export interface NetworkAccess {
  /** Opens listeners for the current addresses while network access is on, closes the rest. Serialized. */
  sync(): Promise<void>;
  status(): NetworkStatus;
  /** http://<address>:<port> of every address that listens now (LAN first): what the pairing QR code carries. */
  urls(): string[];
  close(): Promise<void>;
}

export interface NetworkAccessDeps {
  enabled: () => boolean;
  /** The engine's port (the loopback listener's); known once it listens. */
  port: () => number;
  listen: (host: string, port: number) => Promise<Listener>;
  addresses?: () => PhoneAddress[];
  /** The loopback listener's host: a wildcard (0.0.0.0, ::) already covers every address. */
  mainHost?: string;
  log?: (line: string) => void;
}

const errorCode = (err: unknown): string => ((err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.message : String(err))).slice(0, 80);

/**
 * Network access for phones: besides the loopback listener, one listener per LAN or Tailscale address of this PC,
 * only while Settings.network.enabled is on. Addresses come and go (DHCP, Wi-Fi, Tailscale starting after logon), so
 * the caller syncs on a timer and after every settings save. Requests from these listeners pass the same app as
 * loopback ones; the remote-access gate decides what other hosts may do.
 */
export function createNetworkAccess(deps: NetworkAccessDeps): NetworkAccess {
  const addresses = deps.addresses ?? (() => phoneAddresses());
  const log = deps.log ?? (() => {});
  const wildcard = deps.mainHost === "0.0.0.0" || deps.mainHost === "::";
  const open = new Map<string, Listener>();
  const errors = new Map<string, string>();
  let wanted: PhoneAddress[] = [];
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  const url = (address: string) => `http://${address}:${deps.port()}`;
  const covered = (a: PhoneAddress) => wildcard || a.address === deps.mainHost;

  async function apply(): Promise<void> {
    wanted = !closed && deps.enabled() ? addresses() : [];
    const keep = new Set(wanted.filter((a) => !covered(a)).map((a) => a.address));
    for (const [address, l] of open) {
      if (keep.has(address)) continue;
      open.delete(address);
      await l.close().catch(() => {});
      log(`[engine] stopped listening on ${url(address)}`);
    }
    for (const key of errors.keys()) if (!keep.has(key)) errors.delete(key);
    for (const a of wanted) {
      if (covered(a) || open.has(a.address)) continue;
      try {
        open.set(a.address, await deps.listen(a.address, deps.port()));
        errors.delete(a.address);
        log(`[engine] also listening on ${url(a.address)} (${a.kind}) for paired phones`);
      } catch (err) {
        const code = errorCode(err);
        if (errors.get(a.address) !== code) log(`[engine] cannot listen on ${url(a.address)}: ${code}`);
        errors.set(a.address, code);
      }
    }
  }

  const listening = (a: PhoneAddress) => covered(a) || open.has(a.address);
  const sync = () => (chain = chain.then(apply, apply));
  return {
    sync,
    status() {
      const enabled = deps.enabled();
      const list = enabled ? wanted : [];
      return {
        enabled,
        port: deps.port(),
        addresses: list.map((a) => {
          const error = errors.get(a.address);
          return { address: a.address, kind: a.kind, url: url(a.address), listening: listening(a), ...(error && !listening(a) ? { error } : {}) };
        }),
      };
    },
    urls: () => (deps.enabled() ? wanted.filter(listening).map((a) => url(a.address)) : []),
    close() {
      closed = true;
      return sync();
    },
  };
}
