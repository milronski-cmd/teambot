import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Download } from 'lucide-react';
import { api, on } from '../../lib/api';
import { t } from '../../lib/i18n';
import { clock } from './api';
import { formatSeconds } from '../../lib/format';
import { agentById, useApp } from '../../lib/store';
import { Button, Spinner, toastError } from '../../components/ui';
import { BotAvatar } from '../../components/BotFace';
import { DuplexCall, type DuplexLatency, type DuplexPhase, type DuplexStatus } from './duplex';
import { CallBar } from './CallBar';

interface Line {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  cut?: boolean;
  /** "Wacht even…": the rest of the sentence follows. */
  partial?: boolean;
}

/** The free live call in progress: talk and listen at the same time, interrupt by talking. */
export function DuplexCallView({ threadId, agentId, onEnded }: { threadId: string; agentId: string; onEnded(s: { reason?: string; error?: string }): void }) {
  const agent = agentById(agentId);
  const name = agent?.name || 'Bot';
  const [phase, setPhase] = useState<DuplexPhase>('connecting');
  const [lines, setLines] = useState<Line[]>([]);
  const [latency, setLatency] = useState<DuplexLatency | null>(null);
  const [muted, setMuted] = useState(false);
  const [echoOff, setEchoOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const call = useRef<DuplexCall | null>(null);
  const seq = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const done = useRef(false);

  useEffect(() => {
    let disposed = false;
    const end = (s: { reason?: string; error?: string }) => {
      if (done.current || disposed) return;
      done.current = true;
      onEnded(s);
    };
    const c = new DuplexCall({
      phase: setPhase,
      user: (text, final) =>
        setLines((l) => {
          const last = l[l.length - 1];
          const line = { id: last?.partial ? last.id : ++seq.current, role: 'user' as const, text, partial: !final };
          return [...(last?.partial ? l.slice(0, -1) : l), line].slice(-30);
        }),
      bot: (text) =>
        setLines((l) => {
          const last = l[l.length - 1];
          // Sentences of one answer form one line.
          if (last?.role === 'assistant' && !last.cut) return [...l.slice(0, -1), { ...last, text: `${last.text} ${text}` }];
          return [...l, { id: ++seq.current, role: 'assistant' as const, text }].slice(-30);
        }),
      interrupted: (heard) =>
        setLines((l) => {
          const i = l.map((x) => x.role).lastIndexOf('assistant');
          if (i < 0) return l;
          return l.map((x, k) => (k === i ? { ...x, text: heard || '…', cut: true } : x));
        }),
      latency: setLatency,
      error: setError,
      ended: (reason) => end({ reason }),
      echo: (a) => setEchoOff(a === false),
    });
    call.current = c;
    // 30 Nov 2026, the owner: "blijven doorbellen als ik naar een andere bot of Wacht op jou ga, zodat ik live dingen
    // kan doorgeven terwijl ik een ander tabblad bekijk": the bot hears which page that is.
    const sendView = () => c.setView(describeView(threadId));
    sendView();
    window.addEventListener('hashchange', sendView);
    // Started a tick later: React's development double mount (mount, unmount, mount) then never opens a call it
    // hangs up at once.
    const starter = window.setTimeout(() => void c.start({ agentId, threadId }).catch((e) => end({ error: String(e?.message || e) })), 0);
    const t0 = Date.now();
    const tick = window.setInterval(() => setElapsed((Date.now() - t0) / 1000), 1000);
    // A phone that goes to the background mutes the microphone: hang up instead of half listening.
    const onVis = () => document.visibilityState === 'hidden' && navigator.maxTouchPoints > 0 && c.hangup();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      disposed = true;
      window.clearTimeout(starter);
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('hashchange', sendView);
      c.hangup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [lines]);

  const here = useHere(threadId);
  const label =
    phase === 'connecting' ? 'Verbinden…' : phase === 'listening' ? t('{0} luistert', name) : phase === 'thinking' ? t('{0} denkt na…', name) : phase === 'speaking' ? t('{0} praat. Praat gerust door hem heen.', name) : 'Opgehangen';

  // A compact bar above the message field, not a window: the chat behind it stays in use (CallBar.tsx).
  return (
    <CallBar
      label={t('Live gesprek met {0}', name)}
      face={
        // Elsewhere in the app the face leads back to the call's own chat.
        here ? (
          <BotAvatar bot={agent || { name: '?' }} size={30} />
        ) : (
          <a href={`#/t/${threadId}`} title={t('Terug naar het gesprek met {0}', name)} aria-label={t('Terug naar het gesprek met {0}', name)} className="block rounded-full transition hover:opacity-80">
            <BotAvatar bot={agent || { name: '?' }} size={30} />
          </a>
        )
      }
      status={
        <>
          {phase === 'connecting' || phase === 'thinking' ? <Spinner /> : null}
          <span className="line-clamp-2">{label}</span>
        </>
      }
      tone={phase === 'listening' ? 'ok' : undefined}
      meta={
        <>
          {clock(elapsed)} · {here ? 'gratis, op je eigen pc' : t('met {0}, je kijkt ergens anders', name)}
          {latency ? ` · ${t('eerste klank na {0}', formatSeconds(latency.totalMs))}` : ''}
        </>
      }
      muted={muted}
      onMute={() => {
        call.current?.setMuted(!muted);
        setMuted(!muted);
      }}
      onHangup={() => call.current?.hangup()}
      alerts={
        echoOff || error ? (
          <div className="space-y-2 px-2.5 pt-2">
            {echoOff && (
              <div className="flex gap-2 rounded-lg bg-warn-soft p-2 text-xs text-warn">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>Je browser zet de echo-onderdrukking niet aan. Gebruik een koptelefoon, anders hoort de bot zichzelf.</span>
              </div>
            )}
            {error && <div className="rounded-lg bg-danger-soft p-2 text-xs text-danger">{error}</div>}
          </div>
        ) : null
      }
    >
      <div ref={box} className="scroll-thin max-h-48 space-y-2 overflow-y-auto text-sm" aria-label="Wat er gezegd is">
        {!lines.length && <div className="text-muted">Praat gewoon. Je kunt {name} onderbreken door te praten; zeg “dat was het” om op te hangen.</div>}
        {lines.map((l) => (
          <div key={l.id} className={l.role === 'user' ? 'text-end' : ''}>
            <span className={l.role === 'user' ? 'inline-block rounded-xl bg-accent-soft px-3 py-1.5' : 'inline-block rounded-xl bg-surface-2 px-3 py-1.5'}>
              {l.text}
              {l.cut && <span className="ms-1 text-xs text-muted">(onderbroken)</span>}
            </span>
          </div>
        ))}
      </div>
      {latency && (
        <div className="text-xs text-muted">
          {t('Herkenning {0} ms · beurt {1} ms · bot {2} ms · stem {3} ms', latency.sttMs, latency.turnMs, latency.brainMs, latency.ttsMs)}
        </div>
      )}
    </CallBar>
  );
}

/** Is the call's own chat open? (Elsewhere the bar says whom you talk to and leads back.) */
function useHere(threadId: string): boolean {
  const [hash, setHash] = useState(() => location.hash);
  useEffect(() => {
    const f = () => setHash(location.hash);
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  return hash.startsWith(`#/t/${threadId}`);
}

const PLACES: [string, string][] = [
  ['#/inbox', 'Wacht op jou (wat op zijn beslissing wacht)'],
  ['#/dashboard', 'het dashboard'],
  ['#/tasks', 'het takenbord'],
  ['#/settings', 'de instellingen'],
  ['#/m/routines', 'de routines'],
  ['#/m/memory', 'het geheugen'],
  ['#/m/mcp', 'de apps'],
  ['#/m/skills', 'de marktplaats'],
  ['#/m/teamdata', 'het takenbord'],
];

/** The page you look at, in words for the bot ('' = the call's own chat). */
export function describeView(callThreadId: string, hash = location.hash): string {
  if (hash.startsWith(`#/t/${callThreadId}`)) return '';
  const st = useApp.getState();
  const th = hash.startsWith('#/t/') ? hash.slice(4).split(/[/?]/)[0] : '';
  if (th) {
    const thread = st.threads.find((x) => x.id === th);
    const bot = thread?.agent_id ? st.agents.find((a) => a.id === thread.agent_id) : null;
    if (thread?.kind === 'room') return `het groepsgesprek "${thread.title || 'groep'}"`;
    return bot ? `het gesprek met ${bot.name}${thread?.title ? ` ("${thread.title}")` : ''}` : 'een ander gesprek';
  }
  const ag = hash.startsWith('#/agents/') ? hash.slice(9).split(/[/?]/)[0] : hash.startsWith('#/a/') ? hash.slice(4).split(/[/?]/)[0] : '';
  if (ag) {
    const bot = st.agents.find((a) => a.id === ag);
    return bot ? `de pagina van ${bot.name}` : 'de pagina van een bot';
  }
  const place = PLACES.find(([pre]) => hash.startsWith(pre));
  if (place) return place[1];
  const h1 = document.querySelector('main h1, [role="main"] h1, h1')?.textContent?.trim();
  return h1 ? `de pagina "${h1.slice(0, 80)}"` : 'een andere pagina van TeamBot';
}
