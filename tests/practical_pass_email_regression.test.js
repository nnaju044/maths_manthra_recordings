/**
 * tests/practical_pass_email_regression.test.js
 * Comprehensive mocked-SMTP + Playwright + HTTP regression test for Practical PASS Email:
 * 1. Practical FAIL: 0 emails sent, Live stays locked, notification stays not_applicable.
 * 2. Practical PASS: 1 email sent with required subject, candidate name, course name, Live eligibility, scheduling info & branding.
 * 3. Repeated evaluation (concurrent/duplicate 409, re-evaluate PASS->PASS, retry when sent): 0 duplicate emails.
 * 4. SMTP failure: PASS result & Live eligibility remain saved, failureReason & status='failed' persisted.
 * 5. Admin Retry after SMTP recovery (in Playwright UI): email sends cleanly, status becomes 'sent'.
 * 6. Refresh result page: notification status, recipient & sent timestamp persist cleanly.
 * 7. FAIL -> PASS authorized correction: sends PASS email exactly once and unlocks Live.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { chromium } = require('playwright');

const env = dotenv.parse(fs.readFileSync('.env'));
const isolatedUri = (env.MONGO_URI || env.MONGODB_URI).replace('/maths_mantras?', '/maths_mantras_test_isolated?');
process.env.MONGO_URI = isolatedUri;
process.env.MONGODB_URI = isolatedUri;
process.env.NODE_ENV = 'test';
process.env.ENABLE_TEST_EMAIL = 'true';

const emailService = require('../services/email.service');
const app = require('../app');
const connectDB = require('../config/db');
const User = require('../models/User');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');
const QuestionBank = require('../models/QuestionBank');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResponse = require('../models/ExamResponse');
const ExamResult = require('../models/ExamResult');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');

function makeRequest(port, { method = 'GET', path, headers = {}, body = '', cookies = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...headers,
          ...(cookies ? { Cookie: cookies } : {}),
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function seedPendingPractical({ exam, question, student, answerText = 'Detailed derivation.' }) {
  await CourseAssessmentProgress.create({
    studentId: student._id,
    courseId: exam.courseId,
    theoryStatus: 'passed',
    theoryMarks: 18,
    theoryPercentage: 90,
    practicalStatus: 'submitted',
    liveStatus: 'locked',
  });

  const attempt = await ExamAttempt.create({
    examinationId: exam._id,
    studentId: student._id,
    attemptNumber: 1,
    status: 'submitted',
    startedAt: new Date(Date.now() - 15 * 60 * 1000),
    expiresAt: new Date(Date.now() + 50 * 60 * 1000),
    submittedAt: new Date(),
    questionSnapshot: [
      {
        questionId: question._id,
        questionText: question.questionText,
        questionType: 'descriptive',
        options: [],
        marks: 30,
        negativeMarks: 0,
      },
    ],
  });

  const resp = await ExamResponse.create({
    attemptId: attempt._id,
    examinationId: exam._id,
    studentId: student._id,
    snapshotQuestionId: attempt.questionSnapshot[0]._id,
    originalQuestionId: question._id,
    studentAnswer: answerText,
    isAnswered: true,
    evaluationStatus: 'pending_manual',
    maxMarks: 30,
    awardedMarks: 0,
  });

  const result = await ExamResult.create({
    examinationId: exam._id,
    attemptId: attempt._id,
    studentId: student._id,
    attemptNumber: 1,
    totalAvailableMarks: 30,
    obtainedMarks: 0,
    percentage: 0,
    pendingManualCount: 1,
    isPassed: false,
    resultStatus: 'pending_evaluation',
  });

  return { attempt, resp, result };
}

async function run() {
  console.log('\n=== RUNNING PRACTICAL PASS EMAIL REGRESSION TESTS (MOCKED SMTP) ===');
  const origCreateTransport = nodemailer.createTransport;
  const origSmtpEnv = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_SECURE: process.env.SMTP_SECURE,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    SMTP_FROM: process.env.SMTP_FROM,
  };

  process.env.SMTP_HOST = 'smtp-mock.mathsmanthra.in';
  process.env.SMTP_PORT = '587';
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_USER = 'mock-sender@mathsmanthra.in';
  process.env.SMTP_PASS = 'super-secret-mock-password-do-not-expose';
  process.env.SMTP_FROM = 'noreply@mathsmanthra.in';

  let sentMails = [];
  let shouldFailSmtp = false;

  nodemailer.createTransport = () => ({
    sendMail: async (mailOptions) => {
      if (shouldFailSmtp) {
        const err = new Error('Simulated SMTP connection timeout');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      sentMails.push(mailOptions);
      return {
        messageId: `<prac-pass-${sentMails.length}@mathsmanthra.in>`,
        accepted: [mailOptions.to],
        rejected: [],
        pending: [],
        response: '250 2.0.0 OK',
      };
    },
  });
  emailService.resetTransporter();

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ headless: true });

  const ts = Date.now();
  const cleanup = { courseIds: [], questionIds: [], examIds: [], studentIds: [], attemptIds: [] };

  try {
    let adminUser = await User.findOne({ status: 'active' });
    if (!adminUser) {
      adminUser = await User.create({
        name: `Admin EmailTest ${ts}`,
        email: `adminemail_${ts}@mathsmanthra.com`,
        password: 'password123',
        role: 'superadmin',
        status: 'active',
      });
    }
    const adminToken = jwt.sign(
      { id: adminUser._id, role: adminUser.role },
      process.env.JWT_SECRET || 'maths-manthra-secret-key-2024-jwt-dev-token',
      { expiresIn: '1d' }
    );
    const adminCookie = `mm_token=${adminToken}`;

    const adminCtx = await browser.newContext();
    await adminCtx.addCookies([{ name: 'mm_token', value: adminToken, domain: '127.0.0.1', path: '/' }]);
    const adminPage = await adminCtx.newPage();

    const course = await Course.create({
      title: `Applied Mathematics Certification ${ts}`,
      slug: `applied-math-email-${ts}`,
      description: 'Certification course',
      passwordHash: 'hash123',
      isPublished: true,
    });
    cleanup.courseIds.push(course._id);

    const pracQ = await QuestionBank.create({
      questionText: `Practical Proof ${ts}`,
      category: 'Practical',
      questionType: 'descriptive',
      marks: 30,
      markingGuideline: 'Full derivation required.',
      status: 'active',
    });
    cleanup.questionIds.push(pracQ._id);

    const pracExam = await Examination.create({
      title: `Final Practical Exam ${ts}`,
      slug: `final-prac-email-${ts}`,
      courseId: course._id,
      stage: 'practical',
      category: 'Practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 20,
      status: 'published',
      selectedQuestions: [pracQ._id],
    });
    cleanup.examIds.push(pracExam._id);

    const mkStudent = async (tag, name) => {
      const s = await CertificateStudent.create({
        studentId: `STU-${tag}-${ts}`,
        certificateNumber: `CERT-${tag}-${ts}`,
        fullName: name,
        email: `candidate_${tag}_${ts}@example.com`,
        courseId: course._id,
        courseName: course.title,
      });
      cleanup.studentIds.push(s._id);
      return s;
    };

    const stFail = await mkStudent('fail', 'Rohan Fail');
    const stPass = await mkStudent('pass', 'Ananya Pass');
    const stSmtp = await mkStudent('smtp', 'Vikram Recovery');
    const stCorr = await mkStudent('corr', 'Meera Corrected');

    // Legacy FAIL wrapper guard
    const legacySkip = await emailService.sendPracticalResultEmail(stFail.email, {
      studentName: stFail.fullName,
      courseTitle: course.title,
      isPassed: false,
    });
    assert.strictEqual(legacySkip.skipped, true, 'sendPracticalResultEmail must skip FAIL outcomes');
    assert.strictEqual(sentMails.length, 0);

    // ── TEST 1: Practical FAIL -> 0 emails ─────────────────────────────────────
    console.log('1. Testing Practical FAIL -> 0 emails sent...');
    const caseFail = await seedPendingPractical({ exam: pracExam, question: pracQ, student: stFail });
    cleanup.attemptIds.push(caseFail.attempt._id);

    const failRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/exam-results/exam/${caseFail.result._id}/evaluate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ [`marks_${caseFail.resp._id}`]: '12', feedback: 'Below threshold' }).toString(),
    });
    assert.strictEqual(failRes.statusCode, 200);
    const failJson = JSON.parse(failRes.body);
    assert.strictEqual(failJson.result.isPassed, false);
    assert.strictEqual(failJson.emailSent, false);
    assert.strictEqual(sentMails.length, 0, 'Practical FAIL must send 0 emails');
    const dbFailResult = await ExamResult.findById(caseFail.result._id);
    assert.strictEqual(dbFailResult.practicalPassEmail.status, 'not_applicable');
    const dbFailProg = await CourseAssessmentProgress.findOne({ studentId: stFail._id, courseId: course._id });
    assert.strictEqual(dbFailProg.liveStatus, 'locked');

    // ── TEST 2: Practical PASS -> exact 1 email with required content ─────────
    console.log('2. Testing Practical PASS -> exact 1 email with required content & metadata...');
    const casePass = await seedPendingPractical({ exam: pracExam, question: pracQ, student: stPass });
    cleanup.attemptIds.push(casePass.attempt._id);

    const passRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/exam-results/exam/${casePass.result._id}/evaluate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ [`marks_${casePass.resp._id}`]: '27', feedback: 'Excellent derivation!' }).toString(),
    });
    assert.strictEqual(passRes.statusCode, 200);
    assert.strictEqual(sentMails.length, 1, 'Practical PASS must trigger exactly 1 email');

    const mail = sentMails[0];
    assert.strictEqual(mail.to, stPass.email);
    assert.strictEqual(mail.subject, 'Congratulations! You Passed Your Practical Examination');
    assert.ok(mail.html.includes(stPass.fullName) && mail.text.includes(stPass.fullName), 'Email includes candidate name');
    assert.ok(mail.html.includes(course.title) && mail.text.includes(course.title), 'Email includes course name');
    assert.ok(/passed.*practical/i.test(mail.text), 'Email confirms Practical examination passed');
    assert.ok(/eligible.*live/i.test(mail.text), 'Email confirms Live examination eligibility');
    assert.ok(/scheduling details will follow/i.test(mail.text), 'Email notes scheduling details will follow');
    assert.ok(/Eduvibe|Maths Manthra/i.test(mail.html), 'Email includes Maths Manthra / Eduvibe branding');

    const dbPassResult = await ExamResult.findById(casePass.result._id);
    assert.strictEqual(dbPassResult.practicalPassEmail.status, 'sent');
    assert.strictEqual(dbPassResult.practicalPassEmail.recipient, stPass.email);
    assert.ok(dbPassResult.practicalPassEmail.sentAt instanceof Date);
    assert.strictEqual(dbPassResult.practicalPassEmail.failureReason, '');
    const dbPassProg = await CourseAssessmentProgress.findOne({ studentId: stPass._id, courseId: course._id });
    assert.strictEqual(dbPassProg.practicalStatus, 'passed');
    assert.strictEqual(dbPassProg.liveStatus, 'eligible');

    // ── TEST 3: Repeated evaluation / re-eval / retry -> NO duplicate email ───
    console.log('3. Testing repeated evaluation & retry -> no duplicate email...');
    const dupEval = await makeRequest(port, {
      method: 'POST',
      path: `/admin/exam-results/exam/${casePass.result._id}/evaluate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ [`marks_${casePass.resp._id}`]: '28', feedback: 'Dup' }).toString(),
    });
    assert.strictEqual(dupEval.statusCode, 409);

    const reEvalSamePass = await makeRequest(port, {
      method: 'POST',
      path: `/admin/exam-results/exam/${casePass.result._id}/re-evaluate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ [`marks_${casePass.resp._id}`]: '28', feedback: 'Minor mark adjustment' }).toString(),
    });
    assert.strictEqual(reEvalSamePass.statusCode, 200);

    const dupRetry = await makeRequest(port, {
      method: 'POST',
      path: `/admin/exam-results/exam/${casePass.result._id}/retry-pass-email`,
      cookies: adminCookie,
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(dupRetry.statusCode, 200);
    assert.strictEqual(sentMails.length, 1, 'No duplicate email may be sent after already sent');

    // ── TEST 4: SMTP failure preserves PASS and records failureReason ─────────
    console.log('4. Testing SMTP failure -> PASS preserved and failure recorded...');
    shouldFailSmtp = true;
    emailService.resetTransporter();
    const caseSmtp = await seedPendingPractical({ exam: pracExam, question: pracQ, student: stSmtp });
    cleanup.attemptIds.push(caseSmtp.attempt._id);

    const smtpFailRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/exam-results/exam/${caseSmtp.result._id}/evaluate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ [`marks_${caseSmtp.resp._id}`]: '24', feedback: 'Good work' }).toString(),
    });
    assert.strictEqual(smtpFailRes.statusCode, 200, 'SMTP failure must not roll back evaluation HTTP 200');
    const smtpFailJson = JSON.parse(smtpFailRes.body);
    assert.strictEqual(smtpFailJson.result.isPassed, true);
    assert.strictEqual(smtpFailJson.emailSent, false);

    const dbSmtpResult = await ExamResult.findById(caseSmtp.result._id);
    assert.strictEqual(dbSmtpResult.isPassed, true, 'PASS result remains saved on SMTP failure');
    assert.strictEqual(dbSmtpResult.practicalPassEmail.status, 'failed');
    assert.strictEqual(dbSmtpResult.practicalPassEmail.recipient, stSmtp.email);
    assert.ok(dbSmtpResult.practicalPassEmail.failureReason.includes('CONNECTION_TIMEOUT'));
    assert.ok(!dbSmtpResult.practicalPassEmail.failureReason.includes('super-secret-mock-password'), 'Must never leak SMTP secrets');

    const dbSmtpProg = await CourseAssessmentProgress.findOne({ studentId: stSmtp._id, courseId: course._id });
    assert.strictEqual(dbSmtpProg.practicalStatus, 'passed');
    assert.strictEqual(dbSmtpProg.liveStatus, 'eligible', 'Live must still unlock even when SMTP fails');

    // ── TEST 5 & 6: Admin UI Retry after SMTP recovery + Reload Persistence ───
    console.log('5 & 6. Testing Playwright UI Retry after SMTP recovery and reload persistence...');
    await adminPage.goto(`${baseUrl}/admin/exam-results/exam/${caseSmtp.result._id}`, { waitUntil: 'networkidle' });
    assert.strictEqual((await adminPage.locator('#emailStatusBadge').innerText()).trim(), 'FAILED');
    assert.ok((await adminPage.locator('#emailFailureReason').innerText()).includes('CONNECTION_TIMEOUT'));
    assert.ok(await adminPage.isVisible('#retryPassEmailBtn'), 'Retry button must be visible on failed email');

    shouldFailSmtp = false;
    emailService.resetTransporter();
    const countBeforeRetry = sentMails.length;
    await Promise.all([
      adminPage.waitForNavigation({ waitUntil: 'networkidle' }),
      adminPage.click('#retryPassEmailBtn'),
    ]);
    assert.strictEqual(sentMails.length, countBeforeRetry + 1, 'Retry must deliver PASS email once');
    assert.strictEqual((await adminPage.locator('#emailStatusBadge').innerText()).trim(), 'SENT');
    assert.ok(!(await adminPage.isVisible('#retryPassEmailBtn')), 'Retry button hides once sent');

    // Reload page and confirm status persists
    await adminPage.reload({ waitUntil: 'networkidle' });
    assert.strictEqual((await adminPage.locator('#emailStatusBadge').innerText()).trim(), 'SENT');
    assert.strictEqual((await adminPage.locator('#emailRecipient').innerText()).trim(), stSmtp.email);
    assert.ok((await adminPage.locator('#emailSentAt').innerText()).trim().length > 0);

    // ── TEST 7: FAIL -> PASS authorized correction triggers PASS email once ───
    console.log('7. Testing FAIL -> PASS authorized correction sends PASS email once...');
    const caseCorr = await seedPendingPractical({ exam: pracExam, question: pracQ, student: stCorr });
    cleanup.attemptIds.push(caseCorr.attempt._id);

    // Initial evaluation: FAIL (15/30)
    await makeRequest(port, {
      method: 'POST',
      path: `/admin/exam-results/exam/${caseCorr.result._id}/evaluate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ [`marks_${caseCorr.resp._id}`]: '15', feedback: 'Initial review fail' }).toString(),
    });
    const countBeforeCorr = sentMails.length;

    // Admin performs authorized correction in Playwright UI: 15 -> 25 (PASS)
    await adminPage.goto(`${baseUrl}/admin/exam-results/exam/${caseCorr.result._id}`, { waitUntil: 'networkidle' });
    assert.strictEqual((await adminPage.locator('#emailStatusBadge').innerText()).trim(), 'NOT SENT (FAILED)');
    await adminPage.fill(`#corr_marks_${caseCorr.resp._id}`, '25');
    await adminPage.fill('#corrFeedback', 'Rechecked rubric, bonus step awarded.');
    await Promise.all([
      adminPage.waitForNavigation({ waitUntil: 'networkidle' }),
      adminPage.click('#saveCorrectionBtn'),
    ]);

    assert.strictEqual(sentMails.length, countBeforeCorr + 1, 'FAIL -> PASS correction must trigger PASS email once');
    assert.strictEqual((await adminPage.locator('#emailStatusBadge').innerText()).trim(), 'SENT');
    const corrProg = await CourseAssessmentProgress.findOne({ studentId: stCorr._id, courseId: course._id });
    assert.strictEqual(corrProg.practicalStatus, 'passed');
    assert.strictEqual(corrProg.liveStatus, 'eligible');

    // Second correction while already PASS does NOT resend email
    await adminPage.fill(`#corr_marks_${caseCorr.resp._id}`, '26');
    await Promise.all([
      adminPage.waitForNavigation({ waitUntil: 'networkidle' }),
      adminPage.click('#saveCorrectionBtn'),
    ]);
    assert.strictEqual(sentMails.length, countBeforeCorr + 1, 'Subsequent PASS correction must NOT duplicate email');

    await adminCtx.close();
    console.log('✅ ALL PRACTICAL PASS EMAIL REGRESSION TESTS PASSED!');
  } finally {
    nodemailer.createTransport = origCreateTransport;
    emailService.resetTransporter();
    delete process.env.ENABLE_TEST_EMAIL;
    for (const [k, v] of Object.entries(origSmtpEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }

    await Promise.all([
      ExamResponse.deleteMany({ attemptId: { $in: cleanup.attemptIds } }),
      ExamResult.deleteMany({ attemptId: { $in: cleanup.attemptIds } }),
      ExamAttempt.deleteMany({ _id: { $in: cleanup.attemptIds } }),
      CourseAssessmentProgress.deleteMany({ courseId: { $in: cleanup.courseIds } }),
      Examination.deleteMany({ _id: { $in: cleanup.examIds } }),
      QuestionBank.deleteMany({ _id: { $in: cleanup.questionIds } }),
      CertificateStudent.deleteMany({ _id: { $in: cleanup.studentIds } }),
      Course.deleteMany({ _id: { $in: cleanup.courseIds } }),
    ]);
    await browser.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
    await mongoose.disconnect();
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Practical PASS Email regression test failed:', err);
    process.exit(1);
  });
