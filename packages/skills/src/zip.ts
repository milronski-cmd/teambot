import { crc32, inflateRawSync } from "node:zlib";

export interface ZipLimits {
  maxEntries: number;
  /** Sum of the declared uncompressed sizes. */
  maxTotalBytes: number;
  maxFileBytes: number;
}

export class ZipError extends Error {
  readonly reason: "invalid" | "unsupported" | "unsafe-path" | "too-large";
  constructor(reason: ZipError["reason"], message: string) {
    super(message);
    this.name = "ZipError";
    this.reason = reason;
  }
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** Archive member names become POSIX paths inside the skill; anything that could leave the folder is refused. */
function safeName(raw: string): string {
  const name = raw.replace(/\\/g, "/");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.includes("\0")) throw new ZipError("unsafe-path", `unsafe path in archive: ${raw}`);
  const parts = name.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.some((p) => p === "..")) throw new ZipError("unsafe-path", `unsafe path in archive: ${raw}`);
  return parts.join("/");
}

/**
 * Reads a ZIP archive (stored or deflated members, no ZIP64, no encryption) into memory. Sizes are checked against
 * the declared sizes before anything is inflated and again while inflating, so a zip bomb fails early; CRCs are
 * verified. Directories and symbolic links are skipped.
 */
export function readZip(buf: Buffer, limits: ZipLimits): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("invalid", "not a ZIP archive");
  const entries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError("unsupported", "ZIP64 archives are not supported");
  if (cdOffset + cdSize > eocd) throw new ZipError("invalid", "corrupt central directory");
  if (entries > limits.maxEntries) throw new ZipError("too-large", `archive has ${entries} entries`);

  const members: { name: string; method: number; crc: number; comp: number; size: number; offset: number }[] = [];
  let declared = 0;
  let p = cdOffset;
  for (let n = 0; n < entries; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new ZipError("invalid", "corrupt central directory");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const comp = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const external = buf.readUInt32LE(p + 38);
    const offset = buf.readUInt32LE(p + 42);
    const rawName = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? "utf8" : "latin1");
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw new ZipError("unsupported", "encrypted archives are not supported");
    if (rawName.endsWith("/") || rawName.endsWith("\\")) continue;
    if (madeBy === 3 && ((external >>> 16) & S_IFMT) === S_IFLNK) continue;
    if (method !== 0 && method !== 8) throw new ZipError("unsupported", `compression method ${method} is not supported`);
    if (size > limits.maxFileBytes) throw new ZipError("too-large", `${rawName} is too large`);
    declared += size;
    if (declared > limits.maxTotalBytes) throw new ZipError("too-large", "archive is too large");
    const name = safeName(rawName);
    if (name) members.push({ name, method, crc, comp, size, offset });
  }

  const out = new Map<string, Buffer>();
  for (const m of members) {
    if (m.offset + 30 > buf.length || buf.readUInt32LE(m.offset) !== LOCAL) throw new ZipError("invalid", `corrupt entry ${m.name}`);
    const start = m.offset + 30 + buf.readUInt16LE(m.offset + 26) + buf.readUInt16LE(m.offset + 28);
    const raw = buf.subarray(start, start + m.comp);
    if (raw.length !== m.comp) throw new ZipError("invalid", `truncated entry ${m.name}`);
    let data: Buffer;
    try {
      data = m.method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: Math.max(1, m.size) });
    } catch {
      throw new ZipError("invalid", `cannot inflate ${m.name}`);
    }
    if (data.length !== m.size || crc32(data) !== m.crc) throw new ZipError("invalid", `checksum mismatch in ${m.name}`);
    if (out.has(m.name)) throw new ZipError("invalid", `duplicate entry ${m.name}`);
    out.set(m.name, data);
  }
  return out;
}

/**
 * The skill inside an archive: the shallowest SKILL.md decides the root folder (archives often wrap the skill in
 * one top-level folder); only files below that folder are kept, with paths relative to it.
 */
export function skillFilesFromArchive(files: Map<string, Buffer>): Map<string, Buffer> | undefined {
  const roots = [...files.keys()].filter((f) => f === "SKILL.md" || f.endsWith("/SKILL.md")).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  const top = roots[0];
  if (top === undefined) return undefined;
  const prefix = top.slice(0, -"SKILL.md".length);
  const out = new Map<string, Buffer>();
  for (const [name, data] of files) if (name.startsWith(prefix)) out.set(name.slice(prefix.length), data);
  return out;
}

/** True when the bytes start like a ZIP archive. */
export const isZip = (bytes: Uint8Array): boolean => bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
