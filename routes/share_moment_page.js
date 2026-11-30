const express = require('express');
const pool = require('../db');
const {
  loadSharedMoment,
  renderShareMomentHtml,
  sendPreviewImageFile,
  apiPublicBase,
  frontendBase,
} = require('../lib/classMomentSharePage');

const router = express.Router();

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Teacher profile share page — og tags so WhatsApp/Telegram show a rich preview, then redirect to the app. */
router.get('/teacher/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).send('Invalid link.');
  try {
    const r = await pool.query(
      `SELECT u.id, u.name, u.role, u.avatar_url, u.district,
              s.name AS school_name, u.school_name_text,
              ap.current_occupation, ap.favorite_subject
       FROM users u
       LEFT JOIN schools s ON s.id = u.school_id
       LEFT JOIN alumni_profiles ap ON ap.user_id = u.id
       WHERE u.id = $1 AND u.role IN ('teacher','head_teacher','alumni')`,
      [id]
    );
    if (!r.rows.length) return res.status(404).send('Teacher not found.');
    const p = r.rows[0];
    const school = p.school_name || p.school_name_text;
    const roleLabel = p.role === 'head_teacher' ? 'Head Teacher' : p.role === 'alumni' ? 'UClass Alumni' : 'Teacher';
    const title = `${p.name} — ${roleLabel}${school ? ` at ${school}` : ''}`;
    const bits = [p.favorite_subject && `Teaches ${p.favorite_subject}`, p.current_occupation, p.district]
      .filter(Boolean);
    const description = bits.length
      ? `${bits.join(' · ')} — View profile on UClass.`
      : `View ${p.name}'s profile on UClass.`;
    const appUrl = `${frontendBase()}/teacher/${id}`;
    const ogImage = p.avatar_url
      ? (p.avatar_url.startsWith('http') ? p.avatar_url : `${apiPublicBase()}${p.avatar_url.startsWith('/') ? '' : '/'}${p.avatar_url}`)
      : `${frontendBase()}/icon.svg`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <link rel="canonical" href="${escapeHtml(appUrl)}" />
  <meta property="og:type" content="profile" />
  <meta property="og:site_name" content="UClass" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:url" content="${escapeHtml(appUrl)}" />
  <meta property="og:image" content="${escapeHtml(ogImage)}" />
  <meta property="og:image:secure_url" content="${escapeHtml(ogImage)}" />
  <meta name="twitter:card" content="summary" />
  <meta name="twitter:title" content="${escapeHtml(title)}" />
  <meta name="twitter:description" content="${escapeHtml(description)}" />
  <meta name="twitter:image" content="${escapeHtml(ogImage)}" />
  <meta http-equiv="refresh" content="0;url=${escapeHtml(appUrl)}" />
  <style>
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 2rem auto; padding: 0 1rem; text-align: center; }
    img.avatar { width: 120px; height: 120px; border-radius: 50%; object-fit: cover; }
    a { color: #128c7e; }
  </style>
</head>
<body>
  <p><img class="avatar" src="${escapeHtml(ogImage)}" alt="" /></p>
  <p><strong>${escapeHtml(title)}</strong></p>
  <p>${escapeHtml(description)}</p>
  <p><a href="${escapeHtml(appUrl)}">Open profile in UClass →</a></p>
</body>
</html>`);
  } catch (err) {
    console.error('[share/teacher]', err);
    res.status(500).send('Could not load this profile.');
  }
});

/** Direct image bytes for og:image (first class photo in the post). */
router.get('/moment/:token/preview.jpg', async (req, res) => {
  const token = String(req.params.token || '').trim();
  if (!token || token.length < 16) {
    return res.status(400).send('Invalid link.');
  }
  try {
    const moment = await loadSharedMoment(token);
    if (!moment) return res.status(404).send('Not found.');
    return sendPreviewImageFile(moment, res);
  } catch (err) {
    console.error('[share/moment/preview.jpg]', err);
    return res.status(500).send('Error.');
  }
});

/** Public HTML for WhatsApp / Facebook link previews (og:image). */
router.get('/moment/:token', async (req, res) => {
  const token = String(req.params.token || '').trim();
  if (!token || token.length < 16) {
    return res.status(400).send('Invalid link.');
  }
  try {
    const moment = await loadSharedMoment(token);
    if (!moment) {
      return res.status(404).send('This link has expired or was removed.');
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(renderShareMomentHtml(moment, token));
  } catch (err) {
    console.error('[share/moment]', err);
    res.status(500).send('Could not load this moment.');
  }
});

module.exports = router;
