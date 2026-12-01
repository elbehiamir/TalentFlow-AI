import { Router } from 'express';
import { pool, logActivity, withTransaction } from './db.js';
import { CANDIDATE_STAGES, cleanString, parseCandidateInput, parseJobInput, parsePositiveId } from './validation.js';
import { calculateSkillMatch } from './matching.js';
import { hashPassword, requireRoles } from './auth.js';
import { createCvRouter } from './cv-routes.js';

const router = Router();
router.use('/cv', createCvRouter());

const stages = CANDIDATE_STAGES;
const readerRoles = ['admin', 'recruiter', 'hiring_manager'];
const editorRoles = ['admin', 'recruiter'];

router.post('/users', requireRoles('admin'), async (req, res, next) => {
  try {
    const email = cleanString(req.body?.email, 254).toLowerCase();
    const password = req.body?.password;
    const role = req.body?.role;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
      return res.status(400).json({ error: 'Password must contain between 12 and 128 characters.' });
    }
    if (!['recruiter', 'hiring_manager'].includes(role)) {
      return res.status(400).json({ error: 'Role must be recruiter or hiring_manager.' });
    }
    const passwordHash = await hashPassword(password);
    const result = await withTransaction(async client => {
      const inserted = await client.query(
        'INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id, email, role, created_at',
        [email, passwordHash, role]
      );
      await logActivity('created', 'user', inserted.rows[0].id, `Workspace user created: ${email} (${role})`, req.user.id, client);
      return inserted;
    });
    res.status(201).json({ user: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'A user with this email already exists.' });
    next(error);
  }
});


// Administrator-only workspace account management.
router.get('/users', requireRoles('admin'), async (_req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT id, email, role, is_active, created_at, updated_at FROM users ORDER BY role, email'
    );
    res.json({ users: result.rows });
  } catch (error) { next(error); }
});

router.patch('/users/:id/status', requireRoles('admin'), async (req, res, next) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Invalid user id.' });
    if (typeof req.body?.isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive must be a boolean.' });
    }

    const outcome = await withTransaction(async client => {
      const current = await client.query(
        'SELECT id, email, role, is_active, created_at, updated_at FROM users WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (!current.rowCount) return { notFound: true };

      const account = current.rows[0];
      if (account.role === 'admin' && req.body.isActive === false) {
        return { conflict: 'Administrator accounts cannot be deactivated through this endpoint.' };
      }

      const changed = account.is_active !== req.body.isActive;
      const updated = changed
        ? await client.query(
          'UPDATE users SET is_active = $1, updated_at = NOW() WHERE id = $2 RETURNING id, email, role, is_active, created_at, updated_at',
          [req.body.isActive, id]
        )
        : { rows: [{ ...account, created_at: account.created_at, updated_at: account.updated_at }] };

      const revoked = req.body.isActive
        ? { rowCount: 0 }
        : await client.query(
          'UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id',
          [id]
        );

      if (changed || revoked.rowCount > 0) {
        const verb = req.body.isActive ? 'reactivated' : 'deactivated';
        await logActivity('updated', 'user', id, `Workspace user ${verb}: ${account.email}`, req.user.id, client);
      }

      return {
        user: updated.rows[0],
        sessionsRevoked: revoked.rowCount
      };
    });

    if (outcome.notFound) return res.status(404).json({ error: 'Workspace user not found.' });
    if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
    res.json({ user: outcome.user, sessionsRevoked: outcome.sessionsRevoked });
  } catch (error) { next(error); }
});

router.patch('/users/:id/role', requireRoles('admin'), async (req, res, next) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Invalid user id.' });
    const role = req.body?.role;
    if (!['recruiter', 'hiring_manager'].includes(role)) {
      return res.status(400).json({ error: 'Role must be recruiter or hiring_manager.' });
    }

    const outcome = await withTransaction(async client => {
      const current = await client.query(
        'SELECT id, email, role, is_active, created_at, updated_at FROM users WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (!current.rowCount) return { notFound: true };

      const account = current.rows[0];
      if (account.role === 'admin') {
        return { conflict: 'Administrator roles cannot be changed through this endpoint.' };
      }
      if (account.role === role) {
        return { user: account, sessionsRevoked: 0 };
      }

      const updated = await client.query(
        'UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2 RETURNING id, email, role, is_active, created_at, updated_at',
        [role, id]
      );
      const revoked = await client.query(
        'UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id',
        [id]
      );
      await logActivity(
        'updated',
        'user',
        id,
        'Workspace user role changed: ' + account.email + ' (' + account.role + ' -> ' + role + ')',
        req.user.id,
        client
      );

      return { user: updated.rows[0], sessionsRevoked: revoked.rowCount };
    });

    if (outcome.notFound) return res.status(404).json({ error: 'Workspace user not found.' });
    if (outcome.conflict) return res.status(409).json({ error: outcome.conflict });
    res.json({ user: outcome.user, sessionsRevoked: outcome.sessionsRevoked });
  } catch (error) { next(error); }
});

// Preview only: compares structured skill lists without storing candidate data.
router.post('/matching/preview', (req, res) => {
  const { candidateSkills, requiredSkills } = req.body ?? {};
  const result = calculateSkillMatch(candidateSkills, requiredSkills);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ match: result });
});

// Dashboard data is calculated from PostgreSQL, never from hard-coded demo metrics.
router.get('/dashboard', requireRoles(...readerRoles), async (_req, res, next) => {
  try {
    const [candidateCount, jobCount, interviews, stagesResult, recent, sources] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS total FROM candidates'),
      pool.query("SELECT COUNT(*)::int AS total FROM jobs WHERE status = 'Active'"),
      pool.query("SELECT COUNT(*)::int AS total FROM candidates WHERE stage = 'Interview'"),
      pool.query('SELECT stage, COUNT(*)::int AS total FROM candidates GROUP BY stage ORDER BY total DESC'),
      pool.query(`SELECT c.id, c.name, c.role, c.stage, c.score, c.created_at, j.title AS job_title
        FROM candidates c LEFT JOIN jobs j ON j.id = c.job_id
        ORDER BY c.created_at DESC LIMIT 8`),
      pool.query('SELECT COUNT(*)::int AS total FROM candidates')
    ]);
    res.json({
      metrics: {
        totalCandidates: candidateCount.rows[0].total,
        openPositions: jobCount.rows[0].total,
        interviewsScheduled: interviews.rows[0].total
      },
      pipeline: stagesResult.rows,
      recentCandidates: recent.rows,
      sourceCount: sources.rows[0].total
    });
  } catch (error) { next(error); }
});

// Candidates
router.get('/candidates', requireRoles(...readerRoles), async (req, res, next) => {
  try {
    const search = cleanString(req.query.search, 160);
    const stage = cleanString(req.query.stage, 30);
    if (stage && !stages.includes(stage)) return res.status(400).json({ error: 'Invalid candidate stage.' });
    const result = await pool.query(
      `SELECT c.id, c.name, c.email, c.role, c.stage, c.score, c.job_id, c.created_at, c.updated_at, j.title AS job_title
       FROM candidates c LEFT JOIN jobs j ON j.id = c.job_id
       WHERE ($1 = '' OR c.name ILIKE '%' || $1 || '%' OR c.email ILIKE '%' || $1 || '%' OR c.role ILIKE '%' || $1 || '%')
         AND ($2 = '' OR c.stage = $2)
       ORDER BY c.created_at DESC`,
      [search, stage]
    );
    res.json({ candidates: result.rows });
  } catch (error) { next(error); }
});

router.post('/candidates', requireRoles(...editorRoles), async (req, res, next) => {
  try {
    const parsed = parseCandidateInput(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { name, email, role, stage, score, job_id: jobId } = parsed.value;
    const result = await withTransaction(async client => {
      const inserted = await client.query(
        `INSERT INTO candidates (name, email, role, stage, score, job_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, name, email, role, stage, score, job_id, created_at, updated_at`,
        [name, email, role, stage, score, jobId]
      );
      await logActivity('created', 'candidate', inserted.rows[0].id, `Candidate added: ${name}`, req.user.id, client);
      return inserted;
    });
    res.status(201).json({ candidate: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'A candidate with this email already exists.' });
    if (error.code === '23503') return res.status(400).json({ error: 'Selected job does not exist.' });
    next(error);
  }
});

router.patch('/candidates/:id', requireRoles(...editorRoles), async (req, res, next) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Invalid candidate id.' });

    const outcome = await withTransaction(async client => {
      const current = await client.query('SELECT * FROM candidates WHERE id = $1 FOR UPDATE', [id]);
      if (!current.rowCount) return { notFound: true };

      const parsed = parseCandidateInput(req.body, current.rows[0]);
      if (parsed.error) return { error: parsed.error };
      const { name, email, role, stage, score, job_id: jobId } = parsed.value;
      const result = await client.query(
        `UPDATE candidates SET name=$1, email=$2, role=$3, stage=$4, score=$5, job_id=$6, updated_at=NOW()
         WHERE id=$7 RETURNING id, name, email, role, stage, score, job_id, created_at, updated_at`,
        [name, email, role, stage, score, jobId, id]
      );
      await logActivity('updated', 'candidate', id, `Candidate updated: ${name}`, req.user.id, client);
      return { candidate: result.rows[0] };
    });

    if (outcome.notFound) return res.status(404).json({ error: 'Candidate not found.' });
    if (outcome.error) return res.status(400).json({ error: outcome.error });
    res.json({ candidate: outcome.candidate });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'A candidate with this email already exists.' });
    if (error.code === '23503') return res.status(400).json({ error: 'Selected job does not exist.' });
    next(error);
  }
});

router.delete('/candidates/:id', requireRoles('admin'), async (req, res, next) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Invalid candidate id.' });
    const deleted = await withTransaction(async client => {
      const result = await client.query('DELETE FROM candidates WHERE id=$1 RETURNING id, name', [id]);
      if (!result.rowCount) return null;
      await logActivity('deleted', 'candidate', id, `Candidate deleted: ${result.rows[0].name}`, req.user.id, client);
      return result.rows[0];
    });
    if (!deleted) return res.status(404).json({ error: 'Candidate not found.' });
    res.json({ message: 'Candidate deleted.' });
  } catch (error) { next(error); }
});

// Job openings
router.get('/jobs', requireRoles(...readerRoles), async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT j.id, j.title, j.team, j.location, j.status, j.created_at,
       COUNT(c.id)::int AS applicant_count
       FROM jobs j LEFT JOIN candidates c ON c.job_id=j.id
       GROUP BY j.id ORDER BY j.created_at DESC`
    );
    res.json({ jobs: result.rows });
  } catch (error) { next(error); }
});

router.post('/jobs', requireRoles(...editorRoles), async (req, res, next) => {
  try {
    const parsed = parseJobInput(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { title, team, location } = parsed.value;
    const result = await withTransaction(async client => {
      const inserted = await client.query(
        'INSERT INTO jobs (title, team, location) VALUES ($1,$2,$3) RETURNING *',
        [title, team, location]
      );
      await logActivity('created', 'job', inserted.rows[0].id, `Job opening created: ${title}`, req.user.id, client);
      return inserted;
    });
    res.status(201).json({ job: { ...result.rows[0], applicant_count: 0 } });
  } catch (error) { next(error); }
});

router.patch('/jobs/:id', requireRoles(...editorRoles), async (req, res, next) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Invalid job id.' });

    const outcome = await withTransaction(async client => {
      const current = await client.query('SELECT * FROM jobs WHERE id=$1 FOR UPDATE', [id]);
      if (!current.rowCount) return { notFound: true };

      const parsed = parseJobInput(req.body, current.rows[0]);
      if (parsed.error) return { error: parsed.error };
      const { title, team, location, status } = parsed.value;
      const result = await client.query(
        'UPDATE jobs SET title=$1, team=$2, location=$3, status=$4, updated_at=NOW() WHERE id=$5 RETURNING *',
        [title, team, location, status, id]
      );
      await logActivity('updated', 'job', id, `Job opening updated: ${title}`, req.user.id, client);
      return { job: result.rows[0] };
    });

    if (outcome.notFound) return res.status(404).json({ error: 'Job not found.' });
    if (outcome.error) return res.status(400).json({ error: outcome.error });
    res.json({ job: outcome.job });
  } catch (error) { next(error); }
});

router.delete('/jobs/:id', requireRoles('admin'), async (req, res, next) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Invalid job id.' });
    const deleted = await withTransaction(async client => {
      const result = await client.query('DELETE FROM jobs WHERE id=$1 RETURNING id, title', [id]);
      if (!result.rowCount) return null;
      await logActivity('deleted', 'job', id, `Job opening deleted: ${result.rows[0].title}`, req.user.id, client);
      return result.rows[0];
    });
    if (!deleted) return res.status(404).json({ error: 'Job not found.' });
    res.json({ message: 'Job deleted.' });
  } catch (error) { next(error); }
});

router.get('/activity', requireRoles('admin', 'recruiter'), async (req, res, next) => {
  try {
    for (const key of ['actorId', 'entityType', 'action', 'from', 'to']) {
      if (req.query[key] !== undefined && typeof req.query[key] !== 'string') {
        return res.status(400).json({ error: `Invalid ${key} filter.` });
      }
    }
    const actorValue = req.query.actorId || '';
    const actorId = actorValue ? parsePositiveId(actorValue) : null;
    if (actorValue && actorId === null) return res.status(400).json({ error: 'Invalid actor id filter.' });

    const entityType = req.query.entityType || '';
    const action = req.query.action || '';
    const from = req.query.from || '';
    const to = req.query.to || '';
    const allowedEntityTypes = ['candidate', 'job', 'user', 'auth'];
    const allowedActions = ['created', 'updated', 'deleted', 'login', 'logout'];
    const isDateOnly = value => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const timestamp = Date.parse(value + 'T00:00:00.000Z');
      return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
    };

    if (entityType && !allowedEntityTypes.includes(entityType)) return res.status(400).json({ error: 'Invalid activity entity type.' });
    if (action && !allowedActions.includes(action)) return res.status(400).json({ error: 'Invalid activity action.' });
    if ((from && !isDateOnly(from)) || (to && !isDateOnly(to))) {
      return res.status(400).json({ error: 'Dates must use the YYYY-MM-DD format.' });
    }
    if (from && to && from > to) return res.status(400).json({ error: 'The start date must not be after the end date.' });

    if (req.user.role !== 'admin' &&
        (['auth', 'user'].includes(entityType) || ['login', 'logout'].includes(action))) {
      return res.status(403).json({ error: 'Security activity is only available to administrators.' });
    }

    const conditions = [];
    const values = [];
    if (req.user.role !== 'admin') conditions.push("a.entity_type NOT IN ('auth', 'user')");
    const addFilter = (sql, value) => {
      values.push(value);
      conditions.push(sql.replace('?', `$${values.length}`));
    };
    if (actorId !== null) addFilter('a.user_id = ?', actorId);
    if (entityType) addFilter('a.entity_type = ?', entityType);
    if (action) addFilter('a.action = ?', action);
    if (from) {
      values.push(from);
      conditions.push(`a.created_at >= ($${values.length}::date::timestamp AT TIME ZONE 'UTC')`);
    }
    if (to) {
      values.push(to);
      conditions.push(`a.created_at < (($${values.length}::date + INTERVAL '1 day') AT TIME ZONE 'UTC')`);
    }

    const result = await pool.query(
      `SELECT a.id, a.action, a.entity_type, a.entity_id, a.description,
              a.user_id, u.email AS actor_email, a.created_at
       FROM activity_logs a
       LEFT JOIN users u ON u.id = a.user_id
       WHERE ${conditions.length ? conditions.join(' AND ') : 'TRUE'}
       ORDER BY a.created_at DESC, a.id DESC LIMIT 100`,
      values
    );
    const actors = req.user.role === 'admin'
      ? await pool.query('SELECT id, email FROM users ORDER BY email')
      : { rows: [] };
    res.json({ activities: result.rows, actors: actors.rows });
  } catch (error) { next(error); }
});

export default router;
