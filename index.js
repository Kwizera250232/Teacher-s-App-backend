const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ override: true });

const authRoutes = require('./routes/auth');
const classRoutes = require('./routes/classes');
const noteRoutes = require('./routes/notes');
const homeworkRoutes = require('./routes/homework');
const lessonRoutes = require('./routes/lessons');
const quizRoutes = require('./routes/quizzes');
const contentRoutes = require('./routes/content');
const adminRoutes = require('./routes/admin');
const studentNotesRoutes = require('./routes/student_notes');
const leaderboardRoutes = require('./routes/leaderboard');
const inyandikoRoutes = require('./routes/inyandiko');
const studentSharesRoutes = require('./routes/student_shares');
const compositionStatusRoutes = require('./routes/composition_status');
const catMarksRoutes = require('./routes/cat_marks');
const classroomFeedRoutes = require('./routes/classroom_feed');
const parentPortalRoutes = require('./routes/parent_portal');
const parentHubRoutes = require('./routes/parent_hub');
const donateRoutes = require('./routes/donate');
const { ensureFeedTables } = require('./lib/feedSchema');

const downloadRoutes = require('./routes/download');
const aiRoutes = require('./routes/ai');
const textbookRoutes = require('./routes/textbooks');
const profileRoutes = require('./routes/profile');
const messageRoutes = require('./routes/messages');

const app = express();

// Trust Nginx reverse proxy (needed for express-rate-limit behind proxy)
app.set('trust proxy', 1);

// Security headers
app.use(helmet());
app.use(helmet.contentSecurityPolicy({
  directives: {
    defaultSrc: ["'self'"],
    imgSrc: ["'self'", 'data:', 'blob:'],
    scriptSrc: ["'self'"],
  },
  reportOnly: true, // log only, don't block (API server; no HTML served)
}));

app.use(cors({
  origin: [
    'https://umunsi.com',
    'https://www.umunsi.com',
    'https://student.umunsi.com',
    'https://studentapi.umunsi.com',
    'https://frontend-six-henna-68.vercel.app',
    'http://localhost:3000',
    'http://localhost:5173',
    /\.vercel\.app$/
  ],
  credentials: true,
  maxAge: 86400
}));
app.use(express.json({ limit: '2mb' }));
// gzip JSON responses (no extra dependency — safe on VPS without npm install)
const zlib = require('zlib');
app.use((req, res, next) => {
  if (!/gzip/.test(req.headers['accept-encoding'] || '')) return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    const raw = JSON.stringify(body);
    if (raw.length > 1024) {
      res.set('Content-Type', 'application/json; charset=utf-8');
      res.set('Content-Encoding', 'gzip');
      res.set('Vary', 'Accept-Encoding');
      return res.send(zlib.gzipSync(raw));
    }
    res.set('Content-Type', 'application/json; charset=utf-8');
    return res.send(raw);
  };
  next();
});
// Allow uploads to be embedded in iframes and loaded cross-origin (avatars, PDFs)
app.use('/uploads', (req, res, next) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors *");
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});
const { ensureUploadsRoot } = require('./lib/uploads');
const ensureDirectory = (dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
};
const uploadsRoot = ensureUploadsRoot();
ensureDirectory(path.join(uploadsRoot, 'avatars'));
ensureDirectory(path.join(uploadsRoot, 'msg_images'));
ensureDirectory(path.join(uploadsRoot, 'feed'));
ensureDirectory(path.join(uploadsRoot, 'moments'));

// Serve uploads from Cloudflare R2 edge when available (fast worldwide),
// falling back to local disk and queueing a background R2 upload.
const r2 = require('./lib/r2');
app.use('/uploads', r2.r2Redirect((rel) => path.join(uploadsRoot, rel)));
app.use('/uploads', express.static(uploadsRoot, { maxAge: '30d', immutable: true })); // filenames are unique — cache hard
app.use('/uploads/avatars', express.static(path.join(uploadsRoot, 'avatars')));
app.use('/uploads/msg_images', express.static(path.join(uploadsRoot, 'msg_images')));

// Proxy download route for stamping headers
app.use('/download', downloadRoutes);

app.use('/api/auth', authRoutes);
app.use('/api/classes', require('./lib/classPaymentGate'));
app.use('/api/classes', require('./routes/class_payments'));
app.use('/api/classes', classRoutes);
app.use('/api/classes', require('./routes/class_points'));
app.use('/api/classes', require('./routes/coaching'));
app.use('/api/classes', require('./routes/class_group_quizzes'));
app.use('/api/classes', require('./routes/achievements'));
app.use('/api/classes', require('./routes/quiz_reflections'));
app.use('/api/classes', noteRoutes);
app.use('/api/classes', homeworkRoutes);
app.use('/api/classes', lessonRoutes);
app.use('/api/classes', quizRoutes);
app.use('/api/classes', contentRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/school', adminRoutes);
app.use('/api/student', studentNotesRoutes);
app.use('/api/student/quiz-reports', require('./routes/student_quiz_reports'));
app.use('/api/classes', leaderboardRoutes);
app.use('/api/classes', inyandikoRoutes);
app.use('/api/catmarks', catMarksRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/textbooks', textbookRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/student-shares', studentSharesRoutes);
app.use('/api/composition-status', compositionStatusRoutes);
app.use('/api/classroom-feed', classroomFeedRoutes);
app.use('/api/class-moments', require('./routes/class_moments'));
app.use('/api/presence', require('./routes/presence'));
app.use('/api/attendance', require('./routes/attendance'));
app.use('/api/public', require('./routes/public_moments'));
app.use('/api/public/quizzes', require('./routes/public_quizzes'));
app.use('/api/guest', require('./routes/guest'));
app.use('/api/quiz-teacher-shares', require('./routes/quiz_teacher_shares'));
app.use('/api/note-teacher-shares', require('./routes/note_teacher_shares'));
app.use('/share', require('./routes/share_moment_page'));
app.use('/api/parent', parentPortalRoutes);
app.use('/api/parent', parentHubRoutes);
app.use('/api/staff', require('./routes/staff_notifications'));
app.use('/api/donate', donateRoutes);
app.use('/api/teacher', require('./routes/teacher_earnings'));
app.use('/api/teachers', require('./routes/teacher_directory'));
app.use('/api/teacher-library', require('./routes/teacher_library'));
app.use('/api/teacher-calls', require('./routes/teacher_calls'));
app.use('/api/hooks', require('./routes/hooks'));
app.use('/api/mail', require('./routes/mail'));
app.use('/api/alumni', require('./routes/alumni'));
app.use('/api/alumni', require('./routes/alumni-compositions'));
app.use('/api/alumni', require('./routes/alumni-social'));
app.use('/api/dean-ai', require('./routes/dean-ai'));
app.use('/api/ai-revision', require('./routes/ai-revision'));
app.use('/api/past-papers', require('./routes/past-papers'));
app.use('/api/education-hub', require('./routes/education-hub'));
app.use('/api/classes', require('./routes/weekly_quiz_reports'));
app.use('/api/classes', require('./routes/ai_quiz_generator'));
app.use('/api/lesson-plan', require('./routes/lesson_plan_pay'));
app.use('/api/teacher-notes', require('./routes/teacher_notes'));
app.use('/api/feedback', require('./routes/feedback'));
app.use('/api/report-cards', require('./routes/report_cards'));

// Serve avatars
app.use('/uploads/avatars', express.static(require('path').join(__dirname, 'uploads/avatars')));
app.use('/uploads/msg_images', express.static(require('path').join(__dirname, 'uploads/msg_images')));

app.use('/api/pwa', require('./routes/pwa_push'));
app.use('/api/mbaza', require('./routes/mbaza'));
app.use('/api/mfasha', require('./routes/mfasha'));
app.use('/api/speaking', require('./routes/speaking'));

// PWA install tracking (public, no auth)
app.post('/api/pwa/install', async (req, res) => {
  try {
    const pool = require('./db');
    const ua = (req.body && req.body.user_agent) ? String(req.body.user_agent).slice(0, 500) : null;
    await pool.query('INSERT INTO pwa_installs (user_agent) VALUES ($1)', [ua]);
    res.json({ ok: true });
  } catch {
    res.json({ ok: false });
  }
});

app.get('/api/health', (req, res) => {
  let build = process.env.BUILD_ID || null;
  if (!build) {
    try {
      build = require('fs').readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim();
    } catch {
      build = null;
    }
  }
  res.json({
    status: 'ok',
    build,
    features: {
      quiz_teacher_shares: true,
      note_teacher_shares: true,
      student_leaderboard_privacy: true,
      login_email_edu: true,
      web_push: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY),
      classroom_points: true,
      group_quizzes: true,
      my_groups: true,
      student_achievements: true,
      alumni: true,
      report_cards: true,
    },
  });
});

// Student web UI (built React app) — https://studentapi.umunsi.com/app/
const studentUiDist = path.join(__dirname, 'student-web-dist');
const STUDENT_WEB_HOSTS = new Set(['student.umunsi.com', 'www.student.umunsi.com']);

function isStudentWebHost(hostname) {
  return STUDENT_WEB_HOSTS.has(String(hostname || '').toLowerCase());
}

if (fs.existsSync(studentUiDist)) {
  app.use('/app', express.static(studentUiDist, { index: 'index.html', maxAge: '1h' }));
  // Express 5: named wildcard (not /app/*)
  app.get('/app/{*splat}', (req, res) => {
    res.sendFile(path.join(studentUiDist, 'index.html'));
  });

  // student.umunsi.com on VPS (DNS → 93.127.186.217): serve SPA at /, not only /app/
  app.use((req, res, next) => {
    if (!isStudentWebHost(req.hostname)) return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const rel = req.path === '/' ? 'index.html' : req.path.replace(/^\//, '');
    if (rel.includes('..')) return res.status(400).end();
    const filePath = path.join(studentUiDist, rel);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return res.sendFile(filePath);
    }
    return res.sendFile(path.join(studentUiDist, 'index.html'));
  });

  app.get('/', (req, res, next) => {
    const host = String(req.hostname || '');
    if (host.includes('studentapi.') && !req.path.startsWith('/api')) {
      return res.redirect(302, '/app/');
    }
    return next();
  });
}

// Central error handler — never leak internal error details to clients
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (
    err &&
    (err.code === 'LIMIT_FILE_SIZE' ||
      err.name === 'MulterError' ||
      /file too large/i.test(String(err.message)))
  ) {
    return res.status(413).json({
      error: 'File is too large. Maximum upload is 50MB — try a smaller photo or compress the image.',
    });
  }
  if (err && err.message && err.message.toLowerCase().includes('invalid file type')) {
    return res.status(400).json({ error: err.message });
  }
  console.error('[UNHANDLED]', err);
  res.status(500).json({ error: 'Internal server error.' });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  ensureFeedTables().catch((e) => console.error('[startup] feed schema:', e.message));
  require('./lib/classPointsSchema').ensureClassPointsSchema().catch((e) => console.error('[startup] class points schema:', e.message));
  require('./lib/classGroupQuizzesSchema').ensureClassGroupQuizzesSchema().catch((e) => console.error('[startup] group quizzes schema:', e.message));
  require('./lib/quizSoloRelease').ensureQuizSoloReleaseSchema().catch((e) => console.error('[startup] quiz solo release schema:', e.message));
  require('./lib/achievementsSchema').ensureAchievementsSchema().catch((e) => console.error('[startup] achievements schema:', e.message));
  require('./lib/alumniSchema').ensureAlumniSchema(require('./db')).catch((e) => console.error('[startup] alumni schema:', e.message));
  require('./lib/classPaymentsSchema').ensureClassPaymentsSchema().catch((e) => console.error('[startup] class payments schema:', e.message));
  require('./lib/reportCardSchema').ensureReportCardTables().catch((e) => console.error('[startup] report cards schema:', e.message));
  require('./lib/subscription').ensureSubscriptionSchema().catch((e) => console.error('[startup] subscription schema:', e.message));
  const pool = require('./db');
  const { migrateSchoolLoginDomains } = require('./lib/schoolDomain');
  migrateSchoolLoginDomains(pool).catch((e) => console.error('[startup] school login domains:', e.message));
  // One-time cleanup: remove duplicate quiz attempts, keeping only the best score
  pool.query(`
    DELETE FROM quiz_attempts
    WHERE id NOT IN (
      SELECT DISTINCT ON (quiz_id, student_id) id
      FROM quiz_attempts
      ORDER BY quiz_id, student_id, score DESC, attempted_at ASC
    )
  `).then(r => {
    if (r.rowCount > 0) console.log(`[cleanup] Removed ${r.rowCount} duplicate quiz attempt(s).`);
  }).catch(e => console.error('[cleanup] Error removing duplicate quiz attempts:', e.message));
});
