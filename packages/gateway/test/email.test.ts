import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { InboundMessage } from "@teambot/contracts";
import { createChannelGateway, createEmailAdapter, parseInbound, senderAuthenticated, stripQuoted, type Mailbox, type OutgoingMail } from "../src/index.ts";
import { translator } from "../src/i18n.ts";
import { fakeVault, memoryBus, quietLog, tempDir, until } from "./helpers.ts";

const PASS = "mx.provider.net; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=example.com; dmarc=pass header.from=example.com";

function mail(o: { from?: string; subject?: string; body: string; auth?: string | null; headers?: string[]; id?: string }): Buffer {
  return Buffer.from(
    [
      ...(o.auth === null ? [] : [`Authentication-Results: ${o.auth ?? PASS}`]),
      `From: Ronnie <${o.from ?? "ronnie@example.com"}>`,
      "To: TeamBot <bot@teambot.example>",
      `Subject: ${o.subject ?? "Vraag"}`,
      `Message-ID: <${o.id ?? Math.random().toString(36).slice(2)}@example.com>`,
      "Date: Tue, 08 Dec 2026 12:00:00 +0000",
      "MIME-Version: 1.0",
      ...(o.headers ?? []),
      "Content-Type: text/plain; charset=utf-8",
      "",
      o.body,
    ].join("\r\n"),
  );
}

function withAttachment(): Buffer {
  return Buffer.from(
    [
      `Authentication-Results: ${PASS}`,
      "From: ronnie@example.com",
      "To: bot@teambot.example",
      "Subject: Factuur",
      "Message-ID: <att@example.com>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b1"',
      "",
      "--b1",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Kun je deze controleren?",
      "--b1",
      'Content-Type: text/csv; name="cijfers.csv"',
      'Content-Disposition: attachment; filename="cijfers.csv"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("a,b\n1,2\n").toString("base64"),
      "--b1--",
      "",
    ].join("\r\n"),
  );
}

describe("e-mail parsing", () => {
  it("trusts only the topmost Authentication-Results header for the From domain", () => {
    expect(senderAuthenticated(PASS, "example.com")).toBe(true);
    expect(senderAuthenticated("mx; dkim=pass header.d=other.org; dmarc=fail header.from=example.com", "example.com")).toBe(false);
    expect(senderAuthenticated("mx; dkim=pass header.d=example.com", "mail.example.com")).toBe(true);
    expect(senderAuthenticated(PASS, "example.com", "mx.mine.net")).toBe(false);
    expect(senderAuthenticated(undefined, "example.com")).toBe(false);
  });

  it("ignores a planted Authentication-Results header below the receiver's own", async () => {
    const forged = Buffer.concat([Buffer.from("Authentication-Results: mx.provider.net; dmarc=fail header.from=example.com\r\n"), mail({ body: "hoi" })]);
    expect((await parseInbound(forged, {}))!.authenticated).toBe(false);
    expect((await parseInbound(mail({ body: "hoi" }), {}))!.authenticated).toBe(true);
  });

  it("drops quoted history and recognises automated mail", async () => {
    expect(stripQuoted("Ja, doe maar.\n\nOp di 8 dec 2026 om 12:00 schreef TeamBot <bot@x>:\n> Zal ik publiceren?")).toBe("Ja, doe maar.");
    expect(stripQuoted("Prima\n\nOn Tue, Dec 8, 2026 at 12:00 TeamBot wrote:\n> vraag")).toBe("Prima");
    expect((await parseInbound(mail({ body: "Out of office", headers: ["Auto-Submitted: auto-replied"] }), {}))!.automated).toBe(true);
    expect((await parseInbound(mail({ body: "news", headers: ["List-Id: <news.example.com>"] }), {}))!.automated).toBe(true);
  });
});

describe("e-mail channel", () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });

  /** `inbox` gets the open pairing code, so test mail can carry it; everything is fetched in the first poll. */
  async function setup(inbox: (code: string) => Buffer[]) {
    const { db, bus } = memoryBus();
    const sent: OutgoingMail[] = [];
    const seen = new Set<number>();
    let items: { uid: number; source: Buffer }[] = [];
    const mailbox: Mailbox = {
      fetchUnseen: async () => items.filter((m) => !seen.has(m.uid)),
      markSeen: async (uids) => uids.forEach((u) => seen.add(u)),
      close: async () => {},
    };
    const inbound: InboundMessage[] = [];
    const mediaDir = tempDir();
    const adapter = createEmailAdapter({
      vault: fakeVault(),
      db,
      mediaDir,
      t: translator(() => "nl"),
      log: quietLog,
      config: { address: "bot@teambot.example", smtp: { host: "smtp.invalid", port: 465, loginId: "smtp" }, imap: { host: "imap.invalid", port: 993, loginId: "imap" } },
      transport: { sendMail: async (m) => (sent.push(m), { messageId: `<out${sent.length}@teambot.example>` }) },
      openMailbox: async () => mailbox,
    });
    const gw = createChannelGateway({ db, bus, adapters: [adapter], log: quietLog, locale: () => "nl", onInbound: async (m) => (inbound.push(m), { threadId: "thr_mail" }) });
    const { code } = gw.createPairingCode("channel-sender");
    items = inbox(code).map((source, i) => ({ uid: i + 1, source }));
    await gw.start();
    stop = () => gw.stop();
    await until(() => seen.size === items.length);
    return { gw, sent, inbound, mediaDir, db };
  }

  it("never answers unknown or unverified senders and does not pair them", async () => {
    const s = await setup((code) => [
      mail({ from: "stranger@example.com", body: "Hallo, wie ben jij?" }),
      mail({ from: "spoof@example.com", body: `/pair ${code}`, auth: null }),
    ]);
    await new Promise((r) => setTimeout(r, 30));
    expect(s.sent).toEqual([]);
    expect(s.inbound).toEqual([]);
    expect(s.gw.senders()).toEqual([]);
  });

  it("pairs a verified sender by code, replies in the same thread, then routes their mail", async () => {
    const s = await setup((code) => [
      mail({ subject: "Koppelen", body: `/pair ${code}\n\n-- \nVerstuurd vanaf mijn iPhone`, id: "pair1" }),
      mail({ subject: "Re: Koppelen", body: "Hoe gaat het met de leads?\n\nOp di 8 dec schreef TeamBot:\n> Gekoppeld", id: "q1" }),
      mail({ subject: "Afwezig", body: "Ik ben er niet", headers: ["Auto-Submitted: auto-replied"] }),
    ]);
    await until(() => s.inbound.length === 1);
    expect(s.gw.senders()[0]).toMatchObject({ channel: "email", senderId: "ronnie@example.com", role: "owner" });
    expect(s.sent[0]).toMatchObject({ from: "bot@teambot.example", to: "ronnie@example.com", subject: "Re: Koppelen", inReplyTo: "<pair1@example.com>" });
    expect(s.sent[0]!.text).toMatch(/^Gekoppeld/);
    expect(s.inbound[0]).toMatchObject({ channel: "email", senderId: "ronnie@example.com", paired: true, text: "Hoe gaat het met de leads?" });
    await s.gw.send({ channel: "email", to: "ronnie@example.com", text: "12 nieuwe leads deze week.", actions: [], priority: "normal" });
    expect(s.sent[1]).toMatchObject({ subject: "Re: Koppelen", inReplyTo: "<q1@example.com>", text: "12 nieuwe leads deze week." });
    expect(s.sent).toHaveLength(2);
  });

  it("a forged From cannot set the subject of replies, and strangers leave no state behind", async () => {
    const s = await setup((code) => [
      mail({ subject: "Koppelen", body: `/pair ${code}`, id: "pair2" }),
      mail({ subject: "Wachtwoord verlopen, klik hier", body: "x", auth: null, id: "forged" }),
      mail({ from: "stranger@example.com", body: "Hallo" }),
    ]);
    await until(() => s.sent.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    await s.gw.send({ channel: "email", to: "ronnie@example.com", text: "Alles goed.", actions: [], priority: "normal" });
    expect(s.sent.at(-1)).toMatchObject({ subject: "Re: Koppelen", inReplyTo: "<pair2@example.com>" });
    expect(s.db.all<{ key: string }>("SELECT key FROM gateway_state WHERE key LIKE 'email:%'").map((r) => r.key)).toEqual(["email:last:ronnie@example.com"]);
  });

  it("saves attachments of paired senders", async () => {
    const s = await setup((code) => [mail({ body: `/pair ${code}` }), withAttachment()]);
    await until(() => s.inbound.length === 1);
    const att = s.inbound[0]!.attachments[0]!;
    expect(att).toMatchObject({ name: "cijfers.csv", mime: "text/csv" });
    expect(att.path.startsWith(s.mediaDir)).toBe(true);
    expect(readFileSync(att.path, "utf8")).toBe("a,b\n1,2\n");
  });
});
