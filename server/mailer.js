const fs = require('fs');
const path = require('path');
const db = require('./db');

const LAST_NOTIFIED_FILE = path.join(__dirname, '..', 'data', 'last_notified_url.json');

function resolveBrevoConfig() {
  const settings = db.getSettings();
  const apiKey = String(settings.brevoApiKey || process.env.BREVO_API_KEY || '').trim();
  const senderEmail = String(settings.brevoSenderEmail || process.env.BREVO_SENDER_EMAIL || 'noreply@homeserver.local').trim();
  const senderName = String(settings.brevoSenderName || process.env.BREVO_SENDER_NAME || 'Private Server Security').trim();
  return { apiKey, senderEmail, senderName };
}

function resolveAdminNotifyEmail() {
  const explicit = String(process.env.ADMIN_NOTIFY_EMAIL || '').trim().toLowerCase();
  if (explicit && explicit.includes('@') && !explicit.endsWith('.local') && !explicit.endsWith('@example.com')) {
    return explicit;
  }
  const initialAdmin = String(process.env.INITIAL_ADMIN_EMAIL || '').trim().toLowerCase();
  if (initialAdmin && initialAdmin.includes('@') && !initialAdmin.endsWith('.local') && !initialAdmin.endsWith('@example.com')) {
    return initialAdmin;
  }
  const sender = String(process.env.BREVO_SENDER_EMAIL || '').trim().toLowerCase();
  if (sender && sender.includes('@') && !sender.endsWith('.local') && !sender.endsWith('@example.com')) {
    return sender;
  }
  return null;
}

async function dispatchBrevoEmail({ toEmail, toName, subject, htmlContent }) {
  const { apiKey, senderEmail, senderName } = resolveBrevoConfig();
  if (!apiKey) {
    return { success: false, simulated: true, reason: 'Brevo API Key not configured' };
  }

  const emailPayload = {
    sender: { name: senderName, email: senderEmail },
    to: [{ email: toEmail, name: toName || toEmail.split('@')[0] }],
    subject,
    htmlContent
  };

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(emailPayload)
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.message || 'Brevo API rejected email request');
  }
  return { success: true, messageId: data.messageId };
}

async function sendOtpEmail({ toEmail, toName, otpCode }) {
  const { apiKey } = resolveBrevoConfig();
  if (!apiKey) {
    console.log(`\n======================================================`);
    console.log(`⚠️ Brevo API Key not configured!`);
    console.log(`🔑 DEV / DEMO OTP for [${toEmail}]: === ${otpCode} ===`);
    console.log(`======================================================\n`);
    return {
      success: true,
      simulated: true,
      message: `Brevo API Key not configured. Dev OTP: ${otpCode} (Check server console or configure Brevo API in .env)`
    };
  }

  const htmlContent = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b1120; color: #f8fafc; margin: 0; padding: 20px; }
        .container { max-width: 520px; margin: 0 auto; background-color: #1e293b; border-radius: 16px; border: 1px solid #334155; padding: 32px; text-align: center; }
        .brand { font-size: 20px; font-weight: bold; color: #3b82f6; margin-bottom: 20px; }
        .otp-box { background: #0f172a; border: 2px dashed #3b82f6; border-radius: 12px; padding: 18px 24px; font-size: 34px; letter-spacing: 6px; font-weight: 800; color: #60a5fa; margin: 24px 0; }
        .info { color: #94a3b8; font-size: 14px; line-height: 1.6; }
        .warning { font-size: 12px; color: #f59e0b; margin-top: 20px; }
        .footer { font-size: 11px; color: #64748b; margin-top: 28px; border-top: 1px solid #334155; padding-top: 16px; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="brand">Private Server Security</div>
        <h2>Login Verification Code</h2>
        <p class="info">Hello <strong>${toName || toEmail}</strong>,<br>Use the verification code below to complete your login to your Private Server:</p>
        <div class="otp-box">${otpCode}</div>
        <p class="info">This code is valid for <strong>10 minutes</strong>. Do not share this code with anyone.</p>
        <p class="warning">If you did not attempt to sign in to your Private Server, please contact your server administrator immediately.</p>
        <div class="footer">Private Server • Encrypted Private Storage</div>
      </div>
    </body>
    </html>
  `;

  try {
    const res = await dispatchBrevoEmail({
      toEmail,
      toName,
      subject: `🔐 Your Private Server Login Verification Code: ${otpCode}`,
      htmlContent
    });
    console.log(`✅ Brevo OTP email successfully sent to ${toEmail} (MessageId: ${res.messageId})`);
    return res;
  } catch (err) {
    console.error('Failed to send Brevo email:', err.message);
    throw err;
  }
}

async function sendRemoteUrlNotificationEmail({ remoteUrl, lanUrl = '', mode = 'Tunnel', hostName = '' }) {
  try {
    if (!remoteUrl) return { skipped: true, reason: 'No remoteUrl' };
    const toEmail = resolveAdminNotifyEmail();
    if (!toEmail) return { skipped: true, reason: 'No real admin notification email configured' };

    // Avoid duplicate emails if this exact URL was already mailed successfully
    try {
      if (fs.existsSync(LAST_NOTIFIED_FILE)) {
        const prev = JSON.parse(fs.readFileSync(LAST_NOTIFIED_FILE, 'utf8'));
        if (prev && prev.remoteUrl === remoteUrl) {
          return { skipped: true, reason: 'Already notified for this URL' };
        }
      }
    } catch (e) {}

    const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b1120; color: #f8fafc; margin: 0; padding: 20px; }
          .container { max-width: 560px; margin: 0 auto; background-color: #1e293b; border-radius: 16px; border: 1px solid #334155; padding: 28px; }
          .brand { font-size: 18px; font-weight: bold; color: #22c55e; margin-bottom: 12px; }
          .url-box { background: #0f172a; border: 1px solid #22c55e; border-radius: 10px; padding: 14px 16px; font-size: 16px; font-weight: 700; color: #4ade80; word-break: break-all; margin: 16px 0; }
          .row { background: #0f172a; border-radius: 8px; padding: 10px 14px; font-size: 13px; color: #cbd5e1; margin-top: 8px; }
          .footer { font-size: 11px; color: #64748b; margin-top: 22px; border-top: 1px solid #334155; padding-top: 14px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="brand">Private Server Online (${mode})</div>
          <p style="color:#cbd5e1;font-size:14px;line-height:1.6;margin:0 0 10px 0;">
            Your Private Server on <strong>${hostName || 'Server Laptop'}</strong> is live and ready for wireless &amp; remote access from anywhere:
          </p>
          <div class="url-box">
            <a href="${remoteUrl}" style="color:#4ade80;text-decoration:none;">${remoteUrl}</a>
          </div>
          ${lanUrl ? `<div class="row"><strong>Home Wi-Fi LAN URL:</strong> ${lanUrl}</div>` : ''}
          <div class="row"><strong>Connection Mode:</strong> ${mode}</div>
          <div class="row"><strong>Timestamp:</strong> ${new Date().toISOString()}</div>
          <div class="footer">Private Server • Sent automatically when remote access endpoint became active.</div>
        </div>
      </body>
      </html>
    `;

    const res = await dispatchBrevoEmail({
      toEmail,
      toName: 'Server Admin',
      subject: `🌐 Private Server Live URL Ready: ${remoteUrl}`,
      htmlContent
    });

    if (res.success) {
      try {
        fs.mkdirSync(path.dirname(LAST_NOTIFIED_FILE), { recursive: true });
        fs.writeFileSync(LAST_NOTIFIED_FILE, JSON.stringify({ remoteUrl, notifiedAt: new Date().toISOString(), toEmail }, null, 2));
      } catch (e) {}
      console.log(`✅ Admin notified via email (${toEmail}) with Remote URL: ${remoteUrl}`);
    }
    return res;
  } catch (err) {
    console.warn('Admin Remote URL email skipped:', err.message);
    return { success: false, error: err.message };
  }
}

module.exports = {
  sendOtpEmail,
  sendRemoteUrlNotificationEmail,
  resolveAdminNotifyEmail
};
