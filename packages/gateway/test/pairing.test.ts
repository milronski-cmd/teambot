import { describe, expect, it } from "vitest";
import { Db } from "@teambot/store";
import { CODE_ALPHABET, CODE_LENGTH, createChannelGateway, GatewayError, generateVapidKeys, pairCodeIn } from "../src/index.ts";
import { quietLog } from "./helpers.ts";

function setup(start = Date.parse("2026-12-08T12:00:00Z")) {
  let nowMs = start;
  const db = Db.memory();
  const audit: string[] = [];
  const gw = createChannelGateway({
    db,
    now: () => new Date(nowMs),
    log: quietLog,
    pairingBaseUrl: "http://192.168.1.20:4748",
    audit: { append: (_actor, action) => (audit.push(action), { seq: 0, at: "", actor: "", action, data: {}, prevHash: "", hash: "" }) },
  });
  return { db, gw, audit, advance: (ms: number) => (nowMs += ms) };
}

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

  it("blocks device pairing after too many wrong codes", () => {
    const { gw, advance } = setup();
    for (let i = 0; i < 30; i++) gw.redeemPairingCode("ZZZZZZZZ", iphone);
    const { code } = gw.createPairingCode("device");
    expect(gw.redeemPairingCode(code, iphone)).toBeUndefined();
    advance(5 * 60_000 + 1);
    const again = gw.createPairingCode("device");
    expect(gw.redeemPairingCode(again.code, iphone)).toBeDefined();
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
    const { gw, db, audit } = setup();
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
    expect(gw.devices()[0]?.pushToken).toBeUndefined();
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
    expect(gw.setPushToken(device.id, undefined)?.id).toBe(device.id);
    expect(gw.pushTargets()).toEqual([]);
  });
});
