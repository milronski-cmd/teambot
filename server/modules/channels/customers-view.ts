import type { Ctx } from '../../core/types.js';
import { ah, notFound, str, user } from '../../core/http.js';
import type { ChannelManager } from './manager.js';
import type { Binding, Conversation } from './types.js';
import { stripCitations } from './customer.js';

/**
 * "Klanten" on the dashboard (4.26): every customer who writes in through a channel, per customer and not per
 * conversation. One customer is one customer dossier (the identities the owner linked, on WhatsApp and by mail
 * alike); a sender without a dossier is one customer per channel. Read only: what came in, what the bots and the owner
 * sent back, and what waits for the owner. Nothing is stored here; it is read from the conversations and their threads.
 */

export type CustomerStatus = 'answered' | 'waiting' | 'owner';
export type Who = 'customer' | 'bot' | 'owner';

export interface CustomerLine {
  id: string;
  at: string;
  who: Who;
  /** The customer's name, the bot's name, or '' for the owner. */
  name: string;
  adapter: string;
  channel: string;
  text: string;
  threadId: string;
  /** A bot's reply that did not go out (yet): held for the owner, handed off, refused or failed. */
  state?: 'held' | 'handoff' | 'rejected' | 'failed' | 'blocked';
}

export interface CustomerRow {
  key: string;
  name: string;
  channels: { adapter: string; label: string }[];
  last: { text: string; who: Who; at: string; name: string } | null;
  status: CustomerStatus;
  bots: string[];
  threadId: string | null;
  team: string;
}

/** How many conversations (newest first) the list looks at, and how many lines one customer's timeline shows. */
const MAX_CONVERSATIONS = 400;
const MAX_LINES = 300;
const TEXT_MAX = 4000;

const parse = (v: any) => {
  if (v && typeof v === 'object') return v;
  try {
    return JSON.parse(String(v || '{}'));
  } catch {
    return {};
  }
};

/** One message of a channel thread as a line of the timeline, or null for what is not between customer and team. */
function lineOf(row: any, conv: Conversation, b: Binding, label: string): CustomerLine | null {
  const parts = parse(row.parts);
  const ch = parts.channel || null;
  const text = String(row.content || '').trim();
  const base = { id: String(row.id), at: String(row.created_at), adapter: b.adapter, channel: String(ch?.adapterLabel || label), threadId: String(row.thread_id) };
  if (row.role === 'user' && row.author_type === 'external' && !ch?.outbound) {
    const name = String(ch?.senderName || row.author_name || conv.title || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    return { ...base, who: 'customer', name, text: text.slice(0, TEXT_MAX) || '…' };
  }
  // What the owner wrote to the customer himself ("Zelf antwoorden"): stored as his message with an outbound channel part.
  if (row.role === 'user' && row.author_type === 'user' && ch?.outbound) return { ...base, who: 'owner', name: '', text: text.slice(0, TEXT_MAX) };
  if (row.role === 'assistant' && row.author_type === 'agent' && text) {
    const d = String(parts.channelDelivery?.status || '');
    const state = ['held', 'handoff', 'rejected', 'failed', 'blocked'].includes(d) ? (d as CustomerLine['state']) : undefined;
    // What the customer got: without the [K1] references the draft check reads.
    return { ...base, who: 'bot', name: String(row.author_name || ''), text: stripCitations(text).slice(0, TEXT_MAX), ...(state ? { state } : {}) };
  }
  return null;
}

export function customerRoutes(ctx: Ctx, m: ChannelManager) {
  const api = ctx.api;
  const memory = () => ctx.services.memory as { customerDossierFor?: (threadId: string) => string | null } | undefined;

  /** The owner's customer conversations (one-to-one, not his own), newest first, of one team or of all. */
  function conversations(userId: string, teamId: string) {
    const bindings = new Map(m.bindings(userId).map((b) => [b.id, b]));
    const inTeam = (b: Binding) => !teamId || m.teams.teamOf(b) === teamId;
    const rows = ctx.store
      .all<any>(
        'SELECT * FROM channel_conversations WHERE user_id = ? AND thread_id IS NOT NULL AND is_private = 1 ORDER BY COALESCE(last_inbound_at, created_at) DESC LIMIT ?',
        userId,
        MAX_CONVERSATIONS,
      )
      .map((r) => ctx.store.decode<Conversation>('channel_conversations', r));
    const out: { conv: Conversation; b: Binding; key: string; dossier: string | null }[] = [];
    for (const conv of rows) {
      const b = bindings.get(conv.binding_id);
      if (!b || !inTeam(b)) continue;
      // The owner's own chat with his bots is not a customer.
      if (conv.external_id === 'owner' || m.sender(b.id, conv.last_sender_id)?.is_owner) continue;
      let dossier: string | null = null;
      try {
        dossier = memory()?.customerDossierFor?.(conv.thread_id!) || null;
      } catch {
        dossier = null;
      }
      const key = dossier ? `d.${dossier}` : conv.last_sender_id ? `s.${conv.binding_id}.${Buffer.from(String(conv.last_sender_id)).toString('base64url')}` : `c.${conv.id}`;
      out.push({ conv, b, key, dossier });
    }
    return { list: out, connected: [...bindings.values()].some(inTeam) };
  }

  /** The last lines of one thread that are between the customer and the team, newest first. */
  function lastLines(conv: Conversation, b: Binding, limit: number): CustomerLine[] {
    const label = m.def(b)?.label || b.adapter;
    const rows = ctx.store.all<any>(
      "SELECT id, thread_id, role, author_type, author_name, content, parts, created_at FROM messages WHERE thread_id = ? AND deleted = 0 AND role IN ('user','assistant') ORDER BY seq DESC LIMIT ?",
      conv.thread_id,
      limit,
    );
    return rows.map((r) => lineOf(r, conv, b, label)).filter((x): x is CustomerLine => !!x);
  }

  /** Waiting for the owner: handed off to him, a reply held for his approval, or the bot paused while the customer waits. */
  function heldFor(convIds: string[]): Set<string> {
    if (!convIds.length) return new Set();
    const q = convIds.map(() => '?').join(',');
    return new Set(ctx.store.all<any>(`SELECT DISTINCT conversation_id FROM channel_outbox WHERE status IN ('held','sending') AND conversation_id IN (${q})`, ...convIds).map((r) => String(r.conversation_id)));
  }

  function statusOf(convs: Conversation[], last: CustomerLine | null, held: Set<string>): CustomerStatus {
    if (convs.some((c) => c.meta?.handoff || held.has(c.id))) return 'owner';
    if (last?.who === 'bot' && last.state) return 'owner';
    if (last?.who === 'customer') return convs.some((c) => c.paused) ? 'owner' : 'waiting';
    return 'answered';
  }

  function nameOf(dossier: string | null, convs: { conv: Conversation; b: Binding }[], lines: CustomerLine[]): string {
    if (dossier) {
      const d = ctx.store.one<any>('SELECT title FROM memory_dossiers WHERE id = ?', dossier);
      const t = String(d?.title || '').replace(/^klant\s+/i, '').trim();
      if (t) return t;
    }
    const said = lines.find((l) => l.who === 'customer' && l.name)?.name;
    if (said) return said;
    const first = convs[0];
    return (first && (m.sender(first.b.id, first.conv.last_sender_id)?.label || first.conv.title)) || 'Klant';
  }

  /** Group the conversations per customer, in the order of their newest conversation. */
  function groups(userId: string, teamId: string) {
    const { list, connected } = conversations(userId, teamId);
    const by = new Map<string, typeof list>();
    for (const x of list) by.set(x.key, [...(by.get(x.key) || []), x]);
    return { by, connected };
  }

  api.get(
    '/customers',
    ah(async (req) => {
      const u = user(req);
      const teamId = str(req.query.teamId || '', 80);
      const { by, connected } = groups(u.id, teamId);
      const held = heldFor([...by.values()].flat().map((x) => x.conv.id));
      const customers: CustomerRow[] = [];
      for (const [key, convs] of by) {
        const lines = convs.flatMap((x) => lastLines(x.conv, x.b, 12)).sort((a, b) => (a.at < b.at ? 1 : -1));
        const last = lines[0] || null;
        const channels = [...new Map(convs.map((x) => [x.b.adapter, { adapter: x.b.adapter, label: m.def(x.b)?.label || x.b.adapter }])).values()];
        const bots = [...new Set([...lines.filter((l) => l.who === 'bot' && l.name).map((l) => l.name), ...convs.map((x) => ctx.store.agent(m.agentFor(x.b, x.conv) || '')?.name || '').filter(Boolean)])];
        customers.push({
          key,
          name: nameOf(convs[0].dossier, convs, lines),
          channels,
          last: last ? { text: last.text.slice(0, 200), who: last.who, at: last.at, name: last.name } : null,
          status: statusOf(
            convs.map((x) => x.conv),
            last,
            held,
          ),
          bots: bots.slice(0, 3),
          threadId: last?.threadId || convs[0].conv.thread_id || null,
          team: teamId ? '' : m.teams.teamName(m.teams.teamOf(convs[0].b)),
        });
      }
      customers.sort((a, b) => ((b.last?.at || '') > (a.last?.at || '') ? 1 : -1));
      return { connected, customers };
    }),
  );

  api.get(
    '/customers/:key',
    ah(async (req) => {
      const u = user(req);
      const teamId = str(req.query.teamId || '', 80);
      const key = str(req.params.key, 300);
      const { by } = groups(u.id, teamId);
      const convs = by.get(key);
      if (!convs?.length) throw notFound('Klant niet gevonden');
      const lines = convs
        .flatMap((x) => lastLines(x.conv, x.b, MAX_LINES))
        .sort((a, b) => (a.at < b.at ? -1 : 1))
        .slice(-MAX_LINES);
      const last = lines[lines.length - 1] || null;
      const held = heldFor(convs.map((x) => x.conv.id));
      return {
        key,
        name: nameOf(convs[0].dossier, convs, [...lines].reverse()),
        status: statusOf(
          convs.map((x) => x.conv),
          last,
          held,
        ),
        conversations: convs.map((x) => ({
          threadId: x.conv.thread_id,
          adapter: x.b.adapter,
          channel: m.def(x.b)?.label || x.b.adapter,
          bot: ctx.store.agent(m.agentFor(x.b, x.conv) || '')?.name || '',
          handedOff: !!x.conv.meta?.handoff,
          paused: !!x.conv.paused,
        })),
        lines,
      };
    }),
  );
}
