import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { ChatMessage, RoutingPolicy } from "@teambot/contracts";
import { InvalidRequestError, MAX_IMAGE_BYTES, isLocalUrl, parseModelRef } from "../src/index.ts";
import { preparePrompt } from "../src/messages.ts";
import { gatewayWith, scripted, textParts } from "./helpers.ts";
import { tempDirs } from "./temp-dirs.ts";

const tempDir = tempDirs("tb-providers-img-");

function fixture() {
  const root = tempDir();
  const attachments = join(root, "attachments");
  const outside = join(root, "outside");
  mkdirSync(attachments);
  mkdirSync(outside);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  writeFileSync(join(attachments, "ok.png"), png);
  writeFileSync(join(outside, "secret.png"), png);
  writeFileSync(join(outside, "id_rsa"), "-----BEGIN PRIVATE KEY-----");
  return { root, attachments, outside };
}

const withImage = (path: string, mime = "image/png"): ChatMessage[] => [{ role: "user", parts: [{ type: "text", text: "kijk" }, { type: "image", path, mime }] }];

describe("images are read only from allowed directories", () => {
  test("an image inside an allowed directory is sent", async () => {
    const f = fixture();
    const p = await preparePrompt({ messages: withImage(join(f.attachments, "ok.png")) }, { imageDirs: [f.attachments] });
    expect(p.messages[0]).toMatchObject({ role: "user", content: [{ type: "text" }, { type: "file", mediaType: "image/png" }] });
  });

  test.each([
    ["a file outside the allowed directories", (f: ReturnType<typeof fixture>) => join(f.outside, "secret.png"), "image/png"],
    ["a path that climbs out with ..", (f: ReturnType<typeof fixture>) => join(f.attachments, "..", "outside", "secret.png"), "image/png"],
    ["a relative path", () => join("attachments", "ok.png"), "image/png"],
    ["a file that does not exist", (f: ReturnType<typeof fixture>) => join(f.attachments, "missing.png"), "image/png"],
    ["a non-image mime type", (f: ReturnType<typeof fixture>) => join(f.attachments, "ok.png"), "application/octet-stream"],
    ["the allowed directory itself", (f: ReturnType<typeof fixture>) => f.attachments, "image/png"],
  ])("refused: %s", async (_label, path, mime) => {
    const f = fixture();
    await expect(preparePrompt({ messages: withImage(path(f), mime) }, { imageDirs: [f.attachments] })).rejects.toBeInstanceOf(InvalidRequestError);
  });

  test("refused: a junction inside the allowed directory that points outside it", async () => {
    const f = fixture();
    symlinkSync(f.outside, join(f.attachments, "link"), "junction");
    await expect(preparePrompt({ messages: withImage(join(f.attachments, "link", "secret.png")) }, { imageDirs: [f.attachments] })).rejects.toThrow(/outside the directories/);
  });

  test("refused: without allowed directories no image is read at all", async () => {
    const f = fixture();
    await expect(preparePrompt({ messages: withImage(join(f.attachments, "ok.png")) })).rejects.toBeInstanceOf(InvalidRequestError);
  });

  test("refused: an image larger than the limit", async () => {
    const f = fixture();
    const big = join(f.attachments, "big.png");
    writeFileSync(big, Buffer.alloc(MAX_IMAGE_BYTES + 1));
    await expect(preparePrompt({ messages: withImage(big) }, { imageDirs: [f.attachments] })).rejects.toThrow(/larger than/);
  });

  test("the gateway refuses the request before calling any model", async () => {
    const f = fixture();
    const m = scripted("anthropic:claude-sonnet-5-5", [textParts("never")]);
    const policy: RoutingPolicy = { roles: { vision: { primary: "anthropic:claude-sonnet-5-5", fallback: [], pauseInsteadOfWeakerFallback: false } } };
    const { gw } = gatewayWith({ "anthropic:claude-sonnet-5-5": m }, policy, { imageDirs: () => [f.attachments] });
    await expect(gw.generate({ role: "vision", messages: withImage(join(f.outside, "id_rsa")) })).rejects.toMatchObject({ code: "invalid-request" });
    expect(m.calls).toBe(0);
    expect((await gw.generate({ role: "vision", messages: withImage(join(f.attachments, "ok.png")) })).text).toBe("never");
  });
});

describe("local URL detection", () => {
  test.each([
    "http://localhost:1234/v1",
    "http://127.0.0.1:8080",
    "http://0.0.0.0:11434/v1",
    "http://10.0.0.5",
    "http://192.168.0.2",
    "http://172.20.1.1",
    "http://169.254.10.1",
    "http://box.local:1",
    "http://[::1]:80",
    "http://[::]:8080",
    "http://[fd12:3456::1]:8080/v1",
    "http://[fc00::5]",
    "http://[fe80::1]:11434",
    "http://[febf::1]",
    "http://[::ffff:127.0.0.1]:8080",
    "http://[::ffff:192.168.1.4]",
  ])("local: %s", (u) => expect(isLocalUrl(u)).toBe(true));

  test.each(["https://api.openai.com/v1", "http://172.32.0.1", "http://8.8.8.8", "http://[2001:db8::1]", "http://[::ffff:8.8.8.8]", "http://[fec0::1]", "garbage"])("not local: %s", (u) =>
    expect(isLocalUrl(u)).toBe(false),
  );

  test("an IPv6 LAN endpoint costs nothing and needs no key", () => {
    expect(parseModelRef("openai-compatible:http://[fd00::20]:8080/v1#qwen")).toMatchObject({ kind: "local", needsKey: false });
  });
});
