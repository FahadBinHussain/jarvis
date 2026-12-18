import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  AdcodeError,
  harvestAccount as harvestAdcode,
  openApp as openAdcode,
  readAdcode,
  readAdcodeUsage,
  refreshAccount as refreshAdcode,
  switchAccount as switchAdcode,
} from './adcode.js';
import {
  AntigravityError,
  harvestAccount as harvestAntigravity,
  openApp as openAntigravity,
  readAntigravity,
  readAntigravityUsage,
  refreshAccount as refreshAntigravity,
  switchAccount as switchAntigravity,
} from './antigravity.js';
import {
  ChatgptError,
  forgetAccount as forgetChatgpt,
  harvestAccount as harvestChatgpt,
  readChatgpt,
  refreshAccount as refreshChatgpt,
  switchAccount as switchChatgpt,
} from './chatgpt.js';
import {
  captureAccount as captureFacebook,
  closeTab as closeFacebookTab,
  closeWindow as closeFacebookWindow,
  FacebookError,
  forgetAccount as forgetFacebook,
  openBlankLogin as openFacebookBlank,
  openTab as openFacebookTab,
  openWindow as openFacebookWindow,
  readFacebook,
  relabelAccount as relabelFacebook,
  switchAccount as switchFacebook,
} from './facebook.js';
import {
  FreebuffError,
  harvestAccount as harvestFreebuff,
  openApp as openFreebuff,
  readFreebuff,
  readFreebuffUsage,
  refreshAccount as refreshFreebuff,
  switchAccount as switchFreebuff,
} from './freebuff.js';
import { parseZodBody, rejectForeignOriginHono } from './hono-bridge.js';
import {
  captureAccount as captureMuse,
  closeTab as closeMuseTab,
  forgetAccount as forgetMuse,
  MuseError,
  openBlankLogin as openMuseBlank,
  openTab as openMuseTab,
  readMuse,
  relabelAccount as relabelMuse,
  switchAccount as switchMuse,
} from './muse.js';
import {
  claimQoderCheckin,
  harvestAccount as harvestQoder,
  openApp as openQoder,
  QoderError,
  readQoder,
  readQoderCheckin,
  readQoderUsage,
  refreshAccount as refreshQoder,
  switchAccount as switchQoder,
} from './qoder.js';
import {
  harvestAccount as harvestTrae,
  openApp as openTrae,
  readTrae,
  refreshAccount as refreshTrae,
  switchAccount as switchTrae,
  TraeError,
} from './trae.js';
import {
  harvestAccount as harvestWorkBuddy,
  openApp as openWorkBuddy,
  readWorkBuddy,
  readWorkBuddyUsage,
  refreshAccount as refreshWorkBuddy,
  switchAccount as switchWorkBuddy,
  WorkBuddyError,
} from './workbuddy.js';

const emailBodySchema = z.object({
  email: z.string().optional(),
  account: z.string().optional(),
});

const renameBodySchema = z.object({
  email: z.string().trim().min(1, 'email must be a non-empty string'),
  newName: z.string().trim().min(1, 'newName must be a non-empty string'),
});

type PoolErrorCtor = abstract new (...args: never[]) => Error & { hint: string };

function handlePoolError(c: Context, err: unknown, Ctor: PoolErrorCtor): Response {
  if (err instanceof Ctor) {
    return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
  }
  throw err;
}

/** Build Hono + Zod router for all account-pool providers (adcode, trae, antigravity, qoder, workbuddy, freebuff, chatgpt, muse, facebook). */
export function createPoolApp(allowedOrigins: readonly string[]): Hono {
  const app = new Hono();

  const postEmailAction = (
    path: string,
    verb: string,
    ErrCtor: PoolErrorCtor,
    fn: (email?: string) => Promise<unknown>,
    useAccountFallback = false,
  ) => {
    app.post(path, async (c) => {
      const denied = rejectForeignOriginHono(c, allowedOrigins, verb);
      if (denied) return denied;
      const body = await parseZodBody(c, emailBodySchema, 'the panel posts {"email":"<account email>"}');
      if (!body.ok) return body.response;
      const label = body.data.email ?? (useAccountFallback ? body.data.account : undefined);
      try {
        return c.json(await fn(label), 200);
      } catch (err) {
        return handlePoolError(c, err, ErrCtor);
      }
    });
  };

  const postNoArgAction = (
    path: string,
    verb: string,
    ErrCtor: PoolErrorCtor,
    fn: () => Promise<unknown>,
  ) => {
    app.post(path, async (c) => {
      const denied = rejectForeignOriginHono(c, allowedOrigins, verb);
      if (denied) return denied;
      try {
        return c.json(await fn(), 200);
      } catch (err) {
        return handlePoolError(c, err, ErrCtor);
      }
    });
  };

  const getStatusRoute = (
    path: string,
    ErrCtor: PoolErrorCtor,
    fn: (fresh: boolean) => Promise<object>,
  ) => {
    app.get(path, async (c) => {
      try {
        return c.json({ ok: true, ...(await fn(new URL(c.req.url).searchParams.has('fresh'))) }, 200);
      } catch (err) {
        return handlePoolError(c, err, ErrCtor);
      }
    });
  };

  // adcode
  getStatusRoute('/api/adcode/status', AdcodeError, readAdcode);
  app.get('/api/adcode/usage', async (c) => {
    const sp = new URL(c.req.url).searchParams;
    try {
      return c.json({ ok: true, ...(await readAdcodeUsage(sp.get('profile') ?? undefined, sp.has('fresh'))) }, 200);
    } catch (err) {
      return handlePoolError(c, err, AdcodeError);
    }
  });
  postEmailAction('/api/adcode/use', 'switch ADCode accounts', AdcodeError, switchAdcode);
  postEmailAction('/api/adcode/refresh', 'renew an ADCode token', AdcodeError, refreshAdcode);
  postEmailAction('/api/adcode/harvest', 'bank an ADCode account', AdcodeError, harvestAdcode);
  postNoArgAction('/api/adcode/open', 'open ADCode', AdcodeError, openAdcode);

  // trae
  getStatusRoute('/api/trae/status', TraeError, readTrae);
  postEmailAction('/api/trae/use', 'switch Trae accounts', TraeError, switchTrae);
  postEmailAction('/api/trae/refresh', 'renew a Trae token', TraeError, refreshTrae);
  postEmailAction('/api/trae/harvest', 'bank a Trae account', TraeError, harvestTrae);
  postNoArgAction('/api/trae/open', 'open Trae', TraeError, openTrae);

  // antigravity
  getStatusRoute('/api/antigravity/status', AntigravityError, readAntigravity);
  postEmailAction('/api/antigravity/use', 'switch Antigravity accounts', AntigravityError, switchAntigravity);
  postEmailAction('/api/antigravity/refresh', 'renew an Antigravity token', AntigravityError, refreshAntigravity);
  postEmailAction('/api/antigravity/harvest', 'bank an Antigravity account', AntigravityError, harvestAntigravity);
  postNoArgAction('/api/antigravity/open', 'open Antigravity', AntigravityError, openAntigravity);
  getStatusRoute('/api/antigravity/usage', AntigravityError, readAntigravityUsage);

  // qoder
  getStatusRoute('/api/qoder/status', QoderError, readQoder);
  postEmailAction('/api/qoder/use', 'switch Qoder accounts', QoderError, switchQoder);
  postEmailAction('/api/qoder/refresh', 'renew a Qoder token', QoderError, refreshQoder);
  postEmailAction('/api/qoder/harvest', 'bank a Qoder account', QoderError, harvestQoder);
  postNoArgAction('/api/qoder/open', 'open Qoder', QoderError, openQoder);
  getStatusRoute('/api/qoder/usage', QoderError, readQoderUsage);
  getStatusRoute('/api/qoder/checkin', QoderError, readQoderCheckin);
  postEmailAction('/api/qoder/claim', 'claim Qoder daily check-in', QoderError, claimQoderCheckin);

  // workbuddy
  getStatusRoute('/api/workbuddy/status', WorkBuddyError, readWorkBuddy);
  postEmailAction('/api/workbuddy/use', 'switch WorkBuddy accounts', WorkBuddyError, switchWorkBuddy, true);
  postEmailAction('/api/workbuddy/refresh', 'renew a WorkBuddy token', WorkBuddyError, refreshWorkBuddy, true);
  postEmailAction('/api/workbuddy/harvest', 'bank a WorkBuddy account', WorkBuddyError, harvestWorkBuddy, true);
  postNoArgAction('/api/workbuddy/open', 'open WorkBuddy', WorkBuddyError, openWorkBuddy);
  getStatusRoute('/api/workbuddy/usage', WorkBuddyError, readWorkBuddyUsage);

  // freebuff
  getStatusRoute('/api/freebuff/status', FreebuffError, readFreebuff);
  postEmailAction('/api/freebuff/use', 'switch Freebuff accounts', FreebuffError, switchFreebuff);
  postEmailAction('/api/freebuff/refresh', 'renew a Freebuff token', FreebuffError, refreshFreebuff);
  postEmailAction('/api/freebuff/harvest', 'bank a Freebuff account', FreebuffError, harvestFreebuff);
  postNoArgAction('/api/freebuff/open', 'open Freebuff', FreebuffError, openFreebuff);
  getStatusRoute('/api/freebuff/usage', FreebuffError, readFreebuffUsage);

  // chatgpt
  getStatusRoute('/api/chatgpt/status', ChatgptError, readChatgpt);
  postEmailAction('/api/chatgpt/use', 'switch ChatGPT accounts', ChatgptError, switchChatgpt);
  postEmailAction('/api/chatgpt/refresh', 'renew a ChatGPT token', ChatgptError, refreshChatgpt);
  postEmailAction('/api/chatgpt/harvest', 'bank a ChatGPT account', ChatgptError, harvestChatgpt);
  postEmailAction('/api/chatgpt/forget', 'forget a ChatGPT account', ChatgptError, forgetChatgpt);

  // muse
  getStatusRoute('/api/muse/status', MuseError, readMuse);
  postEmailAction('/api/muse/use', 'switch Muse accounts', MuseError, switchMuse);
  postEmailAction('/api/muse/capture', 'capture a Muse account', MuseError, captureMuse);
  postEmailAction('/api/muse/forget', 'forget a Muse account', MuseError, forgetMuse);
  postEmailAction('/api/muse/tab', 'open a Muse account tab', MuseError, openMuseTab);
  postEmailAction('/api/muse/untab', 'close a Muse account tab', MuseError, closeMuseTab);
  postNoArgAction('/api/muse/blank', 'open a blank Muse login tab', MuseError, openMuseBlank);
  app.post('/api/muse/relabel', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'relabel a Muse account');
    if (denied) return denied;
    const body = await parseZodBody(c, renameBodySchema, 'the panel posts {"email":"<current>","newName":"<new>"}');
    if (!body.ok) return body.response;
    try {
      return c.json(await relabelMuse(body.data.email, body.data.newName), 200);
    } catch (err) {
      return handlePoolError(c, err, MuseError);
    }
  });

  // facebook
  getStatusRoute('/api/facebook/status', FacebookError, readFacebook);
  postEmailAction('/api/facebook/use', 'switch Facebook accounts', FacebookError, switchFacebook);
  postEmailAction('/api/facebook/capture', 'capture a Facebook account', FacebookError, captureFacebook);
  postEmailAction('/api/facebook/forget', 'forget a Facebook account', FacebookError, forgetFacebook);
  postEmailAction('/api/facebook/tab', 'open a Facebook account tab', FacebookError, openFacebookTab);
  postEmailAction('/api/facebook/untab', 'close a Facebook account tab', FacebookError, closeFacebookTab);
  postEmailAction('/api/facebook/open', 'open a Facebook account window', FacebookError, openFacebookWindow);
  postEmailAction('/api/facebook/close', 'close a Facebook account window', FacebookError, closeFacebookWindow);
  postNoArgAction('/api/facebook/blank', 'open a blank Facebook login tab', FacebookError, openFacebookBlank);
  app.post('/api/facebook/relabel', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'relabel a Facebook account');
    if (denied) return denied;
    const body = await parseZodBody(c, renameBodySchema, 'the panel posts {"email":"<current>","newName":"<new>"}');
    if (!body.ok) return body.response;
    try {
      return c.json(await relabelFacebook(body.data.email, body.data.newName), 200);
    } catch (err) {
      return handlePoolError(c, err, FacebookError);
    }
  });

  app.all('*', (c) =>
    c.json(
      {
        ok: false,
        error: `method ${c.req.method} is not allowed on ${c.req.path}`,
        fix: 'check the HTTP method expected by this endpoint',
      },
      405,
    ),
  );

  return app;
}
