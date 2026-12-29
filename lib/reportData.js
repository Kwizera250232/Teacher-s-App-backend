/**
 * Report-card data assembly.
 * Reads authorized academic records (cat_marks / exam_marks / cat_term_sheets /
 * midterm_report_settings) and produces one canonical data object per student —
 * the same shape used by placeholders, table mapping and validation.
 *
 * Marks semantics mirror routes/cat_marks.js exactly:
 *  - subject CAT score  = SUM(marks_obtained)/SUM(total_marks) * 100 per sheet
 *  - subject exam score = exam_marks /100 per sheet
 *  - end-term combined  = weighted cat/exam pct (grading config)
 *  - yearly             = weighted mean of per-term combined pct
 */
const pool = require('../db');
const { mergeConfig, roundTo, getGrade, getGradeLabel, subjectTotal, overallAverage, annualAverage, promotionStatus, validateMark } = require('./gradingEngine');

const DEFAULT_SUBJECTS = {
  Primary: ['Mathematics', 'SET', 'Kinyarwanda', 'SRS', 'English', 'French', 'Creative Arts', 'Physical Education'],
  Secondary: ['Geography', 'History', 'Literature in English', 'Entrepreneurship', 'English', 'French', 'Kinyarwanda',
    'General Studies and Communication', 'Computer', 'Library', 'Sports / Clubs'],
};

const normSubj = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const canonSubj = (n) => {
  const k = normSubj(n);
  if (k === 'ssr' || k === 'sst' || k === 'srs' || k.startsWith('socialandreligious')) return 'srs';
  if (k === 'set' || k.startsWith('scienceandelementary')) return 'set';
  if (k.startsWith('physicaleducation') || k === 'pheducation' || k === 'pes') return 'physicaleducation';
  return k.replace(/s$/, '');
};
const displaySubj = (n) => ({ srs: 'SRS', set: 'SET', physicaleducation: 'Physical Education' }[canonSubj(n)] || n);
const commentFor = (pct) => (pct >= 90 ? 'Outstanding' : pct >= 80 ? 'Excellent' : pct >= 70 ? 'Good' : pct >= 60 ? 'Fair' : pct >= 50 ? 'Improve' : pct >= 40 ? 'Weak' : 'Needs help');

function orderByRef(items, refOrder) {
  return [...items].sort((a, b) => {
    const ia = refOrder.findIndex((d) => canonSubj(d) === canonSubj(a));
    const ib = refOrder.findIndex((d) => canonSubj(d) === canonSubj(b));
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return a.localeCompare(b);
  });
}

async function schoolIdForClass(classId) {
  const row = (await pool.query(
    'SELECT t.school_id FROM classes c JOIN users t ON t.id = c.teacher_id WHERE c.id = $1', [classId]
  )).rows[0];
  return row?.school_id || null;
}

async function termSheets(classId) {
  return (await pool.query(
    'SELECT id, name, active FROM cat_term_sheets WHERE class_id = $1 ORDER BY id', [classId]
  )).rows;
}

async function getActiveSheet(classId) {
  const r = await pool.query(
    'SELECT * FROM cat_term_sheets WHERE class_id = $1 AND active = TRUE ORDER BY id DESC LIMIT 1', [classId]
  );
  return r.rows[0] || null;
}

/** The sheet matching a report term label ('I' → 'Term I'); falls back to active. */
async function sheetForTerm(classId, term) {
  const t = String(term || '').replace(/^term\s*/i, '').trim().toLowerCase();
  if (t) {
    const sheets = await termSheets(classId);
    const match = sheets.find((s) => String(s.name || '').replace(/^term\s*/i, '').trim().toLowerCase() === t);
    if (match) return match;
  }
  return getActiveSheet(classId);
}

/** Subject CAT score /100 for one sheet: SUM(obtained)/SUM(total) — same as cat_marks.js */
async function subjectScoresForSheet(classId, studentId, sheetId) {
  const rows = (await pool.query(
    `SELECT subject, SUM(marks_obtained)::float AS m, SUM(COALESCE(NULLIF(total_marks,0),100))::float AS t,
            json_agg(json_build_object('o', marks_obtained, 't', COALESCE(NULLIF(total_marks,0),100))) AS entries
     FROM cat_marks WHERE class_id = $1 AND student_id = $2 AND sheet_id = $3 GROUP BY subject`,
    [classId, studentId, sheetId]
  )).rows;
  const out = {};
  for (const r of rows) {
    out[canonSubj(r.subject)] = {
      name: r.subject,
      score: Math.round((r.m / r.t) * 1000) / 10,
      raw: Math.round(r.m * 10) / 10,
      out_of: Math.round(r.t * 10) / 10,
      entries: r.entries,
    };
  }
  return out;
}

async function examScores(classId, studentId, sheetId) {
  const rows = (await pool.query(
    `SELECT subject, marks_obtained::float AS m, COALESCE(NULLIF(total_marks,0),100)::float AS t
     FROM exam_marks WHERE class_id = $1 AND student_id = $2 AND sheet_id = $3`,
    [classId, studentId, sheetId]
  )).rows;
  const out = {};
  for (const r of rows) out[canonSubj(r.subject)] = { name: r.subject, score: Math.round((r.m / r.t) * 1000) / 10, raw: r.m, out_of: r.t };
  return out;
}

/** Guess a class's level key: 'nursery' | 'primary' | 'secondary'. */
function classLevelKey(className, savedLevel) {
  if (savedLevel) return String(savedLevel).toLowerCase();
  const n = String(className || '');
  if (/nur|baby|middle|top|^n[123]\b/i.test(n)) return 'nursery';
  if (/^s|sec|o-level|a-level/i.test(n)) return 'secondary';
  return 'primary';
}

/** Subjects for a class — same resolution as cat_marks.js loadSettings(). */
async function subjectsForClass(classId, sheetId) {
  const saved = (await pool.query('SELECT * FROM midterm_report_settings WHERE class_id = $1', [classId])).rows[0];
  const cls = (await pool.query('SELECT name FROM classes WHERE id = $1', [classId])).rows[0] || {};
  const level = saved?.level || (/^s|sec/i.test(cls.name || '') ? 'Secondary' : 'Primary');
  const levelKey = classLevelKey(cls.name, saved?.level);
  const levelDefaults = DEFAULT_SUBJECTS[level] || [];
  const sid = sheetId || (await getActiveSheet(classId))?.id;
  const recorded = sid
    ? (await pool.query(
        'SELECT DISTINCT subject FROM cat_marks WHERE class_id = $1 AND subject IS NOT NULL AND sheet_id = $2 ORDER BY subject',
        [classId, sid]
      )).rows.map((r) => r.subject).filter(Boolean)
    : [];
  const savedList = (Array.isArray(saved?.subjects) ? saved.subjects : []).filter((s) => s && normSubj(s) !== 'general');
  const removedSaved = new Set((Array.isArray(saved?.removed_subjects) ? saved.removed_subjects : []).map(canonSubj));
  const recordedOrdered = orderByRef(recorded.filter((r) => normSubj(r) !== 'general'), levelDefaults);
  let subjects;
  if (savedList.length) {
    subjects = [...savedList];
    for (const r of recordedOrdered) {
      if (removedSaved.has(canonSubj(r))) continue;
      if (!subjects.some((s) => canonSubj(s) === canonSubj(r))) subjects.push(r);
    }
  } else {
    subjects = orderByRef([...levelDefaults, ...recordedOrdered.filter((r) => !levelDefaults.some((d) => canonSubj(d) === canonSubj(r)))], levelDefaults);
  }
  const list = subjects.filter((s, i) => subjects.findIndex((x) => canonSubj(x) === canonSubj(s)) === i);
  return { subjects: list, level, levelKey, settings: saved || null };
}

async function classInfo(classId) {
  return (await pool.query(
    `SELECT c.id, c.name, c.class_code, c.grade, c.subject AS class_subject,
            t.name AS teacher_name, t.school_id,
            s.name AS school_name, s.district
     FROM classes c
     JOIN users t ON t.id = c.teacher_id
     LEFT JOIN schools s ON s.id = t.school_id
     WHERE c.id = $1`, [classId]
  )).rows[0] || null;
}

/** School-level report details set by the head teacher (Report Cards → School details). */
async function schoolDetails(schoolId) {
  if (!schoolId) return {};
  return (await pool.query(
    'SELECT school_name, district, academic_year, logo FROM school_report_details WHERE school_id = $1', [schoolId]
  )).rows[0] || {};
}

async function headTeacherName(schoolId) {
  if (!schoolId) return null;
  return (await pool.query(
    `SELECT name FROM users WHERE school_id = $1 AND role = 'head_teacher' ORDER BY id LIMIT 1`, [schoolId]
  )).rows[0]?.name || null;
}

async function gradingConfigForSchool(schoolId) {
  if (!schoolId) return mergeConfig(null);
  const row = (await pool.query('SELECT config FROM school_grading_configs WHERE school_id = $1', [schoolId])).rows[0];
  return mergeConfig(row?.config);
}

async function getGradingConfig(schoolId) {
  const row = schoolId
    ? (await pool.query('SELECT config FROM school_grading_configs WHERE school_id = $1', [schoolId])).rows[0]
    : null;
  return mergeConfig(row?.config);
}

/** Comments + attendance + conduct for a student/period/class. */
async function commentsFor(periodId, classId, studentId) {
  const rows = (await pool.query(
    `SELECT subject, subject_comment, class_teacher_comment, head_teacher_comment,
            conduct, attendance_present, attendance_total
     FROM report_card_comments WHERE period_id = $1 AND class_id = $2 AND student_id = $3`,
    [periodId, classId, studentId]
  )).rows;
  const overall = rows.find((r) => !r.subject) || {};
  const bySubject = {};
  for (const r of rows) if (r.subject) bySubject[canonSubj(r.subject)] = r.subject_comment;
  return {
    class_teacher_comment: overall.class_teacher_comment || '',
    head_teacher_comment: overall.head_teacher_comment || '',
    conduct: overall.conduct || '',
    attendance_present: overall.attendance_present ?? null,
    attendance_total: overall.attendance_total ?? null,
    bySubject,
  };
}

/**
 * Build one student's report data for a reporting period.
 * period: reporting_periods row. Returns { data, issues[] }.
 */
async function buildReportData({ classId, studentId, period, gradingConfig, position }) {
  const cfg = gradingConfig || mergeConfig(null);
  const issues = [];
  const info = await classInfo(classId);
  if (!info) throw new Error('Class not found');

  const student = (await pool.query(
    `SELECT u.id, u.name, u.email, up.home_address, up.avatar_path
     FROM users u LEFT JOIN user_profiles up ON up.user_id = u.id WHERE u.id = $1`, [studentId]
  )).rows[0];
  if (!student) throw new Error('Student not found');

  // student photo: resolve their avatar to a local file the DOCX engine can embed
  const avatarPath = student.avatar_path || '';
  const photoFile = avatarPath.startsWith('/uploads/')
    ? require('path').join(__dirname, '..', avatarPath)
    : null;
  const studentPhotoPath = photoFile && require('fs').existsSync(photoFile) ? photoFile : null;

  // which sheets feed this period?
  const sheets = await termSheets(classId);
  let activeSheets;
  if (period.report_type === 'yearly') {
    activeSheets = sheets;
  } else {
    const sh = await sheetForTerm(classId, period.term_label);
    activeSheets = sh ? [sh] : [];
  }
  if (!activeSheets.length) issues.push({ code: 'missing_marks', message: 'No term sheet found for this period.' });
  const primarySheet = activeSheets[activeSheets.length - 1] || null;

  const { subjects, level, settings } = await subjectsForClass(classId, primarySheet?.id);
  // Subject max marks come from the school's own document (Max column or '/N' headers);
  // canonical data stays 0-100 percentages, max shown = 100 unless the doc says otherwise.
  const maxFor = () => 100;
  const scale = (pct, max) => (pct === null || pct === undefined ? null : roundTo((pct * max) / 100, cfg.decimals));
  const comments = await commentsFor(period.id, classId, studentId);

  // per-subject rows
  const subjectRows = [];
  const termPcts = []; // for yearly
  for (let i = 0; i < subjects.length; i++) {
    const name = subjects[i];
    const key = canonSubj(name);
    let cat = null; let exam = null;
    const perTerm = [];
    for (const sh of activeSheets) {
      const c = await subjectScoresForSheet(classId, studentId, sh.id);
      const e = await examScores(classId, studentId, sh.id);
      const cs = c[key]?.score ?? null;
      const es = e[key]?.score ?? null;
      perTerm.push({
        sheet: sh, cat: cs, exam: es,
        cat_raw: c[key]?.raw ?? null, cat_out: c[key]?.out_of ?? null,
        exam_raw: e[key]?.raw ?? null, exam_out: e[key]?.out_of ?? null,
      });
      // validate raw entries
      for (const en of c[key]?.entries || []) {
        const err = validateMark(en.o, en.t);
        if (err) issues.push({ code: 'invalid_marks', message: `${name}: ${err}.` });
      }
    }
    // grouped-column cards (TERM n → CAT/EXAM/TOT/%/GR): raw marks against the
    // marks' own recorded denominators — the doc is only ever completed, never rescaled.
    const termDetail = (pt) => {
      if (!pt || (pt.cat === null && pt.exam === null)) return null;
      const { pct } = subjectTotal(pt.cat, pt.exam, cfg);
      return {
        cat: pt.cat_raw ?? scale(pt.cat, 100),
        cat_out: pt.cat_out,
        exam: pt.exam_raw,
        exam_out: pt.exam_out,
        total: roundTo((pt.cat_raw ?? 0) + (pt.exam_raw ?? 0), cfg.decimals),
        pct,
        grade: getGrade(pct, cfg),
        max: roundTo((pt.cat_out ?? 0) + (pt.exam !== null ? (pt.exam_out ?? 0) : 0), cfg.decimals),
        comment: comments.bySubject[key] || (pct !== null ? commentFor(pct) : ''),
      };
    };
    const termMap = {};
    for (const pt of perTerm) {
      const idx = sheets.findIndex((s) => s.id === pt.sheet?.id);
      if (idx >= 0 && idx < 3) termMap[`term${idx + 1}`] = termDetail(pt);
    }
    const termCols = {
      term1: termMap.term1 || null,
      term2: termMap.term2 || null,
      term3: termMap.term3 || null,
    };
    const details = Object.values(termMap).filter(Boolean);
    const annMax = roundTo(details.reduce((a, d) => a + (d.max || 0), 0), cfg.decimals);
    const annTot = roundTo(details.reduce((a, d) => a + (d.total || 0), 0), cfg.decimals);
    // 'TERM ___' group on grouped cards = the period being reported
    const periodDetail = period.report_type === 'yearly' ? null : (termCols.term1 || termCols.term2 || termCols.term3 || null);
    // denominators recorded in the marks themselves — the doc's own truth
    const catOut = perTerm.reduce((a, pt) => a + (pt.cat_out || 0), 0) || null;
    const examOut = perTerm.reduce((a, pt) => a + (pt.exam_out || 0), 0) || null;
    if (period.report_type === 'yearly') {
      const termVals = perTerm.map((pt) =>
        pt.cat === null && pt.exam === null ? null : subjectTotal(pt.cat, pt.exam, cfg).pct
      );
      termPcts.push(termVals);
      const { pct } = annualAverage(termVals, cfg);
      const max = maxFor(name);
      subjectRows.push({
        subject_order: i + 1,
        subject_name: displaySubj(name),
        marks_obtained: scale(perTerm[0]?.cat ?? null, max),
        exam_marks: scale(perTerm[perTerm.length - 1]?.exam ?? null, max),
        term_scores: termVals,
        total_marks: scale(pct, max),
        maximum_marks: max,
        out_of: annMax || null,
        cat_out: catOut,
        exam_out: examOut,
        period: null,
        ...termCols,
        annual: { total: annTot, max: annMax || null, pct, grade: getGrade(pct, cfg), comment: comments.bySubject[key] || (pct !== null ? commentFor(pct) : '') },
        percentage: pct,
        grade: getGrade(pct, cfg),
        grade_label: getGradeLabel(pct, cfg),
        teacher_comment: comments.bySubject[key] || (pct !== null ? commentFor(pct) : ''),
        missing: pct === null,
      });
    } else {
      const pt = perTerm[perTerm.length - 1] || { cat: null, exam: null };
      cat = pt.cat; exam = pt.exam;
      if (period.report_type === 'mid_term') {
        const max = maxFor(name);
        subjectRows.push({
          subject_order: i + 1,
          subject_name: displaySubj(name),
          marks_obtained: scale(cat, max),
          exam_marks: null,
          total_marks: scale(cat, max),
          maximum_marks: max,
          out_of: termCols.term1?.max ?? termCols.term2?.max ?? termCols.term3?.max ?? null,
          cat_out: catOut,
          exam_out: examOut,
          period: periodDetail,
          ...termCols,
          annual: null,
          percentage: cat,
          grade: getGrade(cat, cfg),
          grade_label: getGradeLabel(cat, cfg),
          teacher_comment: comments.bySubject[key] || (cat !== null ? commentFor(cat) : ''),
          missing: cat === null,
        });
      } else {
        const max = maxFor(name);
        const { pct, missing } = subjectTotal(cat, exam, cfg);
        subjectRows.push({
          subject_order: i + 1,
          subject_name: displaySubj(name),
          marks_obtained: scale(cat, max),
          exam_marks: scale(exam, max),
          total_marks: scale(pct, max),
          maximum_marks: max,
          out_of: termCols.term1?.max ?? termCols.term2?.max ?? termCols.term3?.max ?? null,
          cat_out: catOut,
          exam_out: examOut,
          period: periodDetail,
          ...termCols,
          annual: null,
          percentage: pct,
          grade: getGrade(pct, cfg),
          grade_label: getGradeLabel(pct, cfg),
          teacher_comment: comments.bySubject[key] || (pct !== null ? commentFor(pct) : ''),
          missing,
        });
      }
    }
  }

  const missingSubs = subjectRows.filter((r) => (Array.isArray(r.missing) ? r.missing.length : r.missing));
  if (missingSubs.length) {
    issues.push({
      code: 'missing_marks',
      message: `Missing marks: ${missingSubs.map((r) => r.subject_name).join(', ')}.`,
    });
  }

  const { pct: overall, missingCount } = overallAverage(subjectRows, cfg);
  const totalMarks = subjectRows.reduce((a, r) => a + (r.total_marks ?? 0), 0);
  const maxTotal = subjectRows.reduce((a, r) => a + (r.maximum_marks ?? 100), 0);
  const promotion = promotionStatus(overall, cfg);
  const ht = await headTeacherName(info.school_id);

  const termNames = activeSheets.map((s) => s.name);
  const sd = await schoolDetails(info.school_id);
  const data = {
    school_name: sd.school_name || info.school_name || '',
    school_district: sd.district || info.district || '',
    school_logo: sd.logo || settings?.logo || '',
    student_name: student.name || '',
    student_id: student.id,
    student_email: student.email || '',
    student_date_of_birth: '',
    student_photo: '',                    // filled as an embedded image, not text
    _student_photo_path: studentPhotoPath, // internal — local file path for the engine
    class_name: info.name || '',
    class_code: info.class_code || '',
    level,
    academic_year: period.academic_year || sd.academic_year || '',
    term_name: period.term_label ? `Term ${period.term_label}` : (termNames.join(' / ') || ''),
    period_name: period.name || '',
    report_type: { mid_term: 'Mid-Term', end_term: 'End-of-Term', yearly: 'Annual' }[period.report_type] || '',
    class_teacher: info.teacher_name || '',
    head_teacher: ht || '',
    date_today: new Date().toISOString().slice(0, 10),
    total_marks: roundTo(totalMarks, cfg.decimals),
    maximum_marks: maxTotal,
    overall_average: overall,
    overall_grade: getGrade(overall, cfg),
    class_position: cfg.show_position ? position?.pos ?? null : null,
    class_size: position?.size ?? null,
    attendance_present: comments.attendance_present,
    attendance_total: comments.attendance_total,
    attendance_percent:
      comments.attendance_present !== null && comments.attendance_total
        ? roundTo((comments.attendance_present / comments.attendance_total) * 100, 0)
        : null,
    conduct: comments.conduct,
    promotion_status: promotion,
    class_teacher_comment: comments.class_teacher_comment,
    head_teacher_comment: comments.head_teacher_comment,
    next_steps: '',
    subjects: subjectRows,
    terms: activeSheets.map((s, i) => ({
      term_name: s.name,
      average: null,
    })),
    has_subjects: subjectRows.length > 0,
    has_comments: Boolean(comments.class_teacher_comment || comments.head_teacher_comment),
    has_attendance: comments.attendance_present !== null && comments.attendance_total !== null,
    has_position: Boolean(cfg.show_position && position?.pos),
  };

  // yearly: term columns (per-subject term pct is inside subjects[].term_scores;
  // overall term average = mean of that term's subject pcts)
  if (period.report_type === 'yearly') {
    const nTerms = activeSheets.length;
    for (let ti = 0; ti < Math.max(nTerms, cfg.terms_per_year); ti++) {
      const vals = subjectRows.map((r) => r.term_scores?.[ti]).filter((v) => v !== null && v !== undefined);
      data[`term${ti + 1}_average`] = vals.length ? roundTo(vals.reduce((a, b) => a + b, 0) / vals.length, cfg.decimals) : null;
    }
    data.terms = activeSheets.map((s, i) => ({ term_name: s.name, average: data[`term${i + 1}_average`] }));
  }

  if (!comments.class_teacher_comment) {
    issues.push({ code: 'missing_comments', severity: 'warning', message: 'Class teacher remark is empty.' });
  }
  if (missingCount === subjectRows.length) {
    issues.push({ code: 'missing_marks', message: 'No marks recorded for this student in this period.' });
  }

  return { data, issues, info };
}

/** Rank a class for a period. Returns {pos:{studentId→rank}, size}. */
async function classPositions({ classId, period, gradingConfig, subjects }) {
  const roster = (await pool.query(
    'SELECT u.id FROM class_members cm JOIN users u ON u.id = cm.student_id WHERE cm.class_id = $1', [classId]
  )).rows;
  const cfg = gradingConfig || mergeConfig(null);
  const totals = [];
  const sheets = await termSheets(classId);
  let activeSheets;
  if (period.report_type === 'yearly') activeSheets = sheets;
  else {
    const sh = await sheetForTerm(classId, period.term_label);
    activeSheets = sh ? [sh] : [];
  }
  for (const s of roster) {
    const pcts = [];
    for (const name of subjects) {
      const key = canonSubj(name);
      if (period.report_type === 'yearly') {
        const termVals = [];
        for (const sh of activeSheets) {
          const c = await subjectScoresForSheet(classId, s.id, sh.id);
          const e = await examScores(classId, s.id, sh.id);
          const cs = c[key]?.score ?? null;
          const es = e[key]?.score ?? null;
          termVals.push(cs === null && es === null ? null : subjectTotal(cs, es, cfg).pct);
        }
        pcts.push(annualAverage(termVals, cfg).pct);
      } else {
        const sh = activeSheets[activeSheets.length - 1];
        if (!sh) { pcts.push(null); continue; }
        const c = await subjectScoresForSheet(classId, s.id, sh.id);
        const e = period.report_type === 'mid_term' ? {} : await examScores(classId, s.id, sh.id);
        const cs = c[key]?.score ?? null;
        const es = e[key]?.score ?? null;
        pcts.push(period.report_type === 'mid_term' ? cs : subjectTotal(cs, es, cfg).pct);
      }
    }
    const { pct } = overallAverage(pcts.map((p) => ({ pct: p })), cfg);
    totals.push({ id: s.id, pct });
  }
  totals.sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1));
  const pos = {};
  totals.forEach((t, i) => { pos[t.id] = i + 1; });
  return { pos, size: roster.length };
}

module.exports = {
  schoolIdForClass,
  termSheets,
  getActiveSheet,
  sheetForTerm,
  subjectScoresForSheet,
  examScores,
  subjectsForClass,
  classInfo,
  schoolDetails,
  headTeacherName,
  getGradingConfig,
  gradingConfigForSchool,
  commentsFor,
  buildReportData,
  classPositions,
  canonSubj,
  displaySubj,
  commentFor,
};
