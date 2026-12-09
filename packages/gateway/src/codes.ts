import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { HELLO_PROOF_CONTEXT } from "@teambot/contracts";

/** No 0/O, 1/I/L: a code read aloud or typed from a screen must not be ambiguous. */
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 8;

export function newPairingCode(): string {
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

/** Case, spaces and dashes never matter. */
export function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function isPairingCode(code: string): boolean {
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c));
}

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** The Hello proof (contracts): HMAC keyed with the device token's SHA-256, which is all the engine keeps of it. */
export function helloProof(tokenHashHex: string, deviceId: string, nonce: string): string {
  return createHmac("sha256", Buffer.from(tokenHashHex, "hex")).update(`${HELLO_PROOF_CONTEXT}\n${deviceId}\n${nonce}`).digest("hex");
}

export function newDeviceToken(): string {
  return `tbd_${randomBytes(32).toString("base64url")}`;
}

export function newActionToken(): string {
  return randomBytes(9).toString("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
