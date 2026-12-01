import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import {
  createAccessToken,
  DUMMY_PASSWORD_HASH,
  normalizeEmail,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  verifyPassword
} from './auth.js';
import { createLoginRateLimiter } from './login-rate-limit.js';
import { logActivity, withTransaction } from './db-helpers.js';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

function cookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api',
    maxAge: SESSION_TTL_MS
  };
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api'
  });
}

export function createAuthRouter({ pool, secret, authenticate, passwordVerifier = verifyPassword, dummyPasswordHash = DUMMY_PASSWORD_HASH, transaction = withTransaction, activityLogger = logActivity }) {
  const router = Router();
  const loginRateLimiter = createLoginRateLimiter();

  router.post('/login', loginRateLimiter, async (req, res, next) => {
    try {
      const email = normalizeEmail(req.body?.email);
      const password = req.body?.password;
      if (!EMAIL_PATTERN.test(email) || typeof password !== 'string' ||
          password.length < 1 || password.length > 128) {
        return res.status(400).json({ error: 'Enter a valid email and password.' });
      }

      const result = await pool.query(
        'SELECT id, email, password_hash, role, is_active FROM users WHERE email = $1',
        [email]
      );
      const account = result.rows[0];
      const valid = await passwordVerifier(password, account?.password_hash ?? dummyPasswordHash);
      if (!account || account.is_active === false || !valid) {
        loginRateLimiter.recordFailure(req);
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      const now = Date.now();
      const sessionId = randomUUID();
      const sessionCreated = await transaction(async client => {
        // Serialize login against deactivation and role changes. If login locks first,
        // a later account change waits and revokes this session. If the account change
        // locks first, login reads the new role before issuing a session.
        const current = await client.query(
          'SELECT id, email, role, is_active FROM users WHERE id = $1 FOR SHARE',
          [account.id]
        );
        if (!current.rowCount || current.rows[0].is_active !== true) return null;

        const currentAccount = current.rows[0];
        const token = createAccessToken(currentAccount, secret, now, sessionId);
        await client.query(
          \`INSERT INTO auth_sessions (id, user_id, expires_at) VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 second'))\`,
          [sessionId, currentAccount.id, SESSION_TTL_SECONDS]
        );
        await activityLogger('login', 'auth', currentAccount.id, 'User signed in', currentAccount.id, client);
        return { account: currentAccount, token };
      }, pool);

      if (!sessionCreated) {
        loginRateLimiter.recordFailure(req);
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      loginRateLimiter.reset(req);
      res.cookie(SESSION_COOKIE_NAME, sessionCreated.token, cookieOptions());
      res.json({
        user: {
          id: sessionCreated.account.id,
          email: sessionCreated.account.email,
          role: sessionCreated.account.role
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/me', authenticate, (req, res) => {
    res.json({ user: req.user });
  });

  router.post('/logout', authenticate, async (req, res, next) => {
    try {
      await transaction(async client => {
        const revoked = await client.query(
          'UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id',
          [req.sessionId, req.user.id]
        );
        if (revoked.rowCount) {
          await activityLogger('logout', 'auth', req.user.id, 'User signed out', req.user.id, client);
        }
      }, pool);
      clearSessionCookie(res);
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
