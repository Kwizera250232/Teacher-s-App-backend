/**
 * Report Card Generation System — routes mounted at /api/report-cards.
 *
 * School-owned DOCX templates (mid_term / end_term / yearly), field mapping,
 * grading config, reporting periods, bulk generation jobs, validation,
 * approval â†’ publish workflow, student/parent access.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const archiver = require('archiver');
const pool = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { requireActiveSubscription } = require('../lib/subscription');
const { userCanManageClass } = require('../lib/classAccess');
const { analyzeDocx } = require('../lib/docxTemplateAnalysis');
const { mergeDocxPages } = require('../lib/docxEngine');
const { generateReportDocx, reportCardsDir, reportTemplatesDir, safeFileName } = require('../lib/reportGenerator');
const pdfConvert = require('../lib/pdfConvert');
const rd = require('../lib/reportData');
const { auditLog } = require('../lib/reportCardSchema');
const { SCALAR_FIELDS, SUBJECT_FIELDS, TERM_FIELDS } = require('../lib/reportFields');
const { mergeConfig, DEFAULT_CONFIG } = require('../lib/gradingEngine');
const { versionBuffer, loadMappings, activeMappings, resolveTemplateVersion, cardSubjectsForStudent, renderCardForStudent, withCardGrades } = require('../lib/reportRender');
const { seedMappings } = require('../lib/templateMappings');

const router = express.Router();

// Premium gate: writes (template/period/config management, generation,
// approve/publish) need an active school subscription. GETs stay open so
// expired schools keep read/download access and students + parents never
// lose already-published report cards.
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  return authenticateToken(req, res, () => requireActiveSubscription(req, res, next));
});

const REPORT_TYPES = new Set(['mid_term', 'end_term', 'yearly']);
const TEMPLATE_TYPES = new Set([...REPORT_TYPES, 'all']);
const TEMPLATE_LEVELS = new Set(['nursery', 'primary', 'secondary']);
const STAFF = ['teacher', 'head_teacher', 'admin'];

/** A card used for all reports replaces the level's other active cards (switched off, not deleted). */
async function deactivateOtherTemplates(template) {
  await pool.query(
    `UPDATE report_card_templates SET is_active = FALSE, updated_at = NOW()
     WHERE school_id = $1 AND id <> $2 AND is_active AND lower(COALESCE(division,'')) = lower(COALESCE($3,''))`,
    [template.school_id, template.id, template.division]
  );
}

/** Normalise a division/level input â†’ 'nursery'|'primary'|'secondary'|null. */
function normLevel(v) {
  const s = String(v || '').trim().toLowerCase();
  return TEMPLATE_LEVELS.has(s) ? s : null;
}

// ───────────────────────── helpers ─────────────────────────

function schoolIdOf(req) {
  return req.user?.school_id || null;
}

/** HT (own school) or platform admin may manage templates/config/publish. */
function canAdminister(user, schoolId) {
  return user.role === 'admin' || (user.role === 'head_teacher' && user.school_id === schoolId);
}

/** School the user administers; teachers resolve per-class instead. */
async function userSchool(req, res) {
  const sid = schoolIdOf(req);
  if (sid) return sid;
  if (req.query.class_id) return rd.schoolIdForClass(parseInt(req.query.class_id, 10));
  return null;
}

async function getTemplateWithVersion(templateId, versionId) {
  const t = (await pool.query('SELECT * FROM report_card_templates WHERE id = $1', [templateId])).rows[0];
  if (!t) return { template: null };
  let v;
  if (versionId) {
    v = (await pool.query('SELECT * FROM report_template_versions WHERE id = $1 AND template_id = $2', [versionId, templateId])).rows[0];
  } else {
    v = (await pool.query(
      'SELECT * FROM report_template_versions WHERE template_id = $1 AND is_active = TRUE ORDER BY version DESC LIMIT 1', [templateId]
    )).rows[0]
      || (await pool.query('SELECT * FROM report_template_versions WHERE template_id = $1 ORDER BY version DESC LIMIT 1', [templateId])).rows[0];
  }
  return { template: t, version: v || null };
}

/** Classes the user may generate reports for (HT â†’ whole school). */
async function manageableClasses(user) {
  if ((user.role === 'head_teacher' || user.role === 'admin') && user.school_id) {
    return (await pool.query(
      `SELECT c.id, c.name, c.subject, c.class_code, t.name AS teacher_name,
              (SELECT COUNT(*)::int FROM class_members cm WHERE cm.class_id = c.id AND cm.departed_at IS NULL) AS student_count
       FROM classes c JOIN users t ON t.id = c.teacher_id
       WHERE t.school_id = $1 OR c.teacher_id = $2
       ORDER BY c.name`, [user.school_id, user.id]
    )).rows;
  }
  return (await pool.query(
    `SELECT c.id, c.name, c.subject, c.class_code, t.name AS teacher_name,
            (SELECT COUNT(*)::int FROM class_members cm WHERE cm.class_id = c.id AND cm.departed_at IS NULL) AS student_count
     FROM classes c JOIN users t ON t.id = c.teacher_id
     WHERE c.teacher_id = $1 OR EXISTS (SELECT 1 FROM class_co_teachers ct WHERE ct.class_id = c.id AND ct.teacher_id = $1)
     ORDER BY c.name`, [user.id]
  )).rows;
}

async function canGenerateForClasses(user, classIds) {
  const manageable = await manageableClasses(user);
  const ok = new Set(manageable.map((c) => c.id));
  return classIds.every((id) => ok.has(id));
}

// .docx-only upload (templates)
const templateUpload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const dir = path.join(reportTemplatesDir(req.user?.school_id || 0, 'incoming'));
      cb(null, dir);
    },
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}.docx`),
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext !== '.docx') return cb(new Error('Invalid file type. Only .docx (Microsoft Word) templates are supported.'));
    cb(null, true);
  },
}).fields([
  { name: 'file', maxCount: 1 },      // front page (required)
  { name: 'file_back', maxCount: 1 }, // back page (optional — merged after a page break)
]);

// ───────────────────────── field vocabulary ─────────────────────────

router.get('/fields', authenticateToken, requireRole(...STAFF), (_req, res) => {
  res.json({ scalars: SCALAR_FIELDS, subjects: SUBJECT_FIELDS, terms: TERM_FIELDS });
});

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• TEMPLATES â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

router.get('/templates', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    if (!schoolId) return res.json({ templates: [] });
    const rows = (await pool.query(
      `SELECT t.*, v.id AS active_version_id, v.version AS active_version, v.file_name AS active_file,
              (SELECT COUNT(*) FROM report_template_versions x WHERE x.template_id = t.id) AS versions
       FROM report_card_templates t
       LEFT JOIN report_template_versions v ON v.template_id = t.id AND v.is_active = TRUE
       WHERE t.school_id = $1 ORDER BY t.updated_at DESC`, [schoolId]
    )).rows;
    res.json({ templates: rows });
  } catch (e) {
    console.error('[report-cards templates]', e);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Upload a new template (creates template + version 1 + analysis + suggested mappings)
router.post('/templates', authenticateToken, requireRole('head_teacher', 'admin'), (req, res, next) => {
  templateUpload(req, res, (err) => (err ? next(err) : next()));
}, async (req, res) => {
  try {
    const schoolId = req.user.school_id;
    if (!schoolId) return res.status(400).json({ error: 'Link a school first.' });
    const front = req.files?.file?.[0];
    const back = req.files?.file_back?.[0] || null;
    if (!front) return res.status(400).json({ error: 'A front-page .docx file is required.' });
    const reportType = String(req.body.report_type || '');
    if (!TEMPLATE_TYPES.has(reportType)) return res.status(400).json({ error: 'report_type must be mid_term, end_term, yearly or all.' });
    const level = normLevel(req.body.division);
    if (req.body.division && !level) return res.status(400).json({ error: 'Level must be nursery, primary or secondary.' });
    const name = String(req.body.name || front.originalname.replace(/\.docx$/i, '')).slice(0, 200);

    const frontBuf = fs.readFileSync(front.path);
    const backBuf = back ? fs.readFileSync(back.path) : null;
    let buf = frontBuf;
    let fileName = front.originalname;
    if (backBuf) {
      try {
        buf = mergeDocxPages(frontBuf, backBuf);
        fileName = `${front.originalname} + ${back.originalname}`;
      } catch (_) { /* keep front only */ }
      try { fs.unlinkSync(back.path); } catch (_) {}
    }
    const analysis = analyzeDocx(buf, fileName);
    if (!analysis.ok) {
      fs.unlinkSync(front.path);
      return res.status(400).json({ error: analysis.error });
    }

    const insT = await pool.query(
      `INSERT INTO report_card_templates (school_id, name, report_type, division, description, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [schoolId, name, reportType, level, req.body.description || null, req.user.id]
    );
    const template = insT.rows[0];

    const dir = reportTemplatesDir(schoolId, template.id);
    const dest = path.join(dir, 'v1.docx');
    fs.renameSync(front.path, dest);
    fs.writeFileSync(dest, buf);
    // keep the uploaded files byte-for-byte for "download original"
    let frontPath = null, backPath = null;
    if (backBuf) {
      frontPath = path.join(dir, 'v1-front.docx');
      backPath = path.join(dir, 'v1-back.docx');
      fs.writeFileSync(frontPath, frontBuf);
      fs.writeFileSync(backPath, backBuf);
    }

    const insV = await pool.query(
      `INSERT INTO report_template_versions (template_id, version, file_path, file_name, file_size, analysis, uploaded_by, is_active, front_path, back_path)
       VALUES ($1,1,$2,$3,$4,$5,$6,TRUE,$7,$8) RETURNING *`,
      [template.id, dest, fileName, buf.length, JSON.stringify(analysis), req.user.id, frontPath, backPath]
    );
    await seedMappings(insV.rows[0].id, analysis);
    if (reportType === 'all') await deactivateOtherTemplates(template);
    await auditLog({ schoolId, userId: req.user.id, action: 'template_uploaded', entity: 'report_card_templates', entityId: template.id, meta: { name, report_type: reportType } });
    res.status(201).json({ template, version: insV.rows[0], analysis });
  } catch (e) {
    console.error('[report-cards upload template]', e);
    res.status(500).json({ error: 'Could not upload the template.' });
  }
});

router.get('/templates/:id', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const { template } = await getTemplateWithVersion(req.params.id);
    if (!template) return res.status(404).json({ error: 'Template not found.' });
    const schoolId = await userSchool(req, res);
    if (template.school_id !== schoolId && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Template belongs to another school.' });
    }
    const versions = (await pool.query(
      'SELECT id, version, file_name, file_size, is_active, created_at, analysis, (back_path IS NOT NULL) AS has_back FROM report_template_versions WHERE template_id = $1 ORDER BY version DESC',
      [template.id]
    )).rows.map((v) => ({ ...v, analysis: v.analysis ? { warnings: v.analysis.warnings, placeholders: v.analysis.placeholders, loops: v.analysis.loops, tables: (v.analysis.tables || []).length } : null }));
    res.json({ template, versions });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/templates/:id/versions', authenticateToken, requireRole('head_teacher', 'admin'), (req, res, next) => {
  templateUpload(req, res, (err) => (err ? next(err) : next()));
}, async (req, res) => {
  try {
    const { template } = await getTemplateWithVersion(req.params.id);
    if (!template) return res.status(404).json({ error: 'Template not found.' });
    if (!canAdminister(req.user, template.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    const front = req.files?.file?.[0];
    const back = req.files?.file_back?.[0] || null;
    if (!front) return res.status(400).json({ error: 'A front-page .docx file is required.' });
    const frontBuf = fs.readFileSync(front.path);
    const backBuf = back ? fs.readFileSync(back.path) : null;
    let buf = frontBuf;
    let fileName = front.originalname;
    if (backBuf) {
      try {
        buf = mergeDocxPages(frontBuf, backBuf);
        fileName = `${front.originalname} + ${back.originalname}`;
      } catch (_) { /* keep front only */ }
      try { fs.unlinkSync(back.path); } catch (_) {}
    }
    const analysis = analyzeDocx(buf, fileName);
    if (!analysis.ok) { fs.unlinkSync(front.path); return res.status(400).json({ error: analysis.error }); }

    const nextV = ((await pool.query('SELECT MAX(version) v FROM report_template_versions WHERE template_id = $1', [template.id])).rows[0].v || 0) + 1;
    const dir = reportTemplatesDir(template.school_id, template.id);
    const dest = path.join(dir, `v${nextV}.docx`);
    fs.renameSync(front.path, dest);
    fs.writeFileSync(dest, buf);
    let frontPath = null, backPath = null;
    if (backBuf) {
      frontPath = path.join(dir, `v${nextV}-front.docx`);
      backPath = path.join(dir, `v${nextV}-back.docx`);
      fs.writeFileSync(frontPath, frontBuf);
      fs.writeFileSync(backPath, backBuf);
    }
    const insV = await pool.query(
      `INSERT INTO report_template_versions (template_id, version, file_path, file_name, file_size, analysis, uploaded_by, is_active, front_path, back_path)
       VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE,$8,$9) RETURNING *`,
      [template.id, nextV, dest, fileName, buf.length, JSON.stringify(analysis), req.user.id, frontPath, backPath]
    );
    await seedMappings(insV.rows[0].id, analysis);
    await auditLog({ schoolId: template.school_id, userId: req.user.id, action: 'template_version_uploaded', entity: 'report_template_versions', entityId: insV.rows[0].id, meta: { template_id: template.id, version: nextV } });
    res.status(201).json({ version: insV.rows[0], analysis });
  } catch (e) {
    res.status(500).json({ error: 'Could not upload the new version.' });
  }
});

router.put('/templates/:id', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const { template } = await getTemplateWithVersion(req.params.id);
    if (!template) return res.status(404).json({ error: 'Template not found.' });
    if (!canAdminister(req.user, template.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    const b = req.body || {};
    if (b.report_type !== undefined && !TEMPLATE_TYPES.has(b.report_type)) {
      return res.status(400).json({ error: 'report_type must be mid_term, end_term, yearly or all.' });
    }
    const updated = (await pool.query(
      `UPDATE report_card_templates SET
         name = COALESCE($2, name), division = COALESCE($3, division),
         description = COALESCE($4, description),
         is_active = COALESCE($5, is_active), report_type = COALESCE($6, report_type), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [template.id, b.name ?? null, b.division ?? null, b.description ?? null,
       b.is_active === undefined ? null : Boolean(b.is_active), b.report_type ?? null]
    )).rows[0];
    if (updated.report_type === 'all' && updated.is_active && (b.report_type || b.is_active)) await deactivateOtherTemplates(updated);
    await auditLog({ schoolId: template.school_id, userId: req.user.id, action: 'template_updated', entity: 'report_card_templates', entityId: template.id, meta: b });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/templates/:id', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const { template } = await getTemplateWithVersion(req.params.id);
    if (!template) return res.status(404).json({ error: 'Template not found.' });
    if (!canAdminister(req.user, template.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    const files = (await pool.query('SELECT file_path, front_path, back_path FROM report_template_versions WHERE template_id = $1', [template.id])).rows;
    await pool.query('DELETE FROM report_card_templates WHERE id = $1', [template.id]);
    for (const p of files.flatMap((f) => [f.file_path, f.front_path, f.back_path])) {
      try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
    }
    try { fs.rmdirSync(reportTemplatesDir(template.school_id, template.id)); } catch (_) {}
    await auditLog({ schoolId: template.school_id, userId: req.user.id, action: 'template_deleted', entity: 'report_card_templates', entityId: template.id, meta: { name: template.name, report_type: template.report_type } });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/templates/:id/versions/:vid/activate', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const { template, version } = await getTemplateWithVersion(req.params.id, req.params.vid);
    if (!template || !version) return res.status(404).json({ error: 'Template version not found.' });
    if (!canAdminister(req.user, template.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    await pool.query('UPDATE report_template_versions SET is_active = FALSE WHERE template_id = $1', [template.id]);
    await pool.query('UPDATE report_template_versions SET is_active = TRUE WHERE id = $1', [version.id]);
    await auditLog({ schoolId: template.school_id, userId: req.user.id, action: 'template_version_activated', entity: 'report_template_versions', entityId: version.id });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Raw .docx download (template preview)
router.get('/templates/:id/versions/:vid/download', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const { template, version } = await getTemplateWithVersion(req.params.id, req.params.vid);
    if (!template || !version) return res.status(404).json({ error: 'Template version not found.' });
    const schoolId = await userSchool(req, res);
    if (template.school_id !== schoolId && req.user.role !== 'admin') return res.status(403).json({ error: 'Not allowed.' });
    // part=front|back serves the byte-for-byte uploaded original; default = front original
    const part = String(req.query.part || 'front');
    const p = part === 'back' ? version.back_path : (version.front_path || version.file_path);
    if (!p || !fs.existsSync(p)) return res.status(404).json({ error: part === 'back' ? 'No back page uploaded.' : 'File missing on disk.' });
    const names = String(version.file_name || 'template.docx').split(' + ');
    const outName = part === 'back' && names[1] ? names[1] : names[0];
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(outName)}"`);
    res.send(fs.readFileSync(p));
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/templates/:id/versions/:vid/analyze', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const { template, version } = await getTemplateWithVersion(req.params.id, req.params.vid);
    if (!template || !version) return res.status(404).json({ error: 'Template version not found.' });
    const schoolId = await userSchool(req, res);
    if (template.school_id !== schoolId && req.user.role !== 'admin') return res.status(403).json({ error: 'Not allowed.' });
    const buf = versionBuffer(version);
    if (!buf) return res.status(404).json({ error: 'File missing on disk.' });
    const analysis = analyzeDocx(buf, version.file_name);
    await pool.query('UPDATE report_template_versions SET analysis = $2 WHERE id = $1', [version.id, JSON.stringify(analysis)]);
    await seedMappings(version.id, analysis);
    res.json({ analysis });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/templates/:id/mappings', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const { template, version } = await getTemplateWithVersion(req.params.id, req.query.version_id);
    if (!template || !version) return res.status(404).json({ error: 'Template or version not found.' });
    const schoolId = await userSchool(req, res);
    if (template.school_id !== schoolId && req.user.role !== 'admin') return res.status(403).json({ error: 'Not allowed.' });
    const mappings = await loadMappings(version.id);
    res.json({ version_id: version.id, mappings, analysis: version.analysis });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/templates/:id/mappings', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const { template, version } = await getTemplateWithVersion(req.params.id, req.query.version_id || req.body?.version_id);
    if (!template || !version) return res.status(404).json({ error: 'Template or version not found.' });
    if (!canAdminister(req.user, template.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    const list = Array.isArray(req.body?.mappings) ? req.body.mappings : [];
    for (const m of list) {
      if (!m.doc_field) continue;
      await pool.query(
        `INSERT INTO report_template_mappings (version_id, doc_field, uclass_field, confirmed, context, column_index)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (version_id, doc_field) DO UPDATE SET uclass_field=$3, confirmed=$4, context=$5, column_index=$6`,
        [version.id, String(m.doc_field).slice(0, 200), m.uclass_field || null, Boolean(m.confirmed), m.context || null, m.column_index ?? null]
      );
    }
    await auditLog({ schoolId: template.school_id, userId: req.user.id, action: 'mappings_saved', entity: 'report_template_versions', entityId: version.id, meta: { count: list.length } });
    res.json({ ok: true, mappings: await loadMappings(version.id) });
  } catch (e) {
    console.error('[report-cards mappings]', e);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Preview a filled report for one student (returns .docx)
router.post('/templates/:id/preview', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const { template, version } = await getTemplateWithVersion(req.params.id, req.body?.version_id);
    if (!template || !version) return res.status(404).json({ error: 'Template not found.' });
    const schoolId = await userSchool(req, res);
    if (template.school_id !== schoolId && req.user.role !== 'admin') return res.status(403).json({ error: 'Not allowed.' });
    const classId = parseInt(req.body?.class_id, 10);
    const studentId = parseInt(req.body?.student_id, 10);
    const periodId = parseInt(req.body?.period_id, 10);
    if (!classId || !studentId || !periodId) return res.status(400).json({ error: 'class_id, student_id and period_id are required.' });
    const manage = await userCanManageClass(req.user, classId);
    if (!manage.ok && !canAdminister(req.user, template.school_id)) return res.status(403).json({ error: 'Not your class.' });
    const period = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [periodId])).rows[0];
    if (!period) return res.status(404).json({ error: 'Reporting period not found.' });
    const buf = versionBuffer(version);
    if (!buf) return res.status(404).json({ error: 'Template file missing.' });
    const cfg = withCardGrades(await rd.getGradingConfig(template.school_id), buf);
    const mappings = activeMappings(await loadMappings(version.id));
    const { data } = await rd.buildReportData({ classId, studentId, period, gradingConfig: cfg });
    const { buffer, warnings } = generateReportDocx(buf, mappings, version.analysis, data, cfg);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(data.student_name)}-preview.docx"`);
    res.setHeader('X-Report-Warnings', encodeURIComponent(JSON.stringify(warnings)));
    res.send(buffer);
  } catch (e) {
    console.error('[report-cards preview]', e);
    res.status(500).json({ error: e.message || 'Internal server error.' });
  }
});

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• GRADING CONFIG â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

// ═══ SCHOOL DETAILS — set once by the head teacher, filled into every card ═══

router.get('/school-details', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    if (!schoolId) return res.json({ details: {} });
    const details = await rd.schoolDetails(schoolId);
    const school = (await pool.query('SELECT name, district FROM schools WHERE id = $1', [schoolId])).rows[0] || {};
    res.json({
      details: {
        school_name: details.school_name || school.name || '',
        district: details.district || school.district || '',
        academic_year: details.academic_year || '',
        logo: details.logo || '',
      },
    });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/school-details', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const schoolId = req.user.school_id;
    if (!schoolId) return res.status(400).json({ error: 'Link a school first.' });
    const b = req.body || {};
    const logo = String(b.logo || '');
    if (logo.length > 600 * 1024) return res.status(400).json({ error: 'Logo is too large (max ~450 KB image).' });
    await pool.query(
      `INSERT INTO school_report_details (school_id, school_name, district, academic_year, logo, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (school_id) DO UPDATE SET
         school_name=$2, district=$3, academic_year=$4, logo=$5, updated_by=$6, updated_at=NOW()`,
      [schoolId, String(b.school_name || '').slice(0, 200), String(b.district || '').slice(0, 120),
       String(b.academic_year || '').slice(0, 20), logo, req.user.id]
    );
    await auditLog({ schoolId, userId: req.user.id, action: 'school_details_updated', entity: 'school_report_details', entityId: schoolId });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/grading-config', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    if (!schoolId) return res.json({ config: mergeConfig(null), defaults: DEFAULT_CONFIG });
    res.json({ config: await rd.getGradingConfig(schoolId), defaults: DEFAULT_CONFIG });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/grading-config', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const schoolId = req.user.school_id;
    if (!schoolId) return res.status(400).json({ error: 'Link a school first.' });
    const incoming = req.body?.config;
    if (!incoming || typeof incoming !== 'object') return res.status(400).json({ error: 'config object required.' });
    const cfg = mergeConfig(incoming);
    // validation: grade boundaries sane
    for (const g of cfg.grades) {
      if (typeof g.min !== 'number' || g.min < 0 || g.min > 100) {
        return res.status(400).json({ error: `Grade ${g.grade}: min must be 0-100.` });
      }
    }
    if (cfg.cat_weight < 0 || cfg.exam_weight < 0 || (cfg.cat_weight + cfg.exam_weight) <= 0) {
      return res.status(400).json({ error: 'Assessment weights must be positive.' });
    }
    await pool.query(
      `INSERT INTO school_grading_configs (school_id, config, updated_by, updated_at) VALUES ($1,$2,$3,NOW())
       ON CONFLICT (school_id) DO UPDATE SET config=$2, updated_by=$3, updated_at=NOW()`,
      [schoolId, JSON.stringify(cfg), req.user.id]
    );
    await auditLog({ schoolId, userId: req.user.id, action: 'grading_config_updated', entity: 'school_grading_configs', entityId: schoolId });
    res.json({ ok: true, config: cfg });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• REPORTING PERIODS â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

router.get('/periods', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    if (!schoolId) return res.json({ periods: [] });
    const rows = (await pool.query(
      'SELECT * FROM reporting_periods WHERE school_id = $1 ORDER BY academic_year DESC, ordinal, id', [schoolId]
    )).rows;
    res.json({ periods: rows });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/periods', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const schoolId = req.user.school_id;
    if (!schoolId) return res.status(400).json({ error: 'Link a school first.' });
    const b = req.body || {};
    const reportType = String(b.report_type || '');
    if (!REPORT_TYPES.has(reportType)) return res.status(400).json({ error: 'report_type must be mid_term, end_term or yearly.' });
    const year = String(b.academic_year || '').trim();
    const name = String(b.name || '').trim();
    if (!year || !name) return res.status(400).json({ error: 'academic_year and name are required.' });
    const row = (await pool.query(
      `INSERT INTO reporting_periods (school_id, academic_year, name, report_type, term_label, ordinal, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (school_id, academic_year, report_type, term_label) DO UPDATE SET name=$3, ordinal=$6, is_active=TRUE
       RETURNING *`,
      [schoolId, year, name, reportType, b.term_label || null, b.ordinal || 1, req.user.id]
    )).rows[0];
    await auditLog({ schoolId, userId: req.user.id, action: 'period_saved', entity: 'reporting_periods', entityId: row.id, meta: b });
    res.status(201).json({ period: row });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/periods/:id', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const row = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [req.params.id])).rows[0];
    if (!row) return res.status(404).json({ error: 'Period not found.' });
    if (!canAdminister(req.user, row.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    const b = req.body || {};
    const up = (await pool.query(
      `UPDATE reporting_periods SET name=COALESCE($2,name), term_label=COALESCE($3,term_label),
              ordinal=COALESCE($4,ordinal), is_active=COALESCE($5,is_active), academic_year=COALESCE($6,academic_year)
       WHERE id=$1 RETURNING *`,
      [row.id, b.name ?? null, b.term_label ?? null, b.ordinal ?? null,
       b.is_active === undefined ? null : Boolean(b.is_active), b.academic_year ?? null]
    )).rows[0];
    res.json({ period: up });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/periods/:id', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const row = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [req.params.id])).rows[0];
    if (!row) return res.status(404).json({ error: 'Period not found.' });
    if (!canAdminister(req.user, row.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    await pool.query('UPDATE reporting_periods SET is_active = FALSE WHERE id = $1', [row.id]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• CLASSES (for pickers) â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

router.get('/classes', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    res.json({ classes: await manageableClasses(req.user) });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/classes/:classId/roster', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const manage = await userCanManageClass(req.user, req.params.classId);
    if (!manage.ok) return res.status(403).json({ error: 'Not your class.' });
    const rows = (await pool.query(
      `SELECT u.id, u.name FROM class_members cm JOIN users u ON u.id = cm.student_id WHERE cm.class_id = $1 AND cm.departed_at IS NULL ORDER BY u.name`,
      [req.params.classId]
    )).rows;
    res.json({ students: rows });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});


// Per-class report completion for a period: how far each teacher's class reports are done.
router.get('/completion', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const classes = await manageableClasses(req.user);
    if (!classes.length) return res.json({ rows: [] });
    const periodId = parseInt(req.query.period_id, 10) || 0;
    const ids = classes.map((c) => c.id);
    const rows = (await pool.query(
      `SELECT c.id AS class_id, c.name AS class_name, t.name AS teacher_name,
        (SELECT COUNT(*)::int FROM class_members cm WHERE cm.class_id = c.id AND cm.departed_at IS NULL) AS students_total,
        (SELECT COUNT(*)::int FROM generated_report_cards g WHERE g.class_id = c.id AND g.period_id = $2) AS generated,
        (SELECT COUNT(*)::int FROM generated_report_cards g WHERE g.class_id = c.id AND g.period_id = $2 AND g.status = 'published') AS published
       FROM classes c LEFT JOIN users t ON t.id = c.teacher_id
       WHERE c.id = ANY($1) ORDER BY t.name, c.name`, [ids, periodId]
    )).rows;
    res.json({ rows: rows.map((r) => ({ ...r, pct: r.students_total ? Math.round((100 * r.generated) / r.students_total) : 0 })) });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Download all generated reports of one class for a period (zip)
router.get('/reports/download.zip', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const classId = parseInt(req.query.class_id, 10);
    const periodId = parseInt(req.query.period_id, 10);
    if (!classId || !periodId) return res.status(400).json({ error: 'class_id and period_id are required.' });
    const cls = (await pool.query(
      'SELECT c.id, c.name, t.school_id FROM classes c JOIN users t ON t.id = c.teacher_id WHERE c.id = $1', [classId]
    )).rows[0];
    if (!cls) return res.status(404).json({ error: 'Class not found.' });
    const schoolId = await userSchool(req, res);
    const manage = await userCanManageClass(req.user, classId);
    if (cls.school_id !== schoolId && !manage.ok && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not allowed.' });
    }
    const format = req.query.format === 'pdf' ? 'pdf' : 'docx';
    const reports = (await pool.query(
      `SELECT g.*, u.name AS student_name FROM generated_report_cards g JOIN users u ON u.id = g.student_id
       WHERE g.class_id = $1 AND g.period_id = $2 AND g.${format}_path IS NOT NULL ORDER BY u.name`, [classId, periodId]
    )).rows;
    if (!reports.length) return res.status(404).json({ error: `No ${format.toUpperCase()} reports for this class in this period.` });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(cls.name)}-reports-${format}.zip"`);
    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', () => res.end());
    archive.pipe(res);
    for (const r of reports) {
      const p = r[`${format}_path`];
      if (p && fs.existsSync(p)) archive.file(p, { name: `${safeFileName(r.student_name)}-${r.student_id}.${format}` });
    }
    archive.finalize();
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• COMMENTS / CONDUCT / ATTENDANCE â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

router.get('/comments', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const classId = parseInt(req.query.class_id, 10);
    const periodId = parseInt(req.query.period_id, 10);
    if (!classId || !periodId) return res.status(400).json({ error: 'class_id and period_id are required.' });
    const manage = await userCanManageClass(req.user, classId);
    if (!manage.ok) return res.status(403).json({ error: 'Not your class.' });
    const roster = (await pool.query(
      `SELECT u.id, u.name FROM class_members cm JOIN users u ON u.id = cm.student_id WHERE cm.class_id = $1 AND cm.departed_at IS NULL ORDER BY u.name`,
      [classId]
    )).rows;
    const comments = (await pool.query(
      'SELECT * FROM report_card_comments WHERE period_id = $1 AND class_id = $2', [periodId, classId]
    )).rows;
    const byStudent = {};
    for (const c of comments) {
      (byStudent[c.student_id] ||= { overall: {}, subjects: {} });
      if (c.subject) byStudent[c.student_id].subjects[c.subject] = c.subject_comment;
      else byStudent[c.student_id].overall = c;
    }
    res.json({ students: roster.map((s) => ({ ...s, comments: byStudent[s.id] || { overall: {}, subjects: {} } })) });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/comments/:classId/:studentId', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const classId = parseInt(req.params.classId, 10);
    const studentId = parseInt(req.params.studentId, 10);
    const periodId = parseInt(req.body?.period_id, 10);
    if (!classId || !studentId || !periodId) return res.status(400).json({ error: 'class_id, student_id, period_id required.' });
    const manage = await userCanManageClass(req.user, classId);
    if (!manage.ok) return res.status(403).json({ error: 'Not your class.' });
    const schoolId = await rd.schoolIdForClass(classId);
    const b = req.body || {};
    const isHT = canAdminister(req.user, schoolId);
    // overall row (subject '' = overall). head_teacher_comment only writable by HT/admin.
    await pool.query(
      `INSERT INTO report_card_comments
         (school_id, period_id, class_id, student_id, subject, class_teacher_comment, head_teacher_comment, conduct, attendance_present, attendance_total, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,'',$5,$6,$7,$8,$9,$10,NOW())
       ON CONFLICT (period_id, class_id, student_id, subject) DO UPDATE SET
         class_teacher_comment=$5,
         head_teacher_comment = CASE WHEN $11 THEN $6 ELSE report_card_comments.head_teacher_comment END,
         conduct=$7, attendance_present=$8, attendance_total=$9, updated_by=$10, updated_at=NOW()`,
      [schoolId, periodId, classId, studentId,
       String(b.class_teacher_comment || ''),
       String(b.head_teacher_comment || ''),
       String(b.conduct || ''),
       b.attendance_present === '' || b.attendance_present === undefined ? null : parseInt(b.attendance_present, 10),
       b.attendance_total === '' || b.attendance_total === undefined ? null : parseInt(b.attendance_total, 10),
       req.user.id, isHT]
    );
    // per-subject comments
    if (b.subject_comments && typeof b.subject_comments === 'object') {
      for (const [subject, comment] of Object.entries(b.subject_comments)) {
        await pool.query(
          `INSERT INTO report_card_comments (school_id, period_id, class_id, student_id, subject, subject_comment, updated_by, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (period_id, class_id, student_id, subject) DO UPDATE SET subject_comment=$6, updated_by=$7, updated_at=NOW()`,
          [schoolId, periodId, classId, studentId, String(subject).slice(0, 100), String(comment || ''), req.user.id]
        );
      }
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('[report-cards comments]', e);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• GENERATION â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

/** Resolve the template version for a job/class level: explicit â†’ level match â†’ no-division fallback. */
const JOB_STATUS_ORDER = ['calculation_error', 'invalid_marks', 'template_mapping_required', 'missing_marks', 'missing_comments'];

function statusFromIssues(issues, hasUnmapped) {
  const codes = new Set(issues.map((i) => i.code));
  if (hasUnmapped) return 'template_mapping_required';
  if (codes.has('calculation_error')) return 'calculation_error';
  if (codes.has('invalid_marks')) return 'invalid_marks';
  if (codes.has('missing_marks')) return 'missing_marks';
  if (codes.has('missing_comments')) return 'missing_comments';
  return 'ready';
}

/** Run one job: sequential in-process worker (fine for class-size batches). */
async function runJob(jobId) {
  const job = (await pool.query('SELECT * FROM report_card_jobs WHERE id = $1', [jobId])).rows[0];
  if (!job) return;
  try {
    await pool.query(`UPDATE report_card_jobs SET status='running' WHERE id=$1`, [jobId]);
    const period = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [job.period_id])).rows[0];
    const schoolCfg = await rd.getGradingConfig(job.school_id);
    const CANONICAL = new Set(require('../lib/reportFields').FIELD_KEYS);
    const forcedVersion = job.template_version_id
      ? (await pool.query('SELECT * FROM report_template_versions WHERE id = $1', [job.template_version_id])).rows[0]
      : null;

    // per-level template context (cached by version id) — explicit job version wins
    const ctxCache = new Map();
    const ctxFor = async (classLevel) => {
      const v = forcedVersion || await resolveTemplateVersion(job.school_id, period.report_type, null, classLevel);
      if (!v) return null;
      if (!ctxCache.has(v.id)) {
        const mappings = activeMappings(await loadMappings(v.id));
        const analysis = v.analysis || null;
        const phNames = new Set(analysis?.placeholders || []);
        const loopNames = new Set(analysis?.loops || []);
        const mappedPh = new Set(mappings.map((m) => m.doc_field));
        const unmappedPlaceholders = [...phNames].filter(
          (p) => !mappedPh.has(p) && !loopNames.has(p) && !CANONICAL.has(p)
        );
        ctxCache.set(v.id, { version: v, buf: versionBuffer(v), mappings, analysis, unmappedPlaceholders });
      }
      return ctxCache.get(v.id);
    };

    let done = 0; let failed = 0;
    for (const classId of job.class_ids) {
      const { subjects, levelKey } = await rd.subjectsForClass(classId);
      const ctx = await ctxFor(levelKey);
      const templateBuf = ctx?.buf || null;
      const mappings = ctx?.mappings || [];
      const analysis = ctx?.analysis || null;
      const unmappedPlaceholders = ctx?.unmappedPlaceholders || [];
      const cfg = withCardGrades(schoolCfg, templateBuf);
      const position = cfg.show_position
        ? await rd.classPositions({ classId, period, gradingConfig: cfg, subjects })
        : { pos: {}, size: 0 };
      const roster = (await pool.query(
        `SELECT u.id, u.name FROM class_members cm JOIN users u ON u.id = cm.student_id WHERE cm.class_id = $1 AND cm.departed_at IS NULL
           AND ($2::int[] IS NULL OR u.id = ANY($2::int[])) ORDER BY u.name`,
        [classId, job.options?.student_ids?.length ? job.options.student_ids : null]
      )).rows;

      for (const stu of roster) {
        try {
          const { data, issues } = await rd.buildReportData({
            classId, studentId: stu.id, period, gradingConfig: cfg,
            position: { pos: position.pos[stu.id], size: position.size },
          });
          let status = statusFromIssues(issues, unmappedPlaceholders.length > 0);
          if (unmappedPlaceholders.length) {
            issues.push({ code: 'template_mapping_required', message: `Unmapped placeholders: ${unmappedPlaceholders.join(', ')}` });
          }
          if (!ctx) {
            status = 'template_mapping_required';
            issues.push({ code: 'template_mapping_required', message: `No active ${period.report_type} template for level '${levelKey || 'unknown'}'.` });
          }
          let docxPath = null; let pdfPath = null;
          if (templateBuf) {
            const { buffer, warnings } = generateReportDocx(templateBuf, mappings, analysis, data, cfg);
            for (const w of warnings) issues.push({ code: 'template_warning', severity: 'warning', message: w });
            const dir = reportCardsDir(job.school_id, jobId);
            const fname = `${safeFileName(data.student_name)}-${stu.id}.docx`;
            docxPath = path.join(dir, fname);
            fs.writeFileSync(docxPath, buffer);
            const pdf = await pdfConvert.convertToPdf(docxPath, dir);
            if (pdf) pdfPath = pdf;
          }
          await pool.query(
            `INSERT INTO generated_report_cards
               (job_id, school_id, period_id, class_id, student_id, template_version_id, docx_path, pdf_path, status, validation, data_snapshot)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (job_id, student_id) DO UPDATE SET
               docx_path=$7, pdf_path=$8, status=$9, validation=$10, data_snapshot=$11, created_at=NOW()`,
            [jobId, job.school_id, period.id, classId, stu.id, ctx?.version?.id || null,
             docxPath, pdfPath, status, JSON.stringify(issues), JSON.stringify(data)]
          );
          done += 1;
        } catch (e) {
          console.error(`[report job ${jobId}] student ${stu.id}:`, e.message);
          await pool.query(
            `INSERT INTO generated_report_cards
               (job_id, school_id, period_id, class_id, student_id, template_version_id, status, validation)
             VALUES ($1,$2,$3,$4,$5,$6,'failed',$7)
             ON CONFLICT (job_id, student_id) DO UPDATE SET status='failed', validation=$7`,
            [jobId, job.school_id, job.period_id, classId, stu.id, ctx?.version?.id || job.template_version_id,
             JSON.stringify([{ code: 'calculation_error', message: e.message }])]
          );
          failed += 1;
        }
        await pool.query('UPDATE report_card_jobs SET done=$2, failed=$3 WHERE id=$1', [jobId, done, failed]);
      }
    }
    await pool.query(`UPDATE report_card_jobs SET status='done', finished_at=NOW() WHERE id=$1`, [jobId]);
    await auditLog({ schoolId: job.school_id, userId: job.requested_by, action: 'job_finished', entity: 'report_card_jobs', entityId: jobId, meta: { done, failed } });
  } catch (e) {
    console.error(`[report job ${jobId}] fatal:`, e);
    await pool.query(`UPDATE report_card_jobs SET status='failed', error=$2, finished_at=NOW() WHERE id=$1`, [jobId, e.message]);
  }
}

// Subjects printed on the class's active card + the student's marks for them
router.get('/card-subjects', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const classId = parseInt(req.query.class_id, 10);
    const studentId = parseInt(req.query.student_id, 10);
    const reportType = String(req.query.report_type || '');
    if (!classId || !studentId || !REPORT_TYPES.has(reportType)) {
      return res.status(400).json({ error: 'class_id, student_id and report_type are required.' });
    }
    const schoolId = await rd.schoolIdForClass(classId);
    const manage = await userCanManageClass(req.user, classId);
    if (!manage.ok && !canAdminister(req.user, schoolId)) return res.status(403).json({ error: 'Not your class.' });
    const term = req.query.term || null;
    const out = await cardSubjectsForStudent({
      classId, studentId, schoolId, period: { id: 0, report_type: reportType, term_label: term, academic_year: '' },
    });
    const hasSheet = reportType === 'yearly' || Boolean(await rd.sheetForTerm(classId, term));
    res.json({ template: out?.template || null, subjects: out?.subjects || [], has_sheet: hasSheet, weights: out?.weights || null, summary: out?.summary || null });
  } catch (e) {
    console.error('[report-cards card-subjects]', e);
    res.status(500).json({ error: 'Could not read the report card.' });
  }
});

// Preview the school's real card for one student — resolves the template for
// the class's level exactly like generation does. Teachers without a card get
// a clear "ask your head teacher" message.
router.post('/preview', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const classId = parseInt(req.body?.class_id, 10);
    const studentId = parseInt(req.body?.student_id, 10);
    const periodId = parseInt(req.body?.period_id, 10);
    if (!classId || !studentId) {
      return res.status(400).json({ error: 'class_id and student_id are required.' });
    }
    const manage = await userCanManageClass(req.user, classId);
    const schoolId = await userSchool(req, res);
    let period;
    if (periodId) {
      period = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [periodId])).rows[0];
      if (!period) return res.status(404).json({ error: 'Reporting period not found.' });
    } else {
      // ad-hoc preview (teacher report modals): report_type + term, no saved period needed
      const rt = String(req.body?.report_type || '');
      if (!REPORT_TYPES.has(rt)) return res.status(400).json({ error: 'period_id or report_type is required.' });
      const clsSchool = (await pool.query(
        'SELECT t.school_id FROM classes c JOIN users t ON t.id = c.teacher_id WHERE c.id = $1', [classId]
      )).rows[0]?.school_id;
      period = {
        id: 0,
        report_type: rt,
        term_label: req.body.term_label || req.body.term || null,
        academic_year: req.body.academic_year || '',
        name: 'Preview',
        school_id: clsSchool || schoolId,
      };
    }
    const periodSchool = period.school_id || schoolId;
    if (!manage.ok && !(schoolId && periodSchool === schoolId) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not your class.' });
    }
    const rendered = await renderCardForStudent({
      classId, studentId, period, schoolId: periodSchool, teacherComment: req.body?.teacher_comment,
    });
    if (!rendered) {
      return res.status(404).json({
        error: `No ${period.report_type.replace('_', ' ')} report card has been uploaded for this class level yet — ask your head teacher to add it in Report Cards → Templates.`,
      });
    }
    const { buffer, warnings, data } = rendered;
    res.setHeader('X-Report-Warnings', encodeURIComponent(JSON.stringify(warnings)));
    if (req.query.format === 'pdf') {
      // inline preview: render the produced card as PDF (LibreOffice on the server)
      const tmpDir = path.join(require('os').tmpdir(), `rcprev-${Date.now()}-${studentId}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      try {
        const docxPath = path.join(tmpDir, 'preview.docx');
        fs.writeFileSync(docxPath, buffer);
        const pdfPath = await pdfConvert.convertToPdf(docxPath, tmpDir);
        if (!pdfPath) return res.status(409).json({ error: 'PDF preview unavailable (LibreOffice missing) — download the DOCX instead.' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${safeFileName(data.student_name)}-preview.pdf"`);
        res.send(fs.readFileSync(pdfPath));
      } finally {
        fs.rm(tmpDir, { recursive: true, force: true }, () => {});
      }
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(data.student_name)}-preview.docx"`);
    res.send(buffer);
  } catch (e) {
    console.error('[report-cards preview]', e);
    res.status(500).json({ error: e.message || 'Internal server error.' });
  }
});

router.post('/generate', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const b = req.body || {};
    const periodId = parseInt(b.period_id, 10);
    if (!periodId) return res.status(400).json({ error: 'period_id is required.' });
    const period = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [periodId])).rows[0];
    if (!period || !period.is_active) return res.status(404).json({ error: 'Reporting period not found.' });
    const schoolId = period.school_id;

    // scope: class_ids[] or student_ids[] (within those classes); whole school = all school classes
    let classIds = Array.isArray(b.class_ids) ? b.class_ids.map(Number).filter(Boolean) : [];
    const studentIds = Array.isArray(b.student_ids) ? b.student_ids.map(Number).filter(Boolean) : null;
    if (b.scope === 'school' || !classIds.length) {
      const all = await manageableClasses(req.user);
      const schoolClasses = all.filter((c) => true).map((c) => c.id);
      classIds = classIds.length ? classIds : schoolClasses;
    }
    if (!classIds.length) return res.status(400).json({ error: 'No classes selected.' });
    if (!(await canGenerateForClasses(req.user, classIds))) {
      return res.status(403).json({ error: 'You cannot generate reports for some of these classes.' });
    }
    // tenant check: every class must belong to the period's school
    if (req.user.role !== 'admin') {
      const clsSchools = await pool.query(
        `SELECT DISTINCT t.school_id FROM classes c JOIN users t ON t.id = c.teacher_id WHERE c.id = ANY($1::int[])`,
        [classIds]
      );
      const foreign = clsSchools.rows.filter((r) => r.school_id && r.school_id !== schoolId);
      if (foreign.length) return res.status(403).json({ error: 'Some classes do not belong to this school.' });
    }

    // explicit version is forced for all classes; without one each class resolves by its level
    const version = await resolveTemplateVersion(schoolId, period.report_type, b.template_version_id);
    if (!version) {
      return res.status(400).json({ error: `No active ${period.report_type} template for this school. Upload one in the Template Manager.` });
    }

    const total = (await pool.query(
      `SELECT COUNT(DISTINCT cm.student_id)::int AS n FROM class_members cm
       WHERE cm.class_id = ANY($1::int[]) AND cm.departed_at IS NULL AND ($2::int[] IS NULL OR cm.student_id = ANY($2::int[]))`,
      [classIds, studentIds && studentIds.length ? studentIds : null]
    )).rows[0].n;

    const job = (await pool.query(
      `INSERT INTO report_card_jobs (school_id, period_id, template_version_id, class_ids, status, total, options, requested_by)
       VALUES ($1,$2,$3,$4,'queued',$5,$6,$7) RETURNING *`,
      [schoolId, periodId, b.template_version_id ? version.id : null, classIds, total, JSON.stringify({ student_ids: studentIds }), req.user.id]
    )).rows[0];
    await auditLog({ schoolId, userId: req.user.id, action: 'job_created', entity: 'report_card_jobs', entityId: job.id, meta: { classIds, period: period.name, type: period.report_type } });
    setImmediate(() => runJob(job.id));
    res.status(202).json({ job });
  } catch (e) {
    console.error('[report-cards generate]', e);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/jobs', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    if (!schoolId) return res.json({ jobs: [] });
    const rows = (await pool.query(
      `SELECT j.*, p.name AS period_name, p.report_type, p.academic_year, u.name AS requested_by_name,
              (SELECT COUNT(*) FROM generated_report_cards g WHERE g.job_id = j.id AND g.status = 'published') AS published
       FROM report_card_jobs j
       JOIN reporting_periods p ON p.id = j.period_id
       LEFT JOIN users u ON u.id = j.requested_by
       WHERE j.school_id = $1 ORDER BY j.id DESC LIMIT 50`, [schoolId]
    )).rows;
    res.json({ jobs: rows });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

async function getJobChecked(req, res) {
  const job = (await pool.query('SELECT * FROM report_card_jobs WHERE id = $1', [req.params.id])).rows[0];
  if (!job) { res.status(404).json({ error: 'Job not found.' }); return null; }
  const schoolId = await userSchool(req, res);
  if (job.school_id !== schoolId && req.user.role !== 'admin') {
    res.status(403).json({ error: 'Not your school.' });
    return null;
  }
  return job;
}

router.get('/jobs/:id', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const job = await getJobChecked(req, res);
    if (!job) return;
    const reports = (await pool.query(
      `SELECT g.id, g.student_id, u.name AS student_name, g.class_id, c.name AS class_name,
              g.status, g.validation, g.docx_path IS NOT NULL AS has_docx, g.pdf_path IS NOT NULL AS has_pdf,
              g.published_at
       FROM generated_report_cards g
       JOIN users u ON u.id = g.student_id
       LEFT JOIN classes c ON c.id = g.class_id
       WHERE g.job_id = $1 ORDER BY u.name`, [job.id]
    )).rows;
    res.json({ job, reports });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/jobs/:id/validation', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const job = await getJobChecked(req, res);
    if (!job) return;
    const rows = (await pool.query(
      `SELECT status, COUNT(*)::int AS n FROM generated_report_cards WHERE job_id = $1 GROUP BY status`, [job.id]
    )).rows;
    const summary = {};
    for (const r of rows) summary[r.status] = r.n;
    res.json({ job_id: job.id, summary, total: rows.reduce((a, r) => a + r.n, 0) });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ZIP of all generated reports in a job (docx; pdf if present when ?format=pdf)
router.get('/jobs/:id/download.zip', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const job = await getJobChecked(req, res);
    if (!job) return;
    const format = req.query.format === 'pdf' ? 'pdf' : 'docx';
    const reports = (await pool.query(
      `SELECT g.*, u.name AS student_name FROM generated_report_cards g JOIN users u ON u.id = g.student_id
       WHERE g.job_id = $1 AND g.${format}_path IS NOT NULL ORDER BY u.name`, [job.id]
    )).rows;
    if (!reports.length) return res.status(404).json({ error: `No ${format.toUpperCase()} files in this job.` });
    const period = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [job.period_id])).rows[0];
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(period?.name || 'reports')}-${format}.zip"`);
    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', () => res.end());
    archive.pipe(res);
    for (const r of reports) {
      const p = r[`${format}_path`];
      if (p && fs.existsSync(p)) {
        archive.file(p, { name: `${safeFileName(r.student_name)}-${r.student_id}.${format}` });
      }
    }
    archive.finalize();
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// One combined PDF (requires pdf files — LibreOffice must be on the server)
router.get('/jobs/:id/download.pdf', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const job = await getJobChecked(req, res);
    if (!job) return;
    const reports = (await pool.query(
      `SELECT g.*, u.name AS student_name FROM generated_report_cards g JOIN users u ON u.id = g.student_id
       WHERE g.job_id = $1 AND g.pdf_path IS NOT NULL ORDER BY u.name`, [job.id]
    )).rows;
    if (!reports.length) {
      return res.status(409).json({ error: 'No PDF files — PDF conversion needs LibreOffice (soffice) installed on the server. Download the DOCX zip instead.' });
    }
    const { PDFDocument } = require('pdf-lib');
    const merged = await PDFDocument.create();
    for (const r of reports) {
      if (!fs.existsSync(r.pdf_path)) continue;
      const src = await PDFDocument.load(fs.readFileSync(r.pdf_path), { ignoreEncryption: true });
      const pages = await merged.copyPages(src, src.getPageIndices());
      pages.forEach((p) => merged.addPage(p));
    }
    const bytes = await merged.save();
    const period = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [job.period_id])).rows[0];
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(period?.name || 'reports')}-combined.pdf"`);
    res.send(Buffer.from(bytes));
  } catch (e) {
    console.error('[report-cards combined pdf]', e);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// bulk approve â†’ publish
router.post('/jobs/:id/approve-all', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const job = await getJobChecked(req, res);
    if (!job) return;
    await pool.query(
      `UPDATE generated_report_cards SET status='approved' WHERE job_id=$1 AND status IN ('ready','ready_for_approval','missing_comments')`, [job.id]
    );
    await auditLog({ schoolId: job.school_id, userId: req.user.id, action: 'reports_approved', entity: 'report_card_jobs', entityId: job.id });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/jobs/:id/publish', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const job = await getJobChecked(req, res);
    if (!job) return;
    // publish approved + clean reports; flagged ones need per-report approval first
    const up = await pool.query(
      `UPDATE generated_report_cards SET status='published', published_at=NOW(), published_by=$2
       WHERE job_id=$1 AND status IN ('approved','ready','ready_for_approval')`, [job.id, req.user.id]
    );
    await auditLog({ schoolId: job.school_id, userId: req.user.id, action: 'reports_published', entity: 'report_card_jobs', entityId: job.id, meta: { count: up.rowCount } });
    res.json({ ok: true, published: up.rowCount });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• GENERATED REPORTS â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

router.get('/reports', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    if (!schoolId) return res.json({ reports: [] });
    const cond = ['g.school_id = $1'];
    const params = [schoolId];
    let i = 2;
    if (req.query.period_id) { cond.push(`g.period_id = $${i++}`); params.push(req.query.period_id); }
    if (req.query.job_id) { cond.push(`g.job_id = $${i++}`); params.push(req.query.job_id); }
    if (req.query.class_id) { cond.push(`g.class_id = $${i++}`); params.push(req.query.class_id); }
    if (req.query.status) { cond.push(`g.status = $${i++}`); params.push(req.query.status); }
    const rows = (await pool.query(
      `SELECT g.id, g.job_id, g.student_id, u.name AS student_name, g.class_id, c.name AS class_name,
              g.status, g.validation, g.published_at, g.created_at, p.name AS period_name, p.report_type, p.academic_year,
              g.docx_path IS NOT NULL AS has_docx, g.pdf_path IS NOT NULL AS has_pdf,
              (g.data_snapshot->>'overall_average')::float AS overall_average
       FROM generated_report_cards g
       JOIN users u ON u.id = g.student_id
       LEFT JOIN classes c ON c.id = g.class_id
       JOIN reporting_periods p ON p.id = g.period_id
       WHERE ${cond.join(' AND ')} ORDER BY g.id DESC LIMIT 500`, params
    )).rows;
    res.json({ reports: rows });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

async function getReportChecked(req, res, { forDownload = false } = {}) {
  const g = (await pool.query('SELECT * FROM generated_report_cards WHERE id = $1', [req.params.id])).rows[0];
  if (!g) { res.status(404).json({ error: 'Report not found.' }); return null; }
  const u = req.user;
  // student: own + published only; parent: linked child + published
  if (u.role === 'student') {
    if (g.student_id !== u.id || g.status !== 'published') { res.status(403).json({ error: 'Not available.' }); return null; }
    return g;
  }
  if (u.role === 'parent') {
    const ok = (await pool.query('SELECT 1 FROM parent_children WHERE parent_id=$1 AND student_id=$2', [u.id, g.student_id])).rows.length > 0;
    if (!ok || g.status !== 'published') { res.status(403).json({ error: 'Not available.' }); return null; }
    return g;
  }
  const schoolId = await userSchool(req, res);
  if (g.school_id !== schoolId && u.role !== 'admin') {
    // teacher of that class may also view
    if (g.class_id) {
      const manage = await userCanManageClass(u, g.class_id);
      if (!manage.ok) { res.status(403).json({ error: 'Not allowed.' }); return null; }
      return g;
    }
    res.status(403).json({ error: 'Not allowed.' });
    return null;
  }
  return g;
}

router.get('/reports/:id/data', authenticateToken, async (req, res) => {
  try {
    const g = await getReportChecked(req, res);
    if (!g) return;
    res.json({ id: g.id, status: g.status, validation: g.validation, data: g.data_snapshot });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/reports/:id/download', authenticateToken, async (req, res) => {
  try {
    const g = await getReportChecked(req, res, { forDownload: true });
    if (!g) return;
    const format = req.query.format === 'pdf' ? 'pdf' : 'docx';
    const p = format === 'pdf' ? g.pdf_path : g.docx_path;
    if (!p || !fs.existsSync(p)) {
      return res.status(404).json({
        error: format === 'pdf'
          ? 'PDF not generated for this report (LibreOffice is required on the server). Try format=docx.'
          : 'Report file missing.',
      });
    }
    const student = (await pool.query('SELECT name FROM users WHERE id = $1', [g.student_id])).rows[0];
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(student?.name)}-report.${format}"`);
    res.setHeader('Content-Type', format === 'pdf'
      ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    fs.createReadStream(p).pipe(res);
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/reports/:id/approve', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const g = await getReportChecked(req, res);
    if (!g) return;
    if (!canAdminister(req.user, g.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    await pool.query(`UPDATE generated_report_cards SET status='approved' WHERE id=$1`, [g.id]);
    await auditLog({ schoolId: g.school_id, userId: req.user.id, action: 'report_approved', entity: 'generated_report_cards', entityId: g.id });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// approve a flagged report anyway (explicit exception per school policy)
router.post('/reports/:id/approve-exception', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const g = await getReportChecked(req, res);
    if (!g) return;
    if (!canAdminister(req.user, g.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required to approve a flagged report.' });
    await pool.query(
      `UPDATE generated_report_cards SET status='approved',
         validation = validation || $2::jsonb WHERE id=$1`,
      [g.id, JSON.stringify([{ code: 'exception_approved', message: reason, by: req.user.id }])]
    );
    await auditLog({ schoolId: g.school_id, userId: req.user.id, action: 'report_exception_approved', entity: 'generated_report_cards', entityId: g.id, meta: { reason } });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/reports/:id/publish', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const g = await getReportChecked(req, res);
    if (!g) return;
    if (!canAdminister(req.user, g.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    await pool.query(
      `UPDATE generated_report_cards SET status='published', published_at=NOW(), published_by=$2 WHERE id=$1`,
      [g.id, req.user.id]
    );
    await auditLog({ schoolId: g.school_id, userId: req.user.id, action: 'report_published', entity: 'generated_report_cards', entityId: g.id });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/reports/:id/unpublish', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const g = await getReportChecked(req, res);
    if (!g) return;
    if (!canAdminister(req.user, g.school_id)) return res.status(403).json({ error: 'Not allowed.' });
    await pool.query(
      `UPDATE generated_report_cards SET status='approved', published_at=NULL, published_by=NULL WHERE id=$1`, [g.id]
    );
    await auditLog({ schoolId: g.school_id, userId: req.user.id, action: 'report_unpublished', entity: 'generated_report_cards', entityId: g.id });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// "Approve & Publish Set" — one click approves reviewable reports of a class set and publishes them.
// Flagged reports (missing_marks, invalid_marks, calculation_error…) stay untouched — they need
// per-report approve-exception.
router.post('/approve-class-set', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    const { period_id, class_id } = req.body || {};
    if (!schoolId || !period_id || !class_id) return res.status(400).json({ error: 'period_id and class_id are required.' });
    if (!canAdminister(req.user, schoolId)) return res.status(403).json({ error: 'Not allowed.' });
    const approved = await pool.query(
      `UPDATE generated_report_cards SET status='approved'
       WHERE school_id=$1 AND period_id=$2 AND class_id=$3
         AND status IN ('pending','ready','ready_for_approval','missing_comments')`,
      [schoolId, period_id, class_id]
    );
    const published = await pool.query(
      `UPDATE generated_report_cards SET status='published', published_at=NOW(), published_by=$4
       WHERE school_id=$1 AND period_id=$2 AND class_id=$3 AND status='approved'`,
      [schoolId, period_id, class_id, req.user.id]
    );
    await auditLog({ schoolId, userId: req.user.id, action: 'reports_published', entity: 'generated_report_cards', entityId: class_id, meta: { period_id, count: published.rowCount } });
    res.json({ ok: true, approved: approved.rowCount, published: published.rowCount });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// "Request Revision" — flags the class set's reports with an HT note and notifies the class teacher.
router.post('/request-revision', authenticateToken, requireRole('head_teacher', 'admin'), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    const { period_id, class_id, note } = req.body || {};
    if (!schoolId || !period_id || !class_id) return res.status(400).json({ error: 'period_id and class_id are required.' });
    if (!canAdminister(req.user, schoolId)) return res.status(403).json({ error: 'Not allowed.' });
    const entry = JSON.stringify([{ code: 'revision_requested', message: String(note || 'Please review and correct this report set.'), by: req.user.id, at: new Date().toISOString() }]);
    const up = await pool.query(
      `UPDATE generated_report_cards SET validation = COALESCE(validation,'[]'::jsonb) || $4::jsonb
       WHERE school_id=$1 AND period_id=$2 AND class_id=$3 AND status <> 'published'`,
      [schoolId, period_id, class_id, entry]
    );
    const cls = (await pool.query(
      `SELECT c.name, c.teacher_id, t.name AS teacher_name FROM classes c JOIN users t ON t.id = c.teacher_id WHERE c.id = $1`, [class_id]
    )).rows[0];
    if (cls?.teacher_id && cls.teacher_id !== req.user.id) {
      await pool.query(
        `INSERT INTO user_notifications (user_id, type, title, body, payload) VALUES ($1,'report_revision_requested',$2,$3,$4)`,
        [cls.teacher_id, 'Revision requested on report cards',
         `The head teacher asked for a revision on the ${cls.name} report card set${note ? `: ${note}` : '.'}`,
         JSON.stringify({ class_id, period_id, url: '/teacher' })]
      ).catch(() => {});
    }
    await auditLog({ schoolId, userId: req.user.id, action: 'report_revision_requested', entity: 'generated_report_cards', entityId: class_id, meta: { period_id, note: note || null } });
    res.json({ ok: true, flagged: up.rowCount, teacher: cls?.teacher_name || null });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// regenerate one report (after mark corrections) — reuses its job's period+template
router.post('/reports/:id/regenerate', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const g = await getReportChecked(req, res);
    if (!g) return;
    const period = (await pool.query('SELECT * FROM reporting_periods WHERE id = $1', [g.period_id])).rows[0];
    const { subjects, levelKey } = await rd.subjectsForClass(g.class_id);
    const version = g.template_version_id
      ? (await pool.query('SELECT * FROM report_template_versions WHERE id = $1', [g.template_version_id])).rows[0]
      : await resolveTemplateVersion(g.school_id, period.report_type, null, levelKey);
    const templateBuf = version ? versionBuffer(version) : null;
    const cfg = withCardGrades(await rd.getGradingConfig(g.school_id), templateBuf);
    const mappings = version ? activeMappings(await loadMappings(version.id)) : [];
    const position = cfg.show_position
      ? await rd.classPositions({ classId: g.class_id, period, gradingConfig: cfg, subjects })
      : { pos: {}, size: 0 };
    const { data, issues } = await rd.buildReportData({
      classId: g.class_id, studentId: g.student_id, period, gradingConfig: cfg,
      position: { pos: position.pos[g.student_id], size: position.size },
    });
    const status = statusFromIssues(issues, false);
    let docxPath = g.docx_path; let pdfPath = g.pdf_path;
    if (templateBuf) {
      const { buffer, warnings } = generateReportDocx(templateBuf, mappings, version.analysis, data, cfg);
      for (const w of warnings) issues.push({ code: 'template_warning', severity: 'warning', message: w });
      const dir = reportCardsDir(g.school_id, g.job_id);
      docxPath = path.join(dir, `${safeFileName(data.student_name)}-${g.student_id}.docx`);
      fs.writeFileSync(docxPath, buffer);
      pdfPath = (await pdfConvert.convertToPdf(docxPath, dir)) || null;
    }
    await pool.query(
      `UPDATE generated_report_cards SET docx_path=$2, pdf_path=$3, status=$4, validation=$5, data_snapshot=$6,
              regenerated_from=$1, created_at=NOW() WHERE id=$1`,
      [g.id, docxPath, pdfPath, status, JSON.stringify(issues), JSON.stringify(data)]
    );
    await auditLog({ schoolId: g.school_id, userId: req.user.id, action: 'report_regenerated', entity: 'generated_report_cards', entityId: g.id });
    res.json({ ok: true, status, validation: issues });
  } catch (e) {
    console.error('[report-cards regenerate]', e);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â• STUDENT / PARENT ACCESS â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

router.get('/my', authenticateToken, requireRole('student'), async (req, res) => {
  try {
    const rows = (await pool.query(
      `SELECT g.id, g.period_id, g.class_id, c.name AS class_name, g.status, g.published_at,
              p.name AS period_name, p.report_type, p.academic_year,
              g.pdf_path IS NOT NULL AS has_pdf, g.docx_path IS NOT NULL AS has_docx,
              (g.data_snapshot->>'overall_average')::float AS overall_average,
              g.data_snapshot->>'overall_grade' AS overall_grade
       FROM generated_report_cards g
       JOIN reporting_periods p ON p.id = g.period_id
       LEFT JOIN classes c ON c.id = g.class_id
       WHERE g.student_id = $1 AND g.status = 'published' ORDER BY g.published_at DESC`, [req.user.id]
    )).rows;
    res.json({ reports: rows });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/children', authenticateToken, requireRole('parent'), async (req, res) => {
  try {
    const rows = (await pool.query(
      `SELECT u.id, u.name FROM parent_children pc JOIN users u ON u.id = pc.student_id WHERE pc.parent_id = $1 ORDER BY u.name`,
      [req.user.id]
    )).rows;
    res.json({ children: rows });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/children/:studentId', authenticateToken, requireRole('parent'), async (req, res) => {
  try {
    const ok = (await pool.query(
      'SELECT 1 FROM parent_children WHERE parent_id=$1 AND student_id=$2', [req.user.id, req.params.studentId]
    )).rows.length > 0;
    if (!ok) return res.status(403).json({ error: 'Not your child.' });
    const rows = (await pool.query(
      `SELECT g.id, g.period_id, g.class_id, c.name AS class_name, g.status, g.published_at,
              p.name AS period_name, p.report_type, p.academic_year,
              g.pdf_path IS NOT NULL AS has_pdf, g.docx_path IS NOT NULL AS has_docx,
              (g.data_snapshot->>'overall_average')::float AS overall_average,
              g.data_snapshot->>'overall_grade' AS overall_grade
       FROM generated_report_cards g
       JOIN reporting_periods p ON p.id = g.period_id
       LEFT JOIN classes c ON c.id = g.class_id
       WHERE g.student_id = $1 AND g.status = 'published' ORDER BY g.published_at DESC`, [req.params.studentId]
    )).rows;
    res.json({ reports: rows });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Dashboard summary for staff
router.get('/dashboard', authenticateToken, requireRole(...STAFF), async (req, res) => {
  try {
    const schoolId = await userSchool(req, res);
    if (!schoolId) return res.json({ students: 0, generated: 0, awaiting: 0, published: 0, errors: 0, pdf_available: pdfConvert.isAvailable() });
    const [students, counts] = await Promise.all([
      pool.query(
        `SELECT COUNT(DISTINCT cm.student_id)::int AS n FROM class_members cm
         JOIN classes c ON c.id = cm.class_id JOIN users t ON t.id = c.teacher_id
         WHERE t.school_id = $1 AND cm.departed_at IS NULL`, [schoolId]
      ),
      pool.query(
        `SELECT status, COUNT(*)::int AS n FROM generated_report_cards WHERE school_id = $1 GROUP BY status`, [schoolId]
      ),
    ]);
    const byStatus = {};
    for (const r of counts.rows) byStatus[r.status] = r.n;
    res.json({
      students: students.rows[0].n,
      generated: Object.values(byStatus).reduce((a, b) => a + b, 0),
      awaiting: (byStatus.ready || 0) + (byStatus.ready_for_approval || 0) + (byStatus.missing_comments || 0),
      published: byStatus.published || 0,
      errors: (byStatus.failed || 0) + (byStatus.invalid_marks || 0) + (byStatus.calculation_error || 0) + (byStatus.missing_marks || 0) + (byStatus.template_mapping_required || 0),
      pdf_available: pdfConvert.isAvailable(),
    });
  } catch (e) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
