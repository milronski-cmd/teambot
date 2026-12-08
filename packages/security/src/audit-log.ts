import { nowIso, type AuditEntry, type AuditLog } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { canonicalJson, sha256 } from "./canonical.ts";
import { redactSecretKeys } from "./redact.ts";

export interface AuditLogDeps {
  db: Db;
  now?: () => string;
}

export const GENESIS_HASH = "0".repeat(64);

const MIGRATIONS = [
  `CREATE TABLE security_audit (
     seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, subject TEXT,
     data TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
   CREATE INDEX security_audit_actor ON security_audit(actor);`,
];

interface AuditRow { seq: number; at: string; actor: string; action: string; subject: string | null; data: string; prev_hash: string; hash: string }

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

/**
 * Tamper-evident (not tamper-proof) audit log: a sha256 hash chain in SQLite. Edits, deletions in the middle and
 * re-ordering are detected by verify(); someone who can rewrite the whole database can rewrite the whole chain.
 */
export function createAuditLog(deps: AuditLogDeps): AuditLog {
  const { db } = deps;
  const now = deps.now ?? nowIso;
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

  return {
    append(actor, action, subject, data = {}) {
      return db.tx(() => {
        const last = db.get<{ seq: number; hash: string }>("SELECT seq, hash FROM security_audit ORDER BY seq DESC LIMIT 1");
        const safeData = JSON.parse(canonicalJson(redactSecretKeys(data))) as Record<string, unknown>;
        const base: Omit<AuditEntry, "hash"> = {
          seq: (last?.seq ?? 0) + 1,
          at: now(),
          actor,
          action,
          ...(subject !== undefined ? { subject } : {}),
          data: safeData,
          prevHash: last?.hash ?? GENESIS_HASH,
        };
        const entry: AuditEntry = { ...base, hash: hashEntry(base) };
        db.run(
          "INSERT INTO security_audit (seq, at, actor, action, subject, data, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [entry.seq, entry.at, entry.actor, entry.action, entry.subject ?? null, canonicalJson(entry.data), entry.prevHash, entry.hash],
        );
        return entry;
      });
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
      const max = db.get<{ m: number | null }>("SELECT MAX(seq) AS m FROM security_audit")?.m ?? 0;
      if (max >= seq) return { ok: false, brokenAt: seq };
      return { ok: true };
    },

    list(fromSeq = 0, limit = 200) {
      return db.all<AuditRow>("SELECT * FROM security_audit WHERE seq >= ? ORDER BY seq LIMIT ?", [fromSeq, Math.max(1, Math.min(limit, 5000))]).map(toEntry);
    },
  };
}
