import type { Request, RequestHandler } from 'express';
import type { NetworkBrowserSessions } from './network-browser-sessions.js';

export interface LocalAccess {
  // Accepts the key of a program that can read the data directory.
  authorizes: (header: string | undefined) => Promise<boolean>;
  // Shows a program that this service holds the same key.
  prove?: (challenge: string) => Promise<string>;
  browserSessions: NetworkBrowserSessions;
  initialize?: () => Promise<void>;
}

export function openBrowserSession({
  browserSessions,
  initialize,
}: Pick<LocalAccess, 'initialize'> & {
  browserSessions?: NetworkBrowserSessions;
}): RequestHandler {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const authority = req.get('host') ?? '';
    if (req.get('origin') !== `http://${authority}` || req.get('sec-fetch-site') !== 'same-origin')
      return void res.status(403).json({ error: 'Open the local WID dashboard in a browser.' });
    if (!browserSessions)
      return void res.status(501).json({ error: 'Automatic network access requires Windows.' });
    // A browser that was already verified does not have to prove it again until its session ends.
    const current = req.get('authorization');
    const session = browserSessions.authorizes(current, authority)
      ? ({ state: 'open', token: current!.slice('Bearer '.length) } as const)
      : await browserSessions.open(req.socket, authority);
    if (session.state === 'denied')
      return void res
        .status(403)
        .json({ error: 'Open WID from a browser running in your Windows session.' });
    if (session.state === 'busy')
      return void res.status(503).json({ error: 'WID is busy. Try again shortly.', busy: true });
    if (session.state === 'unchecked')
      return void res.status(503).json({
        error: 'Windows has not confirmed this browser yet. Try again shortly.',
      });
    await initialize?.();
    if (req.socket.destroyed) return;
    res.json({ token: session.token });
  };
}

export function authorizationOf(access: LocalAccess) {
  return async (req: Request): Promise<'program' | 'browser' | undefined> => {
    const header = req.get('authorization');
    if (access.browserSessions.authorizes(header, req.get('host') ?? '')) return 'browser';
    return (await access.authorizes(header)) ? 'program' : undefined;
  };
}
