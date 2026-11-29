/**
 * Multi-provider email sender.
 * Tries in order: SMTP (primary relay, e.g. Brevo) → Mailtrap API → Resend API → Mailgun API.
 * Returns { sent: boolean, reason?: string, provider?: string }.
 */
async function sendMail({ to, subject, text, html, replyTo, attachments }) {
  if (!to) return { sent: false, reason: 'no_recipient' };
  let lastReason = 'not_configured';

  // Normalise attachments for JSON API providers: [{filename, content(base64), type}]
  const apiAttachments = (attachments || []).map(a => ({
    filename: a.filename,
    content: Buffer.isBuffer(a.content) ? a.content.toString('base64') : a.content,
    ...(a.type ? { type: a.type } : {}),
  }));

  const from = process.env.SMTP_FROM || process.env.EMAIL_FROM || 'hello@student.umunsi.com';

  // --- Provider 1: SMTP (primary relay — authenticated domain, best deliverability) ---
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (host) {
    try {
      const nodemailer = require('nodemailer');
      const transportOpts = {
        host,
        port: parseInt(process.env.SMTP_PORT || '587', 10),
        secure: process.env.SMTP_SECURE === 'true',
      };
      // Only add auth if user/pass are set (local Postfix doesn't need auth)
      if (user && pass) {
        transportOpts.auth = { user, pass };
      }
      const transporter = nodemailer.createTransport(transportOpts);
      await transporter.sendMail({
        from,
        to,
        subject,
        text,
        ...(html ? { html } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(attachments && attachments.length ? {
          attachments: attachments.map(a => ({
            filename: a.filename,
            content: a.content,
            ...(a.type ? { contentType: a.type } : {}),
          })),
        } : {}),
      });
      return { sent: true, provider: 'smtp' };
    } catch (err) {
      console.error('[mailer:smtp]', err.message);
      lastReason = `smtp: ${err.message}`;
      // Fall through to API providers
    }
  }

  // --- Provider 2: Mailtrap API ---
  const mailtrapToken = process.env.MAILTRAP_API_TOKEN;
  if (mailtrapToken) {
    try {
      const doFetch = (typeof globalThis.fetch === 'function') ? globalThis.fetch : require('node-fetch');
      // Try bulk API first, then regular send API
      const apiUrl = process.env.MAILTRAP_BULK === 'true'
        ? 'https://bulk.api.mailtrap.io/api/send'
        : 'https://send.api.mailtrap.io/api/send';
      const mtFrom = process.env.MAILTRAP_FROM || from;
      const fromEmail = mtFrom.replace(/^.*<(.+)>.*$/, '$1').trim();
      const fromName = (mtFrom.match(/</) && mtFrom.split('<')[0].trim()) || 'UClass';
      const resp = await doFetch(apiUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${mailtrapToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: { email: fromEmail, name: fromName },
          to: [{ email: to }],
          subject,
          text,
          ...(html ? { html } : {}),
          ...(apiAttachments.length ? { attachments: apiAttachments } : {}),
          ...(replyTo ? { headers: { 'Reply-To': replyTo } } : {}),
          category: 'weekly_reports',
        }),
      });
      if (resp.ok) {
        return { sent: true, provider: 'mailtrap' };
      }
      const errBody = await resp.text();
      console.error('[mailer:mailtrap]', resp.status, errBody.slice(0, 500));
      lastReason = `mailtrap_${resp.status}: ${errBody.slice(0, 200)}`;
      // If already on the regular send API, fall through to the next provider
      if (process.env.MAILTRAP_BULK !== 'true' && apiUrl.includes('send.api')) {
        // fall through
      } else {
      // Try the other endpoint
      const fallbackUrl = apiUrl.includes('bulk') ? 'https://send.api.mailtrap.io/api/send' : 'https://bulk.api.mailtrap.io/api/send';
      const resp2 = await doFetch(fallbackUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${mailtrapToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: { email: fromEmail, name: fromName },
          to: [{ email: to }],
          subject,
          text,
          ...(html ? { html } : {}),
          ...(apiAttachments.length ? { attachments: apiAttachments } : {}),
          ...(replyTo ? { headers: { 'Reply-To': replyTo } } : {}),
          category: 'weekly_reports',
        }),
      });
      if (resp2.ok) {
        return { sent: true, provider: 'mailtrap' };
      }
      const errBody2 = await resp2.text();
      console.error('[mailer:mailtrap fallback]', resp2.status, errBody2.slice(0, 500));
      lastReason = `mailtrap_${resp2.status}: ${errBody2.slice(0, 200)}`;
      }
    } catch (err) {
      console.error('[mailer:mailtrap]', err.message);
      // Fall through to next provider
    }
  }

  // --- Provider 2: Resend API (https://resend.com, 3000 free emails/month) ---
  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey) {
    try {
      const doFetch = (typeof globalThis.fetch === 'function') ? globalThis.fetch : require('node-fetch');
      const resp = await doFetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to,
          subject,
          text,
          ...(html ? { html } : {}),
          ...(apiAttachments.length ? { attachments: apiAttachments } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
        }),
      });
      if (resp.ok) {
        return { sent: true, provider: 'resend' };
      }
      const errBody = await resp.text();
      console.error('[mailer:resend]', resp.status, errBody);
      lastReason = `resend_${resp.status}: ${errBody.slice(0, 200)}`;
    } catch (err) {
      console.error('[mailer:resend]', err.message);
      // Fall through to SMTP
    }
  }

  // --- Provider 3: Mailgun API (if MAILGUN_API_KEY is set) ---
  const mailgunKey = process.env.MAILGUN_API_KEY;
  const mailgunDomain = process.env.MAILGUN_DOMAIN || 'mail.umunsi.com';
  if (mailgunKey) {
    try {
      const params = new URLSearchParams();
      params.append('from', from);
      params.append('to', to);
      params.append('subject', subject);
      params.append('text', text);
      if (html) params.append('html', html);
      if (replyTo) params.append('h:Reply-To', replyTo);
      const auth = Buffer.from(`api:${mailgunKey}`).toString('base64');
      const resp = await fetch(`https://api.mailgun.net/v3/${mailgunDomain}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      });
      if (resp.ok) {
        return { sent: true, provider: 'mailgun' };
      }
      const errBody = await resp.text();
      console.error('[mailer:mailgun]', resp.status, errBody.slice(0, 300));
      lastReason = `mailgun_${resp.status}`;
    } catch (err) {
      console.error('[mailer:mailgun]', err.message);
      // Fall through to SMTP
    }
  }

  // --- Exhausted all providers ---
  if (lastReason !== 'not_configured') {
    return { sent: false, reason: lastReason };
  }
  console.warn('[mailer] Email not sent — no MAILTRAP_API_TOKEN, RESEND_API_KEY, or SMTP_* env vars configured.');
  return { sent: false, reason: 'not_configured' };
}

module.exports = { sendMail };
