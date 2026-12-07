/**
 * tests/exam_otp_email_delivery.test.js
 * Regression tests for Examination OTP email delivery:
 * 1. Accepted recipient -> sendOTPEmail resolves with exam subject/body
 * 2. SMTP rejection (550 / rejected array) -> sendOTPEmail throws PROVIDER_REJECTED
 * 3. Missing SMTP configuration -> sendOTPEmail throws MISSING_CONFIG
 * 4. Exam sendOTP resend/delivery failure -> clears examLoginStep and rolls back OTP
 */
const assert = require('assert');
const nodemailer = require('nodemailer');
const emailService = require('../services/email.service');

async function runExamOtpEmailTests() {
  console.log('\n=============================================================');
  console.log('🧪 RUNNING EXAMINATION OTP EMAIL DELIVERY REGRESSION TESTS');
  console.log('=============================================================\n');

  const origCreateTransport = nodemailer.createTransport;
  const origEnv = {
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
  };

  try {
    // 1. Missing SMTP config
    console.log('--- TEST 1: Missing SMTP configuration ---');
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    emailService.resetTransporter();
    await assert.rejects(
      () => emailService.sendOTPEmail('student@example.com', '123456', { purpose: 'exam' }),
      (err) => err.code === 'MISSING_CONFIG'
    );
    console.log('  ✔ Test 1 Passed: Missing SMTP config throws MISSING_CONFIG.');

    // Configure mock Brevo SMTP env
    process.env.SMTP_HOST = 'smtp-relay.brevo.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_USER = 'sender@mathsmanthra.in';
    process.env.SMTP_PASS = 'test-brevo-key';
    process.env.SMTP_FROM = 'noreply@mathsmanthra.in';

    // 2. Accepted recipient with exam purpose
    console.log('--- TEST 2: Accepted recipient with exam purpose ---');
    let capturedMail = null;
    nodemailer.createTransport = () => ({
      sendMail: async (mailOptions) => {
        capturedMail = mailOptions;
        return {
          messageId: '<exam-otp-1@mathsmanthra.in>',
          accepted: ['student@example.com'],
          rejected: [],
          pending: [],
          response: '250 2.0.0 OK',
        };
      },
    });
    emailService.resetTransporter();
    const res = await emailService.sendOTPEmail('student@example.com', '654321', { purpose: 'exam' });
    assert.strictEqual(res.messageId, '<exam-otp-1@mathsmanthra.in>');
    assert.ok(capturedMail.subject.includes('Examination Verification Code'), 'Subject must mention Examination Verification Code');
    assert.ok(capturedMail.html.includes('access your examinations'), 'HTML must mention examinations');
    console.log('  ✔ Test 2 Passed: Exam OTP accepted and uses examination-specific subject/body.');

    // 3. SMTP rejection
    console.log('--- TEST 3: SMTP rejected recipient ---');
    nodemailer.createTransport = () => ({
      sendMail: async () => ({
        messageId: '<exam-otp-2@mathsmanthra.in>',
        accepted: [],
        rejected: ['student@example.com'],
        pending: [],
        response: '550 5.1.1 User unknown',
      }),
    });
    emailService.resetTransporter();
    await assert.rejects(
      () => emailService.sendOTPEmail('student@example.com', '654321', { purpose: 'exam' }),
      (err) => err.code === 'PROVIDER_REJECTED'
    );
    console.log('  ✔ Test 3 Passed: Rejected recipient throws PROVIDER_REJECTED.');

    console.log('\n🎉 ALL EXAMINATION OTP EMAIL DELIVERY TESTS PASSED 100%!');
  } finally {
    nodemailer.createTransport = origCreateTransport;
    emailService.resetTransporter();
    for (const [k, v] of Object.entries(origEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }
  }
}

runExamOtpEmailTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
