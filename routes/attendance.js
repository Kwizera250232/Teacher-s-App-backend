const express = require('express');
const pool = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { requireActiveSubscription } = require('../lib/subscription');
const { ensureAttendanceSchema } = require('../lib/attendanceSchema');
const { LEAVE_TYPES, analyzeLeaveRequest } = require('../lib/leaveAnalysis');
const { userCanManageClass } = require('../lib/classAccess');
const { insertUserNotification } = require('../lib/classMomentNotify');
const { insertParentNotification } = require('../lib/parentHub');

const router = express.Router();
const STATUSES = ['present', 'absent', 'late', 'excused'];
const STAFF_STATUSES = ['present', 'absent', 'late', 'excused', 'leave'];

ensureAttendanceSchema().catch((e) => console.error('[attendance] schema:', e.message));

const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const today = () => new Date().toISOString().slice(0, 10);

/** student_id -> consecutive absent days counting back from the latest session. */
function streaksFor(recordsDesc) {
  const streaks = {};
  for (const r of recordsDesc) {
    if (streaks[r.student_id] !== undefined && streaks[r.student_id].done) continue;
    if (r.status === 'absent') {
      streaks[r.student_id] = streaks[r.student_id] || { n: 0, done: false };
      streaks[r.student_id].n += 1;
    } else {
      streaks[r.student_id] = streaks[r.student_id] || { n: 0, done: true };
      streaks[r.student_id].done = true;
    }
  }
  const out = {};
  for (const [id, s] of Object.entries(streaks)) out[id] = s.n;
  return out;
}

async function notifyAbsents({ cls, date, studentIds, teacher }) {
  if (!studentIds.length) return;
  const parents = await pool.query(
    `SELECT pc.parent_id, pc.student_id, u.name AS student_name
     FROM parent_children pc JOIN users u ON u.id = pc.student_id
     WHERE pc.student_id = ANY($1::int[])`,
    [studentIds]
  );
  for (const p of parents.rows) {
    insertParentNotification({
      parentId: p.parent_id,
      studentId: p.student_id,
      senderId: teacher.id,
      type: 'attendance_absent',
      title: `${p.student_name} was marked absent`,
      body: `${p.student_name} was absent from ${cls.name} on ${date}.`,
      payload: { url: '/parent/dashboard', class_id: cls.id, date },
    }).catch(() => {});
  }
}

/* ------------------------------ student roll ------------------------------ */

// GET /class/:classId/roll?date=YYYY-MM-DD â€” roster + marks for that day
router.get('/class/:classId/roll', authenticateToken, async (req, res) => {
  try {
    const classId = Number(req.params.classId);
    const manage = await userCanManageClass(req.user, classId);
    if (!manage.ok) return res.status(403).json({ error: 'Forbidden.' });
    const date = isDate(req.query.date) ? req.query.date : today();

    const members = (await pool.query(
      `SELECT m.id AS member_id, u.id AS student_id, u.name, u.email
       FROM class_members m JOIN users u ON u.id = m.student_id
       WHERE m.class_id = $1 AND m.departed_at IS NULL
       ORDER BY u.name`,
      [classId]
    )).rows;

    const session = (await pool.query(
      'SELECT id, note, marked_by, updated_at FROM attendance_sessions WHERE class_id = $1 AND attendance_date = $2',
      [classId, date]
    )).rows[0];

    const marks = session
      ? (await pool.query(
          'SELECT student_id, status, note FROM attendance_records WHERE session_id = $1',
          [session.id]
        )).rows
      : [];
    const markMap = Object.fromEntries(marks.map((m) => [m.student_id, m]));

    const history = (await pool.query(
      `SELECT r.student_id, r.status
       FROM attendance_records r JOIN attendance_sessions s ON s.id = r.session_id
       WHERE s.class_id = $1 AND s.attendance_date < $2
       ORDER BY s.attendance_date DESC`,
      [classId, date]
    )).rows;
    const streaks = streaksFor(history);

    const students = members.map((m) => ({
      ...m,
      status: markMap[m.student_id]?.status || null,
      note: markMap[m.student_id]?.note || '',
      absent_streak: streaks[m.student_id] || 0,
    }));
    const counts = STATUSES.reduce((acc, s) => ({ ...acc, [s]: students.filter((x) => x.status === s).length }), {});
    res.json({ date, session: session || null, students, counts, marked: !!session });
  } catch (err) {
    console.error('[attendance/roll]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /class/:classId/roll â€” { date, note, records: [{ student_id, status, note }] }
router.post('/class/:classId/roll', authenticateToken, async (req, res) => {
  try {
    const classId = Number(req.params.classId);
    const manage = await userCanManageClass(req.user, classId);
    if (!manage.ok) return res.status(403).json({ error: 'Forbidden.' });
    const date = isDate(req.body.date) ? req.body.date : today();
    const records = Array.isArray(req.body.records) ? req.body.records : [];

    const session = (await pool.query(
      `INSERT INTO attendance_sessions (class_id, attendance_date, marked_by, note)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (class_id, attendance_date)
       DO UPDATE SET marked_by = EXCLUDED.marked_by, note = EXCLUDED.note, updated_at = NOW()
       RETURNING id`,
      [classId, date, req.user.id, req.body.note || null]
    )).rows[0];

    // statuses before this save â€” parents are only alerted on a NEW absence
    const before = Object.fromEntries(
      (await pool.query('SELECT student_id, status FROM attendance_records WHERE session_id = $1', [session.id]))
        .rows.map((r) => [r.student_id, r.status])
    );

    const memberIds = new Set(
      (await pool.query('SELECT student_id FROM class_members WHERE class_id = $1 AND departed_at IS NULL', [classId]))
        .rows.map((r) => r.student_id)
    );
    const newlyAbsent = [];
    for (const r of records) {
      const sid = Number(r.student_id);
      if (!memberIds.has(sid) || !STATUSES.includes(r.status)) continue;
      await pool.query(
        `INSERT INTO attendance_records (session_id, student_id, status, note)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (session_id, student_id) DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note`,
        [session.id, sid, r.status, (r.note || '').slice(0, 500) || null]
      );
      if (r.status === 'absent' && before[sid] !== 'absent') newlyAbsent.push(sid);
    }
    notifyAbsents({ cls: manage.cls, date, studentIds: newlyAbsent, teacher: req.user }).catch(() => {});
    res.json({ ok: true, session_id: session.id, saved: records.length });
  } catch (err) {
    console.error('[attendance/roll save]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /class/:classId/summary â€” per-student totals + daily history for the term
router.get('/class/:classId/summary', authenticateToken, async (req, res) => {
  try {
    const classId = Number(req.params.classId);
    const manage = await userCanManageClass(req.user, classId);
    if (!manage.ok) return res.status(403).json({ error: 'Forbidden.' });

    const rows = (await pool.query(
      `SELECT u.id AS student_id, u.name,
              COUNT(*) FILTER (WHERE r.status = 'present') AS present,
              COUNT(*) FILTER (WHERE r.status = 'absent') AS absent,
              COUNT(*) FILTER (WHERE r.status = 'late') AS late,
              COUNT(*) FILTER (WHERE r.status = 'excused') AS excused,
              COUNT(r.id) AS marked
       FROM class_members m
       JOIN users u ON u.id = m.student_id
       LEFT JOIN attendance_records r ON r.student_id = m.student_id
         AND r.session_id IN (SELECT id FROM attendance_sessions WHERE class_id = $1)
       WHERE m.class_id = $1 AND m.departed_at IS NULL
       GROUP BY u.id, u.name ORDER BY u.name`,
      [classId]
    )).rows;

    const days = (await pool.query(
      `SELECT s.attendance_date AS date,
              COUNT(*) FILTER (WHERE r.status = 'absent') AS absent,
              COUNT(*) FILTER (WHERE r.status = 'late') AS late,
              COUNT(*) AS marked
       FROM attendance_sessions s JOIN attendance_records r ON r.session_id = s.id
       WHERE s.class_id = $1
       GROUP BY s.attendance_date ORDER BY s.attendance_date DESC LIMIT 60`,
      [classId]
    )).rows;

    const history = (await pool.query(
      `SELECT r.student_id, r.status
       FROM attendance_records r JOIN attendance_sessions s ON s.id = r.session_id
       WHERE s.class_id = $1 ORDER BY s.attendance_date DESC`,
      [classId]
    )).rows;
    const streaks = streaksFor(history);

    res.json({
      students: rows.map((r) => ({ ...r, absent_streak: streaks[r.student_id] || 0 })),
      days,
      total_days: days.length,
    });
  } catch (err) {
    console.error('[attendance/summary]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/* ------------------------------ departures ------------------------------ */

// POST /members/:memberId/depart â€” student left for another school
router.post('/members/:memberId/depart', authenticateToken, async (req, res) => {
  try {
    const member = (await pool.query(
      'SELECT id, class_id, student_id FROM class_members WHERE id = $1', [req.params.memberId]
    )).rows[0];
    if (!member) return res.status(404).json({ error: 'Membership not found.' });
    const manage = await userCanManageClass(req.user, member.class_id);
    if (!manage.ok) return res.status(403).json({ error: 'Forbidden.' });
    await pool.query(
      `UPDATE class_members
       SET departed_at = NOW(), departure_destination = $1, departure_note = $2, departure_marked_by = $3
       WHERE id = $4`,
      [(req.body.destination || '').slice(0, 200) || null, (req.body.note || '').slice(0, 500) || null, req.user.id, member.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[attendance/depart]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /members/:memberId/return â€” undo a departure (student came back)
router.post('/members/:memberId/return', authenticateToken, async (req, res) => {
  try {
    const member = (await pool.query(
      'SELECT id, class_id FROM class_members WHERE id = $1', [req.params.memberId]
    )).rows[0];
    if (!member) return res.status(404).json({ error: 'Membership not found.' });
    const manage = await userCanManageClass(req.user, member.class_id);
    if (!manage.ok) return res.status(403).json({ error: 'Forbidden.' });
    await pool.query(
      `UPDATE class_members
       SET departed_at = NULL, departure_destination = NULL, departure_note = NULL, departure_marked_by = NULL
       WHERE id = $1`,
      [member.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[attendance/return]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /class/:classId/departed â€” students who left this class
router.get('/class/:classId/departed', authenticateToken, async (req, res) => {
  try {
    const classId = Number(req.params.classId);
    const manage = await userCanManageClass(req.user, classId);
    if (!manage.ok) return res.status(403).json({ error: 'Forbidden.' });
    const rows = (await pool.query(
      `SELECT m.id AS member_id, u.id AS student_id, u.name, u.email,
              m.departed_at, m.departure_destination, m.departure_note,
              mb.name AS marked_by_name
       FROM class_members m
       JOIN users u ON u.id = m.student_id
       LEFT JOIN users mb ON mb.id = m.departure_marked_by
       WHERE m.class_id = $1 AND m.departed_at IS NOT NULL
       ORDER BY m.departed_at DESC`,
      [classId]
    )).rows;
    res.json({ departed: rows });
  } catch (err) {
    console.error('[attendance/departed]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/* ------------------------------- HT: school ------------------------------- */

function htOnly(req, res) {
  if (req.user.role !== 'head_teacher' && req.user.role !== 'admin') {
    res.status(403).json({ error: 'Head teacher only.' });
    return false;
  }
  if (!req.user.school_id) {
    res.status(400).json({ error: 'No school linked to your account.' });
    return false;
  }
  return true;
}

// GET /school/overview?date= â€” per-class attendance today + at-risk students
router.get('/school/overview', authenticateToken, requireActiveSubscription, async (req, res) => {
  try {
    if (!htOnly(req, res)) return;
    const date = isDate(req.query.date) ? req.query.date : today();
    const classes = (await pool.query(
      `SELECT c.id, c.name, tu.name AS teacher_name,
              (SELECT COUNT(*) FROM class_members m WHERE m.class_id = c.id AND m.departed_at IS NULL) AS students,
              s.id AS session_id,
              (SELECT COUNT(*) FROM attendance_records r WHERE r.session_id = s.id AND r.status = 'present') AS present,
              (SELECT COUNT(*) FROM attendance_records r WHERE r.session_id = s.id AND r.status = 'absent') AS absent,
              (SELECT COUNT(*) FROM attendance_records r WHERE r.session_id = s.id AND r.status = 'late') AS late
       FROM classes c
       JOIN users tu ON tu.id = c.teacher_id AND tu.school_id = $1
       LEFT JOIN attendance_sessions s ON s.class_id = c.id AND s.attendance_date = $2
       ORDER BY c.name`,
      [req.user.school_id, date]
    )).rows;

    // students absent 3+ days in a row anywhere in the school (dropout early-warning)
    const recent = (await pool.query(
      `SELECT r.student_id, r.status, s.class_id
       FROM attendance_records r
       JOIN attendance_sessions s ON s.id = r.session_id
       JOIN classes c ON c.id = s.class_id
       JOIN users tu ON tu.id = c.teacher_id
       WHERE tu.school_id = $1 AND s.attendance_date >= $2::date - INTERVAL '30 days'
       ORDER BY s.attendance_date DESC`,
      [req.user.school_id, date]
    )).rows;
    const streaks = streaksFor(recent);
    const atRiskIds = Object.entries(streaks).filter(([, n]) => n >= 3).map(([id]) => Number(id));
    const atRisk = atRiskIds.length
      ? (await pool.query(
          `SELECT u.id AS student_id, u.name, c.id AS class_id, c.name AS class_name
           FROM users u
           JOIN class_members m ON m.student_id = u.id AND m.departed_at IS NULL
           JOIN classes c ON c.id = m.class_id
           JOIN users tc ON tc.id = c.teacher_id AND tc.school_id = $2
           WHERE u.id = ANY($1::int[])`,
          [atRiskIds, req.user.school_id]
        )).rows.map((r) => ({ ...r, absent_streak: streaks[r.student_id] }))
      : [];

    res.json({ date, classes, at_risk: atRisk });
  } catch (err) {
    console.error('[attendance/overview]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /school/month?month=YYYY-MM â€” per-day school totals for the HT calendar
router.get('/school/month', authenticateToken, requireActiveSubscription, async (req, res) => {
  try {
    if (!htOnly(req, res)) return;
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? `${req.query.month}-01` : null;
    if (!month) return res.status(400).json({ error: 'month=YYYY-MM is required.' });
    const days = (await pool.query(
      `SELECT s.attendance_date AS date,
              COUNT(DISTINCT s.class_id)::int AS classes_marked,
              COUNT(*) FILTER (WHERE r.status = 'present')::int AS present,
              COUNT(*) FILTER (WHERE r.status = 'late')::int AS late,
              COUNT(*) FILTER (WHERE r.status = 'absent')::int AS absent,
              COUNT(*) FILTER (WHERE r.status = 'excused')::int AS excused,
              COUNT(r.id)::int AS marked
       FROM attendance_sessions s
       JOIN attendance_records r ON r.session_id = s.id
       JOIN classes c ON c.id = s.class_id
       JOIN users tu ON tu.id = c.teacher_id
       WHERE tu.school_id = $1 AND date_trunc('month', s.attendance_date) = $2::date
       GROUP BY s.attendance_date ORDER BY s.attendance_date`,
      [req.user.school_id, month]
    )).rows;
    const totalClasses = (await pool.query(
      `SELECT COUNT(*)::int AS n FROM classes c JOIN users tu ON tu.id = c.teacher_id
       WHERE tu.school_id = $1`,
      [req.user.school_id]
    )).rows[0].n;
    res.json({ month: month.slice(0, 7), days, total_classes: totalClasses });
  } catch (err) {
    console.error('[attendance/month]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /staff/roll?date= â€” school's staff + marks for the day
router.get('/staff/roll', authenticateToken, requireActiveSubscription, async (req, res) => {
  try {
    if (!htOnly(req, res)) return;
    const date = isDate(req.query.date) ? req.query.date : today();
    const staff = (await pool.query(
      `SELECT u.id, u.name, u.role,
              a.status, a.note,
              lr.id AS on_leave
       FROM users u
       LEFT JOIN staff_attendance a
         ON a.staff_id = u.id AND a.school_id = u.school_id AND a.attendance_date = $2
       LEFT JOIN leave_requests lr
         ON lr.teacher_id = u.id AND lr.status = 'approved'
         AND $2::date BETWEEN lr.from_date AND lr.to_date
       WHERE u.school_id = $1 AND u.role IN ('teacher','head_teacher')
       ORDER BY u.role, u.name`,
      [req.user.school_id, date]
    )).rows;
    const counts = STAFF_STATUSES.reduce(
      (acc, s) => ({ ...acc, [s]: staff.filter((x) => (x.on_leave ? 'leave' : x.status) === s).length }), {}
    );
    res.json({ date, staff, counts });
  } catch (err) {
    console.error('[attendance/staff roll]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /staff/roll â€” { date, records: [{ staff_id, status, note }] }
router.post('/staff/roll', authenticateToken, requireActiveSubscription, async (req, res) => {
  try {
    if (!htOnly(req, res)) return;
    const date = isDate(req.body.date) ? req.body.date : today();
    const records = Array.isArray(req.body.records) ? req.body.records : [];
    let saved = 0;
    for (const r of records) {
      const sid = Number(r.staff_id);
      if (!sid || !STAFF_STATUSES.includes(r.status)) continue;
      const owned = await pool.query(
        `SELECT 1 FROM users WHERE id = $1 AND school_id = $2 AND role IN ('teacher','head_teacher')`,
        [sid, req.user.school_id]
      );
      if (!owned.rowCount) continue;
      await pool.query(
        `INSERT INTO staff_attendance (school_id, staff_id, attendance_date, status, note, marked_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (school_id, staff_id, attendance_date)
         DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note, marked_by = EXCLUDED.marked_by, updated_at = NOW()`,
        [req.user.school_id, sid, date, r.status, (r.note || '').slice(0, 500) || null, req.user.id]
      );
      saved += 1;
    }
    res.json({ ok: true, saved });
  } catch (err) {
    console.error('[attendance/staff roll save]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/* ------------------------------- leave requests ------------------------------- */

// GET /leave/context â€” the teacher's own classes (for "lessons I will miss" picker)
router.get('/leave/context', authenticateToken, requireRole('teacher', 'head_teacher'), async (req, res) => {
  try {
    const mine = (await pool.query(
      `SELECT id, name FROM classes WHERE teacher_id = $1 ORDER BY name`, [req.user.id]
    )).rows;
    const co = (await pool.query(
      `SELECT c.id, c.name FROM class_co_teachers ct JOIN classes c ON c.id = ct.class_id
       WHERE ct.teacher_id = $1 ORDER BY c.name`, [req.user.id]
    )).rows;
    res.json({ classes: [...mine, ...co] });
  } catch (err) {
    console.error('[attendance/leave context]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /leave â€” teacher asks for leave { from_date, to_date, leave_type, reason, affected_class_ids }
router.post('/leave', authenticateToken, requireRole('teacher', 'head_teacher'), async (req, res) => {
  try {
    const { from_date, to_date, reason } = req.body || {};
    if (!isDate(from_date) || !isDate(to_date)) return res.status(400).json({ error: 'from_date and to_date (YYYY-MM-DD) are required.' });
    if (to_date < from_date) return res.status(400).json({ error: 'to_date must not be before from_date.' });
    const leaveType = LEAVE_TYPES[req.body.leave_type] ? req.body.leave_type : 'other';
    if (leaveType === 'other' && (!reason || !String(reason).trim())) {
      return res.status(400).json({ error: 'Please write the reason when you choose "Other".' });
    }
    if (!reason || !String(reason).trim()) {
      req.body.reason = LEAVE_TYPES[leaveType].label;
    }

    // classes the teacher says they will miss â€” validated against what they teach
    const affected = [];
    const ids = Array.isArray(req.body.affected_class_ids) ? req.body.affected_class_ids.map(Number).filter(Boolean) : [];
    if (ids.length) {
      const owned = await pool.query(
        `SELECT c.id, c.name FROM classes c
         LEFT JOIN class_co_teachers ct ON ct.class_id = c.id AND ct.teacher_id = $2
         WHERE c.id = ANY($1::int[]) AND (c.teacher_id = $2 OR ct.teacher_id = $2)`,
        [ids, req.user.id]
      );
      for (const r of owned.rows) affected.push({ id: r.id, name: r.name });
    }

    const row = (await pool.query(
      `INSERT INTO leave_requests (school_id, teacher_id, from_date, to_date, reason, leave_type, affected_classes, messages)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        req.user.school_id || null, req.user.id, from_date, to_date,
        String(req.body.reason).slice(0, 2000), leaveType, JSON.stringify(affected),
        JSON.stringify([{ by: 'teacher', text: String(req.body.reason).slice(0, 2000), at: new Date().toISOString() }]),
      ]
    )).rows[0];

    if (req.user.school_id) {
      const hts = await pool.query(
        `SELECT id FROM users WHERE school_id = $1 AND role = 'head_teacher'`, [req.user.school_id]
      );
      for (const h of hts.rows) {
        insertUserNotification({
          userId: h.id,
          type: 'leave_request',
          title: `Leave request from ${req.user.name || 'a teacher'}`,
          body: `${from_date} â†’ ${to_date}: ${String(reason).slice(0, 200)}`,
          payload: { url: '/head-teacher/dashboard?tab=attendance', leave_id: row.id },
        }).catch(() => {});
      }
    }
    res.status(201).json({ request: row });
  } catch (err) {
    console.error('[attendance/leave create]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /leave/analytics?period=month|term|year â€” HT: per-teacher leave intelligence
router.get('/leave/analytics', authenticateToken, requireActiveSubscription, async (req, res) => {
  try {
    if (!htOnly(req, res)) return;
    const period = ['month', 'term', 'year'].includes(req.query.period) ? req.query.period : 'term';
    const span = { month: '1 month', term: '3 months', year: '1 year' }[period];

    const teachers = (await pool.query(
      `SELECT id, name, role FROM users WHERE school_id = $1 AND role IN ('teacher','head_teacher') ORDER BY name`,
      [req.user.school_id]
    )).rows;

    const requests = (await pool.query(
      `SELECT lr.*, t.name AS teacher_name
       FROM leave_requests lr JOIN users t ON t.id = lr.teacher_id
       WHERE lr.school_id = $1 AND lr.created_at >= NOW() - $2::interval
       ORDER BY lr.created_at DESC`,
      [req.user.school_id, span]
    )).rows;

    const att = (await pool.query(
      `SELECT staff_id,
              COUNT(*) FILTER (WHERE status IN ('present','late','excused')) AS good,
              COUNT(*) AS total
       FROM staff_attendance WHERE school_id = $1 AND attendance_date >= CURRENT_DATE - $2::interval
       GROUP BY staff_id`,
      [req.user.school_id, span]
    )).rows;
    const attMap = Object.fromEntries(att.rows.map((a) => [a.staff_id, Number(a.total) ? Math.round((Number(a.good) / Number(a.total)) * 100) : null]));

    const todayStr = today();
    const per = teachers.map((t) => {
      const rs = requests.filter((r) => r.teacher_id === t.id);
      const approved = rs.filter((r) => r.status === 'approved');
      const leaveDays = approved.reduce((n, r) => n + Math.max(0, Math.round((new Date(r.to_date) - new Date(r.from_date)) / 86400000) + 1), 0);
      const retro = rs.filter((r) => r.from_date < todayStr && new Date(r.created_at).toISOString().slice(0, 10) > r.from_date).length;
      const vague = rs.filter((r) => r.leave_type === 'other' && String(r.reason || '').trim().length < 15).length;
      // classic flag: leaves that hug the weekend (start Friday or end Monday)
      const edge = approved.filter((r) => new Date(r.from_date).getDay() === 5 || new Date(r.to_date).getDay() === 1).length;
      const attendancePct = attMap[t.id] ?? null;

      let score = 100;
      const signals = [];
      if (leaveDays > 0) { const d = Math.min(25, Math.round(leaveDays * 1.5)); score -= d; signals.push(`used ${leaveDays} leave day${leaveDays > 1 ? 's' : ''}`); }
      if (retro) { score -= Math.min(30, retro * 10); signals.push(`${retro} retroactive request${retro > 1 ? 's' : ''}`); }
      if (vague) { score -= vague * 8; signals.push(`${vague} vague "other" reason${vague > 1 ? 's' : ''}`); }
      if (approved.length && edge / approved.length > 0.5) { score -= 10; signals.push('leave tends to hug weekends'); }
      if (rs.filter((r) => r.status === 'rejected').length) { score -= rs.filter((r) => r.status === 'rejected').length * 5; signals.push('had requests rejected'); }
      if (attendancePct !== null && attendancePct < 90) { score -= Math.min(20, Math.round((90 - attendancePct) / 2)); signals.push(`marked present only ${attendancePct}%`); }
      score = Math.max(0, Math.min(100, score));

      const strongest =
        !rs.length ? 'never asked for leave' :
        attendancePct !== null && attendancePct >= 95 ? `present ${attendancePct}% of the time` :
        retro === 0 ? 'always asks in advance' :
        leaveDays <= 3 ? 'low leave use' : 'keeps requests short';
      const klass = score >= 85 ? { id: 'rock_solid', label: 'â­ Rock solid' }
        : score >= 70 ? { id: 'reliable', label: 'âœ… Reliable' }
        : score >= 50 ? { id: 'watch', label: 'ðŸ‘€ Watch closely' }
        : { id: 'attention', label: 'âš  Attention needed' };

      return {
        teacher_id: t.id, name: t.name, role: t.role,
        requests: rs.length, approved: approved.length, rejected: rs.filter((r) => r.status === 'rejected').length,
        leave_days: leaveDays, attendance_pct: attendancePct, score, classification: klass,
        strongest, concerns: signals,
        types: rs.reduce((acc, r) => ({ ...acc, [r.leave_type]: (acc[r.leave_type] || 0) + 1 }), {}),
        last_request: rs[0]?.created_at || null,
      };
    });

    const asked = per.filter((p) => p.requests > 0);
    res.json({
      period,
      teachers: per.sort((a, b) => a.score - b.score),
      most_leave: asked.length ? asked.reduce((m, p) => (p.leave_days > m.leave_days ? p : m), asked[0]) : null,
      never_asked: per.filter((p) => !p.requests).map((p) => ({ teacher_id: p.teacher_id, name: p.name })),
    });
  } catch (err) {
    console.error('[attendance/leave analytics]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /leave/mine â€” teacher's own requests
router.get('/leave/mine', authenticateToken, requireRole('teacher', 'head_teacher'), async (req, res) => {
  try {
    const rows = (await pool.query(
      `SELECT lr.*, d.name AS decided_by_name
       FROM leave_requests lr LEFT JOIN users d ON d.id = lr.decided_by
       WHERE lr.teacher_id = $1 ORDER BY lr.created_at DESC LIMIT 50`,
      [req.user.id]
    )).rows;
    res.json({ requests: rows });
  } catch (err) {
    console.error('[attendance/leave mine]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /leave/inbox â€” HT: school's leave requests
router.get('/leave/inbox', authenticateToken, requireActiveSubscription, async (req, res) => {
  try {
    if (!htOnly(req, res)) return;
    const rows = (await pool.query(
      `SELECT lr.*, t.name AS teacher_name, t.email AS teacher_email, d.name AS decided_by_name
       FROM leave_requests lr
       JOIN users t ON t.id = lr.teacher_id
       LEFT JOIN users d ON d.id = lr.decided_by
       WHERE lr.school_id = $1
       ORDER BY (lr.status = 'pending' OR lr.status = 'explanation') DESC, lr.created_at DESC
       LIMIT 100`,
      [req.user.school_id]
    )).rows;
    const todayStr = today();
    for (const r of rows) {
      try { r.ai = await analyzeLeaveRequest(r, todayStr); } catch { r.ai = null; }
    }
    res.json({ requests: rows });
  } catch (err) {
    console.error('[attendance/leave inbox]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /leave/:id/decide â€” HT: { action: 'approved'|'rejected'|'explanation', note }
router.post('/leave/:id/decide', authenticateToken, requireActiveSubscription, async (req, res) => {
  try {
    if (!htOnly(req, res)) return;
    const action = String(req.body.action || '');
    if (!['approved', 'rejected', 'explanation'].includes(action)) {
      return res.status(400).json({ error: "action must be 'approved', 'rejected' or 'explanation'." });
    }
    const lr = (await pool.query(
      'SELECT * FROM leave_requests WHERE id = $1 AND school_id = $2', [req.params.id, req.user.school_id]
    )).rows[0];
    if (!lr) return res.status(404).json({ error: 'Leave request not found.' });
    const note = (req.body.note || '').slice(0, 1000);
    if (action === 'explanation' && !note) return res.status(400).json({ error: 'A note is required when asking for an explanation.' });

    const messages = Array.isArray(lr.messages) ? lr.messages : [];
    messages.push({ by: 'head_teacher', text: note || action, at: new Date().toISOString() });
    const status = action === 'explanation' ? 'explanation' : action;
    await pool.query(
      `UPDATE leave_requests SET status = $1, decided_by = $2, decided_at = NOW(), messages = $3, updated_at = NOW()
       WHERE id = $4`,
      [status, req.user.id, JSON.stringify(messages), lr.id]
    );
    const titles = { approved: 'Leave request approved', rejected: 'Leave request rejected', explanation: 'Head teacher asked for an explanation' };
    insertUserNotification({
      userId: lr.teacher_id,
      type: 'leave_decision',
      title: titles[action],
      body: `${lr.from_date} â†’ ${lr.to_date}${note ? `: ${note}` : ''}`,
      payload: { url: '/teacher/dashboard?tab=leave', leave_id: lr.id },
    }).catch(() => {});
    res.json({ ok: true, status });
  } catch (err) {
    console.error('[attendance/leave decide]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /leave/:id/reply â€” teacher answers an explanation request { message }
router.post('/leave/:id/reply', authenticateToken, requireRole('teacher', 'head_teacher'), async (req, res) => {
  try {
    const lr = (await pool.query(
      'SELECT * FROM leave_requests WHERE id = $1 AND teacher_id = $2', [req.params.id, req.user.id]
    )).rows[0];
    if (!lr) return res.status(404).json({ error: 'Leave request not found.' });
    const message = (req.body.message || '').trim().slice(0, 2000);
    if (!message) return res.status(400).json({ error: 'A message is required.' });
    const messages = Array.isArray(lr.messages) ? lr.messages : [];
    messages.push({ by: 'teacher', text: message, at: new Date().toISOString() });
    await pool.query(
      `UPDATE leave_requests SET status = 'pending', messages = $1, updated_at = NOW() WHERE id = $2`,
      [JSON.stringify(messages), lr.id]
    );
    if (lr.decided_by) {
      insertUserNotification({
        userId: lr.decided_by,
        type: 'leave_reply',
        title: `${req.user.name || 'Teacher'} replied on a leave request`,
        body: message.slice(0, 300),
        payload: { url: '/head-teacher/dashboard?tab=attendance', leave_id: lr.id },
      }).catch(() => {});
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[attendance/leave reply]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
