const pool = require('../db');

const STUDENT_TIER_LIMIT = 800;
const PRICE_STANDARD_RWF = 300000;
const PRICE_LARGE_RWF = 500000;

async function ensureSubscriptionSchema() {
  await pool.query(`
    ALTER TABLE schools ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'free';
    ALTER TABLE schools ADD COLUMN IF NOT EXISTS paid_until DATE;
    CREATE TABLE IF NOT EXISTS school_subscription_payments (
      id SERIAL PRIMARY KEY,
      school_id INTEGER NOT NULL REFERENCES schools(id),
      payer_user_id INTEGER REFERENCES users(id),
      phone VARCHAR(30),
      amount_rwf INTEGER NOT NULL,
      reference_id VARCHAR(64) UNIQUE NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      mode VARCHAR(10) NOT NULL DEFAULT 'live',
      paid_at TIMESTAMP,
      period_end DATE,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_school_sub_payments_school
      ON school_subscription_payments (school_id);
  `);
}

async function schoolStudentCount(schoolId) {
  const row = (await pool.query(
    `SELECT COUNT(*)::int AS n
     FROM class_members m
     JOIN classes c ON c.id = m.class_id
     JOIN users t ON t.id = c.teacher_id
     WHERE t.school_id = $1`,
    [schoolId]
  )).rows[0];
  return row?.n || 0;
}

function priceForCount(count) {
  return count >= STUDENT_TIER_LIMIT ? PRICE_LARGE_RWF : PRICE_STANDARD_RWF;
}

function tierForCount(count) {
  return count >= STUDENT_TIER_LIMIT ? 'large' : 'standard';
}

/** Current subscription state for a school: plan, expiry, tier + price from enrollment. */
async function getSchoolSubscription(schoolId) {
  const s = (await pool.query(
    'SELECT id, name, plan, paid_until FROM schools WHERE id = $1',
    [schoolId]
  )).rows[0];
  if (!s) {
    return { exists: false, plan: 'free', active: false, paid_until: null, days_left: 0 };
  }
  const studentCount = await schoolStudentCount(schoolId);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const paidUntil = s.paid_until ? new Date(s.paid_until) : null;
  if (paidUntil) paidUntil.setHours(0, 0, 0, 0);
  const daysLeft = paidUntil ? Math.round((paidUntil - today) / 86400000) : 0;
  const active = s.plan === 'premium' && paidUntil && daysLeft >= 0;
  const hasPayments = (await pool.query(
    "SELECT EXISTS(SELECT 1 FROM school_subscription_payments WHERE school_id = $1 AND status = 'SUCCESSFUL') AS ok",
    [schoolId]
  )).rows[0]?.ok === true;
  return {
    exists: true,
    school_id: s.id,
    school_name: s.name,
    plan: s.plan || 'free',
    active: Boolean(active),
    paid_until: s.paid_until || null,
    days_left: Math.max(daysLeft, 0),
    student_count: studentCount,
    tier: tierForCount(studentCount),
    price_rwf: priceForCount(studentCount),
    has_payments: hasPayments,
    period: 'year',
  };
}

const TIER_PRICES = { standard: PRICE_STANDARD_RWF, large: PRICE_LARGE_RWF };

/** Price for a chosen plan tier; the school's enrollment rate is the floor (never undercharge). */
function priceForTierChoice(tier, schoolPriceRwf) {
  const chosen = TIER_PRICES[tier];
  return Math.max(chosen || 0, schoolPriceRwf);
}

/**
 * Gate premium HT features: expired / free schools get 402 with subscription info.
 * Admins bypass. Teachers never call this directly on their own actions —
 * it's applied only to school-management endpoints.
 */
async function requireActiveSubscription(req, res, next) {
  try {
    if (req.user?.role === 'admin') return next();
    const schoolId = req.user?.school_id;
    if (!schoolId) {
      return res.status(402).json({
        error: 'This feature needs a school subscription — link a school first.',
        subscription_required: true,
        subscription: null,
      });
    }
    const sub = await getSchoolSubscription(schoolId);
    if (!sub.active) {
      return res.status(402).json({
        error: 'Your school\'s UCLASS Premium subscription is not active — renew to unlock this feature.',
        subscription_required: true,
        subscription: sub,
      });
    }
    req.subscription = sub;
    next();
  } catch (e) {
    next(e);
  }
}

module.exports = {
  ensureSubscriptionSchema,
  getSchoolSubscription,
  requireActiveSubscription,
  schoolStudentCount,
  priceForTierChoice,
  STUDENT_TIER_LIMIT,
  PRICE_STANDARD_RWF,
  PRICE_LARGE_RWF,
};
