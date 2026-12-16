/**
 * tests/live_final_result_email_regression.test.js
 * Isolated Playwright + mocked-SMTP + HTTP regression suite covering all 16 cases
 * for Stage 3 Live Final Examination Result Email and Certificate/Progress Card links.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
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
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const LiveExaminationSession = require('../models/LiveExaminationSession');
const EmailOTP = require('../models/EmailOTP');

function makeRequest(port, { method = 'GET', path, cookies = '', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          Accept: 'application/json',
          ...(cookies ? { Cookie: cookies } : {}),
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const setCookies = (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
          const rawBuf = Buffer.concat(chunks);
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: rawBuf.toString('utf8'),
            buffer: rawBuf,
            cookies: setCookies || cookies,
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function loginStudentOtp(port, email) {
  const sendRes = await makeRequest(port, {
    method: 'POST',
    path: '/exams/send-otp',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(email)}`,
  });
  const otpDoc = await EmailOTP.findOne({ email }).sort({ createdAt: -1 });
  assert.ok(otpDoc);
  const verRes = await makeRequest(port, {
    method: 'POST',
    path: '/exams/verify-otp',
    cookies: sendRes.cookies,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(email)}&otp=${encodeURIComponent(otpDoc.otp)}`,
  });
  return verRes.cookies;
}

(async () => {
  console.log('\n=== RUNNING LIVE FINAL RESULT EMAIL REGRESSION SUITE (MOCKED SMTP + PLAYWRIGHT) ===');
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
  process.env.SMTP_PASS = 'mock-secret-never-leak';
  process.env.SMTP_FROM = 'noreply@mathsmanthra.in';

  let sentMails = [];
  let shouldFailSmtp = false;

  nodemailer.createTransport = () => ({
    sendMail: async (mailOptions) => {
      if (shouldFailSmtp) {
        const err = new Error('Simulated SMTP outage');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      sentMails.push(mailOptions);
      return {
        messageId: `<live-final-${sentMails.length}@mathsmanthra.in>`,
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

  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const ts = Date.now();

  let admin, course, browser;
  const studentIds = [];
  const examIds = [];
  const attemptIds = [];

  try {
    admin = await User.create({
      name: `Live Email Admin ${ts}`,
      email: `le_admin_${ts}@mathsmanthra.com`,
      password: 'Password123!',
      role: 'superadmin',
      status: 'active',
    });
    const adminToken = jwt.sign(
      { id: admin._id, role: admin.role },
      process.env.JWT_SECRET || 'maths-manthra-secret-key-2024-jwt-dev-token',
      { expiresIn: '1d' }
    );
    const adminCookie = `mm_token=${adminToken}`;

    course = await Course.create({
      title: `Live Final Course ${ts}`,
      slug: `live-final-${ts}`,
      passwordHash: 'hash123',
    });

    const [thExam, prExam] = await Promise.all([
      Examination.create({ title: `LF Theory ${ts}`, slug: `lf-th-${ts}`, category: 'Theory', courseId: course._id, stage: 'theory', totalMarks: 20, passingMarks: 15, status: 'published' }),
      Examination.create({ title: `LF Prac ${ts}`, slug: `lf-pr-${ts}`, category: 'Practical', courseId: course._id, stage: 'practical', totalMarks: 30, passingMarks: 20, status: 'published' }),
    ]);
    examIds.push(thExam._id, prExam._id);

    const seedLiveCandidate = async ({
      tag,
      name,
      certApproved = false,
      cardApproved = false,
      theoryAttempts = [{ num: 1, marks: 18, passed: true }],
      pracMarks = 24,
      pracFeedback = 'Clear practical solution',
    }) => {
      const stu = await CertificateStudent.create({
        studentId: `LE-${tag}-${ts}`,
        certificateNumber: `CERT-LE-${tag}-${ts}`,
        fullName: name,
        email: `le_${tag}_${ts}@example.com`,
        courseId: course._id,
        courseName: course.title,
        isActive: true,
      });
      studentIds.push(stu._id);

      let latestTh = null;
      for (const ta of theoryAttempts) {
        const subTime = new Date(Date.now() - (100 - ta.num * 10) * 1000);
        const att = await ExamAttempt.create({
          examinationId: thExam._id,
          studentId: stu._id,
          attemptNumber: ta.num,
          status: 'submitted',
          startedAt: new Date(subTime.getTime() - 60000),
          submittedAt: subTime,
          expiresAt: new Date(subTime.getTime() + 60000),
          questionSnapshot: [],
        });
        attemptIds.push(att._id);
        await ExamResult.create({
          attemptId: att._id,
          examinationId: thExam._id,
          studentId: stu._id,
          attemptNumber: ta.num,
          obtainedMarks: ta.marks,
          totalAvailableMarks: 20,
          percentage: Math.round((ta.marks / 20) * 1000) / 10,
          isPassed: ta.passed,
          resultStatus: 'finalized',
          finalizedAt: subTime,
        });
        latestTh = { ...ta, attId: att._id };
      }

      const prTime = new Date(Date.now() - 20000);
      const prAtt = await ExamAttempt.create({
        examinationId: prExam._id,
        studentId: stu._id,
        attemptNumber: 1,
        status: 'submitted',
        startedAt: new Date(prTime.getTime() - 60000),
        submittedAt: prTime,
        expiresAt: new Date(prTime.getTime() + 60000),
        questionSnapshot: [],
      });
      attemptIds.push(prAtt._id);
      await ExamResult.create({
        attemptId: prAtt._id,
        examinationId: prExam._id,
        studentId: stu._id,
        attemptNumber: 1,
        obtainedMarks: pracMarks,
        totalAvailableMarks: 30,
        percentage: Math.round((pracMarks / 30) * 1000) / 10,
        isPassed: true,
        resultStatus: 'finalized',
        finalizedAt: prTime,
        feedback: pracFeedback,
      });

      const prog = await CourseAssessmentProgress.create({
        studentId: stu._id,
        courseId: course._id,
        theoryStatus: 'passed',
        theoryAttemptId: latestTh.attId,
        theoryMarks: latestTh.marks,
        theoryPercentage: Math.round((latestTh.marks / 20) * 1000) / 10,
        practicalStatus: 'passed',
        practicalAttemptId: prAtt._id,
        practicalMarks: pracMarks,
        liveStatus: 'eligible',
        certificateApproved: certApproved,
        progressCardApproved: cardApproved,
      });

      return { stu, prog };
    };

    // Candidate 1: Latest Theory Attempt #2 = 17/20 (Attempt #1 was higher 19/20!), Practical = 25/30, Neither doc approved initially
    const cNeither = await seedLiveCandidate({
      tag: 'neither',
      name: `Arjun Neither ${ts}`,
      certApproved: false,
      cardApproved: false,
      theoryAttempts: [
        { num: 1, marks: 19, passed: true },
        { num: 2, marks: 17, passed: true },
      ],
      pracMarks: 25,
      pracFeedback: 'Clean practical derivation',
    });

    // Candidate 2: Certificate ONLY approved
    const cCertOnly = await seedLiveCandidate({ tag: 'cert', name: `Priya CertOnly ${ts}`, certApproved: true, cardApproved: false });

    // Candidate 3: Progress Card ONLY approved
    const cCardOnly = await seedLiveCandidate({ tag: 'card', name: `Kiran CardOnly ${ts}`, certApproved: false, cardApproved: true });

    // Candidate 4: Live FAIL (then authorized correction to PASS)
    const cFail = await seedLiveCandidate({ tag: 'fail', name: `Dev LiveFail ${ts}`, certApproved: true, cardApproved: true });

    // Candidate 5: Live ABSENT
    const cAbsent = await seedLiveCandidate({ tag: 'absent', name: `Neha Absent ${ts}`, certApproved: true, cardApproved: true });

    // Candidate 6: SMTP failure + recovery + retry
    const cRetry = await seedLiveCandidate({ tag: 'retry', name: `Sana Retry ${ts}`, certApproved: true, cardApproved: true });

    browser = await chromium.launch({ headless: true });
    const adminCtx = await browser.newContext({ viewport: { width: 1366, height: 850 } });
    await adminCtx.addCookies([{ name: 'mm_token', value: adminToken, domain: '127.0.0.1', path: '/' }]);
    const page = await adminCtx.newPage();

    // ── CASES 1, 2, 3, 4, 8: Playwright Mark Sheet Live PASS + Latest Attempt + Total/100 + Neither Doc Approved ─
    console.log('1-4 & 8. Testing Live PASS in Playwright (latest Theory/Practical marks, total/100, neither doc approved)...');
    await page.goto(`${baseUrl}/admin/exam-results?tab=mark-sheet&search=${ts}`, { waitUntil: 'networkidle' });
    await page.locator(`tr[data-student-id="${cNeither.stu._id}"] .js-open-live-eval`).click();
    await page.waitForSelector('#liveEvaluateModal.show');
    await page.selectOption('#liveEvalAttendance', 'present');
    await page.fill('#liveEvalMarks', '44');
    await page.fill('#liveEvalFeedback', 'Strong live viva defense');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.click('#liveEvalSubmitBtn'),
    ]);

    assert.strictEqual(sentMails.length, 1, 'Live PASS must send 1 Final Result Email');
    const mail1 = sentMails[0];
    assert.strictEqual(mail1.to, cNeither.stu.email);
    assert.ok(mail1.subject.includes('Completed') && mail1.subject.includes(course.title));
    assert.ok(mail1.text.includes('17 / 20'), 'Must include latest Theory Attempt #2 (17 / 20)');
    assert.ok(!mail1.text.includes('19 / 20'), 'Must NOT use older higher Theory Attempt #1 (19 / 20)');
    assert.ok(mail1.text.includes('25 / 30') && mail1.text.includes('Clean practical derivation'), 'Must include Practical marks & feedback');
    assert.ok(mail1.text.includes('44 / 50') && mail1.text.includes('Strong live viva defense'), 'Must include Live marks & feedback');
    assert.ok(mail1.text.includes('86 / 100') && mail1.text.includes('Completed'), 'Total 17+25+44 = 86 / 100 and Completed');
    assert.ok(!mail1.text.includes('/certificate-pdf') && !mail1.text.includes('/progress-card-pdf'), 'Neither approved -> NO download links');
    assert.ok(/awaiting management approval/i.test(mail1.text), 'Must explain awaiting management approval');

    // Case 13: Refresh / repeated evaluation -> 0 duplicate emails
    await page.goto(`${baseUrl}/admin/exam-results/student/${cNeither.stu._id}/course/${course._id}`, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });
    // Repeating identical save via re-evaluate -> no duplicate email
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.click('#detailLiveCorrectBtn'),
    ]);
    const dupEvalRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: cNeither.stu._id, courseId: course._id, attendanceStatus: 'present', marks: 44 }),
    });
    assert.strictEqual(dupEvalRes.statusCode, 409);
    assert.strictEqual(sentMails.length, 1, 'Reload & identical re-save must not send duplicate emails');

    // ── CASES 5, 6, 7: Independent Document Approval Links ────────────────────
    console.log('5-7. Testing independent Certificate-only & Progress-Card-only links...');
    await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: cCertOnly.stu._id, courseId: course._id, attendanceStatus: 'present', marks: 40 }),
    });
    assert.strictEqual(sentMails.length, 2);
    const certOnlyMail = sentMails[1];
    assert.ok(certOnlyMail.text.includes(`/exams/certifications/${course._id}/certificate-pdf`), 'Certificate link must be included');
    assert.ok(!certOnlyMail.text.includes(`/exams/certifications/${course._id}/progress-card-pdf`), 'Unapproved Progress Card link must NOT be included');

    await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: cCardOnly.stu._id, courseId: course._id, attendanceStatus: 'present', marks: 41 }),
    });
    assert.strictEqual(sentMails.length, 3);
    const cardOnlyMail = sentMails[2];
    assert.ok(!cardOnlyMail.text.includes(`/exams/certifications/${course._id}/certificate-pdf`), 'Unapproved Certificate link must NOT be included');
    assert.ok(cardOnlyMail.text.includes(`/exams/certifications/${course._id}/progress-card-pdf`), 'Approved Progress Card link must be included');

    // ── CASES 9 & 10: Live FAIL & Live ABSENT (no cert links) + Correction FAIL -> PASS ──
    console.log('9 & 10. Testing Live FAIL, Live ABSENT & authorized correction notification...');
    const failRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: cFail.stu._id, courseId: course._id, attendanceStatus: 'present', marks: 12, feedback: 'Need deeper proof' }),
    });
    assert.strictEqual(failRes.statusCode, 200);
    assert.strictEqual(sentMails.length, 4);
    const failMail = sentMails[3];
    assert.ok(failMail.text.includes('12 / 50') && failMail.text.includes('Failed') && !failMail.text.includes('/certificate-pdf') && !failMail.text.includes('/progress-card-pdf'), 'Live FAIL must NOT include certificate/progress card links');

    const failSessId = JSON.parse(failRes.body).session._id;
    const corrToPass = await makeRequest(port, {
      method: 'POST',
      path: `/admin/live-examinations/${failSessId}/re-evaluate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attendanceStatus: 'present', marks: 38, correctionReason: 'Scoring review adjusted' }),
    });
    assert.strictEqual(corrToPass.statusCode, 200);
    assert.strictEqual(sentMails.length, 5, 'Substantive FAIL -> PASS correction triggers updated notification');
    assert.ok(sentMails[4].subject.includes('[Updated]') && sentMails[4].text.includes('38 / 50') && sentMails[4].text.includes(`/exams/certifications/${course._id}/certificate-pdf`));

    const absentRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: cAbsent.stu._id, courseId: course._id, attendanceStatus: 'absent', marks: 0, feedback: 'No show' }),
    });
    assert.strictEqual(absentRes.statusCode, 200);
    assert.strictEqual(sentMails.length, 6);
    const absentMail = sentMails[5];
    assert.ok(/absent/i.test(absentMail.text) && !absentMail.text.includes('/certificate-pdf') && !absentMail.text.includes('/progress-card-pdf'), 'Absent notification states absent & omits document links');

    // ── CASES 11, 12 & DB-Failure Simulation ──────────────────────────────────
    console.log('11, 12 & DB-Failure. Testing DB rollback sends 0 emails, SMTP failure preserves marks, Retry uses latest marks...');
    const countBeforeDbErr = sentMails.length;
    const origSessCreate = LiveExaminationSession.create.bind(LiveExaminationSession);
    LiveExaminationSession.create = async () => {
      throw new Error('Simulated DB write failure during Live save');
    };
    let dbErrRes;
    try {
      dbErrRes = await makeRequest(port, {
        method: 'POST',
        path: '/admin/live-examinations/evaluate',
        cookies: adminCookie,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ studentId: cRetry.stu._id, courseId: course._id, attendanceStatus: 'present', marks: 45, feedback: 'DB error test' }),
      });
    } finally {
      LiveExaminationSession.create = origSessCreate;
    }
    assert.strictEqual(dbErrRes.statusCode, 500, 'DB write error must return 500');
    assert.strictEqual(sentMails.length, countBeforeDbErr, 'DB failure must NOT dispatch final result email');
    const progAfterRollback = await CourseAssessmentProgress.findById(cRetry.prog._id);
    assert.strictEqual(progAfterRollback.liveStatus, 'eligible', 'CourseAssessmentProgress must roll back on session save failure');

    shouldFailSmtp = true;
    emailService.resetTransporter();
    const smtpFailSave = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: cRetry.stu._id, courseId: course._id, attendanceStatus: 'present', marks: 45, feedback: 'Well prepared' }),
    });
    assert.strictEqual(smtpFailSave.statusCode, 200, 'SMTP failure must not roll back Live marks save');
    const failJson = JSON.parse(smtpFailSave.body);
    assert.strictEqual(failJson.emailSent, false);
    assert.strictEqual(failJson.session.finalResultEmail.status, 'failed');
    assert.ok(!failJson.session.finalResultEmail.failureReason.includes('mock-secret-never-leak'));
    const retryProg = await CourseAssessmentProgress.findById(cRetry.prog._id);
    assert.strictEqual(retryProg.liveStatus, 'passed');
    assert.strictEqual(retryProg.liveMarks, 45);

    // Update marks (45 -> 47) while SMTP is still down, then recover & verify Retry sends latest marks (47/50, 89/100)
    await makeRequest(port, {
      method: 'POST',
      path: `/admin/live-examinations/${failJson.session._id}/re-evaluate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attendanceStatus: 'present', marks: 47, correctionReason: 'Adjusted prior to retry' }),
    });

    await page.goto(`${baseUrl}/admin/exam-results/student/${cRetry.stu._id}/course/${course._id}`, { waitUntil: 'networkidle' });
    assert.strictEqual((await page.locator('#liveEmailStatusBadge').innerText()).trim(), 'FAILED');
    assert.ok(await page.isVisible('#retryLiveEmailBtn'));

    shouldFailSmtp = false;
    emailService.resetTransporter();
    const countBeforeRetry = sentMails.length;
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.click('#retryLiveEmailBtn'),
    ]);
    assert.strictEqual(sentMails.length, countBeforeRetry + 1);
    assert.ok(sentMails[sentMails.length - 1].text.includes('47 / 50') && sentMails[sentMails.length - 1].text.includes('89 / 100'), 'Retry must use latest saved marks (47/50, 89/100)');
    assert.strictEqual((await page.locator('#liveEmailStatusBadge').innerText()).trim(), 'SENT');

    // Approve Certificate later for cNeither & click Send Approved Document Links -> sends doc email without resending final result email
    await makeRequest(port, {
      method: 'POST',
      path: `/admin/certifications/${cNeither.prog._id}/certificate`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    });
    await page.goto(`${baseUrl}/admin/exam-results/student/${cNeither.stu._id}/course/${course._id}`, { waitUntil: 'networkidle' });
    const countBeforeDocNotify = sentMails.length;
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.click('#notifyDocumentsBtn'),
    ]);
    assert.strictEqual(sentMails.length, countBeforeDocNotify + 1, 'Late document approval notification sends doc links email');
    const docMail = sentMails[sentMails.length - 1];
    assert.ok(docMail.subject.includes('Approved Assessment Documents Ready') && docMail.text.includes(`/exams/certifications/${course._id}/certificate-pdf`) && !docMail.text.includes(`/exams/certifications/${course._id}/progress-card-pdf`));
    // Repeated click sends no duplicate doc email
    const dupDocNotify = await makeRequest(port, {
      method: 'POST',
      path: `/admin/certifications/${cNeither.prog._id}/notify-documents`,
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.strictEqual(dupDocNotify.statusCode, 200);
    assert.strictEqual(sentMails.length, countBeforeDocNotify + 1, 'Duplicate notify-documents call does not resend');

    // ── CASE 14: Student Document Download Security & Ownership Check ───────────
    console.log('14. Testing authenticated student download ownership & unapproved rejection...');
    // Unauthenticated rejected
    const unauthCert = await makeRequest(port, { path: `/exams/certifications/${course._id}/certificate-pdf` });
    assert.strictEqual(unauthCert.statusCode, 401, 'Unauthenticated JSON request rejected 401');

    // cNeither has certificateApproved=true, progressCardApproved=false
    const stuNeitherCookies = await loginStudentOtp(port, cNeither.stu.email);
    const okCertDl = await makeRequest(port, { path: `/exams/certifications/${course._id}/certificate-pdf`, cookies: stuNeitherCookies });
    assert.strictEqual(okCertDl.statusCode, 200);
    assert.strictEqual(okCertDl.buffer.slice(0, 5).toString('utf8'), '%PDF-', 'Approved student downloads valid certificate PDF');

    const deniedCardDl = await makeRequest(port, { path: `/exams/certifications/${course._id}/progress-card-pdf`, cookies: stuNeitherCookies });
    assert.strictEqual(deniedCardDl.statusCode, 403, 'Unapproved progress card download rejected 403');

    // cAbsent (failed Live) cannot download certificate for same courseId
    const stuAbsentCookies = await loginStudentOtp(port, cAbsent.stu.email);
    const otherStuDl = await makeRequest(port, { path: `/exams/certifications/${course._id}/certificate-pdf`, cookies: stuAbsentCookies });
    assert.strictEqual(otherStuDl.statusCode, 403, 'Other ineligible student rejected 403');

    await adminCtx.close();
    console.log('  ✔ All 16 Live Final Result Email & Security test cases passed!');
  } finally {
    nodemailer.createTransport = origCreateTransport;
    emailService.resetTransporter();
    delete process.env.ENABLE_TEST_EMAIL;
    for (const [k, v] of Object.entries(origSmtpEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }

    if (browser) await browser.close();
    await Promise.all([
      LiveExaminationSession.deleteMany({ studentId: { $in: studentIds } }),
      CourseAssessmentProgress.deleteMany({ studentId: { $in: studentIds } }),
      ExamResult.deleteMany({ attemptId: { $in: attemptIds } }),
      ExamAttempt.deleteMany({ _id: { $in: attemptIds } }),
      Examination.deleteMany({ _id: { $in: examIds } }),
      EmailOTP.deleteMany({ email: { $regex: String(ts) } }),
      CertificateStudent.deleteMany({ _id: { $in: studentIds } }),
      Course.deleteMany({ _id: course?._id }),
      admin ? User.deleteOne({ _id: admin._id }) : Promise.resolve(),
    ]);
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
