import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ImageIcon, Mail as MailIcon, MailOpen, Paperclip, PenLine, Plus, RefreshCw, Reply, Search, Send, Trash2, Undo2 } from 'lucide-react';
import { api, authUrl, getBytes } from '../../lib/api';
import { useApp } from '../../lib/store';
import { navigate } from '../../lib/router';
import { t } from '../../lib/i18n';
import { formatBytes } from '../../lib/format';
import { Button, Card, Field, Input, SectionTitle, Spinner, Textarea, timeAgo, toast, toastError } from '../../components/ui';
import { FilePreviewModal, previewKindOf, type PreviewSource } from '../../components/FilePreview';
import { OpenApp } from './parts';
import { KeyFromFile } from '../../components/KeyFile';

interface Row {
  id: string;
  thread: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  unread: boolean;
  snippet: string;
  attachments?: boolean;
}
interface FileRef {
  id: string;
  name: string;
  mime: string;
  size: number;
}
interface Full extends Omit<Row, 'attachments'> {
  cc?: string;
  messageId?: string;
  references?: string;
  /** Gmail and Outlook: the files of the mail; a mailbox connected over IMAP still gives only the names. */
  attachments: (FileRef | string)[];
  body: string;
  html?: string;
  canModify?: boolean;
}

/** "Jan de Vries <jan@voorbeeld.nl>" → the name, or the address when there is none. */
export const senderName = (from: string) => (/^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/.exec(from)?.[1] || from).trim();
/** … → the address to answer to. */
export const senderAddress = (from: string) => (/<([^>]+)>/.exec(from)?.[1] || from).trim();
const when = (date: string) => {
  const d = new Date(date);
  return Number.isFinite(d.getTime()) ? t('{0} geleden', timeAgo(d.toISOString())) : '';
};
/** HTML entities in a short fragment ("&#39;"). */
const plain = (s: string) => {
  const el = document.createElement('textarea');
  el.innerHTML = s;
  return el.value;
};

interface Box {
  id: string;
  address: string;
}
const GOOGLE = 'google';

/** Which part of the mailbox: the same six for Gmail and Outlook; a mailbox over IMAP has only the first and sent. */
type Folder = 'inbox' | 'unread' | 'sent' | 'all' | 'trash' | 'spam';
const FOLDERS: { id: Folder; label: string }[] = [
  { id: 'inbox', label: 'Postvak IN' },
  { id: 'unread', label: 'Ongelezen' },
  { id: 'sent', label: 'Verzonden' },
  { id: 'all', label: 'Alle mail' },
  { id: 'trash', label: 'Prullenbak' },
  { id: 'spam', label: 'Spam' },
];

/**
 * What TeamBot remembers of the mail while the app is open (4.25.0, owner 30 Nov 2026: "het laadt steeds opnieuw, dat
 * is niet handig"). Every list (account × folder × search) and every opened mail stays here: the screen shows it at
 * once and asks the mailbox in the background what is new, instead of clearing the list and loading it again.
 */
interface List {
  rows: Row[];
  next: string | null;
  total: number | null;
  off: string;
  canModify: boolean;
}
const lists = new Map<string, List>();
const fulls = new Map<string, Full>();
/** How often an open mail screen asks for new mail (and when the window comes back into view). */
const REFRESH_MS = 60_000;
const PAGE = 30;

/** A fresh first page laid over what was already loaded: new mail on top, the pages below kept as they were. */
function merge(old: List | undefined, first: List): List {
  if (!old || !old.rows.length || old.rows.length <= first.rows.length) return first;
  const ids = new Set(first.rows.map((r) => r.id));
  const last = first.rows.at(-1);
  const rest = old.rows.filter((r) => !ids.has(r.id) && (!last || r.date <= last.date || !Number.isFinite(Date.parse(r.date))));
  return { ...first, rows: [...first.rows, ...rest], next: old.next };
}

/**
 * The owner's own mail: every Google account, every Outlook account and every mailbox he connected himself. All of it,
 * page after page; a mail as it was made (with its pictures), its files to open, and read, unread or to the trash.
 * `quiet`: on the overview, only when a mailbox is connected (else `onOff` tells the overview, which names it once).
 */
export function MailSection({ compact, quiet, onOff }: { compact?: boolean; quiet?: boolean; onOff?: (off: boolean) => void } = {}) {
  const agents = useApp((s) => s.agents);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [acct, setAcct] = useState(GOOGLE);
  const [gAccounts, setGAccounts] = useState<{ id: string; email: string }[]>([]);
  const [msAccounts, setMsAccounts] = useState<{ id: string; email: string }[]>([]);
  const [folder, setFolder] = useState<Folder>('inbox');
  const [query, setQuery] = useState('');
  const [asked, setAsked] = useState('');
  const [adding, setAdding] = useState<{ address: string; password: string } | null>(null);
  const [fresh, setFresh] = useState<{ to: string; subject: string; body: string } | null>(null);
  const [openId, setOpenId] = useState('');
  const [busy, setBusy] = useState(false);
  const [, rerender] = useState(0);
  const redraw = useCallback(() => rerender((n) => n + 1), []);

  // Another Google account than the first: "google:<connection id>"; a Microsoft account: "ms:<connection id>".
  const isGoogle = acct === GOOGLE || acct.startsWith('google:');
  const gconn = acct.startsWith('google:') ? acct.slice(7) : undefined;
  const isMs = acct.startsWith('ms:');
  const mconn = isMs ? acct.slice(3) : undefined;
  const conn = gconn || mconn;
  const rich = isGoogle || isMs;
  const base = isGoogle ? '/mcp/google/mail' : isMs ? '/mcp/microsoft/mail' : `/mcp/mailboxes/${acct}/mail`;
  const cq = conn ? `conn=${encodeURIComponent(conn)}` : '';
  const address = boxes.find((b) => b.id === acct)?.address || msAccounts.find((m) => m.id === mconn)?.email || gAccounts.find((g) => g.id === gconn)?.email || '';
  const shown: Folder = compact ? 'inbox' : rich ? folder : folder === 'sent' ? 'sent' : 'inbox';
  const key = `${acct}|${shown}|${compact ? '' : asked}`;
  const list = lists.get(key);

  useEffect(() => {
    api.get<{ accounts?: { id: string; email: string }[] }>('/mcp/google').then(
      (r) => setGAccounts(r.accounts || []),
      () => {},
    );
    api.get<{ accounts?: { id: string; email: string }[] }>('/mcp/microsoft').then(
      (r) => setMsAccounts(r.accounts || []),
      () => {},
    );
    api.get<{ boxes: Box[] }>('/mcp/mailboxes').then(
      (r) => setBoxes(r.boxes),
      () => {},
    );
  }, []);

  const listUrl = (page?: string | null) => {
    const q = encodeURIComponent(compact ? '' : asked);
    const limit = compact ? 4 : PAGE;
    if (isGoogle) return `${base}?box=${shown}&q=${q}&limit=${limit}${cq ? `&${cq}` : ''}${page ? `&page=${encodeURIComponent(page)}` : ''}`;
    if (isMs) return `${base}?v=2&box=${shown}&q=${q}&limit=${limit}${cq ? `&${cq}` : ''}${page ? `&page=${encodeURIComponent(page)}` : ''}`;
    return `${base}?limit=${limit}&box=${shown}&q=${q}`;
  };

  // One request at a time per list; a refresh never clears what is on screen.
  const [refreshing, setRefreshing] = useState(false);
  const inflight = useRef(new Set<string>());
  const refresh = useCallback(async () => {
    if (inflight.current.has(key)) return;
    inflight.current.add(key);
    setRefreshing(true);
    try {
      const r = await api.get<{ messages: Row[]; next?: string | null; total?: number | null; off?: string; canModify?: boolean }>(listUrl());
      lists.set(key, merge(lists.get(key), { rows: r.messages || [], next: r.next ?? null, total: r.total ?? null, off: r.off ? t(r.off) : '', canModify: !!r.canModify }));
    } catch (e: any) {
      // Keep the mail that is on screen; only a list that was never loaded shows the problem.
      if (!lists.get(key)) lists.set(key, { rows: [], next: null, total: null, off: String(e?.message || e), canModify: false });
      else toastError(e);
    } finally {
      inflight.current.delete(key);
      setRefreshing(false);
      redraw();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    void refresh();
    const tick = () => document.visibilityState === 'visible' && void refresh();
    const timer = setInterval(tick, REFRESH_MS);
    window.addEventListener('focus', tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  }, [refresh]);

  // Google is not connected but another mailbox is: show that one (a Microsoft account first).
  useEffect(() => {
    if (!list?.off || acct !== GOOGLE) return;
    if (msAccounts.length) setAcct(`ms:${msAccounts[0].id}`);
    else if (boxes.length) setAcct(boxes[0].id);
  }, [list?.off, boxes, msAccounts, acct]);

  const [more, setMore] = useState(false);
  const loadMore = async () => {
    const cur = lists.get(key);
    if (!cur?.next || more) return;
    setMore(true);
    try {
      const r = await api.get<{ messages: Row[]; next?: string | null }>(listUrl(cur.next));
      const ids = new Set(cur.rows.map((x) => x.id));
      lists.set(key, { ...cur, rows: [...cur.rows, ...(r.messages || []).filter((x) => !ids.has(x.id))], next: r.next ?? null });
      redraw();
    } catch (e) {
      toastError(e);
    } finally {
      setMore(false);
    }
  };
  // The next page comes by itself when the end of the list scrolls into view.
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (compact || !end.current || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((es) => es.some((x) => x.isIntersecting) && void loadMore(), { rootMargin: '400px' });
    io.observe(end.current);
    return () => io.disconnect();
  });

  const patchRow = (id: string, p: Partial<Row>) => {
    for (const [k, l] of lists) if (k.startsWith(`${acct}|`) && l.rows.some((r) => r.id === id)) lists.set(k, { ...l, rows: l.rows.map((r) => (r.id === id ? { ...r, ...p } : r)) });
    const f = fulls.get(`${acct}|${id}`);
    if (f) fulls.set(`${acct}|${id}`, { ...f, ...p } as Full);
    redraw();
  };
  const dropRow = (id: string) => {
    for (const [k, l] of lists) if (k.startsWith(`${acct}|`)) lists.set(k, { ...l, rows: l.rows.filter((r) => r.id !== id) });
    fulls.delete(`${acct}|${id}`);
    redraw();
  };

  const mark = async (id: string, read: boolean, quietly = false) => {
    patchRow(id, { unread: !read });
    try {
      await api.post(`${base}/mark`, { ids: [id], read, conn });
    } catch (e) {
      patchRow(id, { unread: read });
      if (!quietly) toastError(e);
    }
  };

  const trash = async (id: string, back = false) => {
    setBusy(true);
    try {
      await api.post(`${base}/${back ? 'untrash' : 'trash'}`, { ids: [id], conn });
      dropRow(id);
      setOpenId('');
      toast(back ? 'Terug in je postvak' : isGoogle ? 'In de prullenbak: daar blijft hij 30 dagen staan' : 'In Verwijderde items', 'ok');
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    if (!adding) return;
    setBusy(true);
    try {
      const r = await api.post<{ boxes: Box[] }>('/mcp/mailboxes', { address: adding.address.trim(), password: adding.password });
      setBoxes(r.boxes);
      const mine = r.boxes.find((b) => b.address === adding.address.trim().toLowerCase());
      if (mine) setAcct(mine.id);
      setAdding(null);
      toast('Het postvak is gekoppeld', 'ok');
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };

  const sendFresh = async () => {
    if (!fresh) return;
    setBusy(true);
    try {
      await api.post(`${base}/send`, { to: fresh.to.trim(), subject: fresh.subject.trim(), body: fresh.body, conn });
      toast('Je mail is verstuurd', 'ok');
      setFresh(null);
      if (shown === 'sent') void refresh();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (list) onOff?.(!!list.off);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list?.off, !!list]);
  if (quiet && (!list || list.off)) return null;

  const open = openId ? (
    <OpenMail
      key={`${acct}|${openId}`}
      acct={acct}
      id={openId}
      base={base}
      cq={cq}
      rich={rich}
      isMs={isMs}
      isGoogle={isGoogle}
      conn={conn}
      address={address}
      gEmail={gAccounts.find((x) => x.id === gconn)?.email || ''}
      agents={agents}
      busy={busy}
      inTrash={shown === 'trash'}
      onBack={() => setOpenId('')}
      onMark={mark}
      onTrash={trash}
    />
  ) : null;

  return (
    <section className="space-y-2" data-testid="dashboard-mail">
      <SectionTitle
        icon={MailIcon}
        tone="blue"
        action={
          compact ? (
            <OpenApp href="#/dashboard/post" />
          ) : (
            <span className="flex flex-wrap items-center gap-1">
              {!list?.off && (
                <>
                  <Button size="sm" variant="ghost" icon={<PenLine className="h-4 w-4" />} onClick={() => (setOpenId(''), setAdding(null), setFresh({ to: '', subject: '', body: '' }))} data-testid="dashboard-mail-new">
                    Nieuwe mail
                  </Button>
                  <Button size="sm" variant="ghost" icon={<RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />} onClick={() => void refresh()} aria-label={t('Verversen')}>
                    Verversen
                  </Button>
                </>
              )}
              <Button size="sm" variant="ghost" icon={<Plus className="h-4 w-4" />} onClick={() => (setFresh(null), setAdding({ address: '', password: '' }))} data-testid="dashboard-mail-add">
                Postvak koppelen
              </Button>
            </span>
          )
        }
      >
        Post
      </SectionTitle>
      {!compact && boxes.length + msAccounts.length + Math.max(0, gAccounts.length - 1) > 0 && !adding && (
        <select className="h-9 w-full rounded-lg border border-line bg-surface px-2 text-sm text-fg" value={acct} onChange={(e) => (setFresh(null), setOpenId(''), setAcct(e.target.value))} aria-label={t('Welk postvak')} data-testid="dashboard-mail-account" translate="no">
          <option value={GOOGLE}>{gAccounts.length > 1 ? gAccounts[0].email : gAccounts[0]?.email || t('Google-account')}</option>
          {gAccounts.slice(1).map((a) => (
            <option key={a.id} value={`google:${a.id}`}>
              {a.email}
            </option>
          ))}
          {msAccounts.map((a) => (
            <option key={a.id} value={`ms:${a.id}`}>
              {a.email || 'Outlook'}
            </option>
          ))}
          {boxes.map((b) => (
            <option key={b.id} value={b.id}>
              {b.address}
            </option>
          ))}
        </select>
      )}
      {!compact && !list?.off && !openId && !fresh && !adding && (
        <div className="space-y-2">
          <div className="scroll-thin -mx-1 flex gap-1 overflow-x-auto px-1 pb-0.5" role="tablist" aria-label={t('Welke post')} data-testid="dashboard-mail-folders">
            {FOLDERS.filter((f) => rich || f.id === 'inbox' || f.id === 'sent').map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={shown === f.id}
                onClick={() => setFolder(f.id)}
                className={`shrink-0 rounded-full px-3 py-1.5 text-sm coarse:py-2 ${shown === f.id ? 'bg-fg font-semibold text-canvas' : 'text-muted hover:bg-surface-2'}`}
              >
                {t(f.label)}
              </button>
            ))}
          </div>
          <form
            className="flex min-w-0 items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              setAsked(query.trim());
            }}
          >
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('Zoek in je post')} aria-label={t('Zoek in je post')} data-testid="dashboard-mail-search" />
            <Button size="sm" variant="ghost" type="submit" icon={<Search className="h-4 w-4" />} aria-label={t('Zoeken')} />
            {asked && (
              <Button size="sm" variant="ghost" onClick={() => (setQuery(''), setAsked(''))}>
                Wissen
              </Button>
            )}
          </form>
        </div>
      )}
      <Card className="p-0">
        {adding ? (
          <div className="space-y-3 p-4" data-testid="dashboard-mail-connect">
            <p className="text-sm text-muted">Koppel elk mailadres dat je zelf leest: je leest en verstuurt er hier mee, en je bots kunnen erin meelezen. Er wordt niets doorgestuurd.</p>
            <Field label="E-mailadres">
              <Input value={adding.address} onChange={(e) => setAdding({ ...adding, address: e.target.value })} placeholder="naam@voorbeeld.nl" inputMode="email" autoComplete="off" />
            </Field>
            <Field label="Wachtwoord of app-wachtwoord" hint="Gmail en de meeste grote aanbieders vragen een app-wachtwoord: dat maak je aan bij de beveiliging van je account. Het wordt versleuteld op deze computer bewaard.">
              <div className="flex items-center gap-1">
                <Input type="password" value={adding.password} onChange={(e) => setAdding({ ...adding, password: e.target.value })} autoComplete="new-password" />
                <KeyFromFile onKey={(v) => setAdding({ ...adding, password: v })} />
              </div>
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" loading={busy} disabled={!adding.address.trim() || !adding.password} onClick={connect} data-testid="dashboard-mail-connect-save">
                Koppelen
              </Button>
              <Button variant="secondary" onClick={() => setAdding(null)}>
                Annuleren
              </Button>
            </div>
          </div>
        ) : fresh ? (
          <div className="space-y-3 p-4" data-testid="dashboard-mail-compose">
            {address && <p className="text-xs text-muted">{t('Vanaf {0}', address)}</p>}
            <Field label="Aan">
              <Input value={fresh.to} onChange={(e) => setFresh({ ...fresh, to: e.target.value })} placeholder="naam@voorbeeld.nl" inputMode="email" />
            </Field>
            <Field label="Onderwerp">
              <Input value={fresh.subject} onChange={(e) => setFresh({ ...fresh, subject: e.target.value })} />
            </Field>
            <Field label="Bericht">
              <Textarea rows={7} value={fresh.body} onChange={(e) => setFresh({ ...fresh, body: e.target.value })} />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" icon={<Send className="h-4 w-4" />} loading={busy} disabled={!fresh.to.trim() || !fresh.body.trim()} onClick={sendFresh} data-testid="dashboard-mail-send-new">
                Versturen
              </Button>
              <Button variant="secondary" onClick={() => setFresh(null)}>
                Annuleren
              </Button>
            </div>
          </div>
        ) : open ? (
          <>{open}</>
        ) : !list ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : list.off ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
            <span className="min-w-0 flex-1 basis-56 text-muted">{list.off}</span>
            <Button size="sm" onClick={() => navigate('/m/mcp')}>
              Naar Apps
            </Button>
          </div>
        ) : !list.rows.length ? (
          <div className="p-4 text-sm text-muted">{asked ? t('Niets gevonden.') : shown === 'sent' ? t('Je hebt nog niets verstuurd.') : shown === 'unread' ? t('Alles is gelezen.') : shown === 'trash' || shown === 'spam' ? t('Hier staat niets.') : t('Je inbox is leeg.')}</div>
        ) : (
          <>
            <ul className="divide-y divide-line" data-testid="dashboard-mail-list">
              {(compact ? list.rows.slice(0, 4) : list.rows).map((r) => (
                <li key={r.id}>
                  <button type="button" onClick={() => (compact ? navigate('/dashboard/post') : setOpenId(r.id))} className="flex w-full items-start gap-3 px-4 py-2.5 text-start hover:bg-surface-2" data-testid="dashboard-mail-row">
                    <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${r.unread ? 'bg-accent' : 'bg-transparent'}`} aria-label={r.unread ? t('ongelezen') : undefined} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className={`truncate text-sm ${r.unread ? 'font-bold' : 'font-medium'}`} translate="no">
                          {shown === 'sent' ? t('Aan {0}', senderName(r.to || '')) : senderName(r.from)}
                        </span>
                        <span className="flex shrink-0 items-center gap-1 text-xs text-muted">
                          {r.attachments && <Paperclip className="h-3 w-3" aria-label={t('met bijlage')} />}
                          {when(r.date)}
                        </span>
                      </span>
                      <span className={`block truncate text-sm ${r.unread ? 'font-semibold' : ''}`} translate="no">
                        {r.subject || t('(geen onderwerp)')}
                      </span>
                      <span className="block truncate text-xs text-muted" translate="no">
                        {plain(r.snippet || '')}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {!compact && (
              <div ref={end} className="flex items-center justify-between gap-2 border-t border-line px-4 py-2 text-xs text-muted">
                <span>{list.total && list.total > list.rows.length ? t('{0} van ongeveer {1}', String(list.rows.length), String(list.total)) : t('{0} mails', String(list.rows.length))}</span>
                {list.next ? (
                  <Button size="sm" variant="ghost" loading={more} onClick={() => void loadMore()} data-testid="dashboard-mail-more">
                    Meer laden
                  </Button>
                ) : (
                  <span>{t('Dit is alles')}</span>
                )}
              </div>
            )}
          </>
        )}
      </Card>
    </section>
  );
}

/** One mail, as it was made: its pictures, its files to open, answer, hand it to a bot, unread or to the trash. */
function OpenMail(p: {
  acct: string;
  id: string;
  base: string;
  cq: string;
  rich: boolean;
  isMs: boolean;
  isGoogle: boolean;
  conn?: string;
  address: string;
  gEmail: string;
  agents: { id: string; name: string }[];
  busy: boolean;
  inTrash: boolean;
  onBack(): void;
  onMark(id: string, read: boolean, quietly?: boolean): Promise<void>;
  onTrash(id: string, back?: boolean): Promise<void>;
}) {
  const ck = `${p.acct}|${p.id}`;
  const [m, setM] = useState<Full | null>(fulls.get(ck) || null);
  const [err, setErr] = useState('');
  const [reply, setReply] = useState('');
  const [replying, setReplying] = useState(false);
  const [sending, setSending] = useState(false);
  const [file, setFile] = useState<PreviewSource | null>(null);
  const replyBox = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let alive = true;
    const q = [p.rich ? 'full=1' : '', p.cq].filter(Boolean).join('&');
    api.get<Full>(`${p.base}/${encodeURIComponent(p.id)}${q ? `?${q}` : ''}`).then(
      (full) => {
        if (!alive) return;
        fulls.set(ck, full);
        setM(full);
        // Opening a mail reads it, as in Gmail and Outlook themselves (only where TeamBot may change the mail).
        if (full.unread && full.canModify) void p.onMark(p.id, true, true);
      },
      (e) => alive && !fulls.get(ck) && setErr(String(e?.message || e)),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ck]);

  const send = async () => {
    if (!m) return;
    setSending(true);
    try {
      await api.post(`${p.base}/send`, { to: senderAddress(m.from), subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`, body: reply, thread: m.thread || undefined, inReplyTo: m.messageId, references: m.references, replyTo: p.isMs ? m.id : undefined, conn: p.conn });
      toast('Je antwoord is verstuurd', 'ok');
      setReply('');
      setReplying(false);
    } catch (e) {
      toastError(e);
    } finally {
      setSending(false);
    }
  };

  /** Give this mail to a bot: a new chat with that bot, with the mail named, so it reads it with its own tools. */
  const toBot = async (agentId: string) => {
    if (!m) return;
    try {
      const th = await api.post<{ id: string }>('/threads', { agentId });
      const inGmail = t('Lees deze mail in Gmail en stel een antwoord voor: “{0}” van {1} (id {2}).', m.subject, senderName(m.from), m.id);
      const inBox = t('Lees deze mail in het postvak {0} en stel een antwoord voor: “{1}” van {2} (id {3}).', p.address, m.subject, senderName(m.from), m.id);
      const inOutlook = t('Lees deze mail in Outlook ({0}) en stel een antwoord voor: “{1}” van {2} (id {3}).', p.address, m.subject, senderName(m.from), m.id);
      await api.post(`/threads/${th.id}/messages`, { content: p.isMs ? inOutlook : p.isGoogle ? (p.gEmail && p.conn ? `${inGmail} ${t('Deze mail staat in het Gmail-postvak van {0}.', p.gEmail)}` : inGmail) : inBox });
      navigate(`/t/${th.id}`);
    } catch (e) {
      toastError(e);
    }
  };

  const openFile = (f: FileRef) => {
    const path = `${p.base}/${encodeURIComponent(p.id)}/attachments/${encodeURIComponent(f.id)}${p.cq ? `?${p.cq}` : ''}`;
    setFile({
      name: f.name,
      kind: previewKindOf(f.name, f.mime),
      size: f.size,
      url: (download) => authUrl(`${path}${download ? `${p.cq ? '&' : '?'}download=1` : ''}`),
      bytes: () => getBytes(path),
      openable: false,
    });
  };

  return (
    <div className="space-y-3 p-4" data-testid="dashboard-mail-open">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="ghost" icon={<ArrowLeft className="h-4 w-4" />} onClick={p.onBack}>
          Terug naar de lijst
        </Button>
        {m && (
          <span className="flex flex-wrap items-center gap-1">
            <Button size="sm" variant="ghost" icon={<Reply className="h-4 w-4" />} onClick={() => (setReplying(true), setTimeout(() => replyBox.current?.focus(), 50))}>
              Beantwoorden
            </Button>
            {m.canModify && (
              <Button size="sm" variant="ghost" icon={<MailOpen className="h-4 w-4" />} onClick={() => void p.onMark(m.id, false).then(p.onBack)}>
                Ongelezen
              </Button>
            )}
            {m.canModify &&
              (p.inTrash ? (
                <Button size="sm" variant="ghost" icon={<Undo2 className="h-4 w-4" />} loading={p.busy} onClick={() => void p.onTrash(m.id, true)}>
                  Terugzetten
                </Button>
              ) : (
                <Button size="sm" variant="ghost" icon={<Trash2 className="h-4 w-4" />} loading={p.busy} onClick={() => void p.onTrash(m.id)} data-testid="dashboard-mail-trash">
                  Verwijderen
                </Button>
              ))}
          </span>
        )}
      </div>
      {!m ? (
        err ? (
          <p className="text-sm text-danger">{err}</p>
        ) : (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        )
      ) : (
        <>
          <div>
            <div className="text-[15px] font-bold [overflow-wrap:anywhere]" translate="no">
              {m.subject || t('(geen onderwerp)')}
            </div>
            <div className="text-sm text-muted [overflow-wrap:anywhere]" translate="no">
              {m.from}
              {m.to ? ` → ${m.to}` : ''}
              {m.cc ? ` · cc ${m.cc}` : ''}
            </div>
            <div className="text-xs text-muted">{when(m.date)}</div>
          </div>
          {m.attachments?.length > 0 && (
            <div className="flex flex-wrap gap-1.5" data-testid="dashboard-mail-files">
              {m.attachments.map((f) =>
                typeof f === 'string' ? (
                  <span key={f} className="rounded-lg border border-line px-2 py-1 text-xs text-muted" translate="no">
                    {f}
                  </span>
                ) : (
                  <button key={f.id} type="button" onClick={() => openFile(f)} className="flex max-w-full items-center gap-1.5 rounded-lg border border-line px-2 py-1 text-xs hover:bg-surface-2 coarse:py-2" data-testid="dashboard-mail-file">
                    <Paperclip className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate" translate="no">
                      {f.name}
                    </span>
                    {f.size > 0 && <span className="shrink-0 text-muted">{formatBytes(f.size)}</span>}
                  </button>
                ),
              )}
            </div>
          )}
          {m.html ? <MailFrame html={m.html} /> : (
            <div className="whitespace-pre-wrap rounded-lg bg-surface-2 p-3 text-sm [overflow-wrap:anywhere]" translate="no">
              {m.body || m.snippet}
            </div>
          )}
          {p.rich && p.isGoogle && !m.canModify && (
            <p className="text-xs text-muted">
              {t('Verwijderen en als gelezen markeren kan zodra je Google één keer opnieuw koppelt.')}{' '}
              <button type="button" className="underline" onClick={() => navigate('/m/mcp')}>
                {t('Naar Apps')}
              </button>
            </p>
          )}
          {replying && (
            <>
              <Field label={t('Je antwoord aan {0}', senderName(m.from))}>
                <Textarea ref={replyBox} rows={5} value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Typ je antwoord…" />
              </Field>
              <Button variant="primary" icon={<Send className="h-4 w-4" />} loading={sending} disabled={!reply.trim()} onClick={send} data-testid="dashboard-mail-send">
                Versturen
              </Button>
            </>
          )}
          {p.agents.length > 0 && (
            <label className="flex flex-wrap items-center gap-2 text-sm text-muted">
              Laat een bot deze mail oppakken:
              <select className="h-9 rounded-lg border border-line bg-surface px-2 text-sm text-fg" value="" onChange={(e) => e.target.value && void toBot(e.target.value)} aria-label="Bot die deze mail oppakt">
                <option value="">Kies een bot</option>
                {p.agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}
      <FilePreviewModal source={file} onClose={() => setFile(null)} />
    </div>
  );
}

/**
 * A mail's own HTML in a frame that can never run anything: no scripts, no forms, links open outside the app. Pictures
 * from the web stay off until the owner asks (they tell the sender the mail was opened); the pictures inside the mail
 * show at once.
 */
function MailFrame({ html }: { html: string }) {
  const [pictures, setPictures] = useState(false);
  const [height, setHeight] = useState(240);
  const frame = useRef<HTMLIFrameElement>(null);
  const outside = useMemo(() => /<img[^>]+src\s*=\s*["']?https?:|url\(\s*["']?https?:/i.test(html), [html]);
  const doc = useMemo(() => {
    const web = pictures ? ' https: http:' : '';
    const csp = `default-src 'none'; img-src data:${web}; style-src 'unsafe-inline'${web}; font-src data:${web}; media-src data:`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:12px;background:#fff;color:#111;font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}</style></head><body>${html}</body></html>`;
  }, [html, pictures]);
  const fit = () => {
    try {
      const d = frame.current?.contentDocument;
      if (d) setHeight(Math.min(20000, Math.max(120, d.documentElement.scrollHeight)));
    } catch {
      /* not readable: keep the height */
    }
  };
  return (
    <div className="space-y-1">
      {outside && !pictures && (
        <button type="button" onClick={() => setPictures(true)} className="flex items-center gap-1.5 text-xs text-muted underline">
          <ImageIcon className="h-3.5 w-3.5" />
          {t('Afbeeldingen van internet tonen')}
        </button>
      )}
      <iframe
        ref={frame}
        title={t('Inhoud van de mail')}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={doc}
        onLoad={() => {
          fit();
          setTimeout(fit, 400);
          setTimeout(fit, 1500);
        }}
        className="w-full rounded-lg border border-line bg-white"
        style={{ height }}
        data-testid="dashboard-mail-html"
      />
    </div>
  );
}

/** A new mail from the dashboard (not an answer): kept apart so the list stays the first thing in view. */
export function NewMail({ onSent }: { onSent?(): void }) {
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    try {
      await api.post('/mcp/google/mail/send', { to, subject, body });
      toast('Je mail is verstuurd', 'ok');
      setTo('');
      setSubject('');
      setBody('');
      onSent?.();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <Field label="Aan">
        <Input value={to} onChange={(e) => setTo(e.target.value)} placeholder="naam@voorbeeld.nl" />
      </Field>
      <Field label="Onderwerp">
        <Input value={subject} onChange={(e) => setSubject(e.target.value)} />
      </Field>
      <Field label="Bericht">
        <Textarea rows={5} value={body} onChange={(e) => setBody(e.target.value)} />
      </Field>
      <Button variant="primary" icon={<Send className="h-4 w-4" />} loading={busy} disabled={!to.trim() || !body.trim()} onClick={send}>
        Versturen
      </Button>
    </div>
  );
}
