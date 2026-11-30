import type { Request, Response } from 'express';
import { SAFE_INLINE } from '../../api/threads.js';

/**
 * The owner's own mail in TeamBot (Gmail and Outlook alike, 4.25.0): what both need to show one mail in full and to
 * hand out its attachments safely.
 *
 * The owner, 30 Nov 2026: "ik moet mijn mail kunnen zien … berichten lezen of verwijderen … alle mail per e-mail, niet
 * maar 20 … bijlagen alles kunnen openen".
 */

/** How many messages one page of the list may hold. */
export const MAIL_PAGE_MAX = 50;

/** Which part of a mailbox the owner looks at. */
export type MailBox = 'inbox' | 'unread' | 'sent' | 'all' | 'trash' | 'spam';
const BOXES: MailBox[] = ['inbox', 'unread', 'sent', 'all', 'trash', 'spam'];
export const mailBox = (v: unknown): MailBox | null => (BOXES.includes(String(v) as MailBox) ? (String(v) as MailBox) : null);

/** Text of a mail part in its own character set (many Dutch shops still send iso-8859-1 or windows-1252). */
export function decodeText(buf: Buffer, contentType = ''): string {
  const cs = /charset="?([\w.:-]+)"?/i.exec(contentType)?.[1]?.toLowerCase() || 'utf-8';
  try {
    return new TextDecoder(cs).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

/**
 * The HTML of a mail, made fit for a script-less frame: no scripts, no base, no meta refresh, no frames or forms, no
 * event handlers. Pictures that travel inside the mail (cid:) become data: URLs. The frame itself (sandbox without
 * scripts, and a CSP that blocks outside pictures until the owner asks for them) is the real fence; this only keeps
 * the obvious out.
 */
export function safeMailHtml(html: string, inline: Map<string, string> = new Map()): string {
  let h = String(html || '');
  h = h.replace(/<script[\s\S]*?<\/script\s*>/gi, '').replace(/<script\b[^>]*>/gi, '');
  h = h.replace(/<(iframe|frame|frameset|object|embed|applet|form)\b[\s\S]*?<\/\1\s*>/gi, '').replace(/<\/?(iframe|frame|frameset|object|embed|applet|form|base|link)\b[^>]*>/gi, '');
  h = h.replace(/<meta\b[^>]*http-equiv[^>]*>/gi, '');
  h = h.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  h = h.replace(/(href|src)\s*=\s*(["']?)\s*javascript:[^"'\s>]*\2/gi, '$1="#"');
  if (inline.size)
    h = h.replace(/cid:([^"'\s)>]+)/gi, (all, id: string) => {
      const k = decodeURIComponent(id).replace(/^<|>$/g, '').toLowerCase();
      return inline.get(k) || all;
    });
  return h;
}

/** Content-ID without its angle brackets, lower case: the key of an inline picture. */
export const cidKey = (v: string) => String(v || '').trim().replace(/^<|>$/g, '').toLowerCase();

/** Inline pictures are only put into the mail itself while they stay small. */
export const INLINE_MAX = 1_500_000;
export const INLINE_TOTAL = 6_000_000;

/**
 * Hand out one attachment: the same rules as a chat attachment. Plain pictures, sound, video and text may show in the
 * browser; everything else (HTML, SVG, PDF, Office, unknown) is always a download in a sandbox, so a file from a
 * stranger's mail can never run script with the owner's session.
 */
export function sendMailFile(req: Request, res: Response, buf: Buffer, name: string, mime: string) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  const inlineOk = SAFE_INLINE.has(m);
  const safeName = String(name || 'bijlage').replace(/[\r\n"]/g, '').slice(0, 200) || 'bijlage';
  res.setHeader('content-type', inlineOk ? m : m && /^[\w.+-]+\/[\w.+-]+$/.test(m) ? m : 'application/octet-stream');
  res.setHeader('content-disposition', `${req.query.download || !inlineOk ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(safeName)}`);
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-security-policy', "sandbox; default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'");
  res.setHeader('cache-control', 'private, max-age=300');
  res.setHeader('content-length', String(buf.length));
  res.end(buf);
}

/** Message ids as both services give them (Gmail: hex, Outlook: base64 with -_=). */
export const MAIL_ID = /^[A-Za-z0-9_=+/-]{1,400}$/;
