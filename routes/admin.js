const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { ensureStudentSharesModerationColumns } = require('../lib/studentSharesSchema');
const { ensureQuizShareSchema } = require('../lib/quizShares');
const { persistLoginEmailDomain } = require('../lib/schoolDomain');
const { getConfig, requestToPay, getPaymentStatus, normalizePhone } = require('../lib/mtnMomo');
const {
  ensureSubscriptionSchema,
  getSchoolSubscription,
  schoolStudentCount,
  priceForTierChoice,
  STUDENT_TIER_LIMIT,
  PRICE_STANDARD_RWF,
  PRICE_LARGE_RWF,
} = require('../lib/subscription');

function schoolDomainFromName(name) {
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return slug ? `${slug}.edu` : null;
}

const router = express.Router();
const adminOnly = [authenticateToken, requireRole('admin')];
const teacherOrAbove = [authenticateToken, requireRole('admin', 'head_teacher', 'teacher')];

pool.query(`
  CREATE TABLE IF NOT EXISTS invite_tokens (
    id SERIAL PRIMARY KEY,
    token VARCHAR(64) UNIQUE NOT NULL,
    role VARCHAR(20) NOT NULL,
    school_id INTEGER REFERENCES schools(id),
    creator_id INTEGER REFERENCES users(id),
    can_create_school BOOLEAN NOT NULL DEFAULT FALSE,
    used BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT NOW(),
    expires_at TIMESTAMP DEFAULT NOW() + INTERVAL '14 days'
  );
`).catch(err => console.error('[admin] invite_tokens migration error:', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS school_join_requests (
    id SERIAL PRIMARY KEY,
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    school_id INTEGER NOT NULL REFERENCES schools(id),
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    message TEXT,
    reviewed_by INTEGER REFERENCES users(id),
    created_at TIMESTAMP DEFAULT NOW(),
    reviewed_at TIMESTAMP
  );
`).catch(err => console.error('[admin] school_join_requests migration error:', err.message));

pool.query(`
  ALTER TABLE student_shares ADD COLUMN IF NOT EXISTS school VARCHAR(200);
  ALTER TABLE student_shares ADD COLUMN IF NOT EXISTS class_name VARCHAR(100);
  ALTER TABLE student_shares ADD COLUMN IF NOT EXISTS teacher_name VARCHAR(100);
  ALTER TABLE student_shares ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'pending';
  ALTER TABLE student_shares ADD COLUMN IF NOT EXISTS reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
  ALTER TABLE student_shares ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP;
  ALTER TABLE student_shares ADD COLUMN IF NOT EXISTS review_note TEXT;
`).catch(err => console.error('[admin] student_shares moderation columns:', err.message));

pool.query(`
  ALTER TABLE student_shares DROP CONSTRAINT IF EXISTS student_shares_status_check;
  ALTER TABLE student_shares ADD CONSTRAINT student_shares_status_check
    CHECK (status IN ('pending','approved','declined'));
  UPDATE student_shares SET status = 'approved' WHERE status IS NULL OR status = '';
`).catch(err => console.error('[admin] student_shares status constraint:', err.message));

// ─── SCHOOL JOIN REQUESTS (teacher requests to join a school) ─────────────────

router.get('/my-school', authenticateToken, requireRole('teacher', 'head_teacher'), async (req, res) => {
  try {
    const row = await pool.query(
      'SELECT u.school_id, s.name AS school_name FROM users u LEFT JOIN schools s ON s.id = u.school_id WHERE u.id = $1',
      [req.user.id]
    );
    res.json(row.rows[0] || { school_id: null, school_name: null });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/request-school', authenticateToken, requireRole('teacher'), async (req, res) => {
  const { school_id, message } = req.body;
  if (!school_id) return res.status(400).json({ error: 'School is required.' });
  try {
    const existing = await pool.query(
      'SELECT id FROM school_join_requests WHERE teacher_id = $1 AND status = $2',
      [req.user.id, 'pending']
    );
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'You already have a pending school request. Please wait for approval.' });
    }
    const result = await pool.query(
      'INSERT INTO school_join_requests (teacher_id, school_id, message) VALUES ($1, $2, $3) RETURNING *',
      [req.user.id, school_id, message || null]
    );
    res.status(201).json({ request: result.rows[0], message: 'School request sent! Waiting for approval.' });
  } catch (err) {
    console.error('[request-school]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Head teachers link themselves directly — there is no in-school approver above them.
router.post('/link-school', authenticateToken, requireRole('head_teacher'), async (req, res) => {
  const { school_id } = req.body;
  if (!school_id) return res.status(400).json({ error: 'School is required.' });
  try {
    const school = await pool.query('SELECT id, name FROM schools WHERE id = $1', [school_id]);
    if (school.rows.length === 0) return res.status(404).json({ error: 'School not found.' });
    if (Number(school_id) !== Number(req.user.school_id)) {
      const taken = await pool.query(
        "SELECT id FROM users WHERE school_id = $1 AND role = 'head_teacher' AND is_approved = TRUE AND id <> $2 LIMIT 1",
        [school_id, req.user.id]
      );
      if (taken.rows.length > 0) {
        return res.status(409).json({ error: 'That school already has a head teacher. Ask the UClass admin to move your account.' });
      }
    }
    await pool.query('UPDATE users SET school_id = $1 WHERE id = $2', [school_id, req.user.id]);
    res.json({ school_id: Number(school_id), school_name: school.rows[0].name, message: `Account linked to ${school.rows[0].name}.` });
  } catch (err) {
    console.error('[link-school]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/my-school-request', authenticateToken, requireRole('teacher', 'head_teacher'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT sjr.*, s.name AS school_name FROM school_join_requests sjr
       JOIN schools s ON s.id = sjr.school_id
       WHERE sjr.teacher_id = $1 ORDER BY sjr.created_at DESC LIMIT 1`,
      [req.user.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/school-requests', authenticateToken, requireRole('admin', 'head_teacher'), async (req, res) => {
  try {
    let query;
    if (req.user.role === 'admin') {
      query = await pool.query(
        `SELECT sjr.*, u.name AS teacher_name, u.email AS teacher_email, s.name AS school_name
         FROM school_join_requests sjr
         JOIN users u ON u.id = sjr.teacher_id
         JOIN schools s ON s.id = sjr.school_id
         ORDER BY sjr.created_at DESC`
      );
    } else {
      let userSchoolId = req.user.school_id;
      if (!userSchoolId) {
        const row = await pool.query('SELECT school_id FROM users WHERE id = $1', [req.user.id]);
        userSchoolId = row.rows[0]?.school_id;
      }
      if (!userSchoolId) return res.json([]);
      query = await pool.query(
        `SELECT sjr.*, u.name AS teacher_name, u.email AS teacher_email, s.name AS school_name
         FROM school_join_requests sjr
         JOIN users u ON u.id = sjr.teacher_id
         JOIN schools s ON s.id = sjr.school_id
         WHERE sjr.school_id = $1
         ORDER BY sjr.created_at DESC`,
        [userSchoolId]
      );
    }
    res.json(query.rows);
  } catch (err) {
    console.error('[school-requests GET]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/school-requests/:id/approve', authenticateToken, requireRole('admin', 'head_teacher'), async (req, res) => {
  const { id } = req.params;
  try {
    const reqRow = await pool.query('SELECT * FROM school_join_requests WHERE id = $1 AND status = $2', [id, 'pending']);
    if (reqRow.rows.length === 0) return res.status(404).json({ error: 'Request not found or already processed.' });
    const request = reqRow.rows[0];
    await pool.query('UPDATE users SET school_id = $1 WHERE id = $2', [request.school_id, request.teacher_id]);
    await pool.query(
      'UPDATE school_join_requests SET status = $1, reviewed_by = $2, reviewed_at = NOW() WHERE id = $3',
      ['approved', req.user.id, id]
    );
    res.json({ message: 'Teacher approved and assigned to school.' });
  } catch (err) {
    console.error('[school-requests approve]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/school-requests/:id/reject', authenticateToken, requireRole('admin', 'head_teacher'), async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query(
      'UPDATE school_join_requests SET status = $1, reviewed_by = $2, reviewed_at = NOW() WHERE id = $3',
      ['rejected', req.user.id, id]
    );
    res.json({ message: 'Request rejected.' });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── ADMIN VIEW-AS (impersonate teacher/student) ─────────────────────────────
router.post('/impersonate', ...adminOnly, async (req, res) => {
  const targetId = parseInt(req.body.user_id, 10);
  if (!targetId) return res.status(400).json({ error: 'Valid user_id is required.' });
  try {
    const result = await pool.query(
      `SELECT id, name, email, role, school_id, is_suspended
       FROM users WHERE id = $1`,
      [targetId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found.' });
    const target = result.rows[0];
    if (!['teacher', 'student', 'head_teacher'].includes(target.role)) {
      return res.status(400).json({ error: 'You can only view teacher, head teacher, or student accounts.' });
    }
    if (target.is_suspended) return res.status(403).json({ error: 'This account is suspended.' });
    if (!process.env.JWT_SECRET) {
      return res.status(500).json({ error: 'Server misconfiguration: JWT secret missing.' });
    }
    const token = jwt.sign(
      { id: target.id, role: target.role, impersonated_by: req.user.id },
      process.env.JWT_SECRET
    );
    res.json({
      token,
      user: {
        id: target.id,
        name: target.name,
        email: target.email,
        role: target.role,
        school_id: target.school_id,
      },
    });
  } catch (err) {
    console.error('[admin impersonate]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── DASHBOARD STATS ──────────────────────────────────────────────────────────
router.get('/stats', ...adminOnly, async (req, res) => {
  try {
    const [schools, teachers, students, guests, classes, quizzes, homework, pending, installs, pendingArticles, headTeachers, parents] = await Promise.all([
      pool.query('SELECT COUNT(*) FROM schools'),
      pool.query("SELECT COUNT(*) FROM users WHERE role='teacher' AND is_approved=TRUE"),
      pool.query("SELECT COUNT(*) FROM users WHERE role='student'"),
      pool.query("SELECT COUNT(*) FROM users WHERE role='guest'"),
      pool.query('SELECT COUNT(*) FROM classes'),
      pool.query('SELECT COUNT(*) FROM quizzes'),
      pool.query('SELECT COUNT(*) FROM homework'),
      pool.query("SELECT COUNT(*) FROM users WHERE role='teacher' AND is_approved=FALSE"),
      pool.query('SELECT COUNT(*) FROM pwa_installs'),
      pool.query("SELECT COUNT(*) FROM student_shares WHERE status='pending'").catch(() => ({ rows: [{ count: 0 }] })),
      pool.query("SELECT COUNT(*) FROM users WHERE role='head_teacher'"),
      pool.query("SELECT COUNT(*) FROM users WHERE role='parent'"),
    ]);
    res.json({
      head_teachers: parseInt(headTeachers.rows[0].count, 10),
      parents: parseInt(parents.rows[0].count, 10),
      schools: parseInt(schools.rows[0].count, 10),
      teachers: parseInt(teachers.rows[0].count, 10),
      students: parseInt(students.rows[0].count, 10),
      guests: parseInt(guests.rows[0].count, 10),
      classes: parseInt(classes.rows[0].count, 10),
      quizzes: parseInt(quizzes.rows[0].count, 10),
      homework: parseInt(homework.rows[0].count, 10),
      pending_teachers: parseInt(pending.rows[0].count, 10),
      installations: parseInt(installs.rows[0].count, 10),
      pending_articles: parseInt(pendingArticles.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── HEAD TEACHERS & PARENTS (admin overview) ─────────────────────────────────
router.get('/head-teachers', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT u.id, u.name, u.email, u.phone, u.school_id, u.is_suspended, u.is_approved, u.created_at,
             s.name AS school_name,
             (SELECT COUNT(*)::int FROM users t WHERE t.school_id = u.school_id AND t.role = 'teacher') AS teacher_count,
             (SELECT COUNT(*)::int FROM users st WHERE st.school_id = u.school_id AND st.role = 'student') AS student_count
      FROM users u
      LEFT JOIN schools s ON s.id = u.school_id
      WHERE u.role = 'head_teacher'
      ORDER BY u.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('[admin head-teachers]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/parents', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id, p.name, p.email, p.phone, p.is_suspended, p.created_at,
             COALESCE(
               jsonb_agg(DISTINCT jsonb_build_object(
                 'id', st.id,
                 'name', st.name,
                 'school', s.name,
                 'classes', (SELECT COALESCE(jsonb_agg(c.name), '[]'::jsonb)
                             FROM class_members cm JOIN classes c ON c.id = cm.class_id
                             WHERE cm.student_id = st.id)
               )) FILTER (WHERE st.id IS NOT NULL),
               '[]'::jsonb
             ) AS children
      FROM users p
      LEFT JOIN parent_children pc ON pc.parent_id = p.id
      LEFT JOIN users st ON st.id = pc.student_id
      LEFT JOIN schools s ON s.id = st.school_id
      WHERE p.role = 'parent'
      GROUP BY p.id
      ORDER BY p.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('[admin parents]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Daily registrations for activity graph (last 14 days)
router.get('/activity', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT DATE(created_at) AS day, COUNT(*) AS count
      FROM users
      WHERE created_at >= NOW() - INTERVAL '14 days'
      GROUP BY day ORDER BY day ASC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── SCHOOLS ──────────────────────────────────────────────────────────────────
router.get('/schools/list', ...teacherOrAbove, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name FROM schools ORDER BY name');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/schools', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT s.*, COUNT(DISTINCT u.id) AS user_count
      FROM schools s
      LEFT JOIN users u ON u.school_id = s.id
      GROUP BY s.id ORDER BY s.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/schools', ...adminOnly, async (req, res) => {
  const { name, location, code, email_domain } = req.body;
  if (!name) return res.status(400).json({ error: 'School name is required.' });
  try {
    const result = await pool.query(
      'INSERT INTO schools (name, location, code, email_domain) VALUES ($1,$2,$3,$4) RETURNING *',
      [name, location || null, code || null, email_domain || null]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/schools/:id', ...adminOnly, async (req, res) => {
  const { name, location, code, email_domain } = req.body;
  try {
    const result = await pool.query(
      'UPDATE schools SET name=$1, location=$2, code=$3, email_domain=$4 WHERE id=$5 RETURNING *',
      [name, location || null, code || null, email_domain || null, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'School not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/schools/:id', ...adminOnly, async (req, res) => {
  try {
    await pool.query('DELETE FROM schools WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

async function createInviteLink(role, schoolId, creatorId, canCreateSchool) {
  const token = crypto.randomBytes(22).toString('hex');
  await pool.query(
    `INSERT INTO invite_tokens (token, role, school_id, creator_id, can_create_school, expires_at)
     VALUES ($1,$2,$3,$4,$5,NOW() + INTERVAL '14 days')`,
    [token, role, schoolId, creatorId, canCreateSchool]
  );
  const frontendUrl = process.env.FRONTEND_URL || 'https://student.umunsi.com';
  return `${frontendUrl}/invite?token=${token}`;
}

router.post('/ht-link', ...adminOnly, async (req, res) => {
  const { school_id } = req.body;
  try {
    let school = null;
    if (school_id) {
      const schoolResult = await pool.query('SELECT id, name, email_domain, code FROM schools WHERE id=$1 LIMIT 1', [school_id]);
      if (schoolResult.rows.length === 0) return res.status(404).json({ error: 'School not found.' });
      school = schoolResult.rows[0];
    }
    const invite_link = await createInviteLink(
      'head_teacher',
      school ? school.id : null,
      req.user.id,
      !school
    );
    res.json({
      invite_link,
      school_name: school?.name || null,
      school_email_domain: school?.email_domain || null,
      school_code: school?.code || null,
    });
  } catch (err) {
    console.error('[admin invitations]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/teacher-link', ...adminOnly, async (req, res) => {
  const { school_id } = req.body;
  if (!school_id) return res.status(400).json({ error: 'School ID is required for teacher invitations.' });
  try {
    const schoolResult = await pool.query('SELECT id, name, email_domain, code FROM schools WHERE id=$1 LIMIT 1', [school_id]);
    if (schoolResult.rows.length === 0) return res.status(404).json({ error: 'School not found.' });
    const school = schoolResult.rows[0];
    const invite_link = await createInviteLink('teacher', school.id, req.user.id, false);
    res.json({
      invite_link,
      school_name: school.name,
      school_email_domain: school.email_domain,
      school_code: school.code,
    });
  } catch (err) {
    console.error('[admin invitations teacher]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── TEACHERS ─────────────────────────────────────────────────────────────────
router.get('/teachers', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT u.id, u.name, u.email, u.role, u.phone, u.school_id,
             u.is_suspended, u.is_approved, u.created_at,
             s.name AS school_name,
             COUNT(DISTINCT c.id) AS class_count
      FROM users u
      LEFT JOIN schools s ON u.school_id = s.id
      LEFT JOIN classes c ON c.teacher_id = u.id
      WHERE u.role IN ('teacher', 'head_teacher')
      GROUP BY u.id, u.school_id, s.name, u.role
      ORDER BY u.is_approved ASC, u.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** Admin: create teacher/head teacher already linked to a school */
router.post('/teachers', ...adminOnly, async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '').trim();
  const role = req.body.role === 'head_teacher' ? 'head_teacher' : 'teacher';
  const schoolId = parseInt(req.body.school_id, 10);

  if (!name) return res.status(400).json({ error: 'Teacher name is required.' });
  if (!email) return res.status(400).json({ error: 'Email is required.' });
  if (!password || password.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters.' });
  }
  if (!schoolId) return res.status(400).json({ error: 'Select a school (Ishuri).' });

  try {
    const school = await pool.query('SELECT id, name FROM schools WHERE id = $1', [schoolId]);
    if (!school.rows.length) return res.status(404).json({ error: 'School not found.' });

    if (role === 'head_teacher') {
      const existingHt = await pool.query(
        "SELECT id FROM users WHERE school_id = $1 AND role = 'head_teacher' AND is_approved = TRUE LIMIT 1",
        [schoolId]
      );
      if (existingHt.rows.length) {
        return res.status(409).json({ error: 'This school already has an approved Head Teacher.' });
      }
    }

    const dup = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (dup.rows.length) {
      return res.status(409).json({ error: 'Email already registered. Assign their school from the list below.' });
    }

    const hashed = await bcrypt.hash(password, 12);
    const ins = await pool.query(
      `INSERT INTO users (name, email, password, role, school_id, is_approved)
       VALUES ($1, $2, $3, $4, $5, TRUE)
       RETURNING id, name, email, role, school_id, is_approved, created_at`,
      [name, email, hashed, role, schoolId]
    );
    res.status(201).json({
      teacher: { ...ins.rows[0], school_name: school.rows[0].name, class_count: 0 },
      message: `${name} added to ${school.rows[0].name}. They can log in with this email and password.`,
    });
  } catch (err) {
    console.error('[admin teachers POST]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/teachers/:id/suspend', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE users SET is_suspended=$1
       WHERE id=$2 AND role IN ('teacher', 'head_teacher')
       RETURNING id, name, is_suspended`,
      [req.body.suspended, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Teacher not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/teachers/:id/approve', ...adminOnly, async (req, res) => {
  try {
    const schoolIdRaw = req.body.school_id;
    const schoolId =
      schoolIdRaw == null || schoolIdRaw === ''
        ? null
        : parseInt(schoolIdRaw, 10);

    const result = await pool.query(
      `UPDATE users
       SET is_approved = TRUE,
           school_id = COALESCE($2, school_id)
       WHERE id = $1 AND role IN ('teacher', 'head_teacher')
       RETURNING id, name, email, is_approved, school_id`,
      [req.params.id, schoolId || null]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Teacher not found.' });
    const row = result.rows[0];
    let school_name = null;
    if (row.school_id) {
      const s = await pool.query('SELECT name FROM schools WHERE id = $1', [row.school_id]);
      school_name = s.rows[0]?.name || null;
    }
    res.json({ ...row, school_name });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/teachers/:id/school', ...adminOnly, async (req, res) => {
  try {
    const schoolIdRaw = req.body.school_id;
    const schoolId =
      schoolIdRaw == null || schoolIdRaw === ''
        ? null
        : parseInt(schoolIdRaw, 10);

    const result = await pool.query(
      `UPDATE users SET school_id = $1
       WHERE id = $2 AND role IN ('teacher', 'head_teacher')
       RETURNING id, name, school_id`,
      [schoolId, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Teacher not found.' });
    const row = result.rows[0];
    let school_name = null;
    if (row.school_id) {
      const s = await pool.query('SELECT name FROM schools WHERE id = $1', [row.school_id]);
      school_name = s.rows[0]?.name || null;
    }
    res.json({ ...row, school_name });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/teachers/:id', ...adminOnly, async (req, res) => {
  try {
    await pool.query(
      "DELETE FROM users WHERE id=$1 AND role IN ('teacher', 'head_teacher')",
      [req.params.id]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── STUDENTS ─────────────────────────────────────────────────────────────────
router.get('/students', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT u.id, u.name, u.email, u.phone, u.is_suspended, u.created_at,
             u.plaintext_password,
             s.name AS school_name,
             COUNT(DISTINCT cm.class_id) AS class_count
      FROM users u
      LEFT JOIN schools s ON u.school_id = s.id
      LEFT JOIN class_members cm ON cm.student_id = u.id
      WHERE u.role = 'student'
      GROUP BY u.id, s.name ORDER BY u.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/students/:id/suspend', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE users SET is_suspended=$1 WHERE id=$2 AND role=\'student\' RETURNING id, name, is_suspended',
      [req.body.suspended, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Student not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/students/:id/reset-password', ...adminOnly, async (req, res) => {
  const { new_password } = req.body;
  if (!new_password || new_password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  try {
    const hashed = await bcrypt.hash(new_password, 12);
    await pool.query('UPDATE users SET password=$1, plaintext_password=$2 WHERE id=$3 AND role=\'student\'', [hashed, new_password, req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/students/:id', ...adminOnly, async (req, res) => {
  try {
    await pool.query('DELETE FROM users WHERE id=$1 AND role=\'student\'', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── CLASSES ──────────────────────────────────────────────────────────────────
router.get('/classes', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.id, c.name, c.subject, c.class_code, c.created_at,
             u.name AS teacher_name,
             s.name AS school_name,
             COUNT(cm.student_id) AS student_count
      FROM classes c
      JOIN users u ON c.teacher_id = u.id
      LEFT JOIN schools s ON u.school_id = s.id
      LEFT JOIN class_members cm ON cm.class_id = c.id
      GROUP BY c.id, u.name, s.name ORDER BY c.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/classes/:id', ...adminOnly, async (req, res) => {
  try {
    await pool.query('DELETE FROM classes WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── STUDENT ARTICLE MODERATION ───────────────────────────────────────────────
router.get('/student-shares/pending-count', ...adminOnly, async (req, res) => {
  try {
    const r = await pool.query("SELECT COUNT(*)::int AS count FROM student_shares WHERE status='pending'");
    res.json({ count: r.rows[0].count });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/student-shares', ...adminOnly, async (req, res) => {
  const status = (req.query.status || 'pending').toString();
  if (!['pending', 'approved', 'declined', 'all'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }
  try {
    const statusFilter =
      status === 'all' ? '' : 'WHERE s.status = $1::varchar';
    const params = status === 'all' ? [] : [status];
    const result = await pool.query(
      `SELECT s.id, s.type, s.content, s.status, s.school, s.class_name, s.teacher_name,
              s.created_at, s.review_note, s.reviewed_at,
              u.name AS student_name, u.email AS student_email,
              r.name AS reviewed_by_name
       FROM student_shares s
       JOIN users u ON u.id = s.student_id
       LEFT JOIN users r ON r.id = s.reviewed_by
       ${statusFilter}
       ORDER BY CASE s.status WHEN 'pending' THEN 0 WHEN 'declined' THEN 1 ELSE 2 END,
                s.created_at DESC
       LIMIT 300`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/student-shares/:id/moderate', ...adminOnly, async (req, res) => {
  const shareId = parseInt(req.params.id, 10);
  if (!Number.isFinite(shareId)) {
    return res.status(400).json({ error: 'Invalid article id.' });
  }
  const decision = (req.body.decision || '').toString();
  const reviewNote = (req.body.review_note || '').toString().trim();
  if (!['approved', 'declined'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be approved or declined.' });
  }
  if (decision === 'declined' && !reviewNote) {
    return res.status(400).json({ error: 'Decline reason is required.' });
  }
  const reviewerId = parseInt(req.user.id, 10);
  if (!Number.isFinite(reviewerId)) {
    return res.status(401).json({ error: 'Invalid session. Please log in again.' });
  }
  try {
    await ensureStudentSharesModerationColumns(pool);
    const existing = await pool.query(
      `SELECT id, student_id, type, content FROM student_shares WHERE id = $1 LIMIT 1`,
      [shareId]
    );
    if (!existing.rows.length) return res.status(404).json({ error: 'Article not found.' });
    const shareRow = existing.rows[0];
    const noteToSave = decision === 'declined' ? reviewNote : null;
    const result = await pool.query(
      `UPDATE student_shares
       SET status = $1::varchar, reviewed_by = $2::integer, reviewed_at = NOW(), review_note = $3::text
       WHERE id = $4::integer
       RETURNING id, status, review_note, reviewed_at`,
      [decision, reviewerId, noteToSave, shareId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Article not found.' });

    const { insertUserNotification } = require('../lib/classMomentNotify');
    const preview = String(shareRow.content || '').split('\n')[0].slice(0, 80);
    if (decision === 'approved') {
      insertUserNotification({
        userId: shareRow.student_id,
        type: 'share_approved',
        title: '✅ Your post was approved',
        body: preview ? `"${preview}" is now visible on your dashboard.` : 'Your shared work is now visible.',
        payload: { url: '/student/dashboard', share_id: shareId },
      }).catch((e) => console.error('[admin moderate] notify', e.message));
    } else {
      insertUserNotification({
        userId: shareRow.student_id,
        type: 'share_declined',
        title: '❌ Your post needs changes',
        body: reviewNote ? `Reason: ${reviewNote}` : 'Your post was not approved. Open your profile to try again.',
        payload: { url: '/profile?compose=composition', share_id: shareId },
      }).catch((e) => console.error('[admin moderate] notify', e.message));
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('[admin student-shares moderate]', err.message, err.detail || '');
    res.status(500).json({ error: err.message || 'Could not update article.' });
  }
});

// ─── CONTENT OVERVIEW ─────────────────────────────────────────────────────────
router.get('/content', ...adminOnly, async (req, res) => {
  try {
    const [notes, hw, quizzes] = await Promise.all([
      pool.query(`SELECT n.id, n.title, n.file_name, n.created_at, c.name AS class_name, u.name AS teacher_name
                  FROM notes n JOIN classes c ON n.class_id=c.id JOIN users u ON c.teacher_id=u.id ORDER BY n.created_at DESC LIMIT 50`),
      pool.query(`SELECT h.id, h.title, h.due_date, h.created_at, c.name AS class_name, u.name AS teacher_name
                  FROM homework h JOIN classes c ON h.class_id=c.id JOIN users u ON c.teacher_id=u.id ORDER BY h.created_at DESC LIMIT 50`),
      pool.query(`SELECT q.id, q.title, q.created_at, c.name AS class_name, u.name AS teacher_name,
                  COUNT(qa.id) AS attempt_count
                  FROM quizzes q JOIN classes c ON q.class_id=c.id JOIN users u ON c.teacher_id=u.id
                  LEFT JOIN quiz_attempts qa ON qa.quiz_id=q.id
                  GROUP BY q.id, c.name, u.name ORDER BY q.created_at DESC LIMIT 50`),
    ]);
    res.json({ notes: notes.rows, homework: hw.rows, quizzes: quizzes.rows });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/content/notes/:id', ...adminOnly, async (req, res) => {
  try {
    await pool.query('DELETE FROM notes WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── ANNOUNCEMENTS ────────────────────────────────────────────────────────────
router.get('/announcements', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT a.*, u.name AS admin_name, s.name AS school_name
      FROM admin_announcements a
      JOIN users u ON a.admin_id = u.id
      LEFT JOIN schools s ON a.school_id = s.id
      ORDER BY a.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/announcements', ...adminOnly, async (req, res) => {
  const { title, message, target, school_id } = req.body;
  if (!title || !message) return res.status(400).json({ error: 'Title and message are required.' });
  try {
    const result = await pool.query(
      'INSERT INTO admin_announcements (admin_id, title, message, target, school_id) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [req.user.id, title, message, target || 'all', school_id || null]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/announcements/:id', ...adminOnly, async (req, res) => {
  try {
    await pool.query('DELETE FROM admin_announcements WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── REPORTS / MESSAGES ───────────────────────────────────────────────────────
router.get('/reports', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT r.*, u.name AS user_name, u.email AS user_email, u.role AS user_role
      FROM reports r JOIN users u ON r.user_id = u.id
      ORDER BY r.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/reports/:id/reply', ...adminOnly, async (req, res) => {
  const { reply } = req.body;
  if (!reply) return res.status(400).json({ error: 'Reply is required.' });
  try {
    const result = await pool.query(
      'UPDATE reports SET admin_reply=$1, status=\'resolved\', replied_at=NOW() WHERE id=$2 RETURNING *',
      [reply, req.params.id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── USER-FACING ANNOUNCEMENTS (any authenticated user) ──────────────────────
router.get('/user-announcements', authenticateToken, async (req, res) => {
  try {
    const roleTarget = req.user.role + 's'; // 'teacher' -> 'teachers', 'student' -> 'students'
    const result = await pool.query(`
      SELECT a.id, a.title, a.message, a.target, a.created_at, u.name AS admin_name
      FROM admin_announcements a
      JOIN users u ON a.admin_id = u.id
      WHERE a.target = 'all'
         OR a.target = $1
         OR (a.target = 'school' AND a.school_id = (SELECT school_id FROM users WHERE id = $2))
      ORDER BY a.created_at DESC
    `, [roleTarget, req.user.id]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── USER CREATION (Admin, Head Teacher, Teacher) ───────────────────────────
// Store plaintext password for school-created accounts so teachers/parents can help students login
pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plaintext_password TEXT`).catch(e => console.error('[admin] plaintext_password migration:', e.message));

async function resolveSchoolForAccount(req, school_id) {
  if (req.user.role === 'teacher' || req.user.role === 'head_teacher') {
    let userSchoolId = req.user.school_id;
    if (!userSchoolId) {
      const row = await pool.query('SELECT school_id FROM users WHERE id = $1', [req.user.id]);
      userSchoolId = row.rows[0]?.school_id;
    }
    if (userSchoolId) return userSchoolId;
    if (school_id) return school_id;
    const err = new Error('Please select a school.');
    err.status = 400;
    throw err;
  } else if (req.user.role === 'admin' && !school_id) {
    const err = new Error('School ID is required for admin user creation.');
    err.status = 400;
    throw err;
  }
  return school_id;
}

async function createSchoolAccount(req, { name, email, role, school_id, password: customPassword, is_approved }) {
  if (!name || !role) {
    const err = new Error('Name and role are required.');
    err.status = 400;
    throw err;
  }
  if (!['student', 'teacher'].includes(role)) {
    const err = new Error('Role must be student or teacher.');
    err.status = 400;
    throw err;
  }

  const targetSchoolId = await resolveSchoolForAccount(req, school_id);
  const schoolResult = await pool.query('SELECT name, email_domain FROM schools WHERE id = $1', [targetSchoolId]);
  if (schoolResult.rows.length === 0) {
    const err = new Error('School not found.');
    err.status = 404;
    throw err;
  }

  const schoolRow = schoolResult.rows[0];
  const schoolDomain = await persistLoginEmailDomain(pool, {
    id: targetSchoolId,
    name: schoolRow.name,
    email_domain: schoolRow.email_domain,
  });

  let userEmail = email ? String(email).trim().toLowerCase() : email;
  if (!userEmail) {
    if (!schoolDomain) {
      const err = new Error('School email domain is required for auto email generation.');
      err.status = 400;
      throw err;
    }
    const baseName = String(name).toLowerCase().replace(/[^a-z0-9]/g, '') || 'student';
    let candidateEmail = `${baseName}@${schoolDomain}`;
    let counter = 1;
    while (true) {
      const existing = await pool.query('SELECT id FROM users WHERE email = $1', [candidateEmail]);
      if (existing.rows.length === 0) break;
      candidateEmail = `${baseName}${counter}@${schoolDomain}`;
      counter += 1;
    }
    userEmail = candidateEmail;
  } else if (!schoolDomain || !userEmail.endsWith(`@${schoolDomain}`)) {
    const err = new Error(`Email must end with @${schoolDomain}.`);
    err.status = 400;
    throw err;
  } else {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [userEmail]);
    if (existing.rows.length > 0) {
      const err = new Error('Email already exists.');
      err.status = 409;
      throw err;
    }
  }

  const finalPassword = customPassword && customPassword.trim().length >= 4
    ? customPassword.trim()
    : Math.random().toString(36).slice(-8) + Math.random().toString(36).slice(-8);
  const hashed = await bcrypt.hash(finalPassword, 12);
  const approved = typeof is_approved === 'boolean'
    ? is_approved
    : role !== 'teacher';

  const result = await pool.query(
    `INSERT INTO users (name, email, password, plaintext_password, role, school_id, is_approved)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, name, email, role, school_id, is_approved`,
    [name, userEmail, hashed, finalPassword, role, targetSchoolId, approved]
  );

  return {
    user: result.rows[0],
    temp_password: finalPassword,
  };
}

router.post('/add-pupil', ...teacherOrAbove, async (req, res) => {
  try {
    const created = await createSchoolAccount(req, req.body);
    res.status(201).json({
      ...created,
      message: 'User created successfully. Share the temporary password with them.',
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[admin accounts POST]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/add-pupils', ...teacherOrAbove, async (req, res) => {
  const { names, role, school_id, password } = req.body;
  const nameList = Array.isArray(names)
    ? names.map((n) => String(n).trim()).filter(Boolean)
    : String(names || '').split(/\r?\n/).map((n) => n.trim()).filter(Boolean);

  if (nameList.length === 0) {
    return res.status(400).json({ error: 'Enter at least one student name (one per line).' });
  }
  if (nameList.length > 100) {
    return res.status(400).json({ error: 'Maximum 100 accounts per batch.' });
  }

  const created = [];
  const failed = [];
  for (const name of nameList) {
    try {
      const row = await createSchoolAccount(req, { name, email: null, role: role || 'student', school_id, password });
      created.push(row);
    } catch (err) {
      failed.push({ name, error: err.message || 'Failed to create account.' });
    }
  }

  res.status(201).json({
    created,
    failed,
    message: `Created ${created.length} account(s).`,
  });
});

// ─── SETTINGS ─────────────────────────────────────────────────────────────────
router.get('/settings', ...teacherOrAbove, async (req, res) => {
  try {
    let result = await pool.query('SELECT * FROM platform_settings LIMIT 1');
    if (result.rows.length === 0) {
      result = await pool.query('INSERT INTO platform_settings DEFAULT VALUES RETURNING *');
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/settings', ...teacherOrAbove, async (req, res) => {
  const { platform_name, logo_url } = req.body;
  try {
    const result = await pool.query(
      'UPDATE platform_settings SET platform_name=$1, logo_url=$2, updated_at=NOW() RETURNING *',
      [platform_name, logo_url || null]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ─── GUESTS (quiz share signups) ─────────────────────────────────────────────
router.get('/guests', ...adminOnly, async (req, res) => {
  try {
    await ensureQuizShareSchema();
    const guests = await pool.query(
      `SELECT u.id, u.name, u.email, u.phone, u.is_suspended, u.created_at,
              COUNT(DISTINCT gca.class_id)::int AS classes_unlocked,
              COUNT(DISTINCT qa.id)::int AS quizzes_taken,
              MAX(gca.created_at) AS last_access_at
       FROM users u
       LEFT JOIN guest_class_access gca ON gca.user_id = u.id
       LEFT JOIN quiz_attempts qa ON qa.student_id = u.id AND qa.is_guest = TRUE
       WHERE u.role = 'guest'
       GROUP BY u.id
       ORDER BY u.created_at DESC`
    );

    const access = await pool.query(
      `SELECT gca.user_id, gca.class_id, gca.created_at AS access_granted_at,
              c.name AS class_name, c.subject,
              t.id AS teacher_id, t.name AS teacher_name,
              qz.title AS via_quiz_title
       FROM guest_class_access gca
       JOIN classes c ON c.id = gca.class_id
       JOIN users t ON t.id = c.teacher_id
       LEFT JOIN quizzes qz ON qz.id = gca.granted_via_quiz_id
       ORDER BY gca.created_at DESC`
    );

    const accessByUser = {};
    for (const row of access.rows) {
      if (!accessByUser[row.user_id]) accessByUser[row.user_id] = [];
      accessByUser[row.user_id].push({
        class_id: row.class_id,
        class_name: row.class_name,
        subject: row.subject,
        teacher_id: row.teacher_id,
        teacher_name: row.teacher_name,
        via_quiz_title: row.via_quiz_title,
        access_granted_at: row.access_granted_at,
      });
    }

    res.json(
      guests.rows.map((g) => ({
        ...g,
        access: accessByUser[g.id] || [],
        teachers: [...new Set((accessByUser[g.id] || []).map((a) => a.teacher_name))],
      }))
    );
  } catch (err) {
    console.error('[admin/guests]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/guests/:id/suspend', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(
      "UPDATE users SET is_suspended=$1 WHERE id=$2 AND role='guest' RETURNING id, name, is_suspended",
      [req.body.suspended, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Guest not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/guests/:id', ...adminOnly, async (req, res) => {
  try {
    const result = await pool.query(
      "DELETE FROM users WHERE id=$1 AND role='guest' RETURNING id",
      [req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Guest not found.' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/guests/:id/marks', ...adminOnly, async (req, res) => {
  try {
    await ensureQuizShareSchema();
    const guestId = parseInt(req.params.id, 10);
    if (Number.isNaN(guestId)) return res.status(400).json({ error: 'Invalid guest id.' });

    const guest = await pool.query(
      "SELECT id, name, email FROM users WHERE id = $1 AND role = 'guest'",
      [guestId]
    );
    if (!guest.rows.length) return res.status(404).json({ error: 'Guest not found.' });

    const attempts = await pool.query(
      `SELECT qa.id AS attempt_id, qa.score, qa.total, qa.attempted_at,
              qz.id AS quiz_id, qz.title AS quiz_title,
              c.id AS class_id, c.name AS class_name,
              t.name AS teacher_name
       FROM quiz_attempts qa
       JOIN quizzes qz ON qz.id = qa.quiz_id
       JOIN classes c ON c.id = qz.class_id
       JOIN users t ON t.id = c.teacher_id
       WHERE qa.student_id = $1 AND COALESCE(qa.is_guest, FALSE) = TRUE
       ORDER BY qa.attempted_at DESC`,
      [guestId]
    );
    res.json({ guest: guest.rows[0], attempts: attempts.rows });
  } catch (err) {
    console.error('[admin/guests/:id/marks]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── SCHOOL SUBSCRIPTION (UCLASS Premium — one plan, all features) ─────────

const SUBSCRIPTION_FEATURES = [
  'Mid-term, Term I, Term II and Term III report cards',
  'School attendance cockpit + month calendar + dropout alerts',
  'Staff analytics + smart leave inbox',
  'Staff roll call',
  'School-wide Showcase posts to every parent',
  'Students can even study at home with UCLASS — supported by their teachers',
];

/** Resolve which school a subscription request is about (HT: own school; admin: ?school_id). */
function subSchoolId(req) {
  if (req.user.role === 'admin' && req.query.school_id) {
    return parseInt(req.query.school_id, 10) || null;
  }
  return req.user.school_id || null;
}

// GET /subscription — the school's plan status + computed price (HT account + paywall card)
router.get('/subscription', authenticateToken, requireRole('head_teacher', 'admin', 'teacher'), async (req, res) => {
  try {
    await ensureSubscriptionSchema();
    const schoolId = subSchoolId(req);
    if (!schoolId) return res.status(400).json({ error: 'Link a school first.' });
    const sub = await getSchoolSubscription(schoolId);
    if (!sub.exists) return res.status(404).json({ error: 'School not found.' });
    res.json({ ...sub, features: SUBSCRIPTION_FEATURES, momo_ready: getConfig().configured });
  } catch (err) {
    console.error('[subscription get]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /subscription/pay — HT initiates MTN MoMo request-to-pay for the yearly plan
router.post('/subscription/pay', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    await ensureSubscriptionSchema();
    const schoolId = subSchoolId(req);
    if (!schoolId) return res.status(400).json({ error: 'Link a school first.' });
    const sub = await getSchoolSubscription(schoolId);
    if (!sub.exists) return res.status(404).json({ error: 'School not found.' });

    const phone = String(req.body.phone || '');
    try { normalizePhone(phone); } catch (e) { return res.status(400).json({ error: e.message }); }

    // Optional plan choice ('standard' | 'large'); enrollment rate is the floor
    const amount = priceForTierChoice(String(req.body.plan_tier || ''), sub.price_rwf);

    const cfg = getConfig();
    let referenceId, status, mode;
    if (cfg.configured) {
      const result = await requestToPay({
        phone,
        amount,
        payerMessage: `UClass Premium - ${sub.school_name || 'School'} (1 year)`,
        payeeNote: 'UClass school subscription',
      });
      referenceId = result.referenceId;
      status = result.status;
      mode = cfg.live ? 'live' : 'sandbox';
    } else {
      referenceId = `demo-${crypto.randomBytes(8).toString('hex')}`;
      status = 'SUCCESSFUL';
      mode = 'demo';
    }

    const periodEnd = new Date(Date.now() + 365 * 86400000);
    await pool.query(
      `INSERT INTO school_subscription_payments
         (school_id, payer_user_id, phone, amount_rwf, reference_id, status, mode, paid_at, period_end)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [schoolId, req.user.id, phone, amount, referenceId, status, mode,
       status === 'SUCCESSFUL' ? new Date() : null,
       status === 'SUCCESSFUL' ? periodEnd : null]
    );

    if (status === 'SUCCESSFUL') {
      await pool.query(
        `UPDATE schools SET plan = 'premium',
           paid_until = GREATEST(COALESCE(paid_until, CURRENT_DATE), CURRENT_DATE) + INTERVAL '1 year'
         WHERE id = $1`,
        [schoolId]
      );
    }

    res.status(202).json({
      reference_id: referenceId,
      amount,
      status,
      mode,
      demo: !cfg.configured,
      message: cfg.configured
        ? 'Check your phone and approve the MTN MoMo payment, then tap "Check status".'
        : 'Demo mode: recorded as paid (configure MTN keys for real payments).',
    });
  } catch (err) {
    console.error('[subscription pay]', err.message);
    res.status(502).json({ error: err.message || 'Payment request failed.' });
  }
});

// GET /subscription/pay-status/:referenceId — poll MTN; on SUCCESSFUL extend the plan
router.get('/subscription/pay-status/:referenceId', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    await ensureSubscriptionSchema();
    const schoolId = subSchoolId(req);
    const row = (await pool.query(
      'SELECT * FROM school_subscription_payments WHERE reference_id = $1 AND school_id = $2',
      [req.params.referenceId, schoolId]
    )).rows[0];
    if (!row) return res.status(404).json({ error: 'Payment not found.' });

    if (row.status === 'SUCCESSFUL' || row.status === 'FAILED' || row.mode === 'demo') {
      const sub = await getSchoolSubscription(schoolId);
      return res.json({ status: row.status, reference_id: row.reference_id, subscription: sub });
    }

    const cfg = getConfig();
    if (!cfg.configured) return res.json({ status: row.status, reference_id: row.reference_id });

    const mtn = await getPaymentStatus(row.reference_id);
    const status = mtn.status || row.status;
    if (status !== row.status) {
      if (status === 'SUCCESSFUL') {
        // Renewals stack: add a year on top of any remaining paid time
        await pool.query(
          `UPDATE schools SET plan = 'premium',
             paid_until = GREATEST(COALESCE(paid_until, CURRENT_DATE), CURRENT_DATE) + INTERVAL '1 year'
           WHERE id = $1`,
          [row.school_id]
        );
        const school = (await pool.query('SELECT paid_until FROM schools WHERE id = $1', [row.school_id])).rows[0];
        await pool.query(
          `UPDATE school_subscription_payments SET status = 'SUCCESSFUL', paid_at = NOW(), period_end = $1 WHERE id = $2`,
          [school?.paid_until || null, row.id]
        );
      } else {
        await pool.query('UPDATE school_subscription_payments SET status = $1 WHERE id = $2', [status, row.id]);
      }
    }
    const sub = await getSchoolSubscription(schoolId);
    res.json({ status, reference_id: row.reference_id, subscription: sub });
  } catch (err) {
    console.error('[subscription pay-status]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /subscription/history — the school's own payment history (receipts)
router.get('/subscription/history', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    await ensureSubscriptionSchema();
    const schoolId = subSchoolId(req);
    if (!schoolId) return res.status(400).json({ error: 'Link a school first.' });
    const rows = (await pool.query(
      `SELECT reference_id, amount_rwf, status, mode, phone, paid_at, period_end, created_at
       FROM school_subscription_payments WHERE school_id = $1 ORDER BY created_at DESC LIMIT 25`,
      [schoolId]
    )).rows;
    res.json({ payments: rows });
  } catch (err) {
    console.error('[subscription history]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// PUT /schools/:id/subscription — admin activates/extends a school after bank transfer or pilot
router.put('/schools/:id/subscription', ...adminOnly, async (req, res) => {
  try {
    await ensureSubscriptionSchema();
    const schoolId = parseInt(req.params.id, 10);
    const plan = req.body.plan === 'premium' ? 'premium' : 'free';
    const paidUntil = req.body.paid_until || null;
    await pool.query(
      'UPDATE schools SET plan = $1, paid_until = $2 WHERE id = $3',
      [plan, plan === 'premium' ? paidUntil : null, schoolId]
    );
    if (req.body.note || req.body.amount_rwf) {
      await pool.query(
        `INSERT INTO school_subscription_payments
           (school_id, payer_user_id, phone, amount_rwf, reference_id, status, mode, paid_at, period_end)
         VALUES ($1,$2,$3,$4,$5,'SUCCESSFUL','manual',NOW(),$6)`,
        [schoolId, req.user.id, String(req.body.phone || ''), Math.round(Number(req.body.amount_rwf) || 0),
         `manual-${crypto.randomBytes(8).toString('hex')}`, paidUntil]
      );
    }
    res.json(await getSchoolSubscription(schoolId));
  } catch (err) {
    console.error('[subscription admin set]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /subscriptions/schools — admin list: every school's plan, expiry, size, price
router.get('/subscriptions/schools', ...adminOnly, async (req, res) => {
  try {
    await ensureSubscriptionSchema();
    const rows = (await pool.query(`
      SELECT s.id, s.name, s.plan, s.paid_until,
        (SELECT COUNT(*)::int FROM class_members m
          JOIN classes c ON c.id = m.class_id
          JOIN users t ON t.id = c.teacher_id
          WHERE t.school_id = s.id) AS student_count,
        (SELECT COUNT(*)::int FROM users u
          WHERE u.school_id = s.id AND u.role IN ('teacher','head_teacher')) AS staff_count
      FROM schools s ORDER BY s.created_at DESC
    `)).rows;
    res.json(rows.map((r) => ({
      ...r,
      student_count: r.student_count || 0,
      price_rwf: (r.student_count || 0) >= STUDENT_TIER_LIMIT ? PRICE_LARGE_RWF : PRICE_STANDARD_RWF,
    })));
  } catch (err) {
    console.error('[subscription schools]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
module.exports.createSchoolAccount = createSchoolAccount;
