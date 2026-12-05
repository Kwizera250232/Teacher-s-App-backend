const express = require('express');
const pool = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { getDisbursementConfig, transfer, getTransferStatus, getDisbursementBalance, normalizePhone } = require('../lib/mtnMomo');
const { ensureClassPaymentsSchema } = require('../lib/classPaymentsSchema');

const router = express.Router();

const TEACHER_SHARE_PCT = parseInt(process.env.TEACHER_SHARE_PCT || '70', 10);
const WITHDRAW_MIN = parseInt(process.env.WITHDRAW_MIN || '2000', 10);

let withdrawalColsEnsured = false;
async function ensureWithdrawalColumns() {
  if (withdrawalColsEnsured) return;
  await pool.query(`ALTER TABLE teacher_withdrawals
    ADD COLUMN IF NOT EXISTS account_name VARCHAR(120),
    ADD COLUMN IF NOT EXISTS security_code VARCHAR(60)`);
  withdrawalColsEnsured = true;
}

// Re-check PENDING withdrawals with MTN so stale rows don't block balances.
// Demo rows (no MTN keys) are marked FAILED so they never lock money.
async function reconcilePendingWithdrawals(teacherId) {
  const pending = (await pool.query(
    `SELECT id, reference_id FROM teacher_withdrawals WHERE teacher_id=$1 AND status='PENDING'`,
    [teacherId]
  )).rows;
  if (!pending.length) return;
  const cfg = getDisbursementConfig();
  for (const row of pending) {
    try {
      if (!cfg.configured || String(row.reference_id || '').startsWith('demo-')) {
        await pool.query(`UPDATE teacher_withdrawals SET status='FAILED' WHERE id=$1`, [row.id]);
        continue;
      }
      const mtn = await getTransferStatus(row.reference_id);
      if (mtn.status && mtn.status !== 'PENDING') {
        await pool.query('UPDATE teacher_withdrawals SET status=$1 WHERE id=$2', [mtn.status, row.id]);
      }
    } catch (e) {
      console.error('[withdraw reconcile]', row.reference_id, e.message);
    }
  }
}

async function earningsSummary(teacherId) {
  await reconcilePendingWithdrawals(teacherId);
  const collected = (await pool.query(
    `SELECT COALESCE(SUM(p.amount),0)::int AS total
     FROM class_payments p JOIN classes c ON c.id = p.class_id
     WHERE c.teacher_id=$1 AND p.status='SUCCESSFUL'`,
    [teacherId]
  )).rows[0].total;
  const share = Math.floor(collected * TEACHER_SHARE_PCT / 100);
  const withdrawn = (await pool.query(
    `SELECT COALESCE(SUM(amount),0)::int AS w FROM teacher_withdrawals
     WHERE teacher_id=$1 AND status IN ('PENDING','SUCCESSFUL')`,
    [teacherId]
  )).rows[0].w;
  return {
    total_collected: collected,
    teacher_share_pct: TEACHER_SHARE_PCT,
    teacher_share: share,
    platform_fee: collected - share,
    withdrawn,
    available: Math.max(0, share - withdrawn),
    withdraw_min: WITHDRAW_MIN,
  };
}

// ── GET /earnings — teacher earnings card data ──
router.get('/earnings', authenticateToken, requireRole('teacher', 'head_teacher', 'admin'), async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    await ensureWithdrawalColumns();
    const summary = await earningsSummary(req.user.id);
    const recent = (await pool.query(
      `SELECT p.id, p.amount, p.paid_at, u.name AS student_name, c.name AS class_name
       FROM class_payments p
       JOIN classes c ON c.id = p.class_id
       JOIN users u ON u.id = p.student_id
       WHERE c.teacher_id=$1 AND p.status='SUCCESSFUL'
       ORDER BY p.paid_at DESC LIMIT 20`,
      [req.user.id]
    )).rows;
    const withdrawals = (await pool.query(
      `SELECT id, amount, phone, account_name, status, reference_id, created_at
       FROM teacher_withdrawals WHERE teacher_id=$1 ORDER BY created_at DESC LIMIT 20`,
      [req.user.id]
    )).rows;
    const cfg = getDisbursementConfig();
    res.json({
      ...summary,
      recent_payments: recent,
      withdrawals,
      disbursement_configured: cfg.configured,
    });
  } catch (err) {
    console.error('[earnings]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── POST /withdraw — request disbursement to teacher's MoMo ──
router.post('/withdraw', authenticateToken, requireRole('teacher', 'head_teacher', 'admin'), async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    await ensureWithdrawalColumns();
    const phone = String(req.body.phone || '');
    if (!phone.trim()) return res.status(400).json({ error: 'MTN phone number is required.' });
    try { normalizePhone(phone); } catch (e) { return res.status(400).json({ error: e.message }); }

    const accountName = String(req.body.accountName || '').trim();
    if (accountName.length < 3 || accountName.length > 120) {
      return res.status(400).json({ error: 'Enter the full name of the MoMo account owner.' });
    }
    const securityCode = String(req.body.securityCode || '').trim();
    if (securityCode.length < 4 || securityCode.length > 60) {
      return res.status(400).json({ error: 'Enter your security code (at least 4 characters).' });
    }

    const summary = await earningsSummary(req.user.id);
    if (summary.available < WITHDRAW_MIN) {
      return res.status(400).json({
        error: `Minimum withdrawal is ${WITHDRAW_MIN.toLocaleString()} RWF. Your available balance: ${summary.available.toLocaleString()} RWF.`,
      });
    }

    // Teacher may withdraw everything (default) or a chosen amount >= minimum.
    // Any number of withdrawals is allowed as long as the balance covers them.
    const requested = req.body.amount != null && req.body.amount !== ''
      ? Math.floor(Number(req.body.amount))
      : summary.available;
    if (!Number.isFinite(requested) || requested < WITHDRAW_MIN) {
      return res.status(400).json({
        error: `Amount must be at least ${WITHDRAW_MIN.toLocaleString()} RWF.`,
      });
    }
    if (requested > summary.available) {
      return res.status(400).json({
        error: `You can withdraw up to ${summary.available.toLocaleString()} RWF.`,
      });
    }
    const amount = requested;
    const cfg = getDisbursementConfig();
    let referenceId, status;

    const UNAVAILABLE = 'Withdrawals are temporarily unavailable. Your balance is safe and nothing was deducted - please try again later or contact UClass support.';
    if (cfg.configured) {
      // Don't promise money MTN can't pay: check the payout wallet first.
      const walletBalance = await getDisbursementBalance().catch((e) => {
        console.error('[withdraw] balance check', e.message);
        return null;
      });
      if (walletBalance != null && walletBalance < amount) {
        console.error(`[withdraw] payout wallet short: has ${walletBalance} RWF, teacher ${req.user.id} requested ${amount} RWF`);
        return res.status(503).json({ error: UNAVAILABLE });
      }
      const result = await transfer({
        phone, amount,
        payeeNote: 'UClass teacher earnings withdrawal',
      });
      referenceId = result.referenceId;
      status = result.status;
      // MTN accepts the request first and decides a moment later - wait briefly for the real outcome.
      for (let i = 0; i < 4 && status === 'PENDING'; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const mtn = await getTransferStatus(referenceId).catch(() => null);
        if (mtn && mtn.status) {
          status = mtn.status;
          if (status === 'FAILED') console.error('[withdraw] MTN failed', referenceId, mtn.reason);
        }
      }
      if (status === 'FAILED' || status === 'REJECTED') {
        await pool.query(
          `INSERT INTO teacher_withdrawals (teacher_id, phone, amount, reference_id, status, account_name, security_code)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [req.user.id, phone, amount, referenceId, status, accountName, securityCode]
        );
        return res.status(502).json({ error: UNAVAILABLE, reference_id: referenceId, status });
      }
    } else {
      referenceId = `demo-wd-${Date.now()}`;
      status = 'PENDING'; // demo: stays pending until checked
    }

    await pool.query(
      `INSERT INTO teacher_withdrawals (teacher_id, phone, amount, reference_id, status, account_name, security_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [req.user.id, phone, amount, referenceId, status, accountName, securityCode]
    );

    res.status(202).json({
      reference_id: referenceId,
      amount,
      status,
      demo: !cfg.configured,
      message: !cfg.configured
        ? 'Demo mode: withdrawal recorded (configure MTN disbursement keys for real transfers).'
        : status === 'SUCCESSFUL'
          ? 'Withdrawal completed — the money has been sent to your MoMo.'
          : 'Withdrawal sent to MTN and still being processed. Check the status in your withdrawals list.',
    });
  } catch (err) {
    console.error('[withdraw]', err.message);
    res.status(502).json({ error: err.message || 'Withdrawal failed.' });
  }
});

// ── GET /withdraw-status/:referenceId — poll transfer status ──
router.get('/withdraw-status/:referenceId', authenticateToken, requireRole('teacher', 'head_teacher', 'admin'), async (req, res) => {
  try {
    const row = (await pool.query(
      'SELECT * FROM teacher_withdrawals WHERE reference_id=$1 AND teacher_id=$2',
      [req.params.referenceId, req.user.id]
    )).rows[0];
    if (!row) return res.status(404).json({ error: 'Withdrawal not found.' });
    if (row.status === 'SUCCESSFUL' || row.status === 'FAILED' || row.status === 'REJECTED') {
      return res.json({ status: row.status, reference_id: row.reference_id });
    }
    const cfg = getDisbursementConfig();
    if (!cfg.configured || row.reference_id.startsWith('demo-')) {
      return res.json({ status: row.status, reference_id: row.reference_id });
    }
    const mtn = await getTransferStatus(row.reference_id);
    const status = mtn.status || row.status;
    if (status !== row.status) {
      await pool.query('UPDATE teacher_withdrawals SET status=$1 WHERE id=$2', [status, row.id]);
    }
    res.json({ status, reference_id: row.reference_id });
  } catch (err) {
    console.error('[withdraw status]', err.message);
    res.status(502).json({ error: err.message || 'Status check failed.' });
  }
});

// ── GET /admin/earnings — every teacher earning from students, with balances ──
router.get('/admin/earnings', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    await ensureClassPaymentsSchema();
    const rows = (await pool.query(
      `SELECT u.id AS teacher_id, u.name, u.email,
              p.collected, p.payments, p.students, p.last_paid_at,
              COALESCE(w.withdrawn, 0) AS withdrawn
       FROM users u
       JOIN (
         SELECT c.teacher_id, SUM(cp.amount)::int AS collected, COUNT(*)::int AS payments,
                COUNT(DISTINCT cp.student_id)::int AS students, MAX(cp.paid_at) AS last_paid_at
         FROM class_payments cp JOIN classes c ON c.id = cp.class_id
         WHERE cp.status = 'SUCCESSFUL'
         GROUP BY c.teacher_id
       ) p ON p.teacher_id = u.id
       LEFT JOIN (
         SELECT teacher_id, SUM(amount)::int AS withdrawn
         FROM teacher_withdrawals WHERE status IN ('PENDING','SUCCESSFUL')
         GROUP BY teacher_id
       ) w ON w.teacher_id = u.id
       ORDER BY p.collected DESC`
    )).rows;
    const teachers = rows.map((r) => {
      const share = Math.floor(r.collected * TEACHER_SHARE_PCT / 100);
      return { ...r, teacher_share: share, platform_fee: r.collected - share, available: Math.max(0, share - r.withdrawn) };
    });
    const sum = (k) => teachers.reduce((a, t) => a + t[k], 0);
    const cfg = getDisbursementConfig();
    const payoutWallet = cfg.configured ? await getDisbursementBalance().catch(() => null) : null;
    res.json({
      teacher_share_pct: TEACHER_SHARE_PCT,
      teachers,
      totals: {
        collected: sum('collected'), teacher_share: sum('teacher_share'), platform_fee: sum('platform_fee'),
        withdrawn: sum('withdrawn'), available: sum('available'),
      },
      payout_wallet_balance: payoutWallet,
    });
  } catch (err) {
    console.error('[admin earnings]', err.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
