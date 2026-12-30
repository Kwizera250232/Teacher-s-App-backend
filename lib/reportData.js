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
const { attendanceTotalsFor } = require('./attendanceSchema');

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

/** The CLASS TEACHER'S COMMENT written when the teacher types none — built from the
 *  student's own results: overall band + strongest subject + subjects below half. */
function autoTeacherComment(overall, subjectRows) {
  if (overall === null || overall === undefined) return '';
  const band = overall >= 90 ? 'Outstanding performance'
    : overall >= 80 ? 'Excellent performance'
    : overall >= 70 ? 'Good performance'
    : overall >= 60 ? 'Fair performance'
    : overall >= 50 ? 'Satisfactory performance'
    : overall >= 40 ? 'Weak performance'
    : 'Poor performance';
  const scored = (subjectRows || []).filter((r) => r.percentage !== null && r.percentage !== undefined);
  const weak = scored.filter((r) => r.percentage < 50).sort((a, b) => a.percentage - b.percentage).map((r) => r.subject_name);
  const best = scored.length ? scored.reduce((a, b) => (b.percentage > a.percentage ? b : a)) : null;
  let c = `${band} (${roundTo(overall, 1)}%).`;
  if (best && best.percentage >= 70) c += ` Strongest in ${best.subject_name}.`;
  if (weak.length) c += ` Needs more effort in ${weak.slice(0, 2).join(' and ')}.`;
  else c += overall >= 60 ? ' Keep it up.' : ' Encourage more practice.';
  return c;
}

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

/** 1-3 from a sheet name or term label ('Term II', 'II', '2', 'Second term'), else null. */
function termNumber(label) {
  const s = String(label || '').toLowerCase().trim();
  const word = s.match(/\b(first|second|third)\b/);
  if (word) return { first: 1, second: 2, third: 3 }[word[1]];
  const m = s.match(/\b(?:term|trimester|trimestre)\s*(iii|ii|i|[123])\b/)
    || s.match(/^(iii|ii|i|[123])$/)
    || s.match(/^([123])(?:st|nd|rd)\s+(?:term|trimester)\b/);
  return m ? ({ i: 1, ii: 2, iii: 3 }[m[1]] || Number(m[1])) : null;
}

/** One sheet per term, tagged {term: 1|2|3}. Duplicates of a term keep the active
 *  one; sheets with custom names take the free term numbers in order. */
function numberedSheets(sheets) {
  const byTerm = {};
  for (const s of sheets) {
    const n = termNumber(s.name);
    if (n && (!byTerm[n] || (s.active && !byTerm[n].active))) byTerm[n] = s;
  }
  for (const s of sheets.filter((x) => !termNumber(x.name))) {
    const free = [1, 2, 3].find((n) => !byTerm[n]);
    if (free) byTerm[free] = s;
  }
  return [1, 2, 3].filter((n) => byTerm[n]).map((n) => ({ ...byTerm[n], term: n }));
}

/** The marks sheet of a report term. No term given → the active sheet. A term
 *  without a sheet → null: another term's marks are never used in its place. */
async function sheetForTerm(classId, term) {
  const n = termNumber(term);
  if (!n) return getActiveSheet(classId);
  return numberedSheets(await termSheets(classId)).find((s) => s.term === n) || null;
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
  // P-number for band-pack cards (P6 A → 6 → the UPPER PRIMARY page)
  const pm = String(cls.name || '').match(/\bp\s*([1-9])/i) || String(cls.name || '').match(/primary\s*([1-9])/i);
  const pnum = pm ? Number(pm[1]) : null;
  const levelDefaults = DEFAULT_SUBJECTS[level] || [];
  const sid = sheetId || (await getActiveSheet(classId))?.id;
  const recorded = sid
    ? (await pool.query(
        `SELECT subject FROM cat_marks WHERE class_id = $1 AND subject IS NOT NULL AND sheet_id = $2
         UNION SELECT subject FROM exam_marks WHERE class_id = $1 AND subject IS NOT NULL AND sheet_id = $2 ORDER BY subject`,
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
  return { subjects: list, level, levelKey, pnum, settings: saved || null };
}

async function classInfo(classId) {
  return (await pool.query(
    `SELECT c.id, c.name, c.class_code, c.grade, c.subject AS class_subject,
            t.name AS teacher_name, t.school_id,
            s.name AS school_name, s.district, s.sector,
            (SELECT COUNT(*)::int FROM class_members cm WHERE cm.class_id = c.id AND cm.departed_at IS NULL) AS class_size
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
  const yearly = period.report_type === 'yearly';
  const sheets = numberedSheets(await termSheets(classId));
  let activeSheets = sheets;
  let currentTerm = null;
  let detailSheets = sheets; // terms printed in their own columns — up to the reported one
  if (!yearly) {
    const sh = await sheetForTerm(classId, period.term_label);
    activeSheets = sh ? [sh] : [];
    currentTerm = termNumber(period.term_label) || sheets.find((s) => s.id === sh?.id)?.term || 1;
    detailSheets = sheets.filter((s) => s.term < currentTerm).concat(sh ? [{ ...sh, term: currentTerm }] : []);
  }
  if (!activeSheets.length) issues.push({ code: 'missing_marks', message: 'No term sheet found for this period.' });
  const primarySheet = activeSheets[activeSheets.length - 1] || null;

  const { subjects, level, settings, levelKey, pnum } = await subjectsForClass(classId, primarySheet?.id);
  // UCLASS never invents a MAX: the one printed on the uploaded card wins at fill time
  // (lib/docxEngine); a card that leaves it blank gets the denominators recorded on the marks.
  const scale = (pct, max) => (pct === null || pct === undefined || !max ? null : roundTo((pct * max) / 100, cfg.decimals));
  const comments = await commentsFor(period.id, classId, studentId);
  // Report-card attendance auto-fills from the daily roll when the teacher
  // didn't type days manually — manually entered numbers always win.
  if (comments.attendance_present === null || comments.attendance_total === null) {
    try {
      const att = await attendanceTotalsFor(classId, studentId);
      if (att.total) {
        comments.attendance_present = att.present;
        comments.attendance_total = att.total;
      }
    } catch {}
  }

  const sheetMarks = [];
  for (const sh of detailSheets) {
    const current = yearly || sh.term === currentTerm;
    sheetMarks.push({
      sh, current,
      c: await subjectScoresForSheet(classId, studentId, sh.id),
      // a mid-term report carries CAT marks only
      e: current && period.report_type === 'mid_term' ? {} : await examScores(classId, studentId, sh.id),
    });
  }

  // per-subject rows
  const subjectRows = [];
  const termPcts = []; // for yearly
  for (let i = 0; i < subjects.length; i++) {
    const name = subjects[i];
    const key = canonSubj(name);
    let cat = null; let exam = null;
    const perTerm = [];
    let recordedName = null;
    for (const { sh, current, c, e } of sheetMarks) {
      if (current) recordedName = e[key]?.name || c[key]?.name || recordedName;
      const cs = c[key]?.score ?? null;
      const es = e[key]?.score ?? null;
      perTerm.push({
        term: sh.term, cat: cs, exam: es,
        cat_raw: c[key]?.raw ?? null, cat_out: c[key]?.out_of ?? null,
        exam_raw: e[key]?.raw ?? null, exam_out: e[key]?.out_of ?? null,
      });
      // validate raw entries
      for (const en of (current && c[key]?.entries) || []) {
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
    for (const pt of perTerm) termMap[`term${pt.term}`] = termDetail(pt);
    // one MAX per row on the card → every term is expressed out of the same maximum
    const baseMax = (termMap[`term${currentTerm}`] || Object.values(termMap).filter(Boolean).pop())?.max || null;
    for (const d of Object.values(termMap)) {
      if (!d || !baseMax || !d.max || d.max === baseMax) continue;
      const f = baseMax / d.max;
      for (const k of ['cat', 'cat_out', 'exam', 'exam_out', 'total']) {
        if (d[k] !== null && d[k] !== undefined) d[k] = roundTo(d[k] * f, cfg.decimals);
      }
      d.max = baseMax;
    }
    const termCols = { ...termMap };
    const details = Object.values(termMap).filter(Boolean);
    const annMax = roundTo(details.reduce((a, d) => a + (d.max || 0), 0), cfg.decimals);
    const annTot = details.length ? roundTo(details.reduce((a, d) => a + (d.total || 0), 0), cfg.decimals) : null;
    // 'TERM ___' group on grouped cards = the period being reported
    const periodDetail = yearly ? null : (termMap[`term${currentTerm}`] || null);
    const currentPt = perTerm.find((pt) => pt.term === currentTerm) || { cat: null, exam: null };
    const denPts = yearly ? perTerm : [currentPt];
    // denominators recorded in the marks themselves — the doc's own truth
    const catOut = denPts.reduce((a, pt) => a + (pt.cat_out || 0), 0) || null;
    const examOut = denPts.reduce((a, pt) => a + (pt.exam_out || 0), 0) || null;
    if (period.report_type === 'yearly') {
      const termVals = [1, 2, 3].map((n) => {
        const pt = perTerm.find((x) => x.term === n);
        return !pt || (pt.cat === null && pt.exam === null) ? null : subjectTotal(pt.cat, pt.exam, cfg).pct;
      });
      termPcts.push(termVals);
      const { pct } = annualAverage(termVals, cfg);
      const max = baseMax;
      subjectRows.push({
        subject_order: i + 1,
        subject_name: displaySubj(name),
        recorded_name: recordedName || name,
        marks_obtained: scale(perTerm[0]?.cat ?? null, max),
        exam_marks: scale(perTerm[perTerm.length - 1]?.exam ?? null, max),
        term_scores: termVals,
        total_marks: scale(pct, max),
        maximum_marks: max,
        out_of: baseMax,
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
      cat = currentPt.cat; exam = currentPt.exam;
      if (period.report_type === 'mid_term') {
        const max = baseMax;
        subjectRows.push({
          subject_order: i + 1,
          subject_name: displaySubj(name),
        recorded_name: recordedName || name,
          marks_obtained: scale(cat, max),
          exam_marks: null,
          total_marks: scale(cat, max),
          maximum_marks: max,
          out_of: baseMax,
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
        const max = baseMax;
        const { pct, missing } = subjectTotal(cat, exam, cfg);
        subjectRows.push({
          subject_order: i + 1,
          subject_name: displaySubj(name),
        recorded_name: recordedName || name,
          marks_obtained: scale(cat, max),
          exam_marks: scale(exam, max),
          total_marks: scale(pct, max),
          maximum_marks: max,
          out_of: baseMax,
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

  // overall average of each printed term, for per-term indicator rows
  const termAverages = {};
  for (const n of [1, 2, 3]) {
    const vals = subjectRows.map((r) => r[`term${n}`]?.pct).filter((v) => v !== null && v !== undefined);
    termAverages[n] = vals.length ? roundTo(vals.reduce((a, b) => a + b, 0) / vals.length, cfg.decimals) : null;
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
  const maxTotal = subjectRows.reduce((a, r) => a + (r.maximum_marks ?? 0), 0) || null;
  const promotion = promotionStatus(overall, cfg);
  const ht = await headTeacherName(info.school_id);

  const termName = yearly ? sheets.map((s) => s.name).join(' / ') : `Term ${['I', 'II', 'III'][currentTerm - 1]}`;
  const sd = await schoolDetails(info.school_id);
  const teacherComment = comments.class_teacher_comment || autoTeacherComment(overall, subjectRows);
  const data = {
    school_name: sd.school_name || info.school_name || '',
    school_district: sd.district || info.district || '',
    school_sector: info.sector || '',
    school_logo: sd.logo || settings?.logo || '',
    student_name: student.name || '',
    student_id: student.id,
    student_email: student.email || '',
    student_date_of_birth: '',
    student_photo: '',                    // filled as an embedded image, not text
    _student_photo_path: studentPhotoPath, // internal — local file path for the engine
    class_name: info.name || '',
    class_code: info.class_code || '',
    _band: { levelKey, pnum }, // which band-page of a multi-band card this class takes
    level,
    academic_year: (period.id && period.academic_year) || sd.academic_year || period.academic_year || '',
    term_name: termName,
    period_name: (period.id && period.name) || (yearly ? 'Annual' : `${termName} — ${period.report_type === 'mid_term' ? 'Mid-Term' : 'End-of-Term'}`),
    current_term: yearly ? 'annual' : currentTerm,
    term_averages: termAverages,
    report_type: { mid_term: 'Mid-Term', end_term: 'End-of-Term', yearly: 'Annual' }[period.report_type] || '',
    class_teacher: info.teacher_name || '',
    head_teacher: ht || '',
    date_today: new Date().toISOString().slice(0, 10),
    total_marks: roundTo(totalMarks, cfg.decimals),
    maximum_marks: maxTotal,
    overall_average: overall,
    overall_grade: getGrade(overall, cfg),
    class_position: cfg.show_position ? position?.pos ?? null : null,
    class_size: position?.size || info.class_size || null,
    attendance_present: comments.attendance_present,
    attendance_total: comments.attendance_total,
    attendance_percent:
      comments.attendance_present !== null && comments.attendance_total
        ? roundTo((comments.attendance_present / comments.attendance_total) * 100, 0)
        : null,
    conduct: comments.conduct,
    promotion_status: promotion,
    class_teacher_comment: teacherComment,
    head_teacher_comment: comments.head_teacher_comment,
    next_steps: '',
    subjects: subjectRows,
    terms: activeSheets.map((s, i) => ({
      term_name: s.name,
      average: null,
    })),
    has_subjects: subjectRows.length > 0,
    has_comments: Boolean(teacherComment || comments.head_teacher_comment),
    has_attendance: comments.attendance_present !== null && comments.attendance_total !== null,
    has_position: Boolean(cfg.show_position && position?.pos),
  };

  // yearly: term columns (per-subject term pct is inside subjects[].term_scores;
  // overall term average = mean of that term's subject pcts)
  if (period.report_type === 'yearly') {
    for (let ti = 0; ti < Math.max(3, cfg.terms_per_year); ti++) {
      const vals = subjectRows.map((r) => r.term_scores?.[ti]).filter((v) => v !== null && v !== undefined);
      data[`term${ti + 1}_average`] = vals.length ? roundTo(vals.reduce((a, b) => a + b, 0) / vals.length, cfg.decimals) : null;
    }
    data.terms = activeSheets.map((s) => ({ term_name: s.name, average: data[`term${s.term}_average`] }));
  }

  if (!data.class_teacher_comment) {
    issues.push({ code: 'missing_comments', severity: 'warning', message: 'Class teacher remark is empty.' });
  }
  if (missingCount === subjectRows.length) {
    issues.push({ code: 'missing_marks', message: 'No marks recorded for this student in this period.' });
  }

  return { data, issues, info };
}

/** Rank a class for a period (equal averages share a rank, students without marks have
 *  none). Returns {pos:{studentId→rank}, size}. */
async function classPositions({ classId, period, gradingConfig, subjects }) {
  const cfg = gradingConfig || mergeConfig(null);
  const roster = (await pool.query('SELECT student_id AS id FROM class_members WHERE class_id = $1 AND departed_at IS NULL', [classId])).rows;
  const yearly = period.report_type === 'yearly';
  let sheets = numberedSheets(await termSheets(classId));
  if (!yearly) {
    const sh = await sheetForTerm(classId, period.term_label);
    sheets = sh ? [sh] : [];
  }
  const scoresIn = async (table, sheetId) => {
    const out = {};
    for (const r of (await pool.query(
      `SELECT student_id, subject, SUM(marks_obtained)::float AS m, SUM(COALESCE(NULLIF(total_marks,0),100))::float AS t
       FROM ${table} WHERE class_id = $1 AND sheet_id = $2 GROUP BY student_id, subject`, [classId, sheetId]
    )).rows) (out[r.student_id] ||= {})[canonSubj(r.subject)] = Math.round((r.m / r.t) * 1000) / 10;
    return out;
  };
  const marks = [];
  for (const sh of sheets) {
    marks.push({
      term: sh.term,
      cat: await scoresIn('cat_marks', sh.id),
      exam: period.report_type === 'mid_term' ? {} : await scoresIn('exam_marks', sh.id),
    });
  }
  const pctIn = (m, id, key) => (m ? subjectTotal(m.cat[id]?.[key] ?? null, m.exam[id]?.[key] ?? null, cfg).pct : null);
  const totals = roster.map(({ id }) => {
    const pcts = subjects.map(canonSubj).map((key) => ({
      pct: yearly
        ? annualAverage([1, 2, 3].map((n) => pctIn(marks.find((m) => m.term === n), id, key)), cfg).pct
        : pctIn(marks[0], id, key),
    }));
    return { id, pct: overallAverage(pcts, cfg).pct };
  }).filter((t) => t.pct !== null).sort((a, b) => b.pct - a.pct);
  const pos = {};
  totals.forEach((t, i) => { pos[t.id] = i && totals[i - 1].pct === t.pct ? pos[totals[i - 1].id] : i + 1; });
  return { pos, size: roster.length };
}

module.exports = {
  schoolIdForClass,
  termNumber,
  numberedSheets,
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
