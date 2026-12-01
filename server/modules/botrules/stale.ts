import type { Ctx } from '../../core/types.js';
import { tokens } from '../memory/text.js';
import type { StoredRule } from './match.js';

/**
 * Questions that a rule made, answered when the rule changes. A bot that a rule stopped asks the owner "your rule …
 * held this back, may I anyway?". Once that rule is repaired (weighed per step) or removed, the question is moot, but
 * it stayed in Wacht op jou (live 1 Dec 2026: 4 of 4 open questions were about the rule repaired in 4.25.0). Now
 * TeamBot answers such a question itself, so the bot takes up its work again (Broker.resolve wakes a parked bot).
 *
 * A question counts as one about this rule only when it says a rule stopped something ("regel … tegen/blokkeerde/
 * geweigerd") and the words around "regel" are mostly the rule's own words. A question that an "ask" rule rightly
 * raised ("Vraag eerst voordat je geld uitgeeft") is not touched: it does not say the rule stopped anything.
 */

const BLOCKED = /\b(tegen(gehouden|houden|hield|houdt)?|hield\b[^.]{0,80}\btegen|blokkeer\w*|geblokkeerd|geweigerd|weiger\w*|stopte|verhinder\w*)/i;
const MIN_SHARED = 2;
const MIN_SHARE = 0.5;

/** Does this question say this rule stopped the bot? */
export function aboutRule(question: string, ruleText: string): boolean {
  const q = String(question || '');
  if (!/\bregel\b/i.test(q) || !BLOCKED.test(q)) return false;
  const rule = new Set(tokens(ruleText, 64));
  if (!rule.size) return false;
  // What follows each mention of "regel": the quoted rule ("Je regel "…"") or the paraphrase right after it.
  let best = 0;
  for (const m of q.matchAll(/\bregel\b/gi)) {
    const after = q.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + 300);
    const quoted = /^\s*["“'‘]([^"”'’]{8,260})["”'’]/.exec(after);
    const near = tokens(quoted ? quoted[1] : after.slice(0, 80), 40);
    if (!near.length) continue;
    const shared = near.filter((t) => rule.has(t)).length;
    if (shared >= MIN_SHARED) best = Math.max(best, shared / near.length);
  }
  return best >= MIN_SHARE;
}

/** Open questions of this owner that this rule stopped. */
export function staleQuestions(ctx: Ctx, userId: string, rule: Pick<StoredRule, 'text'>, before?: string): { id: string }[] {
  const rows = ctx.store.all<any>("SELECT id, input, summary, created_at FROM approvals WHERE user_id = ? AND status = 'pending' AND kind = 'question' AND tool = 'ask_user'", userId);
  return rows.filter((r) => {
    if (before && String(r.created_at) >= before) return false;
    let q = String(r.summary || '');
    try {
      q = String(JSON.parse(r.input)?.question || q);
    } catch {
      /* summary */
    }
    return aboutRule(q, rule.text);
  });
}

/** Answer the questions this rule stopped, so the bots go on. Returns how many. */
export function answerStale(ctx: Ctx, userId: string, rule: Pick<StoredRule, 'text'>, how: 'removed' | 'reweighed', before?: string): number {
  const short = rule.text.length > 120 ? rule.text.slice(0, 117) + '…' : rule.text;
  const answer =
    how === 'removed'
      ? `(Automatisch antwoord van TeamBot) De regel "${short}" is weggehaald, dus hij houdt dit niet meer tegen. Ga door met wat je wilde doen. Gaat het om geld of een belangrijke mail, vraag het dan wel.`
      : `(Automatisch antwoord van TeamBot) De regel "${short}" is aangepast: hij wordt nu per stap gewogen en houdt alleen werk tegen dat echt onder de regel valt. Probeer het opnieuw en ga door. Houdt de regel het nu nog steeds tegen, vraag het dan opnieuw. Gaat het om geld of een belangrijke mail, vraag het dan wel.`;
  let n = 0;
  for (const q of staleQuestions(ctx, userId, rule, before)) {
    try {
      ctx.broker.resolve(q.id, userId, 'approve', answer);
      ctx.audit(userId, 'botrules.question_answered', { id: q.id, rule: short, how }, null);
      n++;
    } catch (e: any) {
      ctx.log.warn('[botrules] vraag over regel beantwoorden', e?.message || e);
    }
  }
  if (n) ctx.log.info(`[botrules] ${n} vraag/vragen over de regel "${short}" beantwoord (${how === 'removed' ? 'weggehaald' : 'aangepast'})`);
  return n;
}
