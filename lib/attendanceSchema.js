const pool = require('../db');

/**
 * Attendance, leave requests and student departures.
 *
 * - attendance_sessions / attendance_records: daily student roll per class
 * - staff_attendance: daily staff roll per school (marked by the HT)
 * - leave_requests: teacher -> HT leave workflow (pending/approved/rejected/explanation)
 * - class_members.departed_*: student left for another school (kept for history,
 *   excluded from rosters and counts)
 */
async function ensureAttendanceSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS attendance_sessions (
      id SERIAL PRIMARY KEY,
      class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      attendance_date DATE NOT NULL,
      marked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (class_id, attendance_date)
    );
    CREATE INDEX IF NOT EXISTS idx_attendance_sessions_class_date
      ON attendance_sessions (class_id, attendance_date DESC);

    CREATE TABLE IF NOT EXISTS attendance_records (
      id SERIAL PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES attendance_sessions(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status VARCHAR(12) NOT NULL DEFAULT 'present'
        CHECK (status IN ('present','absent','late','excused')),
      note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (session_id, student_id)
    );
    CREATE INDEX IF NOT EXISTS idx_attendance_records_student
      ON attendance_records (student_id);

    CREATE TABLE IF NOT EXISTS staff_attendance (
      id SERIAL PRIMARY KEY,
      school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
      staff_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      attendance_date DATE NOT NULL,
      status VARCHAR(12) NOT NULL DEFAULT 'present'
        CHECK (status IN ('present','absent','late','excused','leave')),
      note TEXT,
      marked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (school_id, staff_id, attendance_date)
    );
    CREATE INDEX IF NOT EXISTS idx_staff_attendance_school_date
      ON staff_attendance (school_id, attendance_date DESC);

    CREATE TABLE IF NOT EXISTS leave_requests (
      id SERIAL PRIMARY KEY,
      school_id INTEGER REFERENCES schools(id) ON DELETE CASCADE,
      teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      from_date DATE NOT NULL,
      to_date DATE NOT NULL,
      reason TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','approved','rejected','explanation')),
      decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at TIMESTAMPTZ,
      messages JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_leave_requests_school
      ON leave_requests (school_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_leave_requests_teacher
      ON leave_requests (teacher_id, created_at DESC);

    ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS leave_type VARCHAR(40) NOT NULL DEFAULT 'other';
    ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS affected_classes JSONB NOT NULL DEFAULT '[]';

    ALTER TABLE class_members ADD COLUMN IF NOT EXISTS departed_at TIMESTAMPTZ;
    ALTER TABLE class_members ADD COLUMN IF NOT EXISTS departure_destination TEXT;
    ALTER TABLE class_members ADD COLUMN IF NOT EXISTS departure_note TEXT;
    ALTER TABLE class_members ADD COLUMN IF NOT EXISTS departure_marked_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
  `);
}

/**
 * Attendance totals for one student in one class.
 * present + late + excused count as attended; absent counts as missed.
 * Returns { present, total, percent } or nulls when nothing was ever recorded.
 */
async function attendanceTotalsFor(classId, studentId) {
  const row = (await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE r.status IN ('present','late','excused')) AS present,
       COUNT(*) AS total
     FROM attendance_records r
     JOIN attendance_sessions s ON s.id = r.session_id
     WHERE s.class_id = $1 AND r.student_id = $2`,
    [classId, studentId]
  )).rows[0];
  const total = Number(row?.total || 0);
  if (!total) return { present: null, total: null };
  return { present: Number(row.present), total };
}

module.exports = { ensureAttendanceSchema, attendanceTotalsFor };
