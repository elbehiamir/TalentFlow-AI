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
      const token = createAccessToken(account, secret, now, sessionId);
      const sessionCreated = await transaction(async client => {
        // Serialize login against account deactivation: whichever operation locks the
        // user row first completes first, so a racing login cannot create a session
        // after deactivation has revoked the account's existing sessions.
        const current = await client.query(
          'SELECT id, is_active FROM users WHERE id = $1 FOR SHARE',
          [account.id]
        );
        if (!current.rowCount || current.rows[0].is_active !== true) return false;

        await client.query(
          `INSERT INTO auth_sessions (id, user_id, expires_at) VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 second'))`,
          [sessionId, account.id, SESSION_TTL_SECONDS]
        );
        await activityLogger('login', 'auth', account.id, 'User signed in', account.id, client);
        return true;
      }, pool);

      if (!sessionCreated) {
        loginRateLimiter.recordFailure(req);
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      loginRateLimiter.reset(req);
      res.cookie(SESSION_COOKIE_NAME, token, cookieOptions());
      res.json({
        user: { id: account.id, email: account.email, role: account.role }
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
