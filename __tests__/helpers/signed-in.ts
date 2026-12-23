/**
 * Login for route tests. The real middleware needs Redis; this stand-in keeps the one thing a route test must show:
 * the route asks for a login, and refuses without one.
 *
 *   jest.mock('../server/middleware/auth.js', () => require('./helpers/signed-in').authStandIn());
 *   app.use(signedIn());   // leave it out to be a visitor without a login
 */
type Req = { user?: unknown; testUser?: unknown };
type Next = () => void;

export const ADMIN = { id: '1', userId: '1', role: 'admin', roles: ['admin'], permissions: [], sessionId: 'test-session' };

export const signedIn = (user: object = ADMIN) => (req: Req, _res: unknown, next: Next) => { req.testUser = user; next(); };

export function authStandIn() {
  const check = (req: Req, res: any, next: Next) => {
    if (!req.testUser) return res.status(401).json({ success: false, error: { code: 'NO_TOKEN', message: 'Access token is required' } });
    req.user = req.testUser;
    next();
  };
  return { authenticateJWT: check, authenticateSessionJWT: check };
}
