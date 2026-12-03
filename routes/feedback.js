const express = require('express');
const pool = require('../db');
const { authenticateToken } = require('../middleware/auth');

const router = express.Router();

async function ensureFeedbackTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS feedback_reviews (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      role VARCHAR(30) NOT NULL,
      message TEXT NOT NULL,
      approved BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_reviews_created ON feedback_reviews(created_at DESC);
  `).catch((e) => console.error('[feedback] table ensure:', e.message));
}
ensureFeedbackTable();

const FEEDBACK_ROLES = ['student', 'teacher', 'head_teacher'];

// Has the signed-in user already left feedback? (drives the popup)
router.get('/mine', authenticateToken, async (req, res) => {
  try {
    if (!FEEDBACK_ROLES.includes(req.user.role)) {
      return res.json({ submitted: true, review: null });
    }
    const r = await pool.query(
      'SELECT id, message, created_at FROM feedback_reviews WHERE user_id = $1',
      [req.user.id]
    );
    res.json({ submitted: r.rows.length > 0, review: r.rows[0] || null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Submit / update my feedback
router.post('/', authenticateToken, async (req, res) => {
  try {
    if (!FEEDBACK_ROLES.includes(req.user.role)) {
      return res.status(403).json({ error: 'Only students and teachers can send feedback.' });
    }
    const message = String(req.body?.message || '').trim();
    if (message.length < 5) {
      return res.status(400).json({ error: 'Please write a little more (at least 5 characters).' });
    }
    if (message.length > 600) {
      return res.status(400).json({ error: 'Message is too long (max 600 characters).' });
    }
    const r = await pool.query(
      `INSERT INTO feedback_reviews (user_id, role, message)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET message = EXCLUDED.message, created_at = NOW()
       RETURNING id, message, created_at`,
      [req.user.id, req.user.role, message]
    );
    res.json({ ok: true, review: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Public reviews for the landing-page marquee
router.get('/public', async (_req, res) => {
  try {
    const r = await pool.query(
      `SELECT f.id, f.role, f.message, f.created_at,
              u.name,
              up.avatar_path,
              s.name AS school_name,
              (SELECT c.name FROM class_members cm
                 JOIN classes c ON c.id = cm.class_id
                WHERE cm.student_id = u.id
                ORDER BY cm.id DESC LIMIT 1) AS class_name
         FROM feedback_reviews f
         JOIN users u ON u.id = f.user_id
         LEFT JOIN user_profiles up ON up.user_id = u.id
         LEFT JOIN schools s ON s.id = u.school_id
        WHERE f.approved = TRUE
        ORDER BY f.created_at DESC
        LIMIT 60`
    );
    res.json({ reviews: r.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
