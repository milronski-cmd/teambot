import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { errorStatus, type EventOf } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { CODE_ALPHABET, CODE_LENGTH, createChannelGateway, GatewayError, generateVapidKeys, pairCodeIn } from "../src/index.ts";
import { quietLog } from "./helpers.ts";

function setup(opts: { db?: Db; start?: number } = {}) {
  let nowMs = opts.start ?? Date.parse("2026-12-08T12:00:00Z");
  const db = opts.db ?? Db.memory();
  const bus = new EventLog(db);
  const audit: string[] = [];
  const actors: string[] = [];
  const gw = createChannelGateway({
    db,
    bus,
    now: () => new Date(nowMs),
    log: quietLog,
    pairingBaseUrl: "http://192.168.1.20:4748",
    audit: { append: (who, action) => (audit.push(action), actors.push(who), { seq: 0, at: "", actor: who, action, data: {}, prevHash: "", hash: "" }) },
  });
  const pairing = () => bus.since(0).filter((e): e is EventOf<"pairing.changed"> => e.type === "pairing.changed").map((e) => e.data);
  return { db, gw, audit, actors, pairing, advance: (ms: number) => (nowMs += ms) };
}

const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("did not throw");
};

const iphone = { name: "iPhone van Ronnie", platform: "ios" as const };

describe("pairing codes", () => {
  it("are 8 unambiguous characters, valid 5 minutes, with a QR payload", () => {
    const { gw } = setup();
    const c = gw.createPairingCode("device");
    expect(c.code).toHaveLength(CODE_LENGTH);
    expect([...c.code].every((ch) => CODE_ALPHABET.includes(ch))).toBe(true);
    expect(Date.parse(c.expiresAt) - Date.parse("2026-12-08T12:00:00Z")).toBe(5 * 60_000);
    expect(c.qrPayload).toBe(`teambot://pair?code=${c.code}&host=${encodeURIComponent("http://192.168.1.20:4748")}`);
  });

  it("carry every address of the PC as its own host, best first, never loopback and none when there is none", () => {
    let hosts: string[] = ["http://192.168.1.20:4848", "http://127.0.0.1:4848", "http://100.101.102.103:4848", "http://localhost:4848"];
    const gw = createChannelGateway({ db: Db.memory(), log: quietLog, pairingBaseUrl: () => hosts });
    const c = gw.createPairingCode("device");
    const url = new URL(c.qrPayload);
    expect(url.protocol).toBe("teambot:");
    expect(url.searchParams.get("code")).toBe(c.code);
    expect(url.searchParams.getAll("host")).toEqual(["http://192.168.1.20:4848", "http://100.101.102.103:4848"]);
    hosts = ["http://127.0.0.1:4848"];
    expect(gw.createPairingCode("device").qrPayload).toMatch(/^teambot:\/\/pair\?code=[A-Z0-9]{8}$/);
    hosts = ["http://10.0.0.1:1", "http://10.0.0.2:1", "http://10.0.0.3:1", "http://10.0.0.4:1", "http://10.0.0.5:1"];
    expect(new URL(gw.createPairingCode("device").qrPayload).searchParams.getAll("host")).toHaveLength(4);
  });

  it("are single use and stored only as a hash", () => {
    const { gw, db } = setup();
    const { code } = gw.createPairingCode("device");
    const first = gw.redeemPairingCode(code, iphone);
    expect(first?.device.name).toBe("iPhone van Ronnie");
    expect(gw.redeemPairingCode(code, iphone)).toBeUndefined();
    const dump = JSON.stringify(db.all("SELECT * FROM gateway_pairing_codes"));
    expect(dump).not.toContain(code);
  });

  it("accept lowercase and dashes when typed", () => {
    const { gw } = setup();
    const { code } = gw.createPairingCode("device");
    expect(gw.redeemPairingCode(`${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`, iphone)).toBeDefined();
  });

  it("expire after 5 minutes", () => {
    const { gw, advance } = setup();
    const { code } = gw.createPairingCode("device");
    advance(5 * 60_000 + 1);
    expect(gw.redeemPairingCode(code, iphone)).toBeUndefined();
  });

  it("a new code cancels the previous open one", () => {
    const { gw } = setup();
    const old = gw.createPairingCode("device");
    const fresh = gw.createPairingCode("device");
    expect(gw.redeemPairingCode(old.code, iphone)).toBeUndefined();
    expect(gw.redeemPairingCode(fresh.code, iphone)).toBeDefined();
  });

  it("a channel-sender code cannot pair a device", () => {
    const { gw } = setup();
    const { code } = gw.createPairingCode("channel-sender");
    expect(gw.redeemPairingCode(code, iphone)).toBeUndefined();
  });

  it("blocks a client that guesses codes, but not the other clients", () => {
    const { gw, advance } = setup();
    for (let i = 0; i < 10; i++) expect(gw.redeemPairingCode("ZZZZZZZZ", iphone, { clientKey: "10.0.0.66" })).toBeUndefined();
    const { code } = gw.createPairingCode("device");
    const err = thrown(() => gw.redeemPairingCode(code, iphone, { clientKey: "10.0.0.66" }));
    expect(err).toBeInstanceOf(GatewayError);
    expect(errorStatus(err)).toBe(429);
    expect(gw.redeemPairingCode(code, iphone, { clientKey: "192.168.1.30" })?.device.name).toBe("iPhone van Ronnie");
    advance(5 * 60_000 + 1);
    const again = gw.createPairingCode("device");
    expect(gw.redeemPairingCode(again.code, iphone, { clientKey: "10.0.0.66" })).toBeDefined();
  });

  it("keeps a global limit as backstop against guessing from many clients", () => {
    const { gw } = setup();
    for (let i = 0; i < 100; i++) gw.redeemPairingCode("ZZZZZZZZ", iphone, { clientKey: `10.0.${Math.floor(i / 9)}.${i}` });
    const { code } = gw.createPairingCode("device");
    expect(errorStatus(thrown(() => gw.redeemPairingCode(code, iphone, { clientKey: "192.168.1.30" })))).toBe(429);
  });

  it("remembers wrong codes across a restart", () => {
    const db = Db.memory();
    const first = setup({ db });
    for (let i = 0; i < 10; i++) first.gw.redeemPairingCode("ZZZZZZZZ", iphone);
    const second = setup({ db });
    const { code } = second.gw.createPairingCode("device");
    expect(errorStatus(thrown(() => second.gw.redeemPairingCode(code, iphone)))).toBe(429);
  });

  it("answers 400 for an invalid platform or push token without using up the code", () => {
    const { gw } = setup();
    const { code } = gw.createPairingCode("device");
    const platform = thrown(() => gw.redeemPairingCode(code, { name: "x", platform: "symbian" as never }));
    expect(platform).toMatchObject({ code: "invalid-platform", status: 400 });
    const token = thrown(() => gw.redeemPairingCode(code, { ...iphone, pushToken: "not-a-token" }));
    expect(token).toMatchObject({ code: "invalid-push-token", status: 400 });
    expect(errorStatus(token)).toBe(400);
    expect(gw.redeemPairingCode(code, iphone)).toBeDefined();
  });

  it("finds codes in channel messages", () => {
    expect(pairCodeIn("/pair abcd-efgh")).toBe("ABCDEFGH");
    expect(pairCodeIn("/start ABCDEFGH")).toBe("ABCDEFGH");
    expect(pairCodeIn("ABCD EFGH")).toBe("ABCDEFGH");
    expect(pairCodeIn("/pair ABCDEFGH\n\n--\nSent from my iPhone")).toBe("ABCDEFGH");
    expect(pairCodeIn("what is the weather tomorrow")).toBeUndefined();
    expect(pairCodeIn("Perfecto")).toBeUndefined();
    expect(pairCodeIn("Thankyou")).toBeUndefined();
  });
});

describe("devices", () => {
  it("get a token that is stored hashed and verifies until revoked", () => {
    const { gw, db, audit, actors, pairing } = setup();
    const { code } = gw.createPairingCode("device");
    const { device, token } = gw.redeemPairingCode(code, iphone)!;
    expect(token).toMatch(/^tbd_/);
    expect(JSON.stringify(db.all("SELECT * FROM gateway_devices"))).not.toContain(token);
    expect(gw.verifyDeviceToken(token)?.id).toBe(device.id);
    expect(gw.verifyDeviceToken("tbd_wrong")).toBeUndefined();
    gw.revokeDevice(device.id);
    expect(gw.verifyDeviceToken(token)).toBeUndefined();
    expect(gw.devices().find((d) => d.id === device.id)?.revoked).toBe(true);
    expect(audit).toEqual(["pairing.code-created", "device.paired", "device.revoked"]);
    expect(actors).toEqual(["user", `user:${device.id}`, "user"]);
    expect(pairing()).toEqual([
      { purpose: "device", id: device.id, label: "iPhone van Ronnie", state: "paired" },
      { purpose: "device", id: device.id, label: "iPhone van Ronnie", state: "revoked" },
    ]);
    gw.revokeDevice(device.id);
    expect(pairing()).toHaveLength(2);
  });

  it("prove to the phone that this engine paired it, without the token travelling, until revoked", () => {
    const { gw } = setup();
    const { device, token } = gw.redeemPairingCode(gw.createPairingCode("device").code, iphone)!;
    // What the iPhone app computes from the token it holds (contracts: Hello).
    const expected = (nonce: string) =>
      createHmac("sha256", createHash("sha256").update(token).digest()).update(`teambot-hello-v1\n${device.id}\n${nonce}`).digest("hex");
    const nonce = "Zq3_n0nce-0123456789";
    expect(gw.helloProof(device.id, nonce)).toBe(expected(nonce));
    expect(gw.helloProof(device.id, "another-nonce-123456")).toBe(expected("another-nonce-123456"));
    expect(gw.helloProof(device.id, nonce)).not.toContain(token);
    expect(gw.helloProof("dev_unknown", nonce)).toBeUndefined();
    gw.revokeDevice(device.id);
    expect(gw.helloProof(device.id, nonce)).toBeUndefined();
  });

  it("updates lastSeenAt on use, at most once a minute", () => {
    const { gw, advance } = setup();
    const { code } = gw.createPairingCode("device");
    const { token } = gw.redeemPairingCode(code, iphone)!;
    const a = gw.verifyDeviceToken(token)!.lastSeenAt;
    advance(10_000);
    expect(gw.verifyDeviceToken(token)!.lastSeenAt).toBe(a);
    advance(60_000);
    expect(gw.verifyDeviceToken(token)!.lastSeenAt).not.toBe(a);
  });

  it("validates push tokens and never lists them", () => {
    const { gw } = setup();
    const { code } = gw.createPairingCode("device");
    expect(() => gw.redeemPairingCode(code, { ...iphone, pushToken: "not-a-token" })).toThrow(GatewayError);
    const { device } = gw.redeemPairingCode(code, { ...iphone, pushToken: "AB".repeat(32) })!;
    expect(device.hasPush).toBe(true);
    expect(gw.devices()[0]).toEqual({ id: device.id, name: "iPhone van Ronnie", platform: "ios", pairedAt: device.pairedAt, revoked: false, hasPush: true });
    expect(JSON.stringify(gw.devices())).not.toContain("ab".repeat(32));
    expect(gw.pushTargets()[0]?.pushToken).toBe("ab".repeat(32));
    gw.revokeDevice(device.id);
    expect(gw.pushTargets()).toEqual([]);
  });

  it("accepts a Web Push subscription for a PWA and rejects unknown push hosts", () => {
    const { gw } = setup();
    const ua = generateVapidKeys();
    const sub = (endpoint: string) => JSON.stringify({ endpoint, keys: { p256dh: ua.publicKey, auth: Buffer.alloc(16, 1).toString("base64url") } });
    const { code } = gw.createPairingCode("device");
    const { device } = gw.redeemPairingCode(code, { name: "", platform: "web", pushToken: sub("https://fcm.googleapis.com/fcm/send/abc") })!;
    expect(device.name).toBe("Browser");
    expect(() => gw.setPushToken(device.id, sub("https://evil.example.com/push"))).toThrow(/unknown push service/);
    expect(gw.setPushToken(device.id, undefined)).toMatchObject({ id: device.id, hasPush: false });
    expect(gw.pushTargets()).toEqual([]);
    expect(gw.setPushToken(device.id, sub("https://web.push.apple.com/renewed"))).toMatchObject({ id: device.id, hasPush: true });
    gw.revokeDevice(device.id);
    expect(gw.setPushToken(device.id, sub("https://web.push.apple.com/again"))).toBeUndefined();
  });
});
