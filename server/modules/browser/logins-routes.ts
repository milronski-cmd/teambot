import type { Request, Response } from 'express';
import type { Ctx } from '../../core/types.js';
import { ah, bad, forbidden, notFound, str, user } from '../../core/http.js';
import { checkUrl } from './policy.js';
import { VIEWPORT } from './browser.js';
import { startMjpeg } from './mjpeg.js';
import type { ComputerService } from './service.js';

/**
 * "Mijn logins" (logins.ts): the owner's own login profile. Only the owner of this computer; never a bot (refused for
 * bots in teams/manage.ts). Answers carry sites and counts only, never a cookie or a stored value.
 * Registered before the generic /computers/:agentId routes.
 */

const KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space', 'Shift+Tab', 'Control+A', 'Control+C', 'Control+V', 'Control+X', 'Control+Y', 'Control+Z']);
const isDevice = (req: Request) => (req as any).session?.kind === 'device';

export function loginRoutes(ctx: Ctx, svc: ComputerService) {
  const api = ctx.api;
  const L = svc.logins;
  const owner = (req: Request) => {
    const u = user(req);
    if (!L.allowed(u)) throw forbidden('Alleen de eigenaar van deze computer heeft “Mijn logins”.');
    return u;
  };

  api.get('/computers/logins', ah(async (req) => L.view(user(req))));
  /** "Inloggen op een site": a window on the desktop (desktop app), else invisible for the live view on the page. */
  api.post(
    '/computers/logins/open',
    ah(async (req) => {
      const u = owner(req);
      // a phone has no desktop to open a window on: there it is the live view
      const visible = req.body?.visible !== false && !isDevice(req);
      await L.open(u, { visible, url: req.body?.url ? str(req.body.url, 2000) : undefined });
      return L.view(u);
    }),
  );
  /** "Klaar": read the login profile once more, share it with the bots and close it. */
  api.post('/computers/logins/done', ah(async (req) => L.done(owner(req))));
  api.post('/computers/logins/logout', ah(async (req) => (await L.logoutSite(owner(req), str(req.body?.site, 300)), L.view(user(req)))));
  api.post('/computers/logins/wipe', ah(async (req) => (await L.wipe(owner(req)), L.view(user(req)))));

  // ---------- live view + input (when there is no window: a plain browser, or a phone) ----------
  api.get(
    '/computers/logins/frame.jpg',
    ah(async (req, res) => {
      const u = owner(req);
      const s = L.session(u.id);
      if (!s) throw notFound('“Mijn logins” is niet geopend');
      const buf = (await s.frame(55)) || s.latestFrame;
      if (!buf) throw notFound('Nog geen beeld');
      res.setHeader('cache-control', 'no-store');
      res.type('jpeg').send(buf);
    }),
  );
  api.get(
    '/computers/logins/stream',
    ah(async (req, res: Response) => {
      const u = owner(req);
      const s = L.session(u.id);
      if (!s) throw notFound('“Mijn logins” is niet geopend');
      const send = startMjpeg(res);
      const handle = { end: () => res.end() };
      svc.streams.add(handle);
      const unsub = s.subscribe(send);
      const stop = () => {
        unsub();
        svc.streams.delete(handle);
      };
      req.on('close', stop);
      s.closeHandlers.add(() => {
        stop();
        res.end();
      });
    }),
  );
  /** The owner's own clicks and typing in his login profile. Never stored, logged or shown to a bot. */
  api.post(
    '/computers/logins/input',
    ah(async (req) => {
      const u = owner(req);
      const s = L.session(u.id);
      if (!s) throw notFound('“Mijn logins” is niet geopend');
      const b = req.body || {};
      const page = s.active;
      s.touch();
      switch (b.type) {
        case 'click':
          await page.mouse.click(Math.max(0, Math.min(1, Number(b.x))) * VIEWPORT.width, Math.max(0, Math.min(1, Number(b.y))) * VIEWPORT.height);
          break;
        case 'type':
          await page.keyboard.type(str(b.text, 2000), { delay: 10 });
          break;
        case 'key': {
          const k = str(b.key, 30);
          if (!KEYS.has(k)) throw bad('Toets niet toegestaan');
          await page.keyboard.press(k);
          break;
        }
        case 'scroll':
          await page.mouse.wheel(0, Math.max(-3000, Math.min(3000, Number(b.dy) || 0)));
          break;
        case 'navigate': {
          const r = await checkUrl(str(b.url, 2000), { allow: [], deny: [], allowPrivate: false }, { navigation: true });
          if (!r.ok) throw bad(r.reason || 'Geblokkeerd');
          await page.goto(r.url!.href, { waitUntil: 'domcontentloaded' }).catch(() => {});
          break;
        }
        case 'back':
          await page.goBack().catch(() => {});
          break;
        case 'forward':
          await page.goForward().catch(() => {});
          break;
        case 'reload':
          await page.reload().catch(() => {});
          break;
        default:
          throw bad('Onbekende invoer');
      }
      if (['navigate', 'back', 'forward', 'reload', 'click'].includes(b.type)) s.pushFrame().catch(() => {});
      // the address only; a sign-in URL can carry a token, so it is not logged anywhere
      return { ok: true, url: s.clean(s.active.url()) };
    }),
  );
}
