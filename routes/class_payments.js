const express = require('express');
const crypto = require('crypto');
const pool = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { getConfig, requestToPay, getPaymentStatus, normalizePhone } = require('../lib/mtnMomo');
const { ensureClassPaymentsSchema } = require('../lib/classPaymentsSchema');

const router = express.Router();

const CLASS_BENEFITS = [
  'AI Textbooks — read the real REB books inside UClass',
  'Full access to all class quizzes, notes, homework & announcements',
  'Join live coaching sessions with your teacher',
  'Take part in class discussions & group work',
  'Track your marks, leaderboard & achievements',
  'Directly supports your teacher\'s work preparing lessons',
];

const MIN_CLASS_PRICE = 100;

// Friendly messages for MTN error codes (Kinyarwanda + English)
const MTN_ERRORS = {
  NOT_ENOUGH_FUNDS: 'Nta mafaranga ahagije ufitemo. Yongere wongere.',
  PAYER_NOT_FOUND: 'Iyi numero ntiyanditse kuri MTN MoMo — shyiramo numero yawe ya MTN iyobeweho. (Number not registered on MTN MoMo)',
  PAYEE_NOT_FOUND: 'Iyi numero ntiyanditse kuri MTN MoMo. (Number not registered on MTN MoMo)',
  PAYER_LIMIT_REACHED: 'Warengeje umupaka w\'ibyishyurwa kuri iyi numero — gerageza numero indi cyangwa muri saa mbere. (Payer limit reached)',
  PAYMENT_NOT_APPROVED: 'Ubwishyu ntibwemejwe kuri telefone. (Payment was not approved)',
  APPROVAL_REJECTED: 'Wabyanze ubwishyu kuri telefone yawe. (Payment rejected on phone)',
  EXPIRED: 'Ubusabe bwahisewe — igihe cyarangiye. Ongera ugerageze. (Payment request expired — try again)',
  PARTY_NOT_FOUND: 'Iyi numero ntiyanditse kuri MTN MoMo. (Number not registered)',
  INVALID_CALLBACK_URL_HOST: 'Payment configuration error — contact UClass support.',
  INVALID_CURRENCY: 'Payment configuration error — contact UClass support.',
  NOT_ALLOWED: 'Ubwishyu ntibwemewe kuri iyi numero. (Payment not allowed for this number)',
  NOT_ALLOWED_TARGET_ENVIRONMENT: 'Payment configuration error — contact UClass support.',
  RESOURCE_NOT_FOUND: 'Ubusabe ntibuboneka — ongera ugerageze. (Request not found — try again)',
  SERVICE_UNAVAILABLE: 'Serivisi ya MTN ntiboneka ubu — gerageza nyuma gato. (MTN service unavailable, try again)',
  INTERNAL_PROCESSING_ERROR: 'Habaye ikosa kuri MTN — gerageza ukundi. (MTN internal error, try again)',
};

function mtnErrorMessage(err) {
  if (err.mtnCode && MTN_ERRORS[err.mtnCode]) return MTN_ERRORS[err.mtnCode];
  return err.message || 'Payment request failed.';
}

async function teacherManagesClass(userId, classId, role) {
  if (role === 'admin' || role === 'head_teacher') return true;
  const r = await pool.query('SELECT 1 FROM classes WHERE id=$1 AND teacher_id=$2', [classId, userId]);
  return r.rows.length > 0;
}

// ── GET premium/mine — student's premium overview across their paid classes ──
router.get('/premium/mine', authenticateToken, requireRole('student'), async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    const rows = (await pool.query(
      `SELECT c.id AS class_id, c.name AS class_name, c.subject, u.name AS teacher_name,
              s.amount_rwf, s.duration_days,
              p.expires_at, p.paid_at, p.amount AS paid_amount
       FROM class_members cm
       JOIN classes c ON c.id = cm.class_id
       JOIN users u ON u.id = c.teacher_id
       JOIN class_payment_settings s ON s.class_id = c.id AND s.enabled = TRUE AND s.amount_rwf > 0
       LEFT JOIN LATERAL (
         SELECT expires_at, paid_at, amount FROM class_payments
         WHERE class_id = c.id AND student_id = cm.student_id AND status = 'SUCCESSFUL'
         ORDER BY expires_at DESC LIMIT 1
       ) p ON TRUE
       WHERE cm.student_id = $1
       ORDER BY c.name`,
      [req.user.id]
    )).rows;
    const items = rows.map((r) => {
      const active = r.expires_at && new Date(r.expires_at) > new Date();
      return {
        class_id: r.class_id,
        class_name: r.class_name,
        subject: r.subject,
        teacher_name: r.teacher_name,
        amount_rwf: r.amount_rwf,
        duration_days: r.duration_days || 30,
        paid: Boolean(active),
        expires_at: r.expires_at || null,
        remaining_days: active ? Math.max(0, Math.ceil((new Date(r.expires_at) - Date.now()) / 86400000)) : 0,
      };
    });
    res.json({
      premium_classes: items,
      has_premium: items.some((i) => i.paid),
      benefits: CLASS_BENEFITS,
    });
  } catch (err) {
    console.error('[premium/mine]', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── GET payment settings (any authenticated user — students see price on paywall) ──
router.get('/:classId/payment-settings', authenticateToken, async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    const classId = parseInt(req.params.classId, 10);
    const r = await pool.query('SELECT * FROM class_payment_settings WHERE class_id=$1', [classId]);
    const s = r.rows[0];
    const teacher = await pool.query('SELECT u.name FROM classes c JOIN users u ON u.id=c.teacher_id WHERE c.id=$1', [classId]);
    res.json({
      enabled: Boolean(s?.enabled) && s.amount_rwf > 0,
      amount_rwf: s?.amount_rwf || 0,
      duration_days: s?.duration_days || 30,
      teacher_name: teacher.rows[0]?.name || '',
      benefits: CLASS_BENEFITS,
      is_teacher: await teacherManagesClass(req.user.id, classId, req.user.role),
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── PUT payment settings (teacher who owns the class) ──
router.put('/:classId/payment-settings', authenticateToken, requireRole('teacher', 'head_teacher', 'admin'), async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    const classId = parseInt(req.params.classId, 10);
    if (!(await teacherManagesClass(req.user.id, classId, req.user.role))) {
      return res.status(403).json({ error: 'You do not manage this class.' });
    }
    const enabled = Boolean(req.body.enabled);
    const amount = Math.max(0, Math.round(Number(req.body.amount_rwf) || 0));
    const duration = Math.min(365, Math.max(1, parseInt(req.body.duration_days, 10) || 30));
    if (enabled && amount < MIN_CLASS_PRICE) {
      return res.status(400).json({ error: `Minimum class price is ${MIN_CLASS_PRICE} RWF.` });
    }
    await pool.query(
      `INSERT INTO class_payment_settings (class_id, enabled, amount_rwf, duration_days, updated_at)
       VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (class_id) DO UPDATE SET enabled=$2, amount_rwf=$3, duration_days=$4, updated_at=NOW()`,
      [classId, enabled, amount, duration]
    );
    res.json({ enabled, amount_rwf: amount, duration_days: duration });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── GET my-access — student checks whether they can enter the class ──
router.get('/:classId/my-access', authenticateToken, async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    const classId = parseInt(req.params.classId, 10);
    if (req.user.role !== 'student') {
      return res.json({ requires_payment: false, paid: true });
    }
    const s = (await pool.query('SELECT * FROM class_payment_settings WHERE class_id=$1', [classId])).rows[0];
    const requires = Boolean(s?.enabled) && s.amount_rwf > 0;
    if (!requires) return res.json({ requires_payment: false, paid: true });
    const sub = (await pool.query(
      `SELECT * FROM class_payments
       WHERE class_id=$1 AND student_id=$2 AND status='SUCCESSFUL' AND expires_at > NOW()
       ORDER BY expires_at DESC LIMIT 1`,
      [classId, req.user.id]
    )).rows[0];
    res.json({
      requires_payment: true,
      paid: Boolean(sub),
      amount_rwf: s.amount_rwf,
      duration_days: s.duration_days || 30,
      expires_at: sub?.expires_at || null,
      remaining_days: sub ? Math.max(0, Math.ceil((new Date(sub.expires_at) - Date.now()) / 86400000)) : 0,
      benefits: CLASS_BENEFITS,
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── POST pay — student initiates MTN MoMo payment ──
router.post('/:classId/pay', authenticateToken, requireRole('student'), async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    const classId = parseInt(req.params.classId, 10);
    const phone = String(req.body.phone || '');
    if (!phone.trim()) return res.status(400).json({ error: 'MTN phone number is required.' });
    try { normalizePhone(phone); } catch (e) { return res.status(400).json({ error: e.message }); }

    const s = (await pool.query('SELECT * FROM class_payment_settings WHERE class_id=$1', [classId])).rows[0];
    if (!s?.enabled || !(s.amount_rwf > 0)) {
      return res.status(400).json({ error: 'This class is free — no payment needed.' });
    }

    // Renewal allowed while still active — on SUCCESSFUL the expiry stacks on top
    // of the remaining days (see pay-status), so paying early never loses days.
    const cfg = getConfig();

    // Double-tap guard: a recent unanswered MoMo request must not fire a second
    // debit prompt — return the existing reference so the app polls that one.
    const pending = (await pool.query(
      `SELECT reference_id FROM class_payments
       WHERE class_id=$1 AND student_id=$2 AND status='PENDING' AND mode<>'demo'
         AND created_at > NOW() - INTERVAL '10 minutes'
       ORDER BY id DESC LIMIT 1`,
      [classId, req.user.id]
    )).rows[0];
    if (pending) {
      return res.status(202).json({
        reference_id: pending.reference_id,
        amount: s.amount_rwf,
        status: 'PENDING',
        mode: cfg.live ? 'live' : 'sandbox',
        already_pending: true,
        message: 'A payment request is already waiting on your phone — approve it or wait a few minutes for it to expire.',
      });
    }

    const cls = (await pool.query('SELECT name FROM classes WHERE id=$1', [classId])).rows[0];
    let referenceId, status, mode;

    if (cfg.configured) {
      const result = await requestToPay({
        phone, amount: s.amount_rwf,
        payerMessage: `UClass — ${cls?.name || 'Class'} (${s.duration_days || 30} days)`,
        payeeNote: 'UClass class subscription',
      });
      referenceId = result.referenceId;
      status = result.status;
      mode = cfg.live ? 'live' : 'sandbox';
    } else {
      referenceId = `demo-${crypto.randomBytes(8).toString('hex')}`;
      status = 'SUCCESSFUL';
      mode = 'demo';
    }

    const durDays = s.duration_days || 30;
    const paidAt = status === 'SUCCESSFUL' ? new Date() : null;
    const expiresAt = status === 'SUCCESSFUL' ? new Date(Date.now() + durDays * 86400000) : null;
    try {
      await pool.query(
        `INSERT INTO class_payments (class_id, student_id, phone, amount, reference_id, status, mode,
           paid_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [classId, req.user.id, phone, s.amount_rwf, referenceId, status, mode, paidAt, expiresAt]
      );
    } catch (dbErr) {
      // MTN already accepted the request — the payer may approve and get charged.
      // Still return the reference so the status poller can reconcile it later.
      console.error('[class pay] insert failed after MTN accept', referenceId, dbErr.message);
    }

    res.status(202).json({
      reference_id: referenceId,
      amount: s.amount_rwf,
      status,
      mode,
      demo: !cfg.configured,
      message: cfg.configured
        ? 'Check your phone and approve the MTN MoMo payment, then tap "Check status".'
        : 'Demo mode: recorded as paid (configure MTN keys for real payments).',
    });
  } catch (err) {
    console.error('[class pay]', err.message);
    res.status(502).json({ error: mtnErrorMessage(err), mtn_code: err.mtnCode || null });
  }
});

// ── GET pay-status — poll payment status; on SUCCESSFUL grant access ──
router.get('/:classId/pay-status/:referenceId', authenticateToken, async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    const classId = parseInt(req.params.classId, 10);
    let row = (await pool.query(
      'SELECT * FROM class_payments WHERE reference_id=$1 AND student_id=$2 AND class_id=$3',
      [req.params.referenceId, req.user.id, classId]
    )).rows[0];

    if (!row) {
      // Local record may be missing (insert failed after MTN accepted) while the
      // payer already approved — reconcile with MTN so a charged student gets access.
      const cfg0 = getConfig();
      if (!cfg0.configured) return res.status(404).json({ error: 'Payment not found.' });
      try {
        const mtn0 = await getPaymentStatus(req.params.referenceId);
        if (mtn0.status === 'SUCCESSFUL') {
          const dur0 = (await pool.query(
            'SELECT duration_days, amount_rwf FROM class_payment_settings WHERE class_id=$1', [classId]
          )).rows[0];
          const expires = new Date(Date.now() + (dur0?.duration_days || 30) * 86400000);
          await pool.query(
            `INSERT INTO class_payments (class_id, student_id, phone, amount, reference_id, status, mode, paid_at, expires_at)
             VALUES ($1,$2,$3,$4,$5,'SUCCESSFUL',$6,NOW(),$7)
             ON CONFLICT (reference_id) DO NOTHING`,
            [classId, req.user.id, mtn0.payer?.partyId || '', Math.round(Number(mtn0.amount)) || dur0?.amount_rwf || 0,
             req.params.referenceId, cfg0.live ? 'live' : 'sandbox', expires]
          );
          return res.json({ status: 'SUCCESSFUL', reference_id: req.params.referenceId, expires_at: expires });
        }
        return res.json({ status: mtn0.status || 'PENDING', reference_id: req.params.referenceId });
      } catch {
        return res.status(404).json({ error: 'Payment not found.' });
      }
    }

    if (row.mode === 'demo' || row.status === 'SUCCESSFUL' || row.status === 'FAILED') {
      return res.json({ status: row.status, reference_id: row.reference_id, expires_at: row.expires_at });
    }

    const cfg = getConfig();
    if (!cfg.configured) return res.json({ status: row.status, reference_id: row.reference_id });

    const mtn = await getPaymentStatus(row.reference_id);
    const status = mtn.status || row.status;
    if (status !== row.status) {
      const dur = (await pool.query('SELECT duration_days FROM class_payment_settings WHERE class_id=$1', [row.class_id])).rows[0]?.duration_days || 30;
      if (status === 'SUCCESSFUL') {
        // Extend existing access if already subscribed (stack durations)
        await pool.query(
          `UPDATE class_payments SET status=$1, paid_at=NOW(),
             expires_at = GREATEST(COALESCE(
               (SELECT MAX(expires_at) FROM class_payments
                WHERE class_id=$2 AND student_id=$3 AND status='SUCCESSFUL' AND expires_at > NOW()),
               NOW()), NOW()) + make_interval(days => $4)
           WHERE id=$5`,
          [status, row.class_id, row.student_id, dur, row.id]
        );
      } else {
        await pool.query('UPDATE class_payments SET status=$1 WHERE id=$2', [status, row.id]);
      }
    }
    const updated = (await pool.query('SELECT expires_at FROM class_payments WHERE id=$1', [row.id])).rows[0];
    const reasonCode = typeof mtn.reason === 'string' ? mtn.reason : (mtn.reason?.code || '');
    res.json({
      status,
      reference_id: row.reference_id,
      expires_at: updated?.expires_at,
      reason: reasonCode,
      reason_message: reasonCode && MTN_ERRORS[reasonCode] ? MTN_ERRORS[reasonCode] : undefined,
    });
  } catch (err) {
    console.error('[pay status]', err.message);
    res.status(502).json({ error: err.message || 'Status check failed.' });
  }
});

// ── GET subscribers — teacher sees who paid for the class ──
router.get('/:classId/subscribers', authenticateToken, requireRole('teacher', 'head_teacher', 'admin'), async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    const classId = parseInt(req.params.classId, 10);
    if (!(await teacherManagesClass(req.user.id, classId, req.user.role))) {
      return res.status(403).json({ error: 'You do not manage this class.' });
    }
    const rows = (await pool.query(
      `SELECT p.id, p.student_id, u.name AS student_name, p.phone, p.amount, p.status,
              p.paid_at, p.expires_at, p.created_at,
              (p.expires_at > NOW()) AS active
       FROM class_payments p JOIN users u ON u.id = p.student_id
       WHERE p.class_id=$1 ORDER BY p.created_at DESC`,
      [classId]
    )).rows;
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
