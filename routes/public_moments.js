const express = require('express');
const pool = require('../db');
const { ensureClassMomentSharesSchema, sharePreviewFromMoment } = require('../lib/classMomentShares');

const router = express.Router();

router.get('/moments/:token', async (req, res) => {
  const token = String(req.params.token || '').trim();
  if (!token || token.length < 16) {
    return res.status(400).json({ error: 'Invalid link.' });
  }
  try {
    await ensureClassMomentSharesSchema();
    const row = await pool.query(
      `SELECT s.share_token, s.created_at AS shared_at, sh.name AS sharer_name,
              m.*, u.name AS teacher_name, c.name AS class_name,
              COALESCE(
                (SELECT json_agg(json_build_object(
                  'id', i.id, 'file_path', i.file_path, 'sort_order', i.sort_order
                ) ORDER BY i.sort_order, i.id)
                 FROM class_moment_images i WHERE i.moment_id = m.id),
                '[]'::json
              ) AS images
       FROM class_moment_shares s
       JOIN class_moments m ON m.id = s.moment_id
       JOIN users u ON u.id = m.teacher_id
       JOIN classes c ON c.id = m.class_id
       JOIN users sh ON sh.id = s.sharer_id
       WHERE s.share_token = $1
       LIMIT 1`,
      [token]
    );
    if (!row.rows.length) return res.status(404).json({ error: 'This link has expired or was removed.' });
    const moment = row.rows[0];
    const { apiPublicBase } = require('../lib/classMomentMediaUrl');
    const preview = sharePreviewFromMoment(moment, apiPublicBase(), token);
    res.json({
      share_token: token,
      shared_at: moment.shared_at,
      sharer_name: moment.sharer_name,
      moment_id: moment.id,
      class_name: moment.class_name,
      teacher_name: moment.teacher_name,
      published_at: moment.published_at,
      ...preview,
      images: moment.images,
      photo_count: preview.preview_images?.length || 0,
    });
  } catch (err) {
    console.error('[public/moments]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /api/public/teachers/:id — shareable public teacher profile (no login).
// Safe fields only: no email, phone, or private data.
router.get('/teachers/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Invalid profile.' });
  try {
    const r = await pool.query(
      `SELECT u.id, u.name, u.role, u.avatar_url, u.district, u.sector, u.created_at,
              s.name AS school_name, u.school_name_text,
              ap.bio, ap.current_occupation, ap.personal_motto, ap.skills, ap.favorite_subject
       FROM users u
       LEFT JOIN schools s ON s.id = u.school_id
       LEFT JOIN alumni_profiles ap ON ap.user_id = u.id
       WHERE u.id = $1 AND u.role IN ('teacher','head_teacher','alumni')`,
      [id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Teacher not found.' });
    const p = r.rows[0];
    const [classes, students, quizzes, articles] = await Promise.all([
      pool.query('SELECT COUNT(*) FROM classes WHERE teacher_id=$1', [id]),
      pool.query('SELECT COUNT(DISTINCT cm.student_id) FROM class_members cm JOIN classes c ON c.id=cm.class_id WHERE c.teacher_id=$1', [id]),
      pool.query('SELECT COUNT(*) FROM quizzes q JOIN classes c ON c.id=q.class_id WHERE c.teacher_id=$1', [id]),
      pool.query("SELECT COUNT(*) FROM alumni_compositions WHERE author_id=$1 AND status='published'", [id]).catch(() => ({ rows: [{ count: 0 }] })),
    ]);
    res.set('Cache-Control', 'public, max-age=120');
    res.json({
      id: p.id,
      name: p.name,
      role: p.role,
      avatar_url: p.avatar_url,
      district: p.district,
      sector: p.sector,
      school_name: p.school_name || p.school_name_text || null,
      bio: p.bio,
      current_occupation: p.current_occupation,
      personal_motto: p.personal_motto,
      skills: p.skills || [],
      favorite_subject: p.favorite_subject,
      member_since: p.created_at,
      stats: {
        classes: parseInt(classes.rows[0].count, 10),
        students: parseInt(students.rows[0].count, 10),
        quizzes: parseInt(quizzes.rows[0].count, 10),
        articles: parseInt(articles.rows[0].count, 10),
      },
    });
  } catch (err) {
    console.error('[public/teachers]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /api/public/stats — live platform counters for the landing page
// (teachers, students, app installs). Counts only — no personal data.
router.get('/stats', async (req, res) => {
  try {
    const [teachers, students, installs, schools, classes] = await Promise.all([
      pool.query("SELECT COUNT(*) FROM users WHERE role IN ('teacher','head_teacher') AND is_approved=TRUE"),
      pool.query("SELECT COUNT(*) FROM users WHERE role='student'"),
      pool.query('SELECT COUNT(*) FROM pwa_installs').catch(() => ({ rows: [{ count: 0 }] })),
      pool.query('SELECT COUNT(*) FROM schools').catch(() => ({ rows: [{ count: 0 }] })),
      pool.query('SELECT COUNT(*) FROM classes').catch(() => ({ rows: [{ count: 0 }] })),
    ]);
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      teachers: parseInt(teachers.rows[0].count, 10),
      students: parseInt(students.rows[0].count, 10),
      installs: parseInt(installs.rows[0].count, 10),
      schools: parseInt(schools.rows[0].count, 10),
      classes: parseInt(classes.rows[0].count, 10),
    });
  } catch (err) {
    console.error('[public/stats]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
