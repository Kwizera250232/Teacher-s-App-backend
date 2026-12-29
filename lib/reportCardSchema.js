const pool = require('../db');

/**
 * Report Card Generation System — schema.
 * Ensured at startup (same pattern as lib/classPointsSchema.js etc.).
 *
 * School-owned DOCX templates + configurable grading + reporting periods
 * + generation jobs + published reports for students/parents.
 */
async function ensureReportCardTables() {
  await pool.query(`
    -- Report details the HEAD TEACHER sets once for the school — filled into
    -- every generated card (school name, district, academic year, logo).
    CREATE TABLE IF NOT EXISTS school_report_details (
      school_id INTEGER PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE,
      school_name TEXT,
      district TEXT,
      academic_year TEXT,
      logo TEXT,                        -- uploads path or data URL
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMP DEFAULT NOW()
    );

    -- Per-school grading & calculation configuration
    CREATE TABLE IF NOT EXISTS school_grading_configs (
      school_id INTEGER PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE,
      config JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMP DEFAULT NOW()
    );

    -- School-defined reporting periods (mid-term / end-of-term / annual)
    CREATE TABLE IF NOT EXISTS reporting_periods (
      id SERIAL PRIMARY KEY,
      school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
      academic_year TEXT NOT NULL,
      name TEXT NOT NULL,
      report_type TEXT NOT NULL CHECK (report_type IN ('mid_term','end_term','yearly')),
      -- For term-based reports, which cat_term_sheets name this maps to (e.g. 'I','II','III')
      term_label TEXT,
      ordinal INTEGER DEFAULT 1,
      is_active BOOLEAN DEFAULT TRUE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (school_id, academic_year, report_type, term_label)
    );
    CREATE INDEX IF NOT EXISTS idx_reporting_periods_school ON reporting_periods(school_id);

    -- School-owned report card templates (one template = many versions)
    CREATE TABLE IF NOT EXISTS report_card_templates (
      id SERIAL PRIMARY KEY,
      school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      report_type TEXT NOT NULL CHECK (report_type IN ('mid_term','end_term','yearly')),
      division TEXT,                    -- e.g. 'Primary', 'Secondary' (optional grouping)
      description TEXT,
      is_active BOOLEAN DEFAULT TRUE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
    -- 'all' = one card used for mid-term, end-of-term and annual reports
    ALTER TABLE report_card_templates DROP CONSTRAINT IF EXISTS report_card_templates_report_type_check;
    ALTER TABLE report_card_templates ADD CONSTRAINT report_card_templates_report_type_check
      CHECK (report_type IN ('mid_term','end_term','yearly','all'));
    CREATE INDEX IF NOT EXISTS idx_report_card_templates_school ON report_card_templates(school_id);

    -- Uploaded .docx versions of a template
    CREATE TABLE IF NOT EXISTS report_template_versions (
      id SERIAL PRIMARY KEY,
      template_id INTEGER NOT NULL REFERENCES report_card_templates(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      file_path TEXT NOT NULL,          -- relative to uploads root
      file_name TEXT,
      file_size INTEGER,
      analysis JSONB,                   -- detected fields/tables/placeholders
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      is_active BOOLEAN DEFAULT FALSE,  -- one ACTIVE version per template
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_report_template_versions_template ON report_template_versions(template_id);
    CREATE UNIQUE INDEX IF NOT EXISTS report_template_versions_one_active
      ON report_template_versions(template_id) WHERE is_active;
    -- Original uploaded files, kept byte-for-byte (file_path may hold the merged front+back doc)
    ALTER TABLE report_template_versions ADD COLUMN IF NOT EXISTS front_path TEXT;
    ALTER TABLE report_template_versions ADD COLUMN IF NOT EXISTS back_path TEXT;

    -- Field mapping: document field (or placeholder) -> UCLASS data field
    CREATE TABLE IF NOT EXISTS report_template_mappings (
      id SERIAL PRIMARY KEY,
      version_id INTEGER NOT NULL REFERENCES report_template_versions(id) ON DELETE CASCADE,
      doc_field TEXT NOT NULL,          -- label/placeholder found in the docx
      uclass_field TEXT,                -- canonical field id (see lib/reportFields.js)
      confidence REAL DEFAULT 0,        -- auto-analysis confidence 0..1
      confirmed BOOLEAN DEFAULT FALSE,  -- admin approved the mapping
      context TEXT,                     -- 'loop' | 'loop_field:X' | 'table:N' | 'paragraph'
      column_index INTEGER,             -- for table:N context — column of the cell
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (version_id, doc_field)
    );
    CREATE INDEX IF NOT EXISTS idx_report_template_mappings_version ON report_template_mappings(version_id);

    -- Bulk generation jobs
    CREATE TABLE IF NOT EXISTS report_card_jobs (
      id SERIAL PRIMARY KEY,
      school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
      period_id INTEGER NOT NULL REFERENCES reporting_periods(id) ON DELETE CASCADE,
      template_version_id INTEGER REFERENCES report_template_versions(id) ON DELETE SET NULL,
      class_ids INTEGER[] NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','cancelled')),
      total INTEGER DEFAULT 0,
      done INTEGER DEFAULT 0,
      failed INTEGER DEFAULT 0,
      options JSONB DEFAULT '{}'::jsonb,
      error TEXT,
      requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      finished_at TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_report_card_jobs_school ON report_card_jobs(school_id);

    -- One generated report per student per job
    CREATE TABLE IF NOT EXISTS generated_report_cards (
      id SERIAL PRIMARY KEY,
      job_id INTEGER NOT NULL REFERENCES report_card_jobs(id) ON DELETE CASCADE,
      school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
      period_id INTEGER NOT NULL REFERENCES reporting_periods(id) ON DELETE CASCADE,
      class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL,
      student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      template_version_id INTEGER REFERENCES report_template_versions(id) ON DELETE SET NULL,
      docx_path TEXT,
      pdf_path TEXT,
      status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN (
        'pending','ready','missing_marks','missing_comments','invalid_marks',
        'calculation_error','template_mapping_required','ready_for_approval',
        'approved','published','failed'
      )),
      validation JSONB DEFAULT '[]'::jsonb,
      data_snapshot JSONB,
      regenerated_from INTEGER,
      created_at TIMESTAMP DEFAULT NOW(),
      published_at TIMESTAMP,
      published_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_generated_report_cards_job ON generated_report_cards(job_id);
    CREATE INDEX IF NOT EXISTS idx_generated_report_cards_student ON generated_report_cards(student_id);
    CREATE INDEX IF NOT EXISTS idx_generated_report_cards_school ON generated_report_cards(school_id);
    CREATE UNIQUE INDEX IF NOT EXISTS generated_report_cards_one_per_student
      ON generated_report_cards(job_id, student_id);

    -- Per-student remarks for a reporting period (class teacher + head teacher + per-subject)
    CREATE TABLE IF NOT EXISTS report_card_comments (
      id SERIAL PRIMARY KEY,
      school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
      period_id INTEGER NOT NULL REFERENCES reporting_periods(id) ON DELETE CASCADE,
      class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subject TEXT NOT NULL DEFAULT '',  -- '' = overall remark row
      subject_comment TEXT,
      class_teacher_comment TEXT,
      head_teacher_comment TEXT,
      conduct TEXT,
      attendance_present INTEGER,
      attendance_total INTEGER,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (period_id, class_id, student_id, subject)
    );
    CREATE INDEX IF NOT EXISTS idx_report_card_comments_lookup
      ON report_card_comments(period_id, class_id, student_id);

    -- Audit trail for template changes, generation, approvals, publishing
    CREATE TABLE IF NOT EXISTS report_card_audit_logs (
      id BIGSERIAL PRIMARY KEY,
      school_id INTEGER REFERENCES schools(id) ON DELETE SET NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      entity TEXT,
      entity_id INTEGER,
      meta JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_report_card_audit_school ON report_card_audit_logs(school_id);
  `);
}

async function auditLog({ schoolId, userId, action, entity, entityId, meta }) {
  try {
    await pool.query(
      `INSERT INTO report_card_audit_logs (school_id, user_id, action, entity, entity_id, meta)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [schoolId || null, userId || null, action, entity || null, entityId || null, JSON.stringify(meta || {})]
    );
  } catch (e) {
    console.error('[report-cards audit]', e.message);
  }
}

module.exports = { ensureReportCardTables, auditLog };
