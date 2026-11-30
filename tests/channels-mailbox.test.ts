// 4.26.0: a mailbox connected under Apps (Gmail / Outlook) as a channel: no password, the same parsing as the e-mail
// channel (threads by Message-ID, newsletters skipped, the receiving server's sender check), and the mailbox untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mailboxAdapter } from '../server/modules/channels/adapters/mailbox.js';
import { isMailAdapter, type AdapterContext, type Inbound } from '../server/modules/channels/types.js';

function fakeCtx(config: Record<string, any>) {
  const got: Inbound[] = [];
  const logs: string[] = [];
  let state: Record<string, any> = { address: 'winkel@voorbeeld.nl' };
  const ctx = {
    bindingId: 'ch_test',
    binding: () => ({ id: 'ch_test', user_id: 'u1', name: 'Winkel', adapter: 'mailbox', config, state }) as any,
    receive: async (m: Inbound) => (got.push(m), { status: 'ok' as const }),
    conversationForMessageIds: () => null,
    setState: (p: Record<string, any>) => (state = { ...state, ...p }),
    log: (_d: string, kind: string, summary: string) => logs.push(`${kind}: ${summary}`),
  } as unknown as AdapterContext;
  return { ctx, got, logs };
}

const mail = (o: { from: string; subject: string; body: string; auth?: string; extra?: string[] }) =>
  Buffer.from(
    [
      ...(o.auth ? [`Authentication-Results: mx.google.com; dkim=${o.auth} header.i=@klant.test; spf=${o.auth} smtp.mailfrom=${o.from.match(/<(.+)>/)?.[1] || o.from}; dmarc=${o.auth} header.from=klant.test`] : []),
      `From: ${o.from}`,
      'To: winkel@voorbeeld.nl',
      `Subject: ${o.subject}`,
      'Message-ID: <abc123@klant.test>',
      'Date: Mon, 30 Nov 2026 10:00:00 +0100',
      ...(o.extra || []),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      o.body,
    ].join('\r\n'),
  );

test('mailbox channel: a customer mail becomes a conversation; newsletters and unchecked senders are skipped', async () => {
  assert.ok(isMailAdapter('mailbox') && isMailAdapter('email') && !isMailAdapter('whatsapp-web'));
  const cfg = await mailboxAdapter.validate({ provider: 'google', connectionId: 'mcp_abc123def456', pollSeconds: 5 }, { role: 'owner', secrets: {} });
  assert.deepEqual([cfg.provider, cfg.pollSeconds, cfg.requireAuth], ['google', 30, true]);
  assert.throws(() => mailboxAdapter.validate({ provider: 'yahoo', connectionId: 'mcp_abc123def456' }, { role: 'owner', secrets: {} }), /Gmail of Outlook/);

  const { ctx, got, logs } = fakeCtx(cfg);
  const rt: any = mailboxAdapter.create(ctx);
  await rt.handleRaw(mail({ from: 'Kees de Vries <kees@klant.test>', subject: 'Waar blijft 1042?', body: 'Hoi, waar blijft mijn bestelling 1042?\n\nOp ma 30 nov schreef Winkel:\n> eerdere mail', auth: 'pass' }), 'g1', 't1');
  assert.equal(got.length, 1);
  assert.equal(got[0].sender.id, 'kees@klant.test');
  assert.equal(got[0].conversation.private, true);
  assert.match(got[0].text, /^Onderwerp: Waar blijft 1042\?\n\nHoi, waar blijft mijn bestelling 1042\?/);
  assert.doesNotMatch(got[0].text, /eerdere mail/, 'quoted text stripped');
  assert.deepEqual([got[0].extra?.unverified, got[0].extra?.providerThread], [false, 't1']);

  await rt.handleRaw(mail({ from: 'Nieuwsbrief <news@winkel.test>', subject: 'Aanbieding', body: 'Korting!', auth: 'pass', extra: ['List-Unsubscribe: <mailto:uit@winkel.test>', 'Precedence: bulk'] }), 'g2');
  await rt.handleRaw(mail({ from: 'Oplichter <ceo@klant.test>', subject: 'Betaal deze factuur', body: 'Nu betalen', auth: 'fail' }), 'g3');
  assert.equal(got.length, 1, 'only the real customer mail');
  assert.ok(logs.some((l) => /^ignored: Automatische mail/.test(l)));
  assert.ok(logs.some((l) => /^blocked: Afzender niet geverifieerd/.test(l)));
});
