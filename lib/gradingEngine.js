/**
 * Configurable grading & calculation engine (per school).
 * All math is decimal-safe (floats rounded through configured precision,
 * compared with an epsilon). Missing marks stay MISSING â€” never zero.
 */

const DEFAULT_CONFIG = {
  max_marks: 100,
  pass_mark: 50,
  decimals: 1,
  // end-of-term: subject total = cat*w1 + exam*w2, then / (w1+w2) â†’ pct
  cat_weight: 1,
  exam_weight: 1,
  // annual: weighted mean of per-term averages
  terms_per_year: 3,
  term_weights: [1, 1, 1],
  // show class position / ranking on reports
  show_position: true,
  // require promotion threshold; '' disables the promotion_status field
  promotion_min_average: null,
  grades: [
    { grade: 'A', min: 80, label: 'Excellent' },
    { grade: 'B', min: 65, label: 'Good' },
    { grade: 'C', min: 50, label: 'Pass' },
    { grade: 'D', min: 40, label: 'Fair' },
    { grade: 'E', min: 0, label: 'Fail' },
  ],
  // competency levels for conduct/competency cells (optional labels)
  competencies: [
    { level: 4, label: 'Exceeds expectations' },
    { level: 3, label: 'Meets expectations' },
    { level: 2, label: 'Approaching expectations' },
    { level: 1, label: 'Below expectations' },
  ],
};

const EPS = 1e-9;

function mergeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG, ...(raw || {}) };
  if (!Array.isArray(cfg.grades) || !cfg.grades.length) cfg.grades = DEFAULT_CONFIG.grades;
  cfg.grades = [...cfg.grades].sort((a, b) => Number(b.min) - Number(a.min));
  if (!Array.isArray(cfg.term_weights) || !cfg.term_weights.length) {
    cfg.term_weights = Array.from({ length: cfg.terms_per_year || 3 }, () => 1);
  }
  return cfg;
}

function roundTo(value, decimals) {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  const f = 10 ** (decimals ?? 1);
  return Math.round((value + EPS) * f) / f;
}

function getGrade(pct, rawCfg) {
  if (pct === null || pct === undefined) return null;
  const cfg = mergeConfig(rawCfg);
  for (const g of cfg.grades) {
    if (pct + EPS >= Number(g.min)) return g.grade;
  }
  return cfg.grades[cfg.grades.length - 1]?.grade || null;
}

function getGradeLabel(pct, rawCfg) {
  const cfg = mergeConfig(rawCfg);
  for (const g of cfg.grades) {
    if (pct + EPS >= Number(g.min)) return g.label || g.grade;
  }
  return null;
}

/** Validate one mark entry. Returns error string or null. */
function validateMark(obtained, max) {
  if (obtained === null || obtained === undefined) return null;
  const o = Number(obtained);
  const m = Number(max);
  if (Number.isNaN(o) || Number.isNaN(m)) return 'Mark is not a number';
  if (o < 0) return 'Mark is negative';
  if (m <= 0) return 'Maximum mark must be positive';
  if (o > m + EPS) return `Mark ${o} exceeds maximum ${m}`;
  return null;
}

/**
 * End-of-term / mid-term subject total.
 * cat, exam: percentage scores (0-100) or null.
 * â†’ { pct, missing: string[] }
 */
function subjectTotal(cat, exam, rawCfg) {
  const cfg = mergeConfig(rawCfg);
  const missing = [];
  if (cat === null || cat === undefined) missing.push('cat');
  if (exam === null || exam === undefined) missing.push('exam');
  if (missing.length === 2) return { pct: null, missing };
  const cw = Number(cfg.cat_weight) || 0;
  const ew = Number(cfg.exam_weight) || 0;
  const wsum = (cat !== null && cat !== undefined ? cw : 0) + (exam !== null && exam !== undefined ? ew : 0);
  if (!wsum) return { pct: null, missing };
  const pct = ((cat ?? 0) * cw + (exam ?? 0) * ew) / wsum;
  return { pct: roundTo(pct, cfg.decimals), missing };
}

/** Overall average of subject rows (objects with .pct). Missing rows skipped. */
function overallAverage(rows, rawCfg) {
  const cfg = mergeConfig(rawCfg);
  const marked = rows.filter((r) => (r.pct ?? r.percentage) !== null && (r.pct ?? r.percentage) !== undefined);
  if (!marked.length) return { pct: null, missingCount: rows.length };
  const sum = marked.reduce((a, r) => a + (r.pct ?? r.percentage), 0);
  return {
    pct: roundTo(sum / marked.length, cfg.decimals),
    missingCount: rows.length - marked.length,
  };
}

/** Annual average from term averages using term_weights (missing terms skipped). */
function annualAverage(termPcts, rawCfg) {
  const cfg = mergeConfig(rawCfg);
  const weights = cfg.term_weights;
  let wsum = 0;
  let acc = 0;
  const missing = [];
  termPcts.forEach((p, i) => {
    const w = Number(weights[i] ?? weights[weights.length - 1] ?? 1);
    if (p === null || p === undefined) {
      missing.push(i);
      return;
    }
    acc += p * w;
    wsum += w;
  });
  return { pct: wsum ? roundTo(acc / wsum, cfg.decimals) : null, missing };
}

/** Promotion status using promotion_min_average (null â†’ not evaluated). */
function promotionStatus(overallPct, rawCfg) {
  const cfg = mergeConfig(rawCfg);
  if (cfg.promotion_min_average === null || cfg.promotion_min_average === undefined) return null;
  if (overallPct === null || overallPct === undefined) return 'Undecided';
  return overallPct + EPS >= Number(cfg.promotion_min_average) ? 'Promoted' : 'Not promoted';
}

module.exports = {
  DEFAULT_CONFIG,
  mergeConfig,
  roundTo,
  getGrade,
  getGradeLabel,
  validateMark,
  subjectTotal,
  overallAverage,
  annualAverage,
  promotionStatus,
};
