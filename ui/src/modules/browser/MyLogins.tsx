import { useState } from 'react';
import { Eraser, Globe, KeyRound, LogIn, LogOut } from 'lucide-react';
import { t } from '../../lib/i18n';
import { Badge, Button, Card, CardHead, Field, Input, Modal, toast, useAsync } from '../../components/ui';
import { MoreInfo } from '../../components/MoreInfo';
import { loginsApi, useLive } from './api';
import { LiveImage, useScreenInput } from './LiveScreen';

/** "google.com" → "https://google.com" (the owner types a site the way he would in a browser). */
const asUrl = (s: string) => {
  const v = s.trim();
  if (!v) return '';
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
};

/**
 * "Mijn logins" (Computers page): the owner signs in once in his own TeamBot browser profile, and every bot of his
 * with its own browser uses those logins, each in its own invisible browser, all at the same time
 * (server/modules/browser/logins.ts). Only the owner of this computer sees this card.
 */
export function MyLogins() {
  const view = useLive(() => loginsApi.get(), ['computer.logins'], []);
  const { busy, run } = useAsync();
  const [ask, setAsk] = useState(false);
  const [site, setSite] = useState('');
  const [live, setLive] = useState(false);
  const [wipe, setWipe] = useState(false);
  const v = view.data;
  if (!v?.allowed) return null;

  const open = (url?: string) =>
    run(async () => {
      const r = await loginsApi.open({ url: url ? asUrl(url) : undefined, visible: true });
      setAsk(false);
      setSite('');
      // no window possible here (a plain browser, a phone): sign in in the live view instead
      setLive(!r.visible);
      toast(r.visible ? t('Log in in het venster en kies daarna Klaar.') : t('Log in in het beeld en kies daarna Klaar.'), 'ok');
      view.reload();
    });
  const done = () =>
    run(async () => {
      await loginsApi.done();
      setLive(false);
      view.reload();
    }, t('Je logins zijn bewaard voor je bots'));

  return (
    <Card className="space-y-3 p-4" data-testid="my-logins">
      <CardHead
        icon={KeyRound}
        tone="amber"
        title="Mijn logins"
        hint={t('Log één keer in. Je bots gebruiken die logins in hun eigen browser, tegelijk en onzichtbaar.')}
        action={
          <div className="flex flex-wrap gap-2">
            {v.running && (
              <Button size="sm" variant="primary" loading={busy} onClick={done}>
                Klaar
              </Button>
            )}
            <Button size="sm" icon={<LogIn className="h-4 w-4" />} onClick={() => setAsk(true)}>
              Inloggen op een site
            </Button>
          </div>
        }
      />
      <p className="text-[13px] text-muted">
        {v.bots === 1 ? t('1 bot gebruikt je logins.') : t('{0} bots gebruiken je logins.', v.bots)}{' '}
        <MoreInfo>Je wachtwoord gaat niet naar de bots. Uitzetten kan per bot bij Computer &amp; bestanden.</MoreInfo>
      </p>
      {v.running && (
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <Badge tone="ok">Open</Badge>
          <span className="text-muted">{v.visible ? t('Log in in het venster op je bureaublad. Kies daarna Klaar.') : t('Log in in het beeld hieronder. Kies daarna Klaar.')}</span>
          {!v.visible && !live && (
            <Button size="sm" variant="ghost" onClick={() => setLive(true)}>
              Toon beeld
            </Button>
          )}
        </div>
      )}
      {v.running && !v.visible && live && <LoginLive onNavigate={(u) => run(() => loginsApi.open({ url: asUrl(u), visible: false }))} />}
      {v.sites.length ? (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {v.sites.map((x) => (
            <li key={x.site} className="flex items-center gap-2 px-3 py-2 text-sm">
              <Globe className="h-4 w-4 shrink-0 text-muted" aria-hidden />
              <span className="min-w-0 flex-1 truncate font-medium" translate="no">
                {x.site}
              </span>
              <Button size="sm" variant="ghost" icon={<LogOut className="h-4 w-4" />} loading={busy} onClick={() => run(() => loginsApi.logout(x.site), t('Uitgelogd bij {0}', x.site)).then(view.reload)}>
                Uitloggen
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-muted">Nog nergens ingelogd.</p>
      )}
      {v.sites.length > 0 && (
        <Button size="sm" variant="ghost" icon={<Eraser className="h-4 w-4" />} onClick={() => setWipe(true)}>
          Alles wissen
        </Button>
      )}

      <Modal
        open={ask}
        onClose={() => setAsk(false)}
        title="Inloggen op een site"
        footer={
          <>
            <Button onClick={() => setAsk(false)}>Annuleren</Button>
            <Button variant="primary" loading={busy} disabled={!site.trim()} onClick={() => open(site)}>
              Openen
            </Button>
          </>
        }
      >
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (site.trim()) open(site);
          }}
        >
          <Field label="Website" hint={v.canWindow ? t('Er gaat een venster open. Log daar in zoals altijd.') : t('Je logt in in een beeld op deze pagina.')}>
            <Input value={site} onChange={(e) => setSite(e.target.value)} placeholder="accounts.google.com" autoComplete="off" spellCheck={false} autoFocus />
          </Field>
          <button type="submit" hidden />
        </form>
      </Modal>
      <Modal
        open={wipe}
        onClose={() => setWipe(false)}
        title="Alles wissen"
        footer={
          <>
            <Button onClick={() => setWipe(false)}>Annuleren</Button>
            <Button variant="danger" loading={busy} onClick={() => run(async () => (await loginsApi.wipe(), setWipe(false), view.reload()), t('Je logins zijn gewist'))}>
              Wissen
            </Button>
          </>
        }
      >
        <p className="text-sm">Je bent dan overal uitgelogd in “Mijn logins”, en je bots ook op die sites. Wat een bot zelf heeft ingelogd, blijft.</p>
      </Modal>
    </Card>
  );
}

/** The login profile as a live picture when no window can open (a plain browser): click and type in it. */
function LoginLive({ onNavigate }: { onNavigate(url: string): void }) {
  const [streamKey, setStreamKey] = useState(0);
  const [addr, setAddr] = useState('');
  const input = useScreenInput('logins', true, '/computers/logins');
  return (
    <div className="space-y-2">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (addr.trim()) onNavigate(addr);
        }}
      >
        <Input value={addr} onChange={(e) => setAddr(e.target.value)} placeholder={t('Ander adres')} aria-label={t('Adres')} autoComplete="off" spellCheck={false} className="min-w-0 flex-1" />
        <Button type="submit" size="sm">
          Ga
        </Button>
      </form>
      <LiveImage agentId="logins" base="/computers/logins" input={input} active streamKey={streamKey} onReconnect={() => setStreamKey((k) => k + 1)} className="rounded-xl border border-line" label={t('Live beeld van Mijn logins')} />
      <p className="text-xs text-muted">Klik in het beeld en typ. Wat je typt gaat niet naar je bots.</p>
    </div>
  );
}
