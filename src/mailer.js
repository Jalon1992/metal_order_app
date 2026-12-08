const nodemailer = require('nodemailer');

function fill(tpl, vars) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''));
}

const splitEmails = (s) => String(s || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);

/**
 * Send an email using the configured provider.
 * Providers: 'smtp' (any SMTP server: Office 365, Outlook, Yahoo, Zoho, GoDaddy, your host, Gmail, SendGrid/Mailgun SMTP...)
 *            'resend' (HTTPS API – works on hosts that block outbound SMTP ports)
 */
async function sendMail(settings, { to, cc, bcc, replyTo, subject, text, attachments = [] }) {
  const from = settings.mail_from || settings.smtp_user;
  if (!from) throw new Error('No "From" address configured. Set it in Admin → Settings → Email.');
  const provider = (settings.email_provider || 'smtp').toLowerCase();

  if (provider === 'resend') {
    if (!settings.resend_api_key) throw new Error('Resend API key is not configured.');
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.resend_api_key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from, to: splitEmails(to), cc: splitEmails(cc), bcc: splitEmails(bcc),
        reply_to: replyTo || undefined, subject, text,
        attachments: attachments.map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64') })),
      }),
    });
    if (!res.ok) throw new Error(`Resend error ${res.status}: ${await res.text()}`);
    return res.json();
  }

  if (!settings.smtp_host) throw new Error('SMTP host is not configured. Set it in Admin → Settings → Email.');
  const port = Number(settings.smtp_port) || 587;
  const transporter = nodemailer.createTransport({
    host: settings.smtp_host,
    port,
    secure: String(settings.smtp_secure) === 'true' || port === 465,
    auth: settings.smtp_user ? { user: settings.smtp_user, pass: settings.smtp_pass } : undefined,
    connectionTimeout: 20000,
    greetingTimeout: 15000,
  });
  return transporter.sendMail({
    from, to: splitEmails(to).join(', '), cc: splitEmails(cc).join(', ') || undefined,
    bcc: splitEmails(bcc).join(', ') || undefined, replyTo: replyTo || undefined, subject, text, attachments,
  });
}

module.exports = { sendMail, fill, splitEmails };
