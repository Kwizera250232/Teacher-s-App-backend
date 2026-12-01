/**
 * Welcome email for new teacher / head-teacher signups.
 * Sent once after registration via optionalMailer (SMTP → Mailtrap → Resend → Mailgun).
 */
const { sendMail } = require('./optionalMailer');

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://student.umunsi.com';

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function sendTeacherWelcomeEmail({ to, name, role }) {
  if (!to) return { sent: false, reason: 'no_recipient' };
  const firstName = String(name || '').trim().split(/\s+/)[0] || 'Teacher';
  const isHT = role === 'head_teacher';
  const subject = `🎉 Welcome to UClass, ${firstName}! — here's how to earn & grow`;

  const steps = [
    ['1. Create your class', 'Open your dashboard → Classes → create a class and pick your subject & level.'],
    ['2. Add your students', 'Use “Add Students” — you can even take a PHOTO of your paper class list and AI types all the names for you in about 1 second.'],
    ['3. Post quizzes & homework', 'Upload quizzes, notes and homework — students answer on their phones and you see marks instantly.'],
    ['4. Invite parents', 'Send each parent their invite link — they follow their child\'s work and message you directly.'],
    ['5. Share your profile', 'Your public profile link looks professional on WhatsApp status — parents and other teachers discover UClass through it.'],
  ];

  const features = [
    '📸 Photo → names: photograph your class list, AI writes the names for you',
    '📝 AI lesson plans & schemes of work',
    '📊 End-term & mid-term report cards your school can use',
    '📞 Teacher Connect — the teacher community inside UClass',
    '🎤 Speaking practice & REB textbooks for students',
    '💰 Class payments — students pay by MTN MoMo, you earn your share',
    '🛒 Sell your own teaching materials to other teachers',
  ];

  const stepsHtml = steps.map(([t, d]) =>
    `<tr><td style="padding:10px 0;border-bottom:1px solid #f1f0fb;">
      <div style="font-weight:800;color:#4c1d95;font-size:15px;">${escapeHtml(t)}</div>
      <div style="color:#4b5563;font-size:13.5px;margin-top:2px;">${escapeHtml(d)}</div>
    </td></tr>`).join('');

  const featuresHtml = features.map(f =>
    `<div style="background:#f5f3ff;border-radius:10px;padding:9px 12px;margin:6px 0;font-size:13.5px;color:#1f2937;font-weight:600;">${escapeHtml(f)}</div>`).join('');

  const text = [
    `Murakaza neza, ${firstName}! Welcome to UClass. 🎉`,
    '',
    'Congratulations — your UClass teacher account is ready. Here is how to get the most from it:',
    '',
    ...steps.map(([t, d]) => `• ${t}: ${d}`),
    '',
    'What is new for teachers on UClass:',
    ...features.map(f => `• ${f}`),
    '',
    '💰 EARN MONEY: enable payment on your class — students pay a small fee by MTN MoMo, and you receive your share directly to your MoMo wallet. You can also sell your own notes, lesson plans and past papers to other teachers.',
    '',
    `Start now: ${FRONTEND_URL}`,
    '',
    '— UCLASS · UMUNSI SITE Ltd',
    'CEO: Kwizera Jean de Dieu',
  ].join('\n');

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f6f5fd;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px;">
    <div style="background:linear-gradient(135deg,#4f46e5,#a855f7);border-radius:16px 16px 0 0;padding:24px;text-align:center;">
      <div style="font-size:34px;">🎓👑</div>
      <div style="color:#fff;font-size:22px;font-weight:900;margin-top:6px;">Welcome to UClass, ${escapeHtml(firstName)}!</div>
      <div style="color:#ddd6fe;font-size:13px;margin-top:4px;">${isHT ? 'Head Teacher account ready' : 'Teacher account ready'} — let's set up your class</div>
    </div>
    <div style="background:#ffffff;padding:20px 22px;border-radius:0 0 16px 16px;">
      <div style="font-weight:800;color:#4c1d95;font-size:16px;margin-bottom:6px;">🚀 Your first 5 steps</div>
      <table style="width:100%;border-collapse:collapse;">${stepsHtml}</table>
      <div style="font-weight:800;color:#4c1d95;font-size:16px;margin:18px 0 8px;">✨ What teachers love on UClass</div>
      ${featuresHtml}
      <div style="background:linear-gradient(135deg,#fef3c7,#fde68a);border-radius:12px;padding:14px 16px;margin-top:16px;">
        <div style="font-weight:900;color:#92400e;font-size:15px;">💰 Earn money on UClass</div>
        <div style="color:#78350f;font-size:13.5px;margin-top:4px;line-height:1.5;">
          Enable payment on your class — students pay a small fee by MTN MoMo and you receive your share directly to your MoMo wallet.
          You can also sell your own notes, lesson plans and past papers to other teachers.
        </div>
      </div>
      <div style="text-align:center;margin-top:20px;">
        <a href="${FRONTEND_URL}" style="display:inline-block;background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff;text-decoration:none;font-weight:800;font-size:15px;padding:12px 28px;border-radius:12px;">Open UClass →</a>
      </div>
    </div>
    <div style="text-align:center;color:#9ca3af;font-size:11.5px;margin-top:16px;line-height:1.6;">
      <div style="font-weight:700;color:#6b7280;">OUR BRANDS — UMUNSI SITE Ltd · UCLASS</div>
      <div>CEO: Kwizera Jean de Dieu</div>
      <div>Need help? Reply to this email or message us in the app.</div>
    </div>
  </div></body></html>`;

  return sendMail({ to, subject, text, html });
}

module.exports = { sendTeacherWelcomeEmail };
