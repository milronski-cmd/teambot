import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { systemClock, type AuditEntry, type AuditLog, type Clock } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { canonicalJson, sha256 } from "./canonical.ts";
import { redactSecretKeys } from "./redact.ts";

export interface AuditLogDeps {
  db: Db;
  now?: Clock;
  /**
   * File outside the database that always holds the newest committed { seq, hash }. With it, verify() also detects
   * a cut-off tail or a database swapped for an older copy (the chain alone cannot see either).
   */
  anchorPath?: string;
}

export interface SecurityAuditLog extends AuditLog {
  /** Newest entry's seq and hash (what the anchor file holds), or undefined for an empty log. */
  head(): { seq: number; hash: string } | undefined;
}

export const GENESIS_HASH = "0".repeat(64);

const MIGRATIONS = [
  `CREATE TABLE security_audit (
     seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, subject TEXT,
     data TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
   CREATE INDEX security_audit_actor ON security_audit(actor);`,
];

interface AuditRow { seq: number; at: string; actor: string; action: string; subject: string | null; data: string; prev_hash: string; hash: string }
interface Anchor { v: 1; seq: number; hash: string; at: string }

/** hash = sha256(prevHash + canonical JSON of { seq, at, actor, action, subject?, data }). */
export function hashEntry(e: Omit<AuditEntry, "hash">): string {
  const body: Record<string, unknown> = { seq: e.seq, at: e.at, actor: e.actor, action: e.action, data: e.data };
  if (e.subject !== undefined) body.subject = e.subject;
  return sha256(e.prevHash + canonicalJson(body));
}

/** Checks links, sequence continuity and every hash. `expectedPrev`/`expectedSeq` continue a chain checked in pages. */
export function verifyChain(
  entries: readonly AuditEntry[],
  expectedPrev = GENESIS_HASH,
  expectedSeq = 1,
): { ok: true; lastHash: string; nextSeq: number } | { ok: false; brokenAt: number } {
  let prev = expectedPrev;
  let seq = expectedSeq;
  for (const e of entries) {
    if (e.seq !== seq || e.prevHash !== prev || hashEntry(e) !== e.hash) return { ok: false, brokenAt: Math.min(e.seq, seq) };
    prev = e.hash;
    seq++;
  }
  return { ok: true, lastHash: prev, nextSeq: seq };
}

function readAnchor(path: string): Anchor | undefined {
  try {
    const a = JSON.parse(readFileSync(path, "utf8")) as Partial<Anchor>;
    return a.v === 1 && typeof a.seq === "number" && typeof a.hash === "string" && typeof a.at === "string" ? (a as Anchor) : undefined;
  } catch {
    return undefined;
  }
}

function writeAnchor(path: string, a: Anchor): void {
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify(a);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch {
    rmSync(tmp, { force: true });
    writeFileSync(path, text);
  }
}

/**
 * Tamper-evident (not tamper-proof) audit log: a sha256 hash chain in SQLite. Edits, deletions in the middle and
 * re-ordering are detected by verify(); with an anchor file also a cut-off tail. Someone who can rewrite both the
 * database and the anchor file can rewrite the whole chain.
 */
export function createAuditLog(deps: AuditLogDeps): SecurityAuditLog {
  const { db } = deps;
  const now = deps.now ?? systemClock;
  db.migrate("security.audit", MIGRATIONS);

  const toEntry = (r: AuditRow): AuditEntry => ({
    seq: r.seq,
    at: r.at,
    actor: r.actor,
    action: r.action,
    ...(r.subject !== null ? { subject: r.subject } : {}),
    data: JSON.parse(r.data) as Record<string, unknown>,
    prevHash: r.prev_hash,
    hash: r.hash,
  });

  const head = (): { seq: number; hash: string } | undefined =>
    db.get<{ seq: number; hash: string }>("SELECT seq, hash FROM security_audit ORDER BY seq DESC LIMIT 1");

  /** Only committed entries go into the anchor: inside a caller's transaction the entry could still be rolled back. */
  const anchorHead = (): void => {
    if (!deps.anchorPath || db.raw.isTransaction) return;
    const h = head();
    if (!h) return;
    try {
      writeAnchor(deps.anchorPath, { v: 1, seq: h.seq, hash: h.hash, at: now().toISOString() });
    } catch (err) {
      console.error("[security] audit anchor write failed", err);
    }
  };

  const verifyAnchor = (): { ok: true } | { ok: false; brokenAt: number } => {
    if (!deps.anchorPath) return { ok: true };
    const anchor = readAnchor(deps.anchorPath);
    if (!anchor) return { ok: true };
    const row = db.get<{ hash: string }>("SELECT hash FROM security_audit WHERE seq = ?", [anchor.seq]);
    if (row) return row.hash === anchor.hash ? { ok: true } : { ok: false, brokenAt: anchor.seq };
    const max = head()?.seq ?? 0;
    return max < anchor.seq ? { ok: false, brokenAt: max + 1 } : { ok: true };
  };

  if (deps.anchorPath && !readAnchor(deps.anchorPath)) anchorHead();

  return {
    append(actor, action, subject, data = {}) {
      const entry = db.tx(() => {
        const last = head();
        const safeData = JSON.parse(canonicalJson(redactSecretKeys(data))) as Record<string, unknown>;
        const base: Omit<AuditEntry, "hash"> = {
          seq: (last?.seq ?? 0) + 1,
          at: now().toISOString(),
          actor,
          action,
          ...(subject !== undefined ? { subject } : {}),
          data: safeData,
          prevHash: last?.hash ?? GENESIS_HASH,
        };
        const e: AuditEntry = { ...base, hash: hashEntry(base) };
        db.run(
          "INSERT INTO security_audit (seq, at, actor, action, subject, data, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [e.seq, e.at, e.actor, e.action, e.subject ?? null, canonicalJson(e.data), e.prevHash, e.hash],
        );
        return e;
      });
      anchorHead();
      return entry;
    },

    verify() {
      const page = 1000;
      let prev = GENESIS_HASH;
      let seq = 1;
      for (;;) {
        const rows = db.all<AuditRow>("SELECT * FROM security_audit WHERE seq >= ? ORDER BY seq LIMIT ?", [seq, page]);
        if (rows.length === 0) break;
        let entries: AuditEntry[];
        try {
          entries = rows.map(toEntry);
        } catch {
          return { ok: false, brokenAt: rows[0]!.seq };
        }
        const res = verifyChain(entries, prev, seq);
        if (!res.ok) return res;
        prev = res.lastHash;
        seq = res.nextSeq;
        if (rows.length < page) break;
      }
      const max = head()?.seq ?? 0;
      if (max >= seq) return { ok: false, brokenAt: seq };
      return verifyAnchor();
    },

    list(fromSeq = 0, limit = 200) {
      return db.all<AuditRow>("SELECT * FROM security_audit WHERE seq >= ? ORDER BY seq LIMIT ?", [fromSeq, Math.max(1, Math.min(limit, 5000))]).map(toEntry);
    },

    head,
  };
}
