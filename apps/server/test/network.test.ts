import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_TOKEN_FILE } from "@teambot/contracts";
import { startEngineWith } from "../src/engine.ts";
import { classifyAddress, createNetworkAccess, phoneAddresses, type Listener, type PhoneAddress } from "../src/network.ts";

const iface = (address: string, family: "IPv4" | "IPv6" = "IPv4", internal = false) =>
  ({ address, family, internal, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null }) as never;

describe("phone addresses of this PC", () => {
  it("classifies private LAN ranges and Tailscale, nothing else", () => {
    expect(["192.168.1.20", "10.0.0.5", "172.16.0.1", "172.31.255.254"].map(classifyAddress)).toEqual(["lan", "lan", "lan", "lan"]);
    expect(["100.64.0.1", "100.101.102.103", "100.127.255.254"].map(classifyAddress)).toEqual(["tailscale", "tailscale", "tailscale"]);
    for (const a of ["127.0.0.1", "169.254.10.1", "172.32.0.1", "100.128.0.1", "84.12.0.1", "8.8.8.8", "192.169.0.1", "fe80::1", "1.2.3", "300.1.1.1", ""]) {
      expect(classifyAddress(a), a).toBeUndefined();
    }
  });

  it("lists Wi-Fi, Ethernet and Tailscale, LAN first; never loopback, IPv6, public or hypervisor adapters", () => {
    const list = phoneAddresses({
      Tailscale: [iface("100.101.102.103"), iface("fd7a:115c:a1e0::1", "IPv6")],
      "Loopback Pseudo-Interface 1": [iface("127.0.0.1", "IPv4", true)],
      "Wi-Fi": [iface("192.168.1.20"), iface("fe80::1", "IPv6")],
      "vEthernet (WSL (Hyper-V firewall))": [iface("172.20.48.1")],
      "VirtualBox Host-Only Network": [iface("192.168.56.1")],
      Ethernet: [iface("10.0.0.7"), iface("169.254.3.4")],
      "Public adapter": [iface("84.12.0.1")],
    });
    expect(list).toEqual([
      { address: "192.168.1.20", kind: "lan" },
      { address: "10.0.0.7", kind: "lan" },
      { address: "100.101.102.103", kind: "tailscale" },
    ]);
  });
});

function fakeListeners() {
  const open = new Set<string>();
  const failing = new Map<string, string>();
  const listen = async (host: string, port: number): Promise<Listener> => {
    const err = failing.get(host);
    if (err) throw Object.assign(new Error(err), { code: err });
    const key = `${host}:${port}`;
    open.add(key);
    return { close: async () => void open.delete(key) };
  };
  return { open, failing, listen };
}

describe("network access listeners", () => {
  it("listens nowhere while off, on every address while on, and follows address changes", async () => {
    let enabled = false;
    let addrs: PhoneAddress[] = [{ address: "192.168.1.20", kind: "lan" }, { address: "100.101.102.103", kind: "tailscale" }];
    const l = fakeListeners();
    const net = createNetworkAccess({ enabled: () => enabled, port: () => 4848, listen: l.listen, addresses: () => addrs });
    await net.sync();
    expect(l.open.size).toBe(0);
    expect(net.urls()).toEqual([]);
    expect(net.status()).toEqual({ enabled: false, port: 4848, addresses: [] });

    enabled = true;
    await net.sync();
    expect([...l.open].sort()).toEqual(["100.101.102.103:4848", "192.168.1.20:4848"]);
    expect(net.urls()).toEqual(["http://192.168.1.20:4848", "http://100.101.102.103:4848"]);

    addrs = [{ address: "192.168.1.31", kind: "lan" }, { address: "100.101.102.103", kind: "tailscale" }];
    await net.sync();
    expect([...l.open].sort()).toEqual(["100.101.102.103:4848", "192.168.1.31:4848"]);

    enabled = false;
    await net.sync();
    expect(l.open.size).toBe(0);
    expect(net.urls()).toEqual([]);
  });

  it("reports an address it cannot listen on, keeps it out of the QR code and retries on the next sync", async () => {
    const l = fakeListeners();
    l.failing.set("192.168.1.20", "EADDRNOTAVAIL");
    const logs: string[] = [];
    const net = createNetworkAccess({
      enabled: () => true,
      port: () => 4848,
      listen: l.listen,
      addresses: () => [{ address: "192.168.1.20", kind: "lan" }, { address: "100.101.102.103", kind: "tailscale" }],
      log: (line) => logs.push(line),
    });
    await net.sync();
    await net.sync();
    expect(net.status().addresses).toEqual([
      { address: "192.168.1.20", kind: "lan", url: "http://192.168.1.20:4848", listening: false, error: "EADDRNOTAVAIL" },
      { address: "100.101.102.103", kind: "tailscale", url: "http://100.101.102.103:4848", listening: true },
    ]);
    expect(net.urls()).toEqual(["http://100.101.102.103:4848"]);
    expect(logs.filter((x) => x.includes("cannot listen"))).toHaveLength(1);
    l.failing.clear();
    await net.sync();
    expect(net.urls()).toEqual(["http://192.168.1.20:4848", "http://100.101.102.103:4848"]);
  });

  it("opens no extra listeners when the main listener already takes every address", async () => {
    const l = fakeListeners();
    const net = createNetworkAccess({ enabled: () => true, port: () => 4848, listen: l.listen, addresses: () => [{ address: "192.168.1.20", kind: "lan" }], mainHost: "0.0.0.0" });
    await net.sync();
    expect(l.open.size).toBe(0);
    expect(net.urls()).toEqual(["http://192.168.1.20:4848"]);
  });

  it("closes every listener on close, even with network access on", async () => {
    const l = fakeListeners();
    const net = createNetworkAccess({ enabled: () => true, port: () => 4848, listen: l.listen, addresses: () => [{ address: "192.168.1.20", kind: "lan" }] });
    await net.sync();
    expect(l.open.size).toBe(1);
    await net.close();
    expect(l.open.size).toBe(0);
  });
});

describe("network access in the running engine", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tb-net-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  // 127.0.0.2 stands in for the LAN address: the same listener code, without asking the firewall for anything.
  it("opens and closes the extra listener with the setting, without a restart", async () => {
    const res = await startEngineWith(
      { home, port: 0, webDistDir: join(home, "no-web"), launchedBy: "cli", fake: true },
      { env: {}, log: () => {}, networkAddresses: () => [{ address: "127.0.0.2", kind: "lan" }] },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const e = res.engine;
    try {
      const auth = { authorization: `Bearer ${readFileSync(join(home, SESSION_TOKEN_FILE), "utf8")}`, "content-type": "application/json" };
      const lan = `http://127.0.0.2:${e.port}/api/v1/health`;
      await expect(fetch(lan)).rejects.toThrow();
      expect(await (await fetch(`${e.url}/api/v1/network`, { headers: auth })).json()).toEqual({ enabled: false, port: e.port, addresses: [] });

      const settings = (await (await fetch(`${e.url}/api/v1/settings`, { headers: auth })).json()) as Record<string, unknown>;
      const on = await fetch(`${e.url}/api/v1/settings`, { method: "PUT", headers: auth, body: JSON.stringify({ ...settings, network: { enabled: true } }) });
      expect(on.status).toBe(200);
      expect((await fetch(lan)).status).toBe(200);
      expect(await (await fetch(`${e.url}/api/v1/network`, { headers: auth })).json()).toEqual({
        enabled: true,
        port: e.port,
        addresses: [{ address: "127.0.0.2", kind: "lan", url: `http://127.0.0.2:${e.port}`, listening: true }],
      });
      const code = (await (await fetch(`${e.url}/api/v1/devices/pairing-code`, { method: "POST", headers: auth, body: "{}" })).json()) as { hosts?: string[] };
      expect(code.hosts).toEqual([`http://127.0.0.2:${e.port}`]);

      const off = await fetch(`${e.url}/api/v1/settings`, { method: "PUT", headers: auth, body: JSON.stringify({ ...settings, network: { enabled: false } }) });
      expect(off.status).toBe(200);
      await expect(fetch(lan)).rejects.toThrow();
    } finally {
      await e.stop();
    }
  });
});
