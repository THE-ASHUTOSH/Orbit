/**
 * The app's own addresses: /login, /browser and /admin.
 *
 * These decide where a person lands, so nobody opens a page they cannot use. They
 * are not what keeps data safe - the page is the same empty shell for everyone,
 * and every API route and socket checks the session itself.
 */
import express, { type Express } from 'express';
import path from 'node:path';
import { sessionFromRequest } from '../auth/session.js';

export function mountPages(app: Express, webRoot: string): void {
  // The page itself is only served by the rules below.
  app.get('/index.html', (_req, res) => res.redirect('/'));
  app.use(express.static(webRoot, { index: false, maxAge: '1h', etag: true }));

  const sendApp = (res: express.Response) => {
    // The entry document names the hashed asset files, so caching it means a
    // client can keep loading yesterday's bundle after a deploy. Assets are
    // content-hashed and stay cacheable; only this must always be fresh.
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile('index.html', { root: path.resolve(webRoot) });
  };

  app.get('/login', (req, res) => {
    const user = sessionFromRequest(req)?.user;
    if (!user) return sendApp(res);
    res.redirect(user.role === 'admin' && req.query.next === '/admin' ? '/admin' : '/browser');
  });
  app.get('/browser', (req, res) => (sessionFromRequest(req) ? sendApp(res) : res.redirect('/login')));
  app.get('/admin', (req, res) => {
    const user = sessionFromRequest(req)?.user;
    if (!user) return res.redirect('/login?next=/admin');
    if (user.role !== 'admin') return res.redirect('/browser');
    sendApp(res);
  });
  app.get('*', (req, res) => {
    if (/^\/(api|ws)(\/|$)/.test(req.path)) return res.status(404).json({ error: 'not_found' });
    res.redirect(sessionFromRequest(req) ? '/browser' : '/login');
  });
}
