import fs from 'node:fs';
import path from 'node:path';

/**
 * A CPU profile on request, to find what makes the server stall (live 1 Dec 2026: 10–13 stalls of 100–700 ms an hour,
 * always when a bot starts a turn). The owner (or Claude Code on his computer) asks for N seconds; the in-process
 * sampling profiler of Node runs that long and the profile is saved next to the samples (`health/*.cpuprofile`, opens
 * in Chrome DevTools). The answer names the heaviest functions of TeamBot's own code, without content or names.
 * One profile at a time; at most 10 minutes; the 5 newest profiles are kept.
 */

export interface ProfileTop {
  fn: string;
  where: string;
  selfMs: number;
  totalMs: number;
}

let running: Promise<unknown> | null = null;

const MAX_S = 600;
const KEEP = 5;

export function profiling(): boolean {
  return !!running;
}

export async function cpuProfile(dataDir: string, seconds: number): Promise<{ file: string; seconds: number; top: ProfileTop[] }> {
  if (running) throw new Error('Er loopt al een meting.');
  const s = Math.max(5, Math.min(MAX_S, Math.round(seconds) || 60));
  const job = (async () => {
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    try {
      await session.post('Profiler.enable');
      await session.post('Profiler.setSamplingInterval', { interval: 1000 });
      await session.post('Profiler.start');
      await new Promise((r) => setTimeout(r, s * 1000));
      const { profile } = (await session.post('Profiler.stop')) as any;
      const dir = path.join(dataDir, 'health');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `profile-${new Date().toISOString().replace(/[:.]/g, '-')}.cpuprofile`);
      fs.writeFileSync(file, JSON.stringify(profile));
      prune(dir);
      return { file, seconds: s, top: summarize(profile) };
    } finally {
      session.disconnect();
    }
  })();
  running = job;
  try {
    return await job;
  } finally {
    running = null;
  }
}

function prune(dir: string) {
  const old = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.cpuprofile'))
    .sort()
    .reverse()
    .slice(KEEP);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
}

/** The heaviest functions: self time per function, and total time for TeamBot's own code (where it was called from). */
export function summarize(profile: any, n = 25): ProfileTop[] {
  const nodes: any[] = profile?.nodes || [];
  const byId = new Map<number, any>(nodes.map((x) => [x.id, x]));
  const parent = new Map<number, number>();
  for (const x of nodes) for (const c of x.children || []) parent.set(c, x.id);
  const self = new Map<number, number>();
  const samples: number[] = profile?.samples || [];
  const deltas: number[] = profile?.timeDeltas || [];
  for (let i = 0; i < samples.length; i++) self.set(samples[i], (self.get(samples[i]) || 0) + Math.max(0, deltas[i] || 0) / 1000);
  const key = (x: any) => {
    const cf = x.callFrame || {};
    const url = String(cf.url || '').replace(/\\/g, '/');
    const short = url.includes('/server/') ? url.slice(url.lastIndexOf('/server/') + 1) : url.includes('node_modules/') ? url.slice(url.lastIndexOf('node_modules/')) : url.split('/').pop() || '';
    return { fn: cf.functionName || '(anoniem)', where: short ? `${short}:${(cf.lineNumber ?? 0) + 1}` : '' };
  };
  const agg = new Map<string, ProfileTop>();
  const IDLE = new Set(['(idle)', '(program)', '(garbage collector)', '(root)']);
  for (const [id, ms] of self) {
    const x = byId.get(id);
    if (!x) continue;
    const k = key(x);
    if (IDLE.has(k.fn) && !k.where) {
      if (k.fn === '(garbage collector)') add(agg, k, ms, 0);
      continue;
    }
    add(agg, k, ms, 0);
    // Total time: every distinct function up the stack gets this sample once.
    const seen = new Set<string>();
    for (let p = parent.get(id); p !== undefined; p = parent.get(p)) {
      const kp = key(byId.get(p));
      const s = `${kp.fn}@${kp.where}`;
      if (seen.has(s) || !kp.where) continue;
      seen.add(s);
      add(agg, kp, 0, ms);
    }
  }
  for (const v of agg.values()) v.totalMs += v.selfMs;
  const r = (v: number) => Math.round(v * 10) / 10;
  return [...agg.values()]
    .map((v) => ({ ...v, selfMs: r(v.selfMs), totalMs: r(v.totalMs) }))
    .sort((a, b) => b.selfMs - a.selfMs || b.totalMs - a.totalMs)
    .slice(0, n);
}

function add(agg: Map<string, ProfileTop>, k: { fn: string; where: string }, self: number, total: number) {
  const s = `${k.fn}@${k.where}`;
  const v = agg.get(s) || { fn: k.fn, where: k.where, selfMs: 0, totalMs: 0 };
  v.selfMs += self;
  v.totalMs += total;
  agg.set(s, v);
}
