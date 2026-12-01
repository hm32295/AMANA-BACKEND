const nodemailer = require('nodemailer');
const { getEnvConfig } = require('../config/env');
const { AppError } = require('../utils/errors');

let testEmailHook = null;
let cachedTransporter = null;
let cachedConfigSig = '';

function setTestEmailTransport(fn) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('setTestEmailTransport is only allowed in test environment');
  }
  testEmailHook = typeof fn === 'function' ? fn : null;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildArabicEmailShell({ title, greetingName, paragraphs, actionUrl, actionLabel, footerNote }) {
  const safeTitle = escapeHtml(title);
  const safeName = escapeHtml(greetingName || 'المستخدم الكريم');
  const safeFooter = escapeHtml(
    footerNote || 'هذه رسالة آلية صادرة من منظومة أمانة لإدارة التبرعات والزكاة والمساعدات.'
  );
  const bodyHtml = paragraphs
    .map((p) => `<p style="margin:0 0 14px 0;line-height:1.8;color:#334155;font-size:15px;">${escapeHtml(p)}</p>`)
    .join('');

  const ctaHtml = actionUrl
    ? `<div style="margin:24px 0;text-align:center;">
         <a href="${escapeHtml(actionUrl)}"
            style="display:inline-block;background:#0f3d6e;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 26px;border-radius:8px;font-size:15px;">
           ${escapeHtml(actionLabel)}
         </a>
       </div>
       <p style="margin:0 0 12px 0;font-size:12px;color:#64748b;word-break:break-all;">
         إذا لم يعمل الزر أعلاه، يمكنك نسخ الرابط التالي وفتحه في المتصفح:<br/>
         <span dir="ltr">${escapeHtml(actionUrl)}</span>
       </p>`
    : '';

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="UTF-8"><title>${safeTitle}</title></head>
<body style="margin:0;padding:24px;background:#f1f5f9;font-family:Tahoma,Arial,sans-serif;direction:rtl;text-align:right;">
  <div style="max-width:580px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#0f3d6e;color:#ffffff;padding:20px 24px;">
      <div style="font-size:20px;font-weight:bold;">أمانة | AMANA</div>
      <div style="font-size:13px;opacity:0.88;margin-top:4px;">${safeTitle}</div>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 14px 0;font-size:16px;font-weight:bold;color:#0f172a;">مرحباً ${safeName}،</p>
      ${bodyHtml}
      ${ctaHtml}
    </div>
    <div style="padding:14px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">
      ${safeFooter}
    </div>
  </div>
</body>
</html>`;
}

function getSmtpTransporter() {
  const cfg = getEnvConfig();
  if (!cfg.smtp.isConfigured) {
    return null;
  }
  const sig = `${cfg.smtp.host}:${cfg.smtp.port}:${cfg.smtp.secure}:${cfg.smtp.user}:${cfg.smtp.from}`;
  if (!cachedTransporter || cachedConfigSig !== sig) {
    cachedTransporter = nodemailer.createTransport({
      host: cfg.smtp.host,
      port: cfg.smtp.port,
      secure: cfg.smtp.secure,
      auth: cfg.smtp.user
        ? {
            user: cfg.smtp.user,
            pass: cfg.smtp.password,
          }
        : undefined,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
    cachedConfigSig = sig;
  }
  return cachedTransporter;
}

async function sendMail({ to, subject, html, text, meta = {} }) {
  const cfg = getEnvConfig();
  const payload = {
    from: cfg.smtp.from,
    to: String(to).trim().toLowerCase(),
    subject,
    html,
    text,
    ...meta,
  };

  if (process.env.NODE_ENV === 'test' && typeof testEmailHook === 'function') {
    const result = await testEmailHook(payload);
    if (result && result.ok === false) {
      throw new AppError(result.error || 'فشل إرسال البريد الإلكتروني عبر خادم SMTP', 502);
    }
    return {
      accepted: [payload.to],
      messageId: result?.messageId || `test-msg-${Date.now()}`,
      provider: 'test-smtp-hook',
    };
  }

  const transporter = getSmtpTransporter();
  if (!transporter) {
    throw new AppError(
      'خدمة البريد الإلكتروني (SMTP) غير مهيأة على الخادم. يرجى ضبط متغيرات SMTP_HOST وبيانات الاتصال قبل إرسال رسائل التحقق أو استعادة كلمة المرور.',
      502
    );
  }

  try {
    const info = await transporter.sendMail({
      from: payload.from,
      to: payload.to,
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
    });
    if (!info || (Array.isArray(info.rejected) && info.rejected.length > 0 && (!info.accepted || info.accepted.length === 0))) {
      throw new Error('تم رفض تسليم الرسالة من خادم البريد');
    }
    return {
      accepted: info.accepted || [payload.to],
      messageId: info.messageId || '',
      provider: 'smtp',
    };
  } catch (err) {
    throw new AppError(`تعذر إرسال البريد الإلكتروني عبر خادم SMTP: ${err.message}`, 502);
  }
}

async function sendVerificationEmail({ email, name, token, expiresMinutes, invitedByName }) {
  const cfg = getEnvConfig();
  const mins = expiresMinutes || cfg.emailVerificationExpiresMinutes;
  const verifyUrl = `${cfg.appUrl}/verify-email?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
  const subject = 'تفعيل وتأكيد البريد الإلكتروني لحساب المدير - منظومة أمانة';
  const paragraphs = [
    invitedByName
      ? `تمت دعوتك من قبل (${invitedByName}) للانضمام كمدير في منظومة أمانة لإدارة التبرعات والزكاة والمساعدات.`
      : 'تم إنشاء حساب مدير لك في منظومة أمانة لإدارة التبرعات والزكاة والمساعدات.',
    `يرجى تأكيد بريدك الإلكتروني عبر الضغط على الزر أدناه خلال ${mins} دقيقة. لن يتمكن مدير النظام من تفعيل حسابك قبل إتمام التحقق من البريد الإلكتروني.`,
    'إذا لم تطلب إنشاء هذا الحساب، يرجى تجاهل هذه الرسالة.',
  ];

  const html = buildArabicEmailShell({
    title: 'تأكيد البريد الإلكتروني',
    greetingName: name,
    paragraphs,
    actionUrl: verifyUrl,
    actionLabel: 'تأكيد البريد الإلكتروني',
  });

  const text = `مرحباً ${name}، لتأكيد بريدك الإلكتروني في منظومة أمانة افتح الرابط التالي خلال ${mins} دقيقة: ${verifyUrl}`;
  return sendMail({
    to: email,
    subject,
    html,
    text,
    meta: { emailType: 'EMAIL_VERIFICATION', token, verifyUrl },
  });
}

async function sendPasswordResetEmail({ email, name, token, expiresMinutes }) {
  const cfg = getEnvConfig();
  const mins = expiresMinutes || cfg.passwordResetExpiresMinutes;
  const resetUrl = `${cfg.appUrl}/reset-password?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
  const subject = 'طلب إعادة تعيين كلمة المرور - منظومة أمانة';
  const paragraphs = [
    'تلقينا طلباً لإعادة تعيين كلمة المرور الخاصة بحسابك في منظومة أمانة.',
    `يمكنك تعيين كلمة مرور جديدة عبر الرابط أدناه. هذا الرابط صالح لمرة واحدة فقط وتنتهي صلاحيته خلال ${mins} دقيقة.`,
    'إذا لم تقم بهذا الطلب، يمكنك تجاهل هذه الرسالة بأمان ولن يتم تغيير كلمة المرور.',
  ];

  const html = buildArabicEmailShell({
    title: 'إعادة تعيين كلمة المرور',
    greetingName: name,
    paragraphs,
    actionUrl: resetUrl,
    actionLabel: 'إعادة تعيين كلمة المرور',
  });

  const text = `مرحباً ${name}، لإعادة تعيين كلمة المرور في منظومة أمانة افتح الرابط التالي خلال ${mins} دقيقة: ${resetUrl}`;
  return sendMail({
    to: email,
    subject,
    html,
    text,
    meta: { emailType: 'PASSWORD_RESET', token, resetUrl },
  });
}

async function sendPasswordChangedEmail({ email, name }) {
  const subject = 'إشعار أمني: تم تغيير كلمة المرور - منظومة أمانة';
  const paragraphs = [
    'نود إعلامك بأنه تم تغيير كلمة المرور الخاصة بحسابك في منظومة أمانة بنجاح، وتم إنهاء جميع الجلسات النشطة لحمايتك.',
    'إذا لم تقم أنت بهذا الإجراء، يرجى التواصل فوراً مع مدير النظام الأعلى.',
  ];
  const html = buildArabicEmailShell({
    title: 'تأكيد تغيير كلمة المرور',
    greetingName: name,
    paragraphs,
  });
  const text = `مرحباً ${name}، تم تغيير كلمة المرور الخاصة بحسابك في منظومة أمانة وتم تسجيل الخروج من الجلسات السابقة.`;
  return sendMail({
    to: email,
    subject,
    html,
    text,
    meta: { emailType: 'PASSWORD_CHANGED' },
  });
}

module.exports = {
  setTestEmailTransport,
  sendMail,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendPasswordChangedEmail,
};
