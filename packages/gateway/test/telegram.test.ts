import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Approval, InboundMessage, Orchestrator } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { chunkText, createChannelGateway, createNotifier, createTelegramAdapter, type TeamBotGateway, type TeamBotNotifier } from "../src/index.ts";
import { agentMessage, approval, fakeTelegram, fakeVault, memoryBus, quietLog, tempDir, until } from "./helpers.ts";

const ME = 4242;
const STRANGER = 777;

let stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const s of stops.reverse()) await s();
  stops = [];
});

async function setup(
  opts: { inbound?: (m: InboundMessage) => Promise<{ threadId?: string } | void>; orchestrator?: Pick<Orchestrator, "chat">; db?: Db; tg?: ReturnType<typeof fakeTelegram> } = {},
) {
  const { db, bus } = memoryBus(opts.db);
  const tg = opts.tg ?? fakeTelegram();
  const vault = fakeVault({ "tg-login": { token: tg.token } });
  const inbound: InboundMessage[] = [];
  const decided: { id: string; approve: boolean; scope: string; via: string }[] = [];
  const approvals = {
    decide(id: string, approve: boolean, scope: Approval["scope"], via: NonNullable<Approval["decidedVia"]>): Approval {
      decided.push({ id, approve, scope: scope ?? "", via });
      const a = { ...approval({ id }), status: approve ? ("approved" as const) : ("denied" as const), decidedVia: via };
      bus.publish({ type: "approval.resolved", data: a });
      return a;
    },
  };
  const mediaDir = tempDir();
  const actors: string[] = [];
  const audit = { append: (who: string, action: string) => (actors.push(who), { seq: 0, at: "", actor: who, action, data: {}, prevHash: "", hash: "" }) };
  const adapter = createTelegramAdapter({ vault, db, config: { loginId: "tg-login", pollTimeoutSec: 0 }, mediaDir, fetch: tg.fetch, log: quietLog });
  const gw: TeamBotGateway = createChannelGateway({
    db,
    bus,
    approvals,
    audit,
    adapters: [adapter],
    log: quietLog,
    locale: () => "nl",
    ...(opts.orchestrator
      ? { orchestrator: opts.orchestrator }
      : {
          onInbound:
            opts.inbound ??
            (async (m: InboundMessage) => {
              inbound.push(m);
              return { threadId: m.threadId ?? "thr_one" };
            }),
        }),
  });
  const notifier: TeamBotNotifier = createNotifier({ db, bus, gateway: gw, log: quietLog, locale: () => "nl", pushSenders: [] });
  await gw.start();
  stops.push(() => gw.stop(), () => notifier.close());
  return { db, bus, tg, gw, notifier, inbound, decided, mediaDir, actors };
}

async function pair(s: Awaited<ReturnType<typeof setup>>, who = ME) {
  const { code } = s.gw.createPairingCode("channel-sender");
  s.tg.text(who, `/pair ${code}`);
  await until(() => s.gw.senders().some((x) => x.senderId === String(who)));
  await until(() => s.tg.sent().some((m) => m.chat_id === String(who) && String(m.text).startsWith("Gekoppeld")));
}

describe("Telegram channel", () => {
  it("gives an unknown sender one hint and passes nothing on", async () => {
    const s = await setup();
    s.tg.text(STRANGER, "hallo?");
    s.tg.text(STRANGER, "hallo??");
    s.tg.text(STRANGER, "is daar iemand");
    await until(() => s.tg.calls.filter((c) => c.method === "getUpdates").length > 3);
    await new Promise((r) => setTimeout(r, 30));
    expect(s.tg.sent().filter((m) => m.chat_id === String(STRANGER))).toHaveLength(1);
    expect(String(s.tg.sent()[0]?.text)).toContain("/pair");
    expect(s.inbound).toEqual([]);
  });

  it("pairs a sender with a code, then routes messages and sends agent replies back", async () => {
    const s = await setup();
    const link = s.gw.createPairingCode("channel-sender");
    expect(link.qrPayload).toBe(`https://t.me/teambot_test_bot?start=${link.code}`);
    s.tg.text(ME, `/start ${link.code}`);
    await until(() => s.gw.senders().length === 1);
    expect(s.gw.senders()[0]).toMatchObject({ channel: "telegram", senderId: String(ME), role: "owner", displayName: "Ronnie" });

    s.tg.text(ME, "Hoe staan mijn sites ervoor?");
    await until(() => s.inbound.length === 1);
    expect(s.inbound[0]).toMatchObject({ channel: "telegram", senderId: String(ME), paired: true, text: "Hoe staan mijn sites ervoor?" });
    await until(() => s.gw.senders()[0]?.threadId === "thr_one");

    s.bus.publish({ type: "message.created", data: agentMessage("thr_one", "Alles staat goed. Twee pagina's zakken; ik kijk niet verder zonder nieuwe data.") });
    await until(() => s.tg.sent().some((m) => String(m.text).startsWith("Alles staat goed")));
    s.bus.publish({ type: "message.created", data: agentMessage("thr_other", "not for this chat") });
    s.tg.text(ME, "Volgende vraag");
    await until(() => s.inbound.length === 2);
    expect(s.inbound[1]?.threadId).toBe("thr_one");
    expect(s.tg.sent().some((m) => m.text === "not for this chat")).toBe(false);
  });

  it("delivers a reply that arrives before the thread is known", async () => {
    let s!: Awaited<ReturnType<typeof setup>>;
    s = await setup({
      inbound: async () => {
        s.bus.publish({ type: "message.created", data: agentMessage("thr_fast", "Snel antwoord") });
        return { threadId: "thr_fast" };
      },
    });
    await pair(s);
    s.tg.text(ME, "vraag");
    await until(() => s.tg.sent().some((m) => m.text === "Snel antwoord"));
  });

  it("refuses a wrong code and blocks guessing", async () => {
    const s = await setup();
    for (let i = 0; i < 9; i++) s.tg.text(STRANGER, "/pair ZZZZZZZZ");
    await until(() => s.tg.sent().length === 6);
    const { code } = s.gw.createPairingCode("channel-sender");
    s.tg.text(STRANGER, `/pair ${code}`);
    const polls = () => s.tg.calls.filter((c) => c.method === "getUpdates").length;
    const before = polls();
    await until(() => polls() > before + 2);
    const texts = s.tg.sent().map((m) => String(m.text));
    expect(texts.filter((t) => t.startsWith("Die koppelcode werkt niet"))).toHaveLength(5);
    expect(texts[5]).toMatch(/^Te veel foute koppelcodes/);
    expect(texts).toHaveLength(6);
    expect(s.gw.senders()).toEqual([]);
  });

  it("ignores group chats and other bots", async () => {
    const s = await setup();
    await pair(s);
    s.tg.raw({ message: { message_id: 1, date: 0, chat: { id: -100, type: "group", title: "g" }, from: { id: ME, is_bot: false, first_name: "R" }, text: "in group" } });
    s.tg.raw({ message: { message_id: 2, date: 0, chat: { id: 55, type: "private", first_name: "B" }, from: { id: 55, is_bot: true, first_name: "B" }, text: "bot loop" } });
    s.tg.text(ME, "echt bericht");
    await until(() => s.inbound.length === 1);
    expect(s.inbound.map((m) => m.text)).toEqual(["echt bericht"]);
  });

  it("downloads a voice note of a paired sender as an attachment", async () => {
    const s = await setup();
    await pair(s);
    s.tg.addFile("voice-1", "voice/file_1.oga", Buffer.from("OggS-fake-audio"));
    s.tg.text(ME, "", { text: undefined, voice: { file_id: "voice-1", file_unique_id: "v1", duration: 3, mime_type: "audio/ogg", file_size: 15 } });
    await until(() => s.inbound.length === 1);
    const att = s.inbound[0]!.attachments[0]!;
    expect(att).toMatchObject({ name: "voice.ogg", mime: "audio/ogg" });
    expect(att.path.startsWith(s.mediaDir)).toBe(true);
    expect(readFileSync(att.path, "utf8")).toBe("OggS-fake-audio");
  });

  it("passes attachments to the orchestrator as attachments and keeps the person's text as written", async () => {
    const chats: Parameters<Orchestrator["chat"]>[0][] = [];
    const s = await setup({ orchestrator: { chat: async (input) => (chats.push(input), { run: {} as never, threadId: "thr_orc" }) } });
    await pair(s);
    s.tg.addFile("doc-1", "documents/file_1.pdf", Buffer.from("%PDF"));
    s.tg.text(ME, "", {
      text: undefined,
      caption: "Kosten: $& en {{list}}",
      document: { file_id: "doc-1", file_unique_id: "d1", file_name: "offerte.pdf", mime_type: "application/pdf", file_size: 4 },
    });
    await until(() => chats.length === 1);
    expect(chats[0]).toMatchObject({ text: "Kosten: $& en {{list}}", channel: "telegram" });
    expect(chats[0]!.threadId).toBeUndefined();
    expect(chats[0]!.attachments).toEqual([{ name: "offerte.pdf", mime: "application/pdf", path: expect.stringMatching(/\.pdf$/) }]);
    expect(readFileSync(chats[0]!.attachments![0]!.path, "utf8")).toBe("%PDF");
    await until(() => s.gw.senders()[0]?.threadId === "thr_orc");
    s.tg.text(ME, "En nu?");
    await until(() => chats.length === 2);
    expect(chats[1]).toEqual({ text: "En nu?", threadId: "thr_orc", channel: "telegram" });
  });

  it("does not download media from unknown senders", async () => {
    const s = await setup();
    s.tg.addFile("voice-2", "voice/file_2.oga", Buffer.from("x"));
    s.tg.text(STRANGER, "", { text: undefined, voice: { file_id: "voice-2", file_unique_id: "v2", duration: 1 } });
    await until(() => s.tg.sent().length === 1);
    expect(s.tg.calls.some((c) => c.method === "getFile")).toBe(false);
    expect(existsSync(s.mediaDir) ? readdirSync(s.mediaDir) : []).toEqual([]);
  });

  it("shows approvals as buttons; a press decides once via the channel and closes the buttons", async () => {
    const s = await setup();
    await pair(s);
    const a = approval();
    s.bus.publish({ type: "approval.requested", data: a });
    await until(() => s.tg.sent().some((m) => m.reply_markup !== undefined));
    const msg = s.tg.sent().find((m) => m.reply_markup !== undefined)!;
    expect(String(msg.text)).toContain("Publish page /pricing");
    const keyboard = (msg.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    expect(keyboard.map((row) => row[0]!.text)).toEqual(["Goedkeuren", "Afwijzen"]);
    expect(keyboard[0]![0]!.callback_data.length).toBeLessThanOrEqual(64);

    s.tg.press(ME, keyboard[0]![0]!.callback_data);
    await until(() => s.decided.length === 1);
    expect(s.decided[0]).toEqual({ id: a.id, approve: true, scope: "once", via: "channel" });
    expect(s.actors.at(-1)).toBe(`channel:telegram:${ME}`);
    await until(() => s.tg.calls.some((c) => c.method === "editMessageText"));
    const edit = s.tg.calls.find((c) => c.method === "editMessageText")!.body;
    expect(String(edit.text)).toContain("Goedgekeurd via de chat");
    expect(edit.reply_markup).toEqual({ inline_keyboard: [] });

    s.tg.press(ME, keyboard[1]![0]!.callback_data);
    await until(() => s.tg.calls.filter((c) => c.method === "answerCallbackQuery").length === 2);
    expect(s.decided).toHaveLength(1);
    expect(s.tg.calls.filter((c) => c.method === "answerCallbackQuery")[1]!.body.text).toBe("Dit is al afgehandeld.");
  });

  it("closes the buttons when the approval is decided elsewhere", async () => {
    const s = await setup();
    await pair(s);
    const a = approval();
    s.bus.publish({ type: "approval.requested", data: a });
    await until(() => s.tg.sent().some((m) => m.reply_markup !== undefined));
    s.bus.publish({ type: "approval.resolved", data: { ...a, status: "denied", decidedVia: "dashboard" } });
    await until(() => s.tg.calls.some((c) => c.method === "editMessageText"));
    expect(String(s.tg.calls.find((c) => c.method === "editMessageText")!.body.text)).toContain("Afgewezen via het dashboard");
  });

  it("closes the buttons on the part of a long message that carries them", async () => {
    const s = await setup();
    await pair(s);
    const a = approval({ explanation: "lange uitleg ".repeat(500) });
    s.bus.publish({ type: "approval.requested", data: a });
    await until(() => s.tg.sent().some((m) => m.reply_markup !== undefined));
    const parts = s.tg.sent().filter((m) => m.chat_id === String(ME) && !String(m.text).startsWith("Gekoppeld"));
    expect(parts).toHaveLength(2);
    expect(parts[0]!.reply_markup).toBeUndefined();
    s.bus.publish({ type: "approval.resolved", data: { ...a, status: "approved", decidedVia: "dashboard" } });
    await until(() => s.tg.calls.some((c) => c.method === "editMessageText"));
    const edit = String(s.tg.calls.find((c) => c.method === "editMessageText")!.body.text);
    expect(edit).not.toContain("Publish page /pricing");
    expect(edit.endsWith("Goedgekeurd via het dashboard")).toBe(true);
  });

  it("does not let a member or a stranger press approval buttons", async () => {
    const s = await setup();
    await pair(s);
    const member = s.gw.createPairingCode("channel-sender", { role: "member" });
    s.tg.text(STRANGER, `/pair ${member.code}`);
    await until(() => s.gw.senders().length === 2);
    const a = approval();
    s.bus.publish({ type: "approval.requested", data: a });
    await until(() => s.tg.sent().some((m) => m.reply_markup !== undefined));
    expect(s.tg.sent().filter((m) => m.reply_markup !== undefined).map((m) => m.chat_id)).toEqual([String(ME)]);
    const data = (s.tg.sent().find((m) => m.reply_markup !== undefined)!.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data;
    s.tg.press(STRANGER, data);
    await until(() => s.tg.calls.some((c) => c.method === "answerCallbackQuery"));
    expect(s.decided).toEqual([]);

    const actions = [{ id: `approval:${a.id}:approve`, label: "Ja" }, { id: "choice:later", label: "Later" }];
    await s.gw.send({ channel: "telegram", to: String(STRANGER), text: "Keuze", actions, priority: "normal" });
    const toMember = s.tg.sent().at(-1)!.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(toMember.inline_keyboard.map((row) => row[0]!.text)).toEqual(["Later"]);
  });

  it("never messages someone who has not paired", async () => {
    const s = await setup();
    await expect(s.gw.send({ channel: "telegram", to: String(STRANGER), text: "hi", actions: [], priority: "normal" })).rejects.toThrow(/not paired/);
    await pair(s);
    await s.gw.send({ channel: "telegram", to: String(ME), text: "Rapport klaar", actions: [], priority: "low" });
    expect(s.tg.sent().at(-1)).toMatchObject({ chat_id: String(ME), text: "Rapport klaar", disable_notification: true });
  });

  it("revoking a sender stops routing; /new starts a new thread", async () => {
    const s = await setup();
    await pair(s);
    expect(s.actors.slice(-1)).toEqual([`channel:telegram:${ME}`]);
    s.tg.text(ME, "eerste");
    await until(() => s.gw.senders()[0]?.threadId === "thr_one");
    s.tg.text(ME, "/new");
    await until(() => s.tg.sent().some((m) => m.text === "Nieuw gesprek gestart."));
    expect(s.gw.senders()[0]?.threadId).toBeUndefined();
    s.gw.revokeSender("telegram", String(ME));
    s.tg.text(ME, "na intrekken");
    await until(() => s.tg.sent().some((m) => String(m.text).includes("/pair")));
    expect(s.inbound.map((m) => m.text)).toEqual(["eerste"]);
    expect(s.gw.senders()).toEqual([{ channel: "telegram", senderId: String(ME), displayName: "Ronnie", role: "owner", pairedAt: expect.any(String), revoked: true }]);
    expect(s.bus.since(0).flatMap((e) => (e.type === "pairing.changed" ? [e.data] : []))).toEqual([
      { purpose: "channel-sender", id: `telegram:${ME}`, label: "Ronnie", state: "paired" },
      { purpose: "channel-sender", id: `telegram:${ME}`, label: "Ronnie", state: "revoked" },
    ]);
  });

  it("persists the update offset: a restart does not handle a message twice", async () => {
    const db = Db.memory();
    const tg = fakeTelegram();
    const first = await setup({ db, tg });
    await pair(first);
    tg.text(ME, "een keer");
    await until(() => first.inbound.length === 1);
    await first.gw.stop();
    const second = await setup({ db, tg });
    tg.text(ME, "twee");
    await until(() => second.inbound.length === 1);
    expect(second.inbound.map((m) => m.text)).toEqual(["twee"]);
  });

  it("reports a rejected bot token instead of retrying forever", async () => {
    const { db, bus } = memoryBus();
    const tg = fakeTelegram();
    const adapter = createTelegramAdapter({ vault: fakeVault({ l: { token: "wrong" } }), db, config: { loginId: "l" }, mediaDir: tempDir(), fetch: tg.fetch, log: quietLog });
    const gw = createChannelGateway({ db, bus, adapters: [adapter], log: quietLog, locale: () => "nl" });
    await gw.start();
    stops.push(() => gw.stop());
    expect(gw.status()).toEqual([{ kind: "telegram", state: "error", error: "Telegram: Unauthorized" }]);
    expect(bus.since(0).flatMap((e) => (e.type === "system" ? [e.data] : []))).toEqual([{ level: "warn", message: "Kanaal telegram kon niet starten: Telegram: Unauthorized" }]);
  });

  it("routes an ordinary 8-letter word from a paired sender instead of treating it as a code", async () => {
    const s = await setup();
    await pair(s);
    s.tg.text(ME, "Perfecto");
    await until(() => s.inbound.length === 1);
    expect(s.inbound[0]?.text).toBe("Perfecto");
  });

  it("keeps two quick messages in one new thread", async () => {
    let n = 0;
    const seen: (string | undefined)[] = [];
    const s = await setup({ inbound: async (m) => (seen.push(m.threadId), { threadId: m.threadId ?? `thr_${++n}` }) });
    await pair(s);
    s.tg.text(ME, "een");
    s.tg.text(ME, "twee");
    await until(() => seen.length === 2);
    expect(seen).toEqual([undefined, "thr_1"]);
    expect(n).toBe(1);
  });

  it("keeps retrying when Telegram is unreachable at start", async () => {
    const { db, bus } = memoryBus();
    const tg = fakeTelegram();
    let failures = 2;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/getMe") && failures-- > 0) throw new TypeError("fetch failed");
      return tg.fetch(input, init);
    }) as typeof fetch;
    const adapter = createTelegramAdapter({ vault: fakeVault({ l: { token: tg.token } }), db, config: { loginId: "l", pollTimeoutSec: 0, retryBaseMs: 5 }, mediaDir: tempDir(), fetch: flaky, log: quietLog });
    const inbound: InboundMessage[] = [];
    const gw = createChannelGateway({ db, bus, adapters: [adapter], log: quietLog, onInbound: async (m) => void inbound.push(m) });
    await gw.start();
    stops.push(() => gw.stop());
    expect(gw.status()[0]).toMatchObject({ state: "error", error: "Telegram not reachable; retrying" });
    await until(() => gw.status()[0]?.state === "running");
    const { code } = gw.createPairingCode("channel-sender");
    tg.text(ME, `/pair ${code}`);
    await until(() => gw.senders().length === 1);
  });

  it("splits long replies at 4096 characters", () => {
    const text = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`;
    const parts = chunkText(text, 4096);
    expect(parts).toEqual(["a".repeat(3000), "b".repeat(3000)]);
    expect(chunkText("x".repeat(9000), 4096).map((p) => p.length)).toEqual([4096, 4096, 808]);
    expect(chunkText("😀".repeat(3000), 4096).every((p) => p.length <= 4096 && !/[\ud800-\udbff]$/.test(p))).toBe(true);
  });
});
