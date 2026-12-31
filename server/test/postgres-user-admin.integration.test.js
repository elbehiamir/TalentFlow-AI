import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import { createAuthMiddleware, bootstrapAdmin } from '../src/auth.js';
import { createAuthRouter } from '../src/auth-routes.js';
import { createOriginGuard } from '../src/origin-guard.js';

const { Pool } = pg;
const databaseUrl = process.env.TEST_DATABASE_URL;
const SECRET = 'postgres-user-admin-test-secret-with-32-bytes';
const ORIGIN = 'http://localhost:5173';
const ADMIN = {
  email: 'user-admin@talentflow.test',
  password: 'User-admin-password-2026'
};
const RECRUITER_PASSWORD = 'User-recruiter-password-2026';
const MANAGER_PASSWORD = 'User-manager-password-2026';

test('PostgreSQL admin user management lists accounts and revokes sessions on deactivation', {
  skip: !databaseUrl ? 'Set TEST_DATABASE_URL to a disposable PostgreSQL database.' : false,
  timeout: 120_000
}, async t => {
  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = 'talentflow_user_admin_' + randomUUID().replaceAll('-', '');
  const originalDatabaseUrl = process.env.DATABASE_URL;
  let schemaCreated = false;
  let appPool;
  let server;

  t.after(async () => {
    try {
      if (server) {
        await new Promise(resolve => {
          server.close(resolve);
          server.closeAllConnections?.();
        });
      }
      if (appPool) await appPool.end();
      if (schemaCreated) await adminPool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      await adminPool.end();
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  await adminPool.query('CREATE SCHEMA "' + schema + '"');
  schemaCreated = true;
  const schemaUrl = new URL(databaseUrl);
  schemaUrl.searchParams.set('options', '-c search_path=' + schema);
  process.env.DATABASE_URL = schemaUrl.toString();

  const database = await import('../src/db.js');
  appPool = database.pool;
  await database.initializeDatabase(appPool);
  assert.equal(await bootstrapAdmin(appPool, ADMIN.email, ADMIN.password), true);

  const apiRoutes = (await import('../src/routes.js')).default;
  const app = express();
  app.use(express.json());
  app.use(createOriginGuard(ORIGIN));
  const authenticate = createAuthMiddleware(SECRET, appPool);
  app.use('/api/auth', createAuthRouter({ pool: appPool, secret: SECRET, authenticate }));
  app.use('/api', authenticate, apiRoutes);
  app.use((error, _req, res, _next) => {
    res.status(500).json({ error: 'Internal server error.' });
  });

  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';

  async function request(path, { method = 'GET', cookie, body } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (method !== 'GET' && method !== 'HEAD') headers.Origin = ORIGIN;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(baseUrl + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = response.status === 204 ? null : await response.json();
    return { response, payload };
  }

  async function signIn(email, password, expectedStatus = 200, expectedRole) {
    const { response, payload } = await request('/auth/login', {
      method: 'POST',
      body: { email, password }
    });
    assert.equal(response.status, expectedStatus, JSON.stringify(payload));
    if (expectedStatus !== 200) return null;
    if (expectedRole) assert.equal(payload.user.role, expectedRole);
    const match = (response.headers.get('set-cookie') ?? '').match(/^talentflow_session=([^;]+)/);
    assert.ok(match, 'successful login should issue a session cookie');
    return 'talentflow_session=' + match[1];
  }

  const adminCookie = await signIn(ADMIN.email, ADMIN.password);
  const suffix = randomUUID().slice(0, 8);
  const recruiterEmail = 'managed-recruiter+' + suffix + '@example.test';
  const managerEmail = 'managed-manager+' + suffix + '@example.test';

  const recruiterCreated = await request('/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { email: recruiterEmail, password: RECRUITER_PASSWORD, role: 'recruiter' }
  });
  assert.equal(recruiterCreated.response.status, 201, JSON.stringify(recruiterCreated.payload));
  const recruiterId = recruiterCreated.payload.user.id;

  const managerCreated = await request('/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { email: managerEmail, password: MANAGER_PASSWORD, role: 'hiring_manager' }
  });
  assert.equal(managerCreated.response.status, 201, JSON.stringify(managerCreated.payload));
  const managerId = managerCreated.payload.user.id;

  const recruiterCookieOne = await signIn(recruiterEmail, RECRUITER_PASSWORD);
  const recruiterCookieTwo = await signIn(recruiterEmail, RECRUITER_PASSWORD);
  const managerCookie = await signIn(managerEmail, MANAGER_PASSWORD);
  const managerCookieTwo = await signIn(managerEmail, MANAGER_PASSWORD);

  const anonymousList = await request('/users');
  assert.equal(anonymousList.response.status, 401);
  for (const cookie of [recruiterCookieOne, managerCookie]) {
    const forbiddenList = await request('/users', { cookie });
    assert.equal(forbiddenList.response.status, 403);
  }

  const adminList = await request('/users', { cookie: adminCookie });
  assert.equal(adminList.response.status, 200);
  assert.equal(adminList.payload.users.length, 3);
  assert.ok(adminList.payload.users.every(user => user.is_active === true));
  assert.ok(adminList.payload.users.every(user => !Object.hasOwn(user, 'password_hash')));
  const adminId = adminList.payload.users.find(user => user.role === 'admin').id;

  const invalidRoleId = await request('/users/not-a-number/role', {
    method: 'PATCH', cookie: adminCookie, body: { role: 'recruiter' }
  });
  assert.equal(invalidRoleId.response.status, 400);
  const invalidRole = await request('/users/' + managerId + '/role', {
    method: 'PATCH', cookie: adminCookie, body: { role: 'admin' }
  });
  assert.equal(invalidRole.response.status, 400);
  const missingRoleUser = await request('/users/999999/role', {
    method: 'PATCH', cookie: adminCookie, body: { role: 'recruiter' }
  });
  assert.equal(missingRoleUser.response.status, 404);
  const protectedAdminRole = await request('/users/' + adminId + '/role', {
    method: 'PATCH', cookie: adminCookie, body: { role: 'recruiter' }
  });
  assert.equal(protectedAdminRole.response.status, 409, 'administrator roles cannot be changed');

  const invalidId = await request('/users/not-a-number/status', {
    method: 'PATCH', cookie: adminCookie, body: { isActive: false }
  });
  assert.equal(invalidId.response.status, 400);
  const invalidStatus = await request('/users/' + recruiterId + '/status', {
    method: 'PATCH', cookie: adminCookie, body: { isActive: 'false' }
  });
  assert.equal(invalidStatus.response.status, 400);
  const missingUser = await request('/users/999999/status', {
    method: 'PATCH', cookie: adminCookie, body: { isActive: false }
  });
  assert.equal(missingUser.response.status, 404);

  const adminDeactivation = await request('/users/' + recruiterCreated.payload.user.id + '/status', {
    method: 'PATCH', cookie: recruiterCookieOne, body: { isActive: false }
  });
  assert.equal(adminDeactivation.response.status, 403, 'recruiters cannot manage workspace accounts');
  const recruiterRoleChange = await request('/users/' + managerId + '/role', {
    method: 'PATCH', cookie: recruiterCookieOne, body: { role: 'recruiter' }
  });
  assert.equal(recruiterRoleChange.response.status, 403, 'recruiters cannot change workspace roles');
  const managerRoleChange = await request('/users/' + managerId + '/role', {
    method: 'PATCH', cookie: managerCookie, body: { role: 'recruiter' }
  });
  assert.equal(managerRoleChange.response.status, 403, 'hiring managers cannot change workspace roles');

  const selfDeactivation = await request('/users/' + adminList.payload.users.find(user => user.role === 'admin').id + '/status', {
    method: 'PATCH', cookie: adminCookie, body: { isActive: false }
  });
  assert.equal(selfDeactivation.response.status, 409, 'administrator accounts cannot be deactivated');

  const deactivated = await request('/users/' + recruiterId + '/status', {
    method: 'PATCH', cookie: adminCookie, body: { isActive: false }
  });
  assert.equal(deactivated.response.status, 200, JSON.stringify(deactivated.payload));
  assert.equal(deactivated.payload.user.is_active, false);
  assert.equal(deactivated.payload.sessionsRevoked, 2);

  const storedSessions = await appPool.query(
    'SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked FROM auth_sessions WHERE user_id = $1',
    [recruiterId]
  );
  assert.equal(storedSessions.rows[0].total, 2);
  assert.equal(storedSessions.rows[0].revoked, 2);

  for (const cookie of [recruiterCookieOne, recruiterCookieTwo]) {
    const rejected = await request('/auth/me', { cookie });
    assert.equal(rejected.response.status, 401, 'all existing sessions must stop working after deactivation');
  }
  await signIn(recruiterEmail, RECRUITER_PASSWORD, 401);

  const disabledList = await request('/users', { cookie: adminCookie });
  assert.equal(disabledList.payload.users.find(user => user.id === recruiterId).is_active, false);

  const reactivated = await request('/users/' + recruiterId + '/status', {
    method: 'PATCH', cookie: adminCookie, body: { isActive: true }
  });
  assert.equal(reactivated.response.status, 200);
  assert.equal(reactivated.payload.user.is_active, true);
  assert.equal(reactivated.payload.sessionsRevoked, 0);

  const newRecruiterCookie = await signIn(recruiterEmail, RECRUITER_PASSWORD);
  const newSessionWorks = await request('/auth/me', { cookie: newRecruiterCookie });
  assert.equal(newSessionWorks.response.status, 200);
  assert.equal(newSessionWorks.payload.user.role, 'recruiter');

  const oldSessionStillRejected = await request('/auth/me', { cookie: recruiterCookieOne });
  assert.equal(oldSessionStillRejected.response.status, 401, 'reactivation must not revive revoked sessions');

  const managerPromotedToRecruiter = await request('/users/' + managerId + '/role', {
    method: 'PATCH', cookie: adminCookie, body: { role: 'recruiter' }
  });
  assert.equal(managerPromotedToRecruiter.response.status, 200);
  assert.equal(managerPromotedToRecruiter.payload.user.role, 'recruiter');
  assert.equal(managerPromotedToRecruiter.payload.sessionsRevoked, 2);

  for (const cookie of [managerCookie, managerCookieTwo]) {
    const rejected = await request('/auth/me', { cookie });
    assert.equal(rejected.response.status, 401, 'role changes must revoke every existing session');
  }

  const unchangedRole = await request('/users/' + managerId + '/role', {
    method: 'PATCH', cookie: adminCookie, body: { role: 'recruiter' }
  });
  assert.equal(unchangedRole.response.status, 200);
  assert.equal(unchangedRole.payload.sessionsRevoked, 0, 'a no-op role update must not revoke sessions');

  const recruiterRoleCookie = await signIn(managerEmail, MANAGER_PASSWORD, 200, 'recruiter');
  const recruiterRoleMe = await request('/auth/me', { cookie: recruiterRoleCookie });
  assert.equal(recruiterRoleMe.response.status, 200);
  assert.equal(recruiterRoleMe.payload.user.role, 'recruiter');

  const managerRoleRestored = await request('/users/' + managerId + '/role', {
    method: 'PATCH', cookie: adminCookie, body: { role: 'hiring_manager' }
  });
  assert.equal(managerRoleRestored.response.status, 200);
  assert.equal(managerRoleRestored.payload.user.role, 'hiring_manager');
  assert.equal(managerRoleRestored.payload.sessionsRevoked, 1);
  const changedRoleSessionRejected = await request('/auth/me', { cookie: recruiterRoleCookie });
  assert.equal(changedRoleSessionRejected.response.status, 401);

  const managerAfterRoleChangeCookie = await signIn(managerEmail, MANAGER_PASSWORD, 200, 'hiring_manager');
  const managerSessionWorks = await request('/auth/me', { cookie: managerAfterRoleChangeCookie });
  assert.equal(managerSessionWorks.response.status, 200);
  assert.equal(managerSessionWorks.payload.user.role, 'hiring_manager');

  const audit = await request('/activity?entityType=user&action=updated', { cookie: adminCookie });
  assert.equal(audit.response.status, 200);
  assert.equal(audit.payload.activities.length, 4);
  assert.ok(audit.payload.activities.every(activity => activity.actor_email === ADMIN.email));
  assert.equal(audit.payload.activities.filter(activity => activity.description.includes('role changed')).length, 2);
  assert.match(audit.payload.activities.find(activity => activity.description.includes('deactivated')).description, /deactivated/);
  assert.match(audit.payload.activities.find(activity => activity.description.includes('reactivated')).description, /reactivated/);
});
