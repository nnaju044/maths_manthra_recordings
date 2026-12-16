/**
 * services/email.service.js
 * Email service using Nodemailer for sending OTP codes.
 * Supports Gmail, custom SMTP, and other transports via environment variables.
 */
const nodemailer = require('nodemailer');

/**
 * Mask an email address for safe logging without exposing student PII.
 * Example: student@mathsmanthra.com -> s***t@mathsmanthra.com
 */
function maskEmail(email) {
  if (!email || typeof email !== 'string') return '';
  const parts = email.trim().split('@');
  if (parts.length !== 2) return '***';
  const name = parts[0];
  const domain = parts[1];
  if (name.length <= 2) return `${name[0]}***@${domain}`;
  return `${name[0]}***${name[name.length - 1]}@${domain}`;
}

/**
 * Resolve SMTP transport configuration from environment variables.
 * Uses Brevo SMTP relay (smtp-relay.brevo.com:587, STARTTLS secure=false) by default.
 */
function resolveSmtpConfig() {
  const host = (process.env.SMTP_HOST || 'smtp-relay.brevo.com').trim();
  const port = parseInt(process.env.SMTP_PORT, 10) || 587;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();

  let secure;
  if (process.env.SMTP_SECURE !== undefined && process.env.SMTP_SECURE !== '') {
    secure = process.env.SMTP_SECURE === 'true' || process.env.SMTP_SECURE === true;
  } else {
    secure = (port === 465);
  }

  const isConfigured = Boolean(user && pass);

  return {
    host,
    port,
    secure,
    user,
    pass,
    isConfigured,
  };
}

/**
 * Resolve the sender "From" address with safe fallbacks:
 * 1. SMTP_FROM (primary)
 * 2. EMAIL_FROM (fallback)
 * 3. "${APP_NAME}" <${SMTP_USER}> (standard sender fallback)
 * 4. Default no-reply address
 */
function resolveSender(smtpUser) {
  const fromVar = (process.env.SMTP_FROM || process.env.EMAIL_FROM || '').trim();
  if (fromVar) {
    return fromVar;
  }
  const appName = (process.env.APP_NAME || 'Maths Manthra').trim();
  if (smtpUser) {
    return `"${appName}" <${smtpUser}>`;
  }
  return `"${appName}" <noreply@mathsmanthra.in>`;
}

/**
 * Categorize SMTP errors into clear diagnostic categories without leaking credentials or OTPs.
 */
function categorizeSmtpError(err) {
  if (!err) {
    return { category: 'UNKNOWN_ERROR', description: 'An unknown email error occurred.' };
  }

  const msg = (err.message || '').toLowerCase();
  const code = (err.code || '').toUpperCase();
  const responseCode = err.responseCode || (err.response ? parseInt(err.response.slice(0, 3), 10) : null);

  if (err.diagnostic === 'MISSING_CONFIG' || err.code === 'MISSING_CONFIG') {
    return {
      category: 'MISSING_CONFIG',
      description: 'SMTP credentials (SMTP_USER / SMTP_PASS) are not configured in environment variables.',
    };
  }

  if (
    code === 'EAUTH' ||
    responseCode === 535 ||
    msg.includes('username and password not accepted') ||
    msg.includes('invalid credentials') ||
    msg.includes('authentication failed') ||
    msg.includes('badcredentials')
  ) {
    return {
      category: 'AUTH_FAILED',
      description: 'SMTP authentication rejected. For Gmail, verify 2FA and ensure an App Password is used as SMTP_PASS.',
    };
  }

  if (
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    code === 'ECONNTIMEOUT' ||
    msg.includes('timeout') ||
    msg.includes('timed out')
  ) {
    return {
      category: 'CONNECTION_TIMEOUT',
      description: 'SMTP connection or handshake timed out. Check SMTP_HOST and SMTP_PORT.',
    };
  }

  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    msg.includes('connection refused')
  ) {
    return {
      category: 'CONNECTION_REFUSED',
      description: 'Could not connect to SMTP server. Verify SMTP_HOST and port accessibility.',
    };
  }

  if (
    code === 'ESOCKET' ||
    msg.includes('tls') ||
    msg.includes('ssl') ||
    msg.includes('handshake') ||
    msg.includes('wrong version number') ||
    msg.includes('starttls')
  ) {
    return {
      category: 'TLS_ERROR',
      description: 'SSL/TLS handshake error. Ensure port 465 uses secure: true or port 587 uses secure: false.',
    };
  }

  if (
    responseCode === 550 ||
    responseCode === 553 ||
    responseCode === 554 ||
    msg.includes('sender address rejected') ||
    msg.includes('recipient rejected') ||
    msg.includes('mailbox unavailable')
  ) {
    return {
      category: 'PROVIDER_REJECTED',
      description: 'The email provider rejected the sender or recipient address.',
    };
  }

  if (
    responseCode === 421 ||
    responseCode === 450 ||
    responseCode === 451 ||
    responseCode === 452 ||
    msg.includes('rate limit') ||
    msg.includes('exceeded') ||
    msg.includes('too many')
  ) {
    return {
      category: 'RATE_LIMITED',
      description: 'SMTP provider rate limit or quota exceeded.',
    };
  }

  return {
    category: 'PROVIDER_ERROR',
    description: err.message ? err.message.slice(0, 150) : 'Unexpected SMTP transport failure.',
  };
}

/**
 * Extract and mask an email address from a "Name <email>" or raw email string.
 */
function extractEmailAddress(value) {
  if (!value || typeof value !== 'string') return '';
  const match = value.match(/<([^>]+)>/);
  return (match ? match[1] : value).trim().toLowerCase();
}

/**
 * Create reusable transporter using environment variables.
 * Fails fast with code MISSING_CONFIG if credentials are not configured.
 */
function createTransporter() {
  const config = resolveSmtpConfig();
  const sender = resolveSender(config.user);
  const senderAddr = extractEmailAddress(sender);
  const senderDomain = senderAddr.includes('@') ? senderAddr.split('@')[1] : '';

  console.log('[SMTP CONFIG]', {
    host: config.host,
    port: config.port,
    secure: config.secure,
    userConfigured: Boolean(config.user),
    passConfigured: Boolean(config.pass),
    senderMasked: maskEmail(senderAddr),
    senderDomain,
  });

  if (
    config.host.toLowerCase().includes('gmail.com') &&
    config.user &&
    senderAddr &&
    senderAddr !== config.user.toLowerCase()
  ) {
    console.warn(
      `[SMTP CONFIG WARNING] Sender domain (${senderDomain}) differs from authenticated Gmail SMTP_USER (${maskEmail(config.user)}). Gmail or recipient DMARC may rewrite, quarantine, or drop messages.`
    );
  }

  if (!config.isConfigured) {
    const err = new Error('SMTP credentials are not configured in environment variables (SMTP_USER / SMTP_PASS).');
    err.code = 'MISSING_CONFIG';
    err.diagnostic = 'MISSING_CONFIG';
    throw err;
  }

  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: {
      user: config.user,
      pass: config.pass,
    },
    // Pool only when explicitly requested; ephemeral connections prevent stale frozen sockets in serverless
    pool: process.env.SMTP_POOL === 'true',
    maxConnections: 3,
    maxMessages: 50,

    // Bounded timeouts calibrated for serverless function execution limits
    connectionTimeout: 6000,
    greetingTimeout: 6000,
    socketTimeout: 10000,
  });
}

let transporter = null;

/**
 * Get (or lazily create) the transporter singleton.
 */
function getTransporter() {
  if (!transporter) {
    transporter = createTransporter();
  }
  return transporter;
}

/**
 * Reset transporter singleton (useful for configuration updates or test environments).
 */
function resetTransporter() {
  transporter = null;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Send mail via configured Nodemailer transport, reset cached transport on error,
 * and verify provider recipient acceptance.
 */
async function dispatchAndVerifyMail(mailOptions, to) {
  const transport = getTransporter();
  let result;
  try {
    result = await transport.sendMail(mailOptions);
  } catch (sendErr) {
    // Clear cached transporter so a broken socket/auth failure does not poison warm serverless invocations
    resetTransporter();
    throw sendErr;
  }

  const normalizedTo = extractEmailAddress(to);
  const accepted = Array.isArray(result && result.accepted)
    ? result.accepted.map(extractEmailAddress).filter(Boolean)
    : [];
  const rejected = Array.isArray(result && result.rejected)
    ? result.rejected.map(extractEmailAddress).filter(Boolean)
    : [];
  const pending = Array.isArray(result && result.pending)
    ? result.pending.map(extractEmailAddress).filter(Boolean)
    : [];
  const responseStr = (result && typeof result.response === 'string') ? result.response.slice(0, 120) : '';

  const isAccepted = Boolean(
    result &&
    normalizedTo &&
    rejected.length === 0 &&
    pending.length === 0 &&
    accepted.includes(normalizedTo)
  );

  if (!isAccepted) {
    console.error('[EMAIL] Provider did not accept recipient:', {
      recipient: maskEmail(to),
      acceptedCount: accepted.length,
      rejectedCount: rejected.length,
      pendingCount: pending.length,
      response: responseStr || 'no-response',
    });
    const rejErr = new Error('Email provider rejected or did not accept the recipient address.');
    rejErr.code = 'PROVIDER_REJECTED';
    rejErr.responseCode = 550;
    rejErr.response = responseStr;
    throw rejErr;
  }

  return result;
}

/**
 * Send OTP email to a student.
 *
 * @param {string} to      — Recipient email
 * @param {string} otp     — The 6-digit OTP code
 * @param {object|string} [options] — Optional { purpose: 'certificate'|'exam', studentName }
 * @returns {Promise<object>} Nodemailer send result
 */
async function sendOTPEmail(to, otp, options = {}) {
  const from = resolveSender(process.env.SMTP_USER);
  const appName = process.env.APP_NAME || 'Maths Manthra';
  const opts = typeof options === 'object' && options !== null ? options : { studentName: options };
  const isExam = opts.purpose === 'exam';
  const purposeTitle = isExam ? 'Examination Verification' : 'Certificate Verification';
  const purposeBody = isExam
    ? 'Use the following verification code to access your examinations:'
    : 'Use the following verification code to access your certificates:';

  const mailOptions = {
    from,
    to,
    subject: `${otp} — Your ${purposeTitle} Code | ${appName}`,
    text: [
      `Your ${purposeTitle.toLowerCase()} code is: ${otp}`,
      '',
      'This code expires in 10 minutes.',
      'If you did not request this code, please ignore this email.',
      '',
      `— ${appName} Academy`,
    ].join('\n'),
    html: `
      <!DOCTYPE html>
      <html lang="en">
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
      <body style="margin:0;padding:0;background:#f4f6f8;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;">
        <div style="max-width:480px;margin:40px auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
          
          <!-- Header -->
          <div style="background:linear-gradient(135deg,#667eea 0%,#764ba2 100%);padding:32px 24px;text-align:center;">
            <div style="font-size:36px;margin-bottom:8px;">🎓</div>
            <h1 style="color:#ffffff;font-size:22px;margin:0;font-weight:700;">${appName}</h1>
            <p style="color:rgba(255,255,255,0.85);font-size:13px;margin:6px 0 0;">${purposeTitle}</p>
          </div>

          <!-- Body -->
          <div style="padding:32px 24px;">
            <p style="color:#333;font-size:15px;line-height:1.6;margin:0 0 24px;">
              ${purposeBody}
            </p>

            <!-- OTP Box -->
            <div style="background:#f0f4ff;border:2px dashed #667eea;border-radius:12px;padding:20px;text-align:center;margin-bottom:24px;">
              <div style="font-size:36px;font-weight:800;letter-spacing:12px;color:#333;font-family:monospace;">
                ${otp}
              </div>
            </div>

            <p style="color:#888;font-size:13px;line-height:1.5;margin:0 0 8px;">
              ⏱️ This code expires in <strong>10 minutes</strong>.
            </p>
            <p style="color:#888;font-size:13px;line-height:1.5;margin:0;">
              If you did not request this code, you can safely ignore this email.
            </p>
          </div>

          <!-- Footer -->
          <div style="background:#f9fafb;padding:16px 24px;text-align:center;border-top:1px solid #eee;">
            <p style="color:#aaa;font-size:11px;margin:0;">
              📐 ${appName} Academy — Private Recorded Classes Portal
            </p>
          </div>
        </div>
      </body>
      </html>
    `,
  };

  const result = await dispatchAndVerifyMail(mailOptions, to);
  const responseStr = (result && typeof result.response === 'string') ? result.response.slice(0, 120) : '';
  const acceptedCount = Array.isArray(result.accepted) ? result.accepted.length : 0;
  const rejectedCount = Array.isArray(result.rejected) ? result.rejected.length : 0;
  const pendingCount = Array.isArray(result.pending) ? result.pending.length : 0;

  console.log(
    `[EMAIL] OTP accepted for ${maskEmail(to)} — MessageId: ${result.messageId || 'n/a'}, Accepted: ${acceptedCount}, Rejected: ${rejectedCount}, Pending: ${pendingCount}, Response: ${responseStr || 'OK'}`
  );
  return result;
}

/**
 * Verify transporter connection (useful for health checks / startup).
 */
async function verifyConnection() {
  try {
    const transport = getTransporter();
    await transport.verify();
    console.log('[EMAIL] SMTP connection verified ✓');
    return true;
  } catch (err) {
    console.error('[EMAIL] SMTP connection failed:', err.message);
    return false;
  }
}

/**
 * Startup configuration check that reports missing SMTP variables without printing secrets.
 */
function checkSmtpConfig() {
  const missing = [];
  if (!process.env.SMTP_USER) missing.push('SMTP_USER');
  if (!process.env.SMTP_PASS) missing.push('SMTP_PASS');

  const config = resolveSmtpConfig();
  if (missing.length > 0) {
    console.warn('[EMAIL STARTUP] Missing required SMTP environment variables:', missing.join(', '));
  } else {
    console.log(`[EMAIL STARTUP] SMTP configured (${config.host}:${config.port}, secure=${config.secure})`);
  }
  return { ok: config.isConfigured, missing };
}

/**
 * Send Practical Examination PASS notification to a student.
 * Never call for FAIL outcomes; only triggered when admin marks Practical as PASSED.
 */
async function sendPracticalPassEmail(
  to,
  { studentName, courseTitle = '', examTitle = 'Practical Examination', marks, totalMarks = 30, feedback = '' }
) {
  const from = resolveSender(process.env.SMTP_USER);
  const appName = (process.env.APP_NAME || 'Maths Manthra').trim();
  const safeStudentName = String(studentName || 'Candidate').trim();
  const resolvedCourse = String(courseTitle || examTitle || 'Course').trim();
  const safeFeedback = String(feedback || '').trim();
  const scoreLine =
    marks !== undefined && marks !== null && Number.isFinite(Number(marks))
      ? `Score: ${marks} / ${totalMarks}`
      : '';

  const subject = 'Congratulations! You Passed Your Practical Examination';

  const text = [
    `Dear ${safeStudentName},`,
    '',
    `Congratulations! You have successfully PASSED your Practical Examination for the course "${resolvedCourse}".`,
    examTitle && examTitle !== resolvedCourse ? `Examination: ${examTitle}` : '',
    scoreLine,
    safeFeedback ? `Examiner Feedback: ${safeFeedback}` : '',
    '',
    'Next Stage — Live Examination Eligibility:',
    'You are now eligible for the Live Examination stage.',
    'Live examination scheduling details will follow shortly from our academic team.',
    '',
    `Best regards,`,
    `${appName} / Eduvibe Academy`,
  ]
    .filter(Boolean)
    .join('\n');

  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
    <body style="margin:0;padding:0;background:#f4f6f8;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;">
      <div style="max-width:560px;margin:32px auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.08);">
        <div style="background:linear-gradient(135deg,#0f766e 0%,#1d4ed8 100%);padding:28px 24px;text-align:center;">
          <h1 style="color:#ffffff;font-size:21px;margin:0;font-weight:700;">${escapeHtml(appName)} / Eduvibe</h1>
          <p style="color:rgba(255,255,255,0.9);font-size:13px;margin:6px 0 0;">Practical Examination Result</p>
        </div>
        <div style="padding:28px 24px;color:#1e293b;font-size:15px;line-height:1.6;">
          <p style="margin:0 0 14px;">Dear <strong>${escapeHtml(safeStudentName)}</strong>,</p>
          <p style="margin:0 0 16px;">
            Congratulations! We are pleased to confirm that you have <strong>PASSED</strong> your Practical Examination for
            <strong>${escapeHtml(resolvedCourse)}</strong>.
          </p>
          <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:14px 16px;margin-bottom:18px;">
            <p style="margin:0 0 6px;color:#166534;font-weight:700;">Status: PASSED &mdash; Live Examination Eligible</p>
            ${scoreLine ? `<p style="margin:0 0 4px;font-size:14px;color:#334155;"><strong>${escapeHtml(scoreLine)}</strong></p>` : ''}
            ${safeFeedback ? `<p style="margin:6px 0 0;font-size:13px;color:#475569;"><strong>Examiner Feedback:</strong> ${escapeHtml(safeFeedback)}</p>` : ''}
          </div>
          <p style="margin:0 0 12px;">
            You are now eligible for the <strong>Live Examination</strong>. Live examination scheduling details will follow from our academic team.
          </p>
          <p style="margin:18px 0 0;color:#475569;font-size:14px;">
            Best regards,<br>
            <strong>${escapeHtml(appName)} &mdash; Eduvibe Academy</strong>
          </p>
        </div>
      </div>
    </body>
    </html>
  `;

  const mailOptions = { from, to, subject, text, html };
  const result = await dispatchAndVerifyMail(mailOptions, to);
  console.log(`[EMAIL] Practical PASS notification accepted for ${maskEmail(to)} — MessageId: ${result.messageId || 'n/a'}`);
  return result;
}

/**
 * Legacy wrapper retained for backward compatibility; enforces PASS-only policy.
 */
async function sendPracticalResultEmail(to, payload = {}) {
  if (!payload.isPassed) {
    return { skipped: true, reason: 'Practical failure results do not trigger candidate email notifications.' };
  }
  return sendPracticalPassEmail(to, payload);
}

/**
 * Send Live Examination schedule notification email.
 */
async function sendLiveScheduleEmail(to, { studentName, courseTitle, scheduledAt, passingMarks }) {
  const sender = resolveSender();
  if (!sender) {
    throw new Error('SMTP sender not configured');
  }
  const appName = process.env.APP_NAME || 'Maths Manthra';
  const whenText = scheduledAt ? new Date(scheduledAt).toUTCString() : 'Scheduled';

  const mailOptions = {
    from: `"${appName}" <${sender}>`,
    to,
    subject: `Live Examination Scheduled — ${courseTitle} (${appName})`,
    text: [
      `Dear ${studentName || 'Student'},`,
      '',
      `Your Stage 3 Live Examination for "${courseTitle}" has been scheduled.`,
      `Date & Time: ${whenText}`,
      `Total Marks: 50 (Passing Marks: ${passingMarks})`,
      '',
      `— ${appName} Academy`,
    ].join('\n'),
  };

  const transport = getTransporter();
  const result = await transport.sendMail(mailOptions);
  console.log(`[EMAIL] Live schedule notification accepted for ${maskEmail(to)} — MessageId: ${result.messageId || 'n/a'}`);
  return result;
}

/**
 * Send Live Examination evaluation result notification email.
 */
async function sendLiveResultEmail(to, { studentName, courseTitle, marks, totalMarks = 50, passingMarks, isPassed, feedback }) {
  const sender = resolveSender();
  if (!sender) {
    throw new Error('SMTP sender not configured');
  }
  const appName = process.env.APP_NAME || 'Maths Manthra';
  const statusLabel = isPassed ? 'PASSED' : 'FAILED';
  const nextStepText = isPassed
    ? 'Congratulations! You have passed all three assessment stages and are now eligible for certification.'
    : 'You did not meet the passing threshold for the Live Examination.';

  const mailOptions = {
    from: `"${appName}" <${sender}>`,
    to,
    subject: `Live Examination Result: ${statusLabel} — ${courseTitle} (${appName})`,
    text: [
      `Dear ${studentName || 'Student'},`,
      '',
      `Your Stage 3 Live Examination for "${courseTitle}" has been evaluated.`,
      `Score: ${marks} / ${totalMarks} (Passing Marks: ${passingMarks})`,
      `Outcome: ${statusLabel}`,
      feedback ? `Instructor Feedback: ${feedback}` : '',
      '',
      nextStepText,
      '',
      `— ${appName} Academy`,
    ].filter(Boolean).join('\n'),
  };

  const transport = getTransporter();
  const result = await transport.sendMail(mailOptions);
  console.log(`[EMAIL] Live result notification accepted for ${maskEmail(to)} — MessageId: ${result.messageId || 'n/a'}`);
  return result;
}

/**
 * Send consolidated Final Assessment Result email (Stage 1 Theory + Stage 2 Practical + Stage 3 Live)
 * after admin saves/finalizes Stage 3 Live marks.
 * Certificate / Progress Card download links are included ONLY when all 3 stages pass AND
 * the specific document is independently approved.
 */
async function sendFinalAssessmentResultEmail(
  to,
  {
    studentName,
    courseTitle = 'Course',
    theory = {},
    practical = {},
    live = {},
    totalDisplay = 'Total unavailable',
    overallStatus = 'Failed',
    allStagesPassed = false,
    isCorrection = false,
    certificateApproved = false,
    certificateUrl = null,
    progressCardApproved = false,
    progressCardUrl = null,
  }
) {
  const from = resolveSender(process.env.SMTP_USER);
  const appName = (process.env.APP_NAME || 'Maths Manthra').trim();
  const safeName = String(studentName || 'Student').trim();
  const safeCourse = String(courseTitle || 'Course').trim();

  const theoryLine = `${theory.marksDisplay || 'N/A'} (${theory.statusLabel || 'N/A'})`;
  const practicalLine = `${practical.marksDisplay || 'N/A'} (${practical.statusLabel || 'N/A'})`;
  const isAbsent = live.attendanceStatus === 'absent';
  const liveLine = isAbsent
    ? `Absent (${live.marks ?? 0} / ${live.maxMarks || 50} — Failed)`
    : `${live.marksDisplay || 'N/A'} (${live.statusLabel || 'N/A'})`;

  const prefix = isCorrection ? '[Updated] ' : '';
  const subject = allStagesPassed
    ? `${prefix}Final Examination Result: Completed — ${safeCourse} | ${appName}`
    : `${prefix}Final Examination Result — ${safeCourse} | ${appName}`;

  const docLinesText = [];
  const docItemsHtml = [];

  if (allStagesPassed) {
    if (certificateApproved && certificateUrl) {
      docLinesText.push(`Download Course Certificate: ${certificateUrl}`);
      docItemsHtml.push(
        `<p style="margin:8px 0;"><a href="${escapeHtml(certificateUrl)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;">Download Course Certificate (PDF)</a></p>`
      );
    } else {
      docLinesText.push('Course Certificate: Awaiting management approval.');
      docItemsHtml.push(
        `<p style="margin:6px 0;color:#475569;font-size:13px;"><strong>Course Certificate:</strong> Awaiting management approval.</p>`
      );
    }

    if (progressCardApproved && progressCardUrl) {
      docLinesText.push(`Download Progress Card: ${progressCardUrl}`);
      docItemsHtml.push(
        `<p style="margin:8px 0;"><a href="${escapeHtml(progressCardUrl)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;">Download Progress Card (PDF)</a></p>`
      );
    } else {
      docLinesText.push('Progress Card: Awaiting management approval.');
      docItemsHtml.push(
        `<p style="margin:6px 0;color:#475569;font-size:13px;"><strong>Progress Card:</strong> Awaiting management approval.</p>`
      );
    }
  } else {
    const failNote = isAbsent
      ? 'You were marked Absent for the Live Examination and did not pass the overall assessment.'
      : 'You did not meet all stage passing requirements for course completion.';
    docLinesText.push(failNote);
    docItemsHtml.push(`<p style="margin:8px 0;color:#991b1b;font-size:14px;">${escapeHtml(failNote)}</p>`);
  }

  const text = [
    `Dear ${safeName},`,
    '',
    isCorrection
      ? `Your final assessment record for "${safeCourse}" has been updated after authorized review.`
      : `Your Stage 3 Live Examination and overall assessment for "${safeCourse}" have been finalized.`,
    '',
    'Stage-Wise Marks Summary:',
    `- Stage 1 (Theory / 20): ${theoryLine}`,
    `- Stage 2 (Latest Practical / 30): ${practicalLine}`,
    practical.feedback ? `  Practical Feedback: ${practical.feedback}` : '',
    `- Stage 3 (Live / 50): ${liveLine}`,
    live.feedback ? `  Live Feedback: ${live.feedback}` : '',
    `Total Marks (Out of 100): ${totalDisplay}`,
    `Overall Completion Status: ${overallStatus}`,
    '',
    ...docLinesText,
    '',
    allStagesPassed && (certificateApproved || progressCardApproved)
      ? 'Note: Sign in with your registered student email to download your approved documents.'
      : '',
    `— ${appName} / Eduvibe Academy`,
  ]
    .filter(Boolean)
    .join('\n');

  const headerBg = allStagesPassed ? 'linear-gradient(135deg,#0f766e 0%,#1d4ed8 100%)' : 'linear-gradient(135deg,#334155 0%,#475569 100%)';
  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
    <body style="margin:0;padding:0;background:#f4f6f8;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;">
      <div style="max-width:600px;margin:28px auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.08);">
        <div style="background:${headerBg};padding:26px 24px;text-align:center;">
          <h1 style="color:#ffffff;font-size:21px;margin:0;font-weight:700;">${escapeHtml(appName)} / Eduvibe</h1>
          <p style="color:rgba(255,255,255,0.9);font-size:13px;margin:6px 0 0;">Final Examination Result Summary</p>
        </div>
        <div style="padding:26px 24px;color:#1e293b;font-size:14px;line-height:1.6;">
          <p style="margin:0 0 12px;">Dear <strong>${escapeHtml(safeName)}</strong>,</p>
          <p style="margin:0 0 16px;">
            ${isCorrection
              ? `Your final assessment results for <strong>${escapeHtml(safeCourse)}</strong> have been updated:`
              : `Your Stage 3 Live Examination and final assessment results for <strong>${escapeHtml(safeCourse)}</strong> are now available:`}
          </p>
          <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:13px;">
            <thead>
              <tr style="background:#f8fafc;border-bottom:2px solid #e2e8f0;text-align:left;">
                <th style="padding:8px 10px;">Stage</th>
                <th style="padding:8px 10px;">Marks</th>
                <th style="padding:8px 10px;">Status</th>
              </tr>
            </thead>
            <tbody>
              <tr style="border-bottom:1px solid #e2e8f0;">
                <td style="padding:8px 10px;">Theory (Max 20)</td>
                <td style="padding:8px 10px;">${escapeHtml(theory.marksDisplay || 'N/A')}</td>
                <td style="padding:8px 10px;"><strong>${escapeHtml(theory.statusLabel || 'N/A')}</strong></td>
              </tr>
              <tr style="border-bottom:1px solid #e2e8f0;">
                <td style="padding:8px 10px;">Latest Practical (Max 30)</td>
                <td style="padding:8px 10px;">${escapeHtml(practical.marksDisplay || 'N/A')}</td>
                <td style="padding:8px 10px;"><strong>${escapeHtml(practical.statusLabel || 'N/A')}</strong></td>
              </tr>
              <tr style="border-bottom:1px solid #e2e8f0;">
                <td style="padding:8px 10px;">Live (Max 50)</td>
                <td style="padding:8px 10px;">${escapeHtml(isAbsent ? `Absent (${live.marks ?? 0} / 50)` : (live.marksDisplay || 'N/A'))}</td>
                <td style="padding:8px 10px;"><strong>${escapeHtml(live.statusLabel || 'N/A')}</strong></td>
              </tr>
              <tr style="background:#f8fafc;">
                <td style="padding:10px;font-weight:700;">Total (Out of 100)</td>
                <td style="padding:10px;font-weight:700;">${escapeHtml(totalDisplay)}</td>
                <td style="padding:10px;font-weight:700;">${escapeHtml(overallStatus)}</td>
              </tr>
            </tbody>
          </table>
          ${practical.feedback ? `<p style="margin:0 0 8px;font-size:13px;"><strong>Practical Feedback:</strong> ${escapeHtml(practical.feedback)}</p>` : ''}
          ${live.feedback ? `<p style="margin:0 0 12px;font-size:13px;"><strong>Live Feedback:</strong> ${escapeHtml(live.feedback)}</p>` : ''}
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px 16px;margin-top:12px;">
            <div style="font-weight:700;margin-bottom:6px;">Certification &amp; Documents</div>
            ${docItemsHtml.join('')}
            ${allStagesPassed && (certificateApproved || progressCardApproved)
              ? '<p style="margin:8px 0 0;color:#64748b;font-size:12px;">Sign in with your registered student email to download approved documents securely.</p>'
              : ''}
          </div>
          <p style="margin:18px 0 0;color:#475569;font-size:13px;">Best regards,<br><strong>${escapeHtml(appName)} &mdash; Eduvibe Academy</strong></p>
        </div>
      </div>
    </body>
    </html>
  `;

  const mailOptions = { from, to, subject, text, html };
  const result = await dispatchAndVerifyMail(mailOptions, to);
  console.log(`[EMAIL] Final assessment result notification accepted for ${maskEmail(to)} — MessageId: ${result.messageId || 'n/a'}`);
  return result;
}

/**
 * Send follow-up email notifying student when Certificate and/or Progress Card are approved later.
 * Never resends duplicate final result marks email; sends only links to approved documents.
 */
async function sendApprovedDocumentsEmail(
  to,
  {
    studentName,
    courseTitle = 'Course',
    certificateApproved = false,
    certificateUrl = null,
    progressCardApproved = false,
    progressCardUrl = null,
  }
) {
  const from = resolveSender(process.env.SMTP_USER);
  const appName = (process.env.APP_NAME || 'Maths Manthra').trim();
  const safeName = String(studentName || 'Student').trim();
  const safeCourse = String(courseTitle || 'Course').trim();

  const textLinks = [];
  const htmlLinks = [];
  if (certificateApproved && certificateUrl) {
    textLinks.push(`Download Certificate (PDF): ${certificateUrl}`);
    htmlLinks.push(`<p style="margin:8px 0;"><a href="${escapeHtml(certificateUrl)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;">Download Course Certificate (PDF)</a></p>`);
  }
  if (progressCardApproved && progressCardUrl) {
    textLinks.push(`Download Progress Card (PDF): ${progressCardUrl}`);
    htmlLinks.push(`<p style="margin:8px 0;"><a href="${escapeHtml(progressCardUrl)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;">Download Progress Card (PDF)</a></p>`);
  }

  const subject = `Approved Assessment Documents Ready — ${safeCourse} | ${appName}`;
  const text = [
    `Dear ${safeName},`,
    '',
    `Your approved assessment documents for "${safeCourse}" are now ready for download:`,
    ...textLinks,
    '',
    'Please sign in using your registered student email to download your documents.',
    '',
    `— ${appName} / Eduvibe Academy`,
  ].join('\n');

  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
    <body style="margin:0;padding:0;background:#f4f6f8;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;">
      <div style="max-width:560px;margin:28px auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.08);">
        <div style="background:linear-gradient(135deg,#0f766e 0%,#1d4ed8 100%);padding:24px;text-align:center;">
          <h1 style="color:#ffffff;font-size:20px;margin:0;font-weight:700;">${escapeHtml(appName)} / Eduvibe</h1>
          <p style="color:rgba(255,255,255,0.9);font-size:13px;margin:6px 0 0;">Approved Documents Ready</p>
        </div>
        <div style="padding:24px;color:#1e293b;font-size:14px;line-height:1.6;">
          <p style="margin:0 0 12px;">Dear <strong>${escapeHtml(safeName)}</strong>,</p>
          <p style="margin:0 0 16px;">Your management-approved documents for <strong>${escapeHtml(safeCourse)}</strong> are now available for download:</p>
          ${htmlLinks.join('')}
          <p style="margin:12px 0 0;color:#64748b;font-size:12px;">Sign in using your registered student email to download approved documents securely.</p>
          <p style="margin:18px 0 0;color:#475569;font-size:13px;">Best regards,<br><strong>${escapeHtml(appName)} &mdash; Eduvibe Academy</strong></p>
        </div>
      </div>
    </body>
    </html>
  `;

  const result = await dispatchAndVerifyMail({ from, to, subject, text, html }, to);
  console.log(`[EMAIL] Approved documents notification accepted for ${maskEmail(to)} — MessageId: ${result.messageId || 'n/a'}`);
  return result;
}

async function sendCourseCompletionDocumentsEmail({ to, studentName, courseName, documentsUrl }) {
  const transporter = getTransporter();
  if (!transporter) {
    throw new Error('SMTP is not configured. Cannot send course completion documents email.');
  }
  const from = resolveSender();
  const safeName = escapeHtml(studentName || 'Student');
  const safeCourse = escapeHtml(courseName || 'Course');
  const safeUrl = escapeHtml(documentsUrl || '');

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1f2937;">
      <h2 style="color: #0d6efd;">Congratulations, ${safeName}!</h2>
      <p>You have successfully completed all stages of <strong>${safeCourse}</strong>. Your Certificate and Progress Card are now approved and ready to download.</p>
      <p style="margin: 24px 0;">
        <a href="${safeUrl}" style="display: inline-block; background-color: #0d6efd; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">
          View &amp; Download Your Documents
        </a>
      </p>
      <p style="font-size: 14px; color: #4b5563;">
        Open the link above to download both your Course Completion Certificate PDF and your Progress Card PDF.
      </p>
      <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
      <p style="font-size: 12px; color: #6b7280;">Maths Manthra</p>
    </div>
  `;

  const info = await transporter.sendMail({
    from,
    to,
    subject: 'Your Course Completion Documents Are Ready',
    text: `Congratulations ${studentName || 'Student'}! Your Course Completion Certificate and Progress Card for ${courseName || 'your course'} are ready. Download both PDFs here: ${documentsUrl}`,
    html,
  });

  console.log(`[EMAIL] Course completion documents email accepted for ${maskEmail(to)} — MessageId: ${info.messageId || 'n/a'}`);
  return info;
}

async function sendPracticalCorrectionEmail({ to, studentName, courseName, obtainedMarks, totalMarks, passingMarks }) {
  const transporter = getTransporter();
  if (!transporter) {
    throw new Error('SMTP is not configured. Cannot send practical correction email.');
  }
  const from = resolveSender();
  const safeName = escapeHtml(studentName || 'Student');
  const safeCourse = escapeHtml(courseName || 'Course');

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1f2937;">
      <h2 style="color: #dc3545;">Practical Examination Result Updated</h2>
      <p>Dear ${safeName},</p>
      <p>Your Practical examination result for <strong>${safeCourse}</strong> has been revised after re-evaluation.</p>
      <ul>
        <li><strong>Revised Marks:</strong> ${obtainedMarks} / ${totalMarks}</li>
        <li><strong>Passing Threshold:</strong> ${passingMarks} / ${totalMarks}</li>
        <li><strong>Current Result:</strong> NOT PASSED (FAIL)</li>
      </ul>
      <p>Please contact your instructor or administrator for further guidance.</p>
      <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
      <p style="font-size: 12px; color: #6b7280;">Maths Manthra</p>
    </div>
  `;

  const info = await transporter.sendMail({
    from,
    to,
    subject: 'Practical Examination Result Updated',
    text: `Dear ${studentName || 'Student'}, your Practical examination result for ${courseName || 'your course'} has been revised. Revised Marks: ${obtainedMarks}/${totalMarks}. Passing Threshold: ${passingMarks}/${totalMarks}. Current Result: FAIL.`,
    html,
  });

  console.log(`[EMAIL] Practical correction email accepted for ${maskEmail(to)} — MessageId: ${info.messageId || 'n/a'}`);
  return info;
}

module.exports = {
  sendOTPEmail,
  sendPracticalPassEmail,
  sendPracticalCorrectionEmail,
  sendPracticalResultEmail,
  sendLiveScheduleEmail,
  sendLiveResultEmail,
  sendFinalAssessmentResultEmail,
  sendApprovedDocumentsEmail,
  sendCourseCompletionDocumentsEmail,
  verifyConnection,
  checkSmtpConfig,
  resolveSmtpConfig,
  resolveSender,
  categorizeSmtpError,
  resetTransporter,
  maskEmail,
};
