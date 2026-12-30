const express = require('express');
const path = require('path');
const pool = require('../db');
const { authenticateToken } = require('../middleware/auth');
const { userCanManageClass, userCanAccessClass } = require('../lib/classAccess');
const { ensureClassMomentsSchema } = require('../lib/classMomentsSchema');
const { momentPhotosMiddleware } = require('../lib/momentUpload');
const { notifyClassMomentPublished, notifySchoolMomentPublished } = require('../lib/classMomentNotify');
const {
  attachReactionsToMoments,
  setMomentReaction,
  momentIdNum,
} = require('../lib/classMomentReactions');
const { classIdsForUser } = require('../lib/classMomentsAccess');
const { discoverMomentsForUser, resolveSchoolIdForUser } = require('../lib/classMomentsDiscover');
const { getSchoolSubscription } = require('../lib/subscription');
const {
  ensureClassMomentSharesSchema,
  newShareToken,
  sharePreviewFromMoment,
} = require('../lib/classMomentShares');

const REACT_ROLES = new Set(['student', 'teacher', 'head_teacher', 'parent', 'admin']);

const router = express.Router();

ensureClassMomentsSchema().catch((e) => console.error('[class_moments] schema:', e.message));

function momentSelectSql(extraWhere = '', extraParams = []) {
  return {
    sql: `
      SELECT m.*,
             u.name AS teacher_name,
             u.email AS teacher_email,
             u.role AS teacher_role,
             COALESCE(u.avatar_url, u.avatar_path, p.avatar_path) AS teacher_avatar_path,
             c.name AS class_name,
             (SELECT COUNT(*)::int FROM class_moment_reads r
              WHERE r.moment_id = m.id) AS seen_count,
             COALESCE(
               (SELECT json_agg(json_build_object(
                 'id', i.id,
                 'file_path', i.file_path,
                 'sort_order', i.sort_order
               ) ORDER BY i.sort_order, i.id)
                FROM class_moment_images i WHERE i.moment_id = m.id),
               '[]'::json
             ) AS images,
             (SELECT COUNT(*)::int FROM class_moment_comments cc
              WHERE cc.moment_id = m.id) AS comment_count
      FROM class_moments m
      JOIN users u ON u.id = m.teacher_id
      LEFT JOIN classes c ON c.id = m.class_id
      LEFT JOIN user_profiles p ON p.user_id = u.id
      ${extraWhere}
      ORDER BY m.published_at DESC
    `,
    params: extraParams,
  };
}

/** Read access: class moments need class access; school-wide moments need same school. */
async function userCanSeeMoment(user, moment) {
  if (moment.school_wide) {
    const sid = await resolveSchoolIdForUser(user);
    return { ok: !!sid && sid === moment.school_id };
  }
  return userCanAccessClass(user, moment.class_id);
}

ensureClassMomentSharesSchema().catch((e) => console.error('[class_moment_shares] schema:', e.message));

/** GET featured preview for home cards */
router.get('/preview', authenticateToken, async (req, res) => {
  try {
    const classIds = await classIdsForUser(req.user);
    const schoolId = await resolveSchoolIdForUser(req.user);
    if (!classIds.length && !schoolId) {
      return res.json({ today_count: 0, latest: null, unread: 0 });
    }
    const scope = 'WHERE (m.class_id = ANY($1::int[]) OR (m.school_wide AND m.school_id = $2))';
    const scopeParams = [classIds, schoolId];
    const today = await pool.query(
      `SELECT COUNT(*)::int AS n FROM class_moments m
       ${scope} AND m.published_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC')`,
      scopeParams
    );
    const latestQ = momentSelectSql(scope, scopeParams);
    const latest = await pool.query(`${latestQ.sql} LIMIT 1`, scopeParams);

    let unread = 0;
    if (req.user.role === 'student') {
      const ur = await pool.query(
        `SELECT COUNT(*)::int AS n FROM class_moments m
         ${scope}
           AND NOT EXISTS (
             SELECT 1 FROM class_moment_reads r
             WHERE r.moment_id = m.id AND r.user_id = $3
           )`,
        [classIds, schoolId, req.user.id]
      );
      unread = ur.rows[0]?.n || 0;
    } else if (req.user.role === 'parent') {
      const ur = await pool.query(
        `SELECT COUNT(*)::int AS n FROM parent_notifications
         WHERE parent_id = $1 AND type = 'class_moment' AND is_read = FALSE`,
        [req.user.id]
      );
      unread = ur.rows[0]?.n || 0;
    }

    res.json({
      today_count: today.rows[0]?.n || 0,
      latest: latest.rows[0] || null,
      unread,
    });
  } catch (err) {
    console.error('[class_moments/preview]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** GET feed (student / parent / staff read) */
router.get('/feed', authenticateToken, async (req, res) => {
  try {
    let classIds = await classIdsForUser(req.user);
    const schoolId = await resolveSchoolIdForUser(req.user);
    if (!classIds.length && !schoolId) return res.json([]);

    const filterClassId = parseInt(req.query.class_id, 10);
    if (filterClassId && classIds.includes(filterClassId)) {
      classIds = [filterClassId];
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 40, 1), 80);
    const scope = 'WHERE (m.class_id = ANY($1::int[]) OR (m.school_wide AND m.school_id = $2))';
    const q = momentSelectSql(scope, [classIds, schoolId]);
    const rows = await pool.query(`${q.sql} LIMIT ${limit}`, [classIds, schoolId]);
    const withReactions = await attachReactionsToMoments(rows.rows, req.user.id);
    res.json(withReactions);
  } catch (err) {
    console.error('[class_moments/feed]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** GET moments from other classes in your school */
router.get('/discover', authenticateToken, async (req, res) => {
  try {
    const { school_id: schoolId, items } = await discoverMomentsForUser(req.user);
    const withReactions = await attachReactionsToMoments(items, req.user.id);
    res.json({ school_id: schoolId, items: withReactions });
  } catch (err) {
    console.error('[class_moments/discover]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** GET recent social shares in your school (in-app preview cards) */
router.get('/shared-feed', authenticateToken, async (req, res) => {
  try {
    await ensureClassMomentSharesSchema();
    const { resolveSchoolIdForUser } = require('../lib/classMomentsDiscover');
    const schoolId = await resolveSchoolIdForUser(req.user);
    if (!schoolId) return res.json([]);

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 40);
    const rows = await pool.query(
      `SELECT s.id AS share_id, s.share_token, s.channel, s.created_at AS shared_at,
              s.sharer_id, sh.name AS sharer_name, COALESCE(sh.avatar_url, sh.avatar_path, p.avatar_path) AS sharer_avatar_path,
              m.id AS moment_id, m.description, m.published_at, m.class_id,
              c.name AS class_name, u.name AS teacher_name,
              COALESCE(
                (SELECT json_agg(json_build_object(
                  'id', i.id, 'file_path', i.file_path, 'sort_order', i.sort_order
                ) ORDER BY i.sort_order, i.id)
                 FROM class_moment_images i WHERE i.moment_id = m.id),
                '[]'::json
              ) AS images
       FROM class_moment_shares s
       JOIN class_moments m ON m.id = s.moment_id
       LEFT JOIN classes c ON c.id = m.class_id
       JOIN users u ON u.id = m.teacher_id
       JOIN users sh ON sh.id = s.sharer_id
       LEFT JOIN user_profiles p ON p.user_id = sh.id
       LEFT JOIN users tc ON tc.id = c.teacher_id
       WHERE COALESCE(m.school_id, tc.school_id) = $1
       ORDER BY s.created_at DESC
       LIMIT ${limit}`,
      [schoolId]
    );
    res.json(rows.rows);
  } catch (err) {
    console.error('[class_moments/shared-feed]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** POST like / emoji reaction (all roles with class access) */
router.post('/:id/react', authenticateToken, async (req, res) => {
  const momentId = momentIdNum(req.params.id);
  if (!momentId) return res.status(400).json({ error: 'Invalid moment.' });
  if (!REACT_ROLES.has(req.user.role)) {
    return res.status(403).json({ error: 'Reactions are not available for your account.' });
  }
  try {
    await ensureClassMomentsSchema();
    const row = await pool.query('SELECT id, class_id, school_wide, school_id FROM class_moments WHERE id = $1', [momentId]);
    if (!row.rows.length) return res.status(404).json({ error: 'Not found.' });
    const moment = row.rows[0];
    const access = await userCanSeeMoment(req.user, moment);
    if (!access.ok && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    const result = await setMomentReaction({
      momentId,
      userId: req.user.id,
      emoji: req.body?.emoji,
    });
    const [enriched] = await attachReactionsToMoments([{ id: momentId }], req.user.id);
    res.json({ ...result, reactions: enriched?.reactions || { counts: {}, mine: null, people: [], total: 0 } });
  } catch (err) {
    console.error('[class_moments/react]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** POST create share link (social / WhatsApp) */
router.post('/:id/share', authenticateToken, async (req, res) => {
  const momentId = momentIdNum(req.params.id);
  if (!momentId) return res.status(400).json({ error: 'Invalid moment.' });
  try {
    await ensureClassMomentSharesSchema();
    const q = momentSelectSql('WHERE m.id = $1', [momentId]);
    const row = await pool.query(q.sql, [momentId]);
    if (!row.rows.length) return res.status(404).json({ error: 'Not found.' });
    const moment = row.rows[0];
    const access = await userCanSeeMoment(req.user, moment);
    if (!access.ok && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    const token = newShareToken();
    await pool.query(
      `INSERT INTO class_moment_shares (moment_id, sharer_id, share_token, channel)
       VALUES ($1,$2,$3,$4)`,
      [momentId, req.user.id, token, String(req.body?.channel || 'social').slice(0, 40)]
    );
    const { apiPublicBase, frontendBase } = require('../lib/classMomentSharePage');
    const apiBase = apiPublicBase();
    const frontend = frontendBase();
    const appUrl = `${frontend}/share/moment/${token}`;
    const crawlerUrl = `${apiBase}/share/moment/${token}`;
    const preview = sharePreviewFromMoment(moment, apiBase, token);
    res.status(201).json({
      share_url: appUrl,
      app_url: appUrl,
      crawler_url: crawlerUrl,
      share_token: token,
      preview: {
        ...preview,
        teacher_name: moment.teacher_name,
        class_name: moment.class_name,
        sharer_name: req.user.name,
      },
    });
  } catch (err) {
    console.error('[class_moments/share]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/:id', authenticateToken, async (req, res) => {
  const momentId = parseInt(req.params.id, 10);
  if (!momentId) return res.status(400).json({ error: 'Invalid moment.' });
  try {
    const q = momentSelectSql('WHERE m.id = $1', [momentId]);
    const row = await pool.query(q.sql, [momentId]);
    if (!row.rows.length) return res.status(404).json({ error: 'Not found.' });
    const moment = row.rows[0];
    const access = await userCanSeeMoment(req.user, moment);
    if (!access.ok && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    if (req.user.role === 'student') {
      await pool.query(
        `INSERT INTO class_moment_reads (user_id, moment_id) VALUES ($1,$2)
         ON CONFLICT DO NOTHING`,
        [req.user.id, momentId]
      );
    }
    const [enriched] = await attachReactionsToMoments([moment], req.user.id);
    res.json(enriched);
  } catch (err) {
    console.error('[class_moments/get]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** POST publish moment (teacher / HT / admin) */
router.post('/', authenticateToken, momentPhotosMiddleware(), async (req, res) => {
  try {
    const classId = parseInt(req.body.class_id, 10);
    const schoolWide = req.body.school_wide === '1' || req.body.school_wide === 'true' || req.body.school_wide === true;
    const description = String(req.body.description || '').trim();
    if (!classId && !schoolWide) return res.status(400).json({ error: 'Select a class.' });
    if (!description || description.length < 3) {
      return res.status(400).json({ error: 'Write a short description (at least 3 characters).' });
    }
    if (description.length > 2000) {
      return res.status(400).json({ error: 'Description is too long.' });
    }

    let manage = { ok: false, cls: null };
    let schoolName = null;
    if (schoolWide) {
      // School-wide moment — only the head teacher / admin can speak for the whole school
      if (!['head_teacher', 'admin'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Only the head teacher can post to the whole school.' });
      }
      const sid = await resolveSchoolIdForUser(req.user);
      if (!sid) return res.status(400).json({ error: 'Link a school first to post school-wide moments.' });
      req.user.school_id = sid;
      const sub = await getSchoolSubscription(sid);
      if (!sub.active && req.user.role !== 'admin') {
        return res.status(402).json({
          error: 'School-wide posts need an active UCLASS Premium subscription.',
          subscription_required: true,
          subscription: sub,
        });
      }
      const sn = await pool.query('SELECT name FROM schools WHERE id = $1', [sid]);
      schoolName = sn.rows[0]?.name || 'the school';
    } else {
      manage = await userCanManageClass(req.user, classId);
      if (!manage.ok && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'You can only post to classes you teach.' });
      }
    }

    const ins = await pool.query(
      `INSERT INTO class_moments (class_id, teacher_id, description, school_id, school_wide)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [schoolWide ? null : classId, req.user.id, description, schoolWide ? req.user.school_id : null, schoolWide]
    );
    const moment = ins.rows[0];
    const files = req.files || [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const rel = path.join('moments', path.basename(f.path)).replace(/\\/g, '/');
      await pool.query(
        `INSERT INTO class_moment_images (moment_id, file_path, sort_order) VALUES ($1,$2,$3)`,
        [moment.id, rel, i]
      );
    }

    const imageRows = files.map((f, i) => ({
      id: null,
      file_path: path.join('moments', path.basename(f.path)).replace(/\\/g, '/'),
      sort_order: i,
    }));

    const teacherRow = await pool.query(
      `SELECT u.name, COALESCE(u.avatar_url, u.avatar_path, p.avatar_path) AS avatar_path
       FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = $1`,
      [req.user.id]
    );
    const teacherMeta = teacherRow.rows[0] || {};

    const published = {
      ...moment,
      teacher_name: teacherMeta.name || 'Teacher',
      class_name: schoolWide ? null : (manage.cls?.name || ''),
      teacher_avatar_path: teacherMeta.avatar_path || null,
      comment_count: 0,
      images: imageRows,
    };

    const [withReactions] = await attachReactionsToMoments([published], req.user.id);
    res.status(201).json({
      moment: withReactions,
      notified: { queued: true },
    });

    const teacherId = req.user.id;
    const className = manage.cls?.name;
    const schoolId = req.user.school_id;
    setImmediate(async () => {
      try {
        if (schoolWide) {
          await notifySchoolMomentPublished({
            momentId: moment.id,
            schoolId,
            teacherId,
            schoolName,
          });
        } else {
          await notifyClassMomentPublished({
            momentId: moment.id,
            classId,
            teacherId,
            className,
          });
        }
      } catch (notifyErr) {
        console.error('[class_moments/notify]', notifyErr);
      }
    });
  } catch (err) {
    console.error('[class_moments/post]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/:id', authenticateToken, async (req, res) => {
  const momentId = parseInt(req.params.id, 10);
  if (!momentId) return res.status(400).json({ error: 'Invalid moment.' });
  try {
    const row = await pool.query('SELECT * FROM class_moments WHERE id = $1', [momentId]);
    if (!row.rows.length) return res.status(404).json({ error: 'Not found.' });
    const moment = row.rows[0];
    let canDelete = moment.teacher_id === req.user.id || req.user.role === 'admin';
    if (!canDelete && moment.school_wide) {
      const sid = await resolveSchoolIdForUser(req.user);
      canDelete = req.user.role === 'head_teacher' && !!sid && sid === moment.school_id;
    }
    if (!canDelete && !moment.school_wide) {
      const manage = await userCanManageClass(req.user, moment.class_id);
      canDelete = manage.ok;
    }
    if (!canDelete) {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    await pool.query('DELETE FROM class_moments WHERE id = $1', [momentId]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[class_moments/delete]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** GET comments on a moment (anyone who can see the moment) */
router.get('/:id/comments', authenticateToken, async (req, res) => {
  const momentId = momentIdNum(req.params.id);
  if (!momentId) return res.status(400).json({ error: 'Invalid moment.' });
  try {
    const mrow = await pool.query('SELECT id, class_id, school_wide, school_id FROM class_moments WHERE id = $1', [momentId]);
    if (!mrow.rows.length) return res.status(404).json({ error: 'Not found.' });
    const access = await userCanSeeMoment(req.user, mrow.rows[0]);
    if (!access.ok && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    const rows = await pool.query(
      `SELECT cc.id, cc.body, cc.created_at, cc.user_id, cc.parent_id,
              (SELECT COUNT(*)::int FROM class_moment_comment_likes l WHERE l.comment_id = cc.id) AS like_count,
              EXISTS(SELECT 1 FROM class_moment_comment_likes l WHERE l.comment_id = cc.id AND l.user_id = $2) AS liked,
              u.name AS user_name, u.role AS user_role, COALESCE(u.avatar_url, u.avatar_path, p.avatar_path) AS user_avatar_path
       FROM class_moment_comments cc
       JOIN users u ON u.id = cc.user_id
       LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE cc.moment_id = $1
       ORDER BY cc.created_at ASC
       LIMIT 500`,
      [momentId, req.user.id]
    );
    res.json(rows.rows);
  } catch (err) {
    console.error('[class_moments/comments]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** POST a comment (parents, students and staff who can see the moment) */
router.post('/:id/comments', authenticateToken, async (req, res) => {
  const momentId = momentIdNum(req.params.id);
  if (!momentId) return res.status(400).json({ error: 'Invalid moment.' });
  if (!REACT_ROLES.has(req.user.role)) {
    return res.status(403).json({ error: 'Comments are not available for your account.' });
  }
  const body = String(req.body?.body || '').trim();
  if (body.length < 1) return res.status(400).json({ error: 'Write a comment first.' });
  if (body.length > 1000) return res.status(400).json({ error: 'Comment is too long (max 1000 characters).' });
  try {
    const mrow = await pool.query('SELECT id, class_id, school_wide, school_id, teacher_id FROM class_moments WHERE id = $1', [momentId]);
    if (!mrow.rows.length) return res.status(404).json({ error: 'Not found.' });
    const moment = mrow.rows[0];
    const access = await userCanSeeMoment(req.user, moment);
    if (!access.ok && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    // Replies: single level, Facebook-style — a reply to a reply nests under the top comment
    let parentId = momentIdNum(req.body?.parent_id);
    if (parentId) {
      const p = await pool.query(
        'SELECT id, parent_id FROM class_moment_comments WHERE id = $1 AND moment_id = $2',
        [parentId, momentId]
      );
      if (!p.rows.length) return res.status(400).json({ error: 'Comment you are replying to was not found.' });
      parentId = p.rows[0].parent_id || p.rows[0].id;
    }
    const ins = await pool.query(
      `INSERT INTO class_moment_comments (moment_id, user_id, body, parent_id) VALUES ($1,$2,$3,$4) RETURNING *`,
      [momentId, req.user.id, body, parentId]
    );
    const c = { ...ins.rows[0], like_count: 0, liked: false };
    const meta = await pool.query(
      `SELECT u.name AS user_name, u.role AS user_role, COALESCE(u.avatar_url, u.avatar_path, p.avatar_path) AS user_avatar_path
       FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.id = $1`,
      [req.user.id]
    );
    res.status(201).json({ ...c, ...(meta.rows[0] || {}) });
  } catch (err) {
    console.error('[class_moments/comment]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** Like / unlike a comment — anyone who can see the moment */
router.post('/comments/:commentId/like', authenticateToken, async (req, res) => {
  const commentId = parseInt(req.params.commentId, 10);
  if (!commentId) return res.status(400).json({ error: 'Invalid comment.' });
  if (!REACT_ROLES.has(req.user.role)) {
    return res.status(403).json({ error: 'Reactions are not available for your account.' });
  }
  try {
    const row = await pool.query(
      `SELECT cc.id, m.class_id, m.school_wide, m.school_id
       FROM class_moment_comments cc JOIN class_moments m ON m.id = cc.moment_id
       WHERE cc.id = $1`,
      [commentId]
    );
    if (!row.rows.length) return res.status(404).json({ error: 'Not found.' });
    const access = await userCanSeeMoment(req.user, row.rows[0]);
    if (!access.ok && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    const existing = await pool.query(
      'SELECT id FROM class_moment_comment_likes WHERE comment_id = $1 AND user_id = $2',
      [commentId, req.user.id]
    );
    let liked;
    if (existing.rows.length) {
      await pool.query('DELETE FROM class_moment_comment_likes WHERE id = $1', [existing.rows[0].id]);
      liked = false;
    } else {
      await pool.query(
        'INSERT INTO class_moment_comment_likes (comment_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [commentId, req.user.id]
      );
      liked = true;
    }
    const count = await pool.query(
      'SELECT COUNT(*)::int AS n FROM class_moment_comment_likes WHERE comment_id = $1',
      [commentId]
    );
    res.json({ liked, like_count: count.rows[0].n });
  } catch (err) {
    console.error('[class_moments/comment like]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** DELETE a comment — its author, staff who manage the class/school, or admin */
router.delete('/comments/:commentId', authenticateToken, async (req, res) => {
  const commentId = parseInt(req.params.commentId, 10);
  if (!commentId) return res.status(400).json({ error: 'Invalid comment.' });
  try {
    const row = await pool.query(
      `SELECT cc.id, cc.user_id, m.class_id, m.school_wide, m.school_id, m.teacher_id AS moment_owner
       FROM class_moment_comments cc
       JOIN class_moments m ON m.id = cc.moment_id
       WHERE cc.id = $1`,
      [commentId]
    );
    if (!row.rows.length) return res.status(404).json({ error: 'Not found.' });
    const c = row.rows[0];
    let ok = c.user_id === req.user.id || req.user.role === 'admin' || c.moment_owner === req.user.id;
    if (!ok && c.school_wide) {
      const sid = await resolveSchoolIdForUser(req.user);
      ok = req.user.role === 'head_teacher' && !!sid && sid === c.school_id;
    }
    if (!ok && !c.school_wide) {
      const manage = await userCanManageClass(req.user, c.class_id);
      ok = manage.ok;
    }
    if (!ok) return res.status(403).json({ error: 'Forbidden.' });
    await pool.query('DELETE FROM class_moment_comments WHERE id = $1', [commentId]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[class_moments/comment delete]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
