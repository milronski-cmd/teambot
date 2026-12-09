import { afterEach, describe, expect, it } from "vitest";
import type { InboundMessage } from "@teambot/contracts";
import { createChannelGateway, imapflowMailbox, nodemailerTransport } from "../src/index.ts";
import { translator } from "../src/i18n.ts";
import { fakeImap, fakeSmtp } from "./fake-mail.ts";
import { agentMessage, fakeVault, memoryBus, quietLog, tempDir, until } from "./helpers.ts";

const t = translator(() => "en");
const AUTH = "mx.provider.net; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=example.com; dmarc=pass header.from=example.com";

function mail(id: string, body: string, subject = "Vraag"): Buffer {
  return Buffer.from(
    [
      `Authentication-Results: ${AUTH}`,
      "From: Ronnie <ronnie@example.com>",
      "To: TeamBot <bot@teambot.example>",
      `Subject: ${subject}`,
      `Message-ID: <${id}@example.com>`,
      "Date: Tue, 08 Dec 2026 12:00:00 +0000",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
      "",
    ].join("\r\n"),
  );
}

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.reverse()) await c();
  closers = [];
});

describe("nodemailer wrapper against a loopback SMTP server", () => {
  it("logs in with the vault login and sends a threaded plain-text mail", async () => {
    const smtp = await fakeSmtp({ user: "bot@teambot.example", pass: "app-pass" });
    closers.push(smtp.close);
    const vault = fakeVault({ smtp: { user: "bot@teambot.example", pass: "app-pass" } });
    const tx = await nodemailerTransport(vault, { host: "127.0.0.1", port: smtp.port, loginId: "smtp" }, t);
    const res = await tx.sendMail({ from: "bot@teambot.example", to: "ronnie@example.com", subject: "Re: Vraag", text: "Twaalf leads.", inReplyTo: "<q1@example.com>", references: ["<q1@example.com>"] });
    tx.close?.();
    expect(res.messageId).toMatch(/^<.+>$/);
    expect(smtp.received).toHaveLength(1);
    expect(smtp.received[0]).toMatchObject({ from: "bot@teambot.example", to: ["ronnie@example.com"] });
    const data = smtp.received[0]!.data;
    expect(data).toMatch(/^Subject: Re: Vraag\r$/m);
    expect(data).toMatch(/^In-Reply-To: <q1@example.com>\r$/m);
    expect(data).toMatch(/^Content-Type: text\/plain/m);
    expect(data).toContain("Twaalf leads.");
  });

  it("fails on rejected credentials and on a login without them", async () => {
    const smtp = await fakeSmtp({ user: "bot@teambot.example", pass: "app-pass" });
    closers.push(smtp.close);
    const wrong = await nodemailerTransport(fakeVault({ smtp: { user: "bot@teambot.example", pass: "nope" } }), { host: "127.0.0.1", port: smtp.port, loginId: "smtp" }, t);
    await expect(wrong.sendMail({ from: "bot@teambot.example", to: "ronnie@example.com", subject: "x", text: "x" })).rejects.toThrow(/535|Invalid login/i);
    wrong.close?.();
    expect(smtp.received).toEqual([]);
    await expect(nodemailerTransport(fakeVault(), { host: "127.0.0.1", port: smtp.port, loginId: "smtp" }, t)).rejects.toThrow("No user name and password in vault login smtp.");
  });
});

describe("imapflow wrapper against a loopback IMAP server", () => {
  it("fetches unseen mail, never downloads an oversized one, and marks them seen", async () => {
    const imap = await fakeImap({
      user: "bot@teambot.example",
      pass: "imap-pass",
      messages: [
        { uid: 1, source: mail("old", "al gelezen"), seen: true },
        { uid: 2, source: mail("a", "eerste") },
        { uid: 3, source: Buffer.from("x"), size: 16 * 1024 * 1024 },
        { uid: 4, source: mail("b", "tweede") },
      ],
    });
    closers.push(imap.close);
    const vault = fakeVault({ imap: { user: "bot@teambot.example", pass: "imap-pass" } });
    const box = await imapflowMailbox(vault, { host: "127.0.0.1", port: imap.port, loginId: "imap" }, t);
    const items = await box.fetchUnseen(20);
    expect(items.map((i) => [i.uid, i.source.length > 0])).toEqual([
      [2, true],
      [4, true],
      [3, false],
    ]);
    expect(items[0]!.source.toString()).toContain("eerste");
    expect(imap.bodiesSent).toEqual([2, 4]);
    await box.markSeen(items.map((i) => i.uid));
    expect(imap.seen()).toEqual([1, 2, 3, 4]);
    expect(await box.fetchUnseen(20)).toEqual([]);
    await box.close();
    expect(imap.commands).toContain("LOGOUT");
  });

  it("takes at most the given number of messages per poll", async () => {
    const imap = await fakeImap({ user: "u@x.example", pass: "p", messages: [1, 2, 3].map((uid) => ({ uid, source: mail(`m${uid}`, `nr ${uid}`) })) });
    closers.push(imap.close);
    const box = await imapflowMailbox(fakeVault({ imap: { user: "u@x.example", pass: "p" } }), { host: "127.0.0.1", port: imap.port, loginId: "imap" }, t);
    expect((await box.fetchUnseen(2)).map((i) => i.uid)).toEqual([1, 2]);
    expect(imap.bodiesSent).toEqual([1, 2]);
    await box.close();
  });

  it("rejects wrong credentials", async () => {
    const imap = await fakeImap({ user: "u@x.example", pass: "p", messages: [] });
    closers.push(imap.close);
    await expect(imapflowMailbox(fakeVault({ imap: { user: "u@x.example", pass: "wrong" } }), { host: "127.0.0.1", port: imap.port, loginId: "imap" }, t)).rejects.toThrow();
  });
});

describe("e-mail channel end to end over loopback SMTP and IMAP", () => {
  it("pairs a verified sender by mail, routes the next mail and sends the agent's reply in the same thread", async () => {
    const { db, bus } = memoryBus();
    const inbound: InboundMessage[] = [];
    const vault = fakeVault({ smtp: { user: "bot@teambot.example", pass: "app-pass" }, imap: { user: "bot@teambot.example", pass: "imap-pass" } });
    const gw = createChannelGateway({ db, bus, vault, log: quietLog, locale: () => "nl", mediaDir: tempDir(), onInbound: async (m) => (inbound.push(m), { threadId: "thr_mail" }) });
    const { code } = gw.createPairingCode("channel-sender");
    const smtp = await fakeSmtp({ user: "bot@teambot.example", pass: "app-pass" });
    const imap = await fakeImap({
      user: "bot@teambot.example",
      pass: "imap-pass",
      messages: [
        { uid: 1, source: mail("pair1", `/pair ${code}`, "Koppelen") },
        { uid: 2, source: mail("q1", "Hoeveel leads deze week?", "Re: Koppelen") },
      ],
    });
    closers.push(smtp.close, imap.close, () => gw.stop());
    const status = await gw.configure({
      email: {
        enabled: true,
        address: "bot@teambot.example",
        smtp: { host: "127.0.0.1", port: smtp.port, loginId: "smtp" },
        imap: { host: "127.0.0.1", port: imap.port, loginId: "imap" },
        takesNotifications: false,
      },
    });
    expect(status).toEqual([{ kind: "email", state: "stopped" }]);
    await gw.start();
    await until(() => inbound.length === 1, 10_000);
    expect(gw.senders()).toMatchObject([{ channel: "email", senderId: "ronnie@example.com", role: "owner" }]);
    expect(inbound[0]).toMatchObject({ channel: "email", senderId: "ronnie@example.com", text: "Hoeveel leads deze week?" });
    expect(imap.seen()).toEqual([1, 2]);
    expect(smtp.received[0]!.data).toMatch(/^Subject: Re: Koppelen\r$/m);
    expect(smtp.received[0]!.data).toContain("Gekoppeld");

    bus.publish({ type: "message.created", data: agentMessage("thr_mail", "Twaalf nieuwe leads.") });
    await until(() => smtp.received.length === 2, 10_000);
    expect(smtp.received[1]).toMatchObject({ from: "bot@teambot.example", to: ["ronnie@example.com"] });
    expect(smtp.received[1]!.data).toMatch(/^In-Reply-To: <q1@example.com>\r$/m);
    expect(smtp.received[1]!.data).toContain("Twaalf nieuwe leads.");
  });
});
