import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';
import { bad } from '../../../core/http.js';
import { toPlain } from '../format.js';
import { domainOf, newMessageId, replyHeaders } from '../email-util.js';
import { mailToInbound } from './email.js';
import { GMAIL_API, googleCallFor, type GoogleCall } from '../../mcp/google.js';
import { msCallFor, type MsCall } from '../../mcp/microsoft.js';
import { ChannelError, type AdapterContext, type AdapterDef, type AdapterRuntime, type Conversation, type Outbound } from '../types.js';

/**
 * A mailbox the owner already connected under Apps (Google or Outlook) as a channel (4.26.0). The owner, 30 Nov 2026:
 * "TeamBot moet de centrale plek zijn" — a customer's mail becomes a conversation in TeamBot, with that customer's
 * dossier and what he got on WhatsApp, instead of a bot reading the mailbox from the outside with its tools.
 *
 * No password and no IMAP: the same login as the app (Gmail API / Microsoft Graph). Every new mail in the inbox is
 * fetched in full (its RFC 822 source) and goes through the same parsing as the e-mail channel (threading by
 * Message-ID, quoted text stripped, newsletters and automatic mail skipped, the sender check of the receiving server).
 * An answer goes out from the same mailbox, in the same mail thread. Mail is never marked read or moved: the mailbox
 * stays the owner's own.
 */

const EMAIL_RE = /^[^\s@<>()",;]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i;
/** How many message ids are remembered against fetching a mail twice. */
const SEEN = 400;

export const mailboxAdapter: AdapterDef = {
  id: 'mailbox',
  label: 'Mailbox',
  description: 'Een mailbox die je al bij Apps koppelde (Gmail of Outlook): nieuwe mail wordt een gesprek, het antwoord gaat terug vanuit dezelfde mailbox. Geen wachtwoord nodig.',
  needsPublicUrl: () => false,
  approveViaChannel: false,
  maxText: 200_000,
  secretFields: [],
  validate(input) {
    const provider = input.provider === 'microsoft' ? 'microsoft' : input.provider === 'google' ? 'google' : '';
    if (!provider) throw bad('Kies Gmail of Outlook.');
    const connectionId = String(input.connectionId || '').trim();
    if (!/^mcp_[a-z0-9]{6,40}$/i.test(connectionId)) throw bad('Kies welke gekoppelde mailbox.');
    return {
      provider,
      connectionId,
      address: EMAIL_RE.test(String(input.address || '')) ? String(input.address).toLowerCase() : '',
      fromName: String(input.fromName || '').slice(0, 80),
      pollSeconds: Math.min(900, Math.max(30, Number(input.pollSeconds) || 60)),
      requireAuth: input.requireAuth !== false,
      chat: input.chat !== false,
    };
  },
  async test(ctx) {
    try {
      const rt = new MailboxRuntime(ctx);
      const address = await rt.address();
      return { ok: true, detail: `Verbonden met ${address}`, info: { address } };
    } catch (e: any) {
      return { ok: false, detail: String(e?.message || e) };
    }
  },
  receiveHint({ config }) {
    return `Er kwam geen nieuwe mail binnen in het postvak van ${config.address || 'deze mailbox'}. Nieuwsbrieven en automatische mail worden overgeslagen, en mail zonder geslaagde afzendercontrole ook (staat in het logboek).`;
  },
  create(ctx) {
    return new MailboxRuntime(ctx);
  },
};

class MailboxRuntime implements AdapterRuntime {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private stopped = false;
  constructor(private ctx: AdapterContext) {}

  private cfg() {
    return this.ctx.binding().config;
  }
  private google(): GoogleCall {
    const g = googleCallFor(this.ctxApp(), this.cfg().connectionId);
    if (!g) throw new ChannelError('De Google-koppeling van deze mailbox bestaat niet meer. Koppel Google opnieuw bij Apps.', true);
    return g;
  }
  private graph(): MsCall {
    const g = msCallFor(this.ctxApp(), this.cfg().connectionId);
    if (!g) throw new ChannelError('De Outlook-koppeling van deze mailbox bestaat niet meer. Koppel Outlook opnieuw bij Apps.', true);
    return g;
  }
  /** The app context (the adapter context carries it for adapters that use another module's login). */
  private ctxApp(): any {
    const app = (this.ctx as any).app;
    if (!app) throw new ChannelError('Deze TeamBot kan geen gekoppelde mailbox gebruiken.', true);
    return app;
  }

  /** The mailbox's own address, as Google or Microsoft knows it. */
  async address(): Promise<string> {
    const cfg = this.cfg();
    let a = '';
    if (cfg.provider === 'google') a = String((await this.google()('GET', `${GMAIL_API}/profile`))?.emailAddress || '');
    else {
      const me = await this.graph()('GET', '/me', { query: { $select: 'mail,userPrincipalName' } });
      a = String(me?.mail || me?.userPrincipalName || '');
    }
    if (!EMAIL_RE.test(a)) throw new ChannelError('De mailbox gaf geen e-mailadres. Log opnieuw in bij Apps.');
    return a.toLowerCase();
  }

  async start() {
    const address = await this.address();
    const st = this.ctx.binding().state || {};
    // Only mail that arrives after the channel starts (no backlog surprise); the mailbox itself is never changed.
    this.ctx.setState({ address, since: Number(st.since) || Date.now(), seen: Array.isArray(st.seen) ? st.seen.slice(-SEEN) : [] });
    if (this.cfg().address !== address) this.ctx.setState({ addressFromLogin: address });
    const every = (Number(this.cfg().pollSeconds) || 60) * 1000;
    this.timer = setInterval(() => this.kick(), every);
    this.timer.unref?.();
    this.kick();
    return 'connected' as const;
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  private kick() {
    if (this.stopped || this.busy) return;
    this.busy = true;
    this.poll()
      .catch((e) => this.ctx.log('in', 'error', `Mail ophalen mislukt: ${String(e?.message || e).slice(0, 200)}`))
      .finally(() => (this.busy = false));
  }

  private own() {
    const st = this.ctx.binding().state || {};
    return String(st.address || this.cfg().address || '').toLowerCase();
  }

  /** New mail since the last look: its full source, once per message. */
  async poll() {
    const st = this.ctx.binding().state || {};
    const since = Number(st.since) || Date.now();
    const seen = new Set<string>(Array.isArray(st.seen) ? st.seen : []);
    const found: { id: string; at: number; raw: () => Promise<Buffer>; thread?: string }[] = [];
    if (this.cfg().provider === 'google') {
      const g = this.google();
      const list = await g('GET', `${GMAIL_API}/messages`, { query: { q: `in:inbox after:${Math.floor(since / 1000) - 120}`, maxResults: 25 } });
      for (const m of (list.messages || []) as any[]) {
        if (seen.has(m.id)) continue;
        found.push({
          id: m.id,
          at: 0,
          thread: m.threadId,
          raw: async () => {
            const full = await g('GET', `${GMAIL_API}/messages/${encodeURIComponent(m.id)}`, { query: { format: 'raw' }, timeoutMs: 120_000 });
            return Buffer.from(String(full.raw || ''), 'base64url');
          },
        });
      }
    } else {
      const g = this.graph();
      const from = new Date(since - 120_000).toISOString();
      const r = await g('GET', '/me/mailFolders/inbox/messages', { query: { $filter: `receivedDateTime ge ${from}`, $orderby: 'receivedDateTime asc', $select: 'id,receivedDateTime,conversationId', $top: 25 } });
      for (const m of (r.value || []) as any[]) {
        if (seen.has(m.id)) continue;
        found.push({ id: m.id, at: Date.parse(m.receivedDateTime) || 0, thread: m.conversationId, raw: async () => Buffer.from(String(await g('GET', `/me/messages/${encodeURIComponent(m.id)}/$value`, { raw: true })), 'utf8') });
      }
    }
    // Oldest first, so a conversation is told in its order.
    found.reverse();
    let newest = since;
    for (const f of found) {
      if (this.stopped) return;
      seen.add(f.id);
      this.ctx.setState({ seen: [...seen].slice(-SEEN) });
      try {
        const at = await this.handleRaw(await f.raw(), f.id, f.thread);
        newest = Math.max(newest, at || f.at || 0);
      } catch (e: any) {
        this.ctx.log('in', 'error', `Mail verwerken mislukt: ${String(e?.message || e).slice(0, 200)}`);
      }
    }
    if (newest > since) this.ctx.setState({ since: newest });
  }

  /** One mail, as the e-mail channel reads it. Returns its date (epoch ms). */
  async handleRaw(source: Buffer, providerId: string, providerThread?: string): Promise<number> {
    const cfg = this.cfg();
    const p = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true, maxHtmlLengthToParse: 2_000_000 });
    const m = mailToInbound(p, { ownAddress: this.own(), fallbackId: `<${providerId}@mailbox.teambot>`, lookup: (ids) => this.ctx.conversationForMessageIds(ids) });
    if (cfg.chat === false || !m.from) return m.date;
    if (m.automated) {
      this.ctx.log('in', 'ignored', `Automatische mail overgeslagen (${m.automated})`, { senderId: m.from });
      return m.date;
    }
    if (cfg.requireAuth !== false && !m.authenticated) {
      this.ctx.log('in', 'blocked', `Afzender niet geverifieerd (${m.authMethod}): niet als gesprek opgepakt.`, { senderId: m.from });
      return m.date;
    }
    const atts = (p.attachments || [])
      .filter((a) => a.contentDisposition === 'attachment' || !a.related)
      .map((a) => ({ name: a.filename || 'bijlage', mime: a.contentType || 'application/octet-stream', size: a.size, data: a.content }));
    await this.ctx.receive({
      messageId: m.messageId,
      conversation: { id: m.conversationId, title: m.subject.slice(0, 100), private: true },
      sender: { id: m.from, name: m.fromName },
      text: `Onderwerp: ${m.subject}\n\n${m.stripped}`.slice(0, 20_000),
      attachments: atts,
      date: m.date,
      extra: { address: m.from, subject: m.subject, lastMessageId: m.messageId, references: m.references, unverified: !m.authenticated, providerThread: providerThread || null, providerId },
    });
    return m.date;
  }

  /** The mail itself (RFC 822), made like any mail program makes it. */
  private async compose(o: { to: string; subject: string; text: string; messageId: string; inReplyTo?: string | null; references?: string | string[]; files?: Outbound['files'] }): Promise<Buffer> {
    const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' } as any);
    const info: any = await t.sendMail({
      from: { name: this.cfg().fromName || this.ctx.binding().name || 'TeamBot', address: this.own() },
      to: o.to,
      subject: o.subject,
      text: o.text,
      messageId: o.messageId,
      ...(o.inReplyTo ? { inReplyTo: o.inReplyTo } : {}),
      ...(o.references?.length ? { references: o.references } : {}),
      headers: { 'X-TeamBot': 'channel' },
      attachments: (o.files || []).map((f) => ({ filename: f.name, path: f.path, contentType: f.mime })),
    });
    return Buffer.from(info.message);
  }

  /** Out from this mailbox (it lands in its own Sent folder). */
  private async push(raw: Buffer, providerThread?: string | null) {
    if (this.cfg().provider === 'google') {
      await this.google()('POST', `${GMAIL_API}/messages/send`, { body: { raw: raw.toString('base64url'), ...(providerThread ? { threadId: providerThread } : {}) }, timeoutMs: 120_000 });
    } else {
      await this.graph()('POST', '/me/sendMail', { text: raw.toString('base64') });
    }
  }

  async send(conv: Conversation, out: Outbound) {
    const to = conv.meta?.address || (EMAIL_RE.test(conv.external_id) ? conv.external_id : '');
    if (!to) throw new ChannelError('Geen e-mailadres bekend voor dit gesprek');
    const h = replyHeaders({ parentMessageId: conv.meta?.lastMessageId || null, parentReferences: conv.meta?.references || [], subject: conv.meta?.subject || out.subject || 'Bericht', domain: domainOf(this.own()) });
    const raw = await this.compose({ to, subject: h.subject, text: toPlain(out.text || ''), messageId: h.messageId, inReplyTo: h.inReplyTo, references: h.references, files: out.files });
    await this.push(raw, conv.meta?.providerThread);
    return [h.messageId];
  }

  async sendTo(target: string, out: Outbound) {
    const to = target.trim().toLowerCase();
    if (!EMAIL_RE.test(to)) throw new ChannelError('Geef een geldig e-mailadres op.');
    const subject = (out.subject || 'Bericht').replace(/[\r\n]+/g, ' ').slice(0, 200);
    const messageId = newMessageId(domainOf(this.own()));
    await this.push(await this.compose({ to, subject, text: toPlain(out.text || ''), messageId, files: out.files }));
    return { conversationId: messageId, title: subject, private: true, ids: [messageId], extra: { address: to, subject, lastMessageId: messageId, references: [] } };
  }
}
