import { afterEach, describe, expect, it } from "vitest";
import type { ChannelSettings, InboundMessage } from "@teambot/contracts";
import { createChannelGateway, type ChannelGatewayDeps, type GatewayAdapter, type Mailbox, type OutgoingMail, type TeamBotGateway } from "../src/index.ts";
import { fakeTelegram, fakeVault, memoryBus, quietLog, tempDir, until } from "./helpers.ts";

const ME = 4242;

let stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.reverse()) await s();
  stops = [];
});

const telegramOn = (loginId: string | null = "tg-login"): ChannelSettings => ({ telegram: { enabled: true, ...(loginId ? { loginId } : {}), takesNotifications: true } });

function setup(over: Partial<ChannelGatewayDeps> = {}) {
  const { db, bus } = memoryBus();
  const tg = fakeTelegram();
  const vault = fakeVault({ "tg-login": { token: tg.token } });
  const inbound: InboundMessage[] = [];
  const gw: TeamBotGateway = createChannelGateway({
    db,
    bus,
    vault,
    log: quietLog,
    locale: () => "nl",
    mediaDir: tempDir(),
    channelOptions: { telegram: { fetch: tg.fetch, pollTimeoutSec: 0 } },
    onInbound: async (m) => (inbound.push(m), { threadId: "thr_cfg" }),
    ...over,
  });
  stops.push(() => gw.stop());
  const polls = () => tg.calls.filter((c) => c.method === "getUpdates").length;
  const getMes = () => tg.calls.filter((c) => c.method === "getMe").length;
  return { db, bus, tg, vault, gw, inbound, polls, getMes };
}

async function pairAndChat(s: ReturnType<typeof setup>, text: string) {
  const { code } = s.gw.createPairingCode("channel-sender");
  s.tg.text(ME, `/pair ${code}`);
  await until(() => s.gw.senders().length === 1);
  s.tg.text(ME, text);
  await until(() => s.inbound.some((m) => m.text === text));
}

describe("ChannelGateway.configure", () => {
  it("applies settings given before start when start runs", async () => {
    const s = setup();
    expect(await s.gw.configure(telegramOn())).toEqual([{ kind: "telegram", state: "stopped" }]);
    expect(s.getMes()).toBe(0);
    await s.gw.start();
    expect(s.gw.status()).toEqual([{ kind: "telegram", state: "running" }]);
    expect(s.gw.adapters()).toEqual(["telegram"]);
    await pairAndChat(s, "Hallo via instellingen");
  });

  it("start applies the channels from the deps when configure was not called", async () => {
    const s = setup({ channels: telegramOn() });
    await s.gw.start();
    expect(s.gw.status()).toEqual([{ kind: "telegram", state: "running" }]);
  });

  it("turns a channel on and off while running, without a restart", async () => {
    const s = setup();
    await s.gw.start();
    expect(s.gw.status()).toEqual([]);
    expect(await s.gw.configure(telegramOn())).toEqual([{ kind: "telegram", state: "running" }]);
    await pairAndChat(s, "eerste");

    expect(await s.gw.configure({ telegram: { enabled: false, loginId: "tg-login", takesNotifications: true } })).toEqual([{ kind: "telegram", state: "stopped" }]);
    expect(s.gw.adapters()).toEqual([]);
    const before = s.polls();
    s.tg.text(ME, "tijdens uit");
    await new Promise((r) => setTimeout(r, 120));
    expect(s.polls()).toBe(before);
    await expect(s.gw.send({ channel: "telegram", to: String(ME), text: "x", actions: [], priority: "normal" })).rejects.toMatchObject({ status: 409 });

    await s.gw.configure(telegramOn());
    await until(() => s.inbound.some((m) => m.text === "tijdens uit"));
  });

  it("leaves a healthy channel alone when nothing changed", async () => {
    const s = setup();
    await s.gw.start();
    await s.gw.configure(telegramOn());
    await s.gw.configure(telegramOn());
    expect(s.getMes()).toBe(1);
  });

  it("restarts the channel when its secret changed, and reports a rejected token in the user's language", async () => {
    const s = setup();
    s.vault.secrets.set("tg-login", { token: "wrong" });
    await s.gw.start();
    const failed = await s.gw.configure(telegramOn());
    expect(failed).toEqual([{ kind: "telegram", state: "error", error: "Telegram: Unauthorized" }]);
    expect(s.bus.since(0).flatMap((e) => (e.type === "system" ? [e.data.message] : []))).toEqual(["Kanaal telegram kon niet starten: Telegram: Unauthorized"]);
    s.vault.secrets.set("tg-login", { token: s.tg.token });
    expect(await s.gw.configure(telegramOn())).toEqual([{ kind: "telegram", state: "running" }]);
    await pairAndChat(s, "werkt weer");
  });

  it("reports what is missing instead of starting", async () => {
    const s = setup();
    await s.gw.start();
    expect(await s.gw.configure(telegramOn(null))).toEqual([
      { kind: "telegram", state: "error", error: "Voor dit kanaal is geen login met inloggegevens ingesteld." },
    ]);
    s.vault.secrets.delete("tg-login");
    expect(await s.gw.configure(telegramOn())).toEqual([{ kind: "telegram", state: "error", error: "Geen bottoken in kluislogin tg-login." }]);
    const noVault = setup({ vault: undefined } as Partial<ChannelGatewayDeps>);
    expect(await noVault.gw.configure(telegramOn())).toEqual([
      { kind: "telegram", state: "error", error: "Voor de inloggegevens van kanalen is de kluis nodig, maar die is er niet." },
    ]);
  });

  it("refuses invalid settings with a 400", async () => {
    const s = setup();
    await expect(s.gw.configure({ telegram: { enabled: true, loginId: "x", takesNotifications: true } })).rejects.toMatchObject({ code: "invalid-settings", status: 400 });
  });

  it("serialises quick settings changes", async () => {
    const s = setup();
    await s.gw.start();
    const results = await Promise.all([s.gw.configure(telegramOn()), s.gw.configure({}), s.gw.configure(telegramOn())]);
    expect(results.map((r) => r[0]?.state ?? "none")).toEqual(["running", "none", "running"]);
    expect(s.gw.status()).toEqual([{ kind: "telegram", state: "running" }]);
  });

  it("runs e-mail from the settings with credentials from its logins", async () => {
    const sent: OutgoingMail[] = [];
    const seen = new Set<number>();
    const mailbox: Mailbox = { fetchUnseen: async () => [], markSeen: async (uids) => uids.forEach((u) => seen.add(u)), close: async () => {} };
    const s = setup({
      channelOptions: { email: { transport: { sendMail: async (m) => (sent.push(m), {}) }, openMailbox: async () => mailbox, pollSeconds: 15 } },
    });
    await s.gw.start();
    const status = await s.gw.configure({
      email: {
        enabled: true,
        address: "bot@teambot.example",
        smtp: { host: "smtp.invalid", port: 465, loginId: "smtp" },
        imap: { host: "imap.invalid", port: 993, loginId: "imap" },
        takesNotifications: true,
      },
    });
    expect(status).toEqual([{ kind: "email", state: "running" }]);
    s.db.run("INSERT INTO gateway_senders (channel, sender_id, reply_to, role, paired_at) VALUES ('email', 'me@example.com', 'me@example.com', 'owner', '2026-12-08T00:00:00Z')");
    expect(await s.gw.sendToOwners({ text: "Melding" })).toBe(1);
    expect(sent).toMatchObject([{ from: "bot@teambot.example", to: "me@example.com", text: "Melding", subject: "Bericht van TeamBot" }]);
  });

  it("a custom adapter wins over the settings for its channel", async () => {
    const custom: GatewayAdapter = {
      kind: "telegram",
      supportsActions: false,
      repliesToUnknown: false,
      takesNotifications: false,
      start: async () => {},
      stop: async () => {},
      send: async () => ({}),
    };
    const s = setup({ adapters: [custom] });
    await s.gw.start();
    expect(await s.gw.configure(telegramOn())).toEqual([{ kind: "telegram", state: "running" }]);
    expect(s.getMes()).toBe(0);
  });
});
