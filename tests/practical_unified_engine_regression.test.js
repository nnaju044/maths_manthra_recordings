/**
 * tests/practical_unified_engine_regression.test.js
 * Full Playwright + HTTP regression suite verifying Practical Examination
 * using the unified Theory Examination Engine (QuestionBank -> runner.ejs -> auto-evaluation -> Live unlock).
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const { chromium } = require('playwright');

const env = dotenv.parse(fs.readFileSync('.env'));
const uri = (env.MONGO_URI || env.MONGODB_URI).replace('/maths_mantras?', '/maths_mantras_test_isolated?');
process.env.MONGO_URI = uri;
process.env.MONGODB_URI = uri;
process.env.NODE_ENV = 'test';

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
const EmailOTP = require('../models/EmailOTP');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');

function makeRequest(port, { method = 'GET', path: reqPath, cookies = '', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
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
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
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

(async () => {
  console.log('\n=============================================================');
  console.log('🧪 RUNNING UNIFIED PRACTICAL EXAM (PLAYWRIGHT) REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const ts = Date.now();

  let admin, course, stuFail, stuPass, stuNoTheory, q1, q2, q3, pracExam, browser;

  try {
    admin = await User.create({ name: 'Unified Admin', email: `uni_adm_${ts}@example.com`, password: 'TestPass123!' });
    course = await Course.create({ title: `Unified Course ${ts}`, slug: `uni-c-${ts}`, passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012', isActive: true });
    stuFail = await CertificateStudent.create({ fullName: 'Prac Fail Student', email: `uni_fail_${ts}@example.com`, courseId: course._id, certificateNumber: `MMC-UF-${ts}`, isActive: true });
    stuPass = await CertificateStudent.create({ fullName: 'Prac Pass Student', email: `uni_pass_${ts}@example.com`, courseId: course._id, certificateNumber: `MMC-UP-${ts}`, isActive: true });
    stuNoTheory = await CertificateStudent.create({ fullName: 'No Theory Student', email: `uni_noth_${ts}@example.com`, courseId: course._id, certificateNumber: `MMC-UN-${ts}`, isActive: true });

    // 3 QuestionBank questions totaling 30 marks (10 + 10 + 10)
    q1 = await QuestionBank.create({
      questionText: `Practical Q1 ${ts}: Select A`,
      questionType: 'single_choice',
      category: 'Practical',
      options: [{ optionId: 'a', text: 'Option A1' }, { optionId: 'b', text: 'Option B1' }],
      correctAnswers: ['a'],
      marks: 10,
      status: 'active',
    });
    q2 = await QuestionBank.create({
      questionText: `Practical Q2 ${ts}: Select True`,
      questionType: 'true_false',
      category: 'Practical',
      options: [{ optionId: 'true', text: 'True' }, { optionId: 'false', text: 'False' }],
      correctAnswers: ['true'],
      marks: 10,
      status: 'active',
    });
    q3 = await QuestionBank.create({
      questionText: `Practical Q3 ${ts}: Select X`,
      questionType: 'single_choice',
      category: 'Practical',
      options: [{ optionId: 'x', text: 'Choice X' }, { optionId: 'y', text: 'Choice Y' }],
      correctAnswers: ['x'],
      marks: 10,
      status: 'active',
    });

    // Both students already passed Theory (15/20 = 75%)
    await CourseAssessmentProgress.create([
      { studentId: stuFail._id, courseId: course._id, theoryStatus: 'passed', theoryMarks: 16, theoryPercentage: 80, practicalStatus: 'eligible' },
      { studentId: stuPass._id, courseId: course._id, theoryStatus: 'passed', theoryMarks: 18, theoryPercentage: 90, practicalStatus: 'eligible' },
    ]);

    browser = await chromium.launch({ headless: true });

    // 1-3. Admin creates & publishes Practical exam via UI in Playwright
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const adminPage = await adminCtx.newPage();
    await adminPage.goto(`${baseUrl}/auth/login`);
    await adminPage.fill('input[name="email"]', admin.email);
    await adminPage.fill('input[name="password"]', 'TestPass123!');
    await Promise.all([adminPage.waitForNavigation(), adminPage.click('button[type="submit"]')]);

    await adminPage.goto(`${baseUrl}/admin/practical-examinations/create`);
    const examTitle = `Unified Practical ${ts}`;
    await adminPage.fill('input[name="title"]', examTitle);
    await adminPage.selectOption('select[name="courseId"]', String(course._id));
    assert.strictEqual(await adminPage.inputValue('#examStageSelect'), 'practical');
    assert.strictEqual(await adminPage.inputValue('#durationMinutesInput'), '65');
    assert.strictEqual(await adminPage.inputValue('#totalMarksInput'), '30');
    assert.strictEqual(await adminPage.inputValue('#passingMarksInput'), '20');

    await adminPage.check(`#q_${q1._id}`);
    await adminPage.check(`#q_${q2._id}`);
    await adminPage.check(`#q_${q3._id}`);
    assert.ok((await adminPage.textContent('#selectedMarksBadge')).includes('Selected: 30 / 30'));
    await adminPage.selectOption('select[name="status"]', 'published');
    await Promise.all([adminPage.waitForNavigation(), adminPage.click('#createExamSubmitBtn')]);

    assert.ok(adminPage.url().includes('/admin/practical-examinations'));
    assert.ok((await adminPage.textContent('body')).includes(examTitle));
    pracExam = await Examination.findOne({ title: examTitle }).lean();
    assert.ok(pracExam && pracExam.publicToken, 'Practical exam created with publicToken');
    assert.strictEqual(pracExam.stage, 'practical');
    assert.strictEqual(pracExam.status, 'published');
    assert.strictEqual(pracExam.selectedQuestions.length, 3);
    console.log('  ✔ Tests 1-3 Passed: Admin created & published Practical exam via Question Bank in browser.');

    // Helper for student OTP login via shared /exam/:publicToken link
    async function loginAndStart(stu) {
      await makeRequest(port, {
        method: 'POST',
        path: '/exams/send-otp',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: stu.email, slug: pracExam.slug }),
      });
      const otpDoc = await EmailOTP.findOne({ email: stu.email }).sort({ createdAt: -1 });
      const ver = await makeRequest(port, {
        method: 'POST',
        path: '/exams/verify-otp',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: stu.email, otp: otpDoc.otp, studentId: String(stu._id), slug: pracExam.slug }),
      });
      return ver.cookies;
    }

    // Security check: direct /runner access without Theory pass must be rejected even if an attempt exists
    const noTheoryCookies = await loginAndStart(stuNoTheory);
    const orphanAtt = await ExamAttempt.create({
      examinationId: pracExam._id,
      studentId: stuNoTheory._id,
      attemptNumber: 1,
      status: 'in_progress',
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
      questionSnapshot: [],
    });
    const directRunnerBlocked = await makeRequest(port, {
      path: `/exams/${pracExam.slug}/runner`,
      cookies: noTheoryCookies,
    });
    assert.strictEqual(directRunnerBlocked.statusCode, 302, 'Direct Practical runner access without Theory pass must redirect');
    assert.strictEqual(directRunnerBlocked.headers.location, `/exams/${pracExam.slug}`);
    await ExamAttempt.deleteOne({ _id: orphanAtt._id });
    console.log('  ✔ Security Check Passed: Direct /runner access blocked when Theory is not passed.');

    // 4-9, 11. Candidate opens shared link, starts exam, answers only Q1 right (10/30 -> FAIL), refreshes, submits
    const failCookies = await loginAndStart(stuFail);
    const stuFailCtx = await browser.newContext();
    const failPair = failCookies.split(';')[0].split('=');
    await stuFailCtx.addCookies([{ name: failPair[0], value: failPair[1], domain: '127.0.0.1', path: '/' }]);
    const failPage = await stuFailCtx.newPage();

    const failErrors = [];
    failPage.on('pageerror', (e) => failErrors.push(e.message));
    await failPage.goto(`${baseUrl}/exams/${pracExam.slug}`);
    assert.ok((await failPage.textContent('body')).includes(examTitle));
    await failPage.check('#acknowledgeRules');
    await Promise.all([failPage.waitForNavigation(), failPage.click('#beginExamBtn')]);
    assert.ok(failPage.url().includes('/runner'), 'Start must redirect to unified Theory/Practical runner');

    // Verify 0 JS errors, Q1 rendered, answer Q1 (Option A1 -> right), Next -> Q2 (False -> wrong), Reload & check saved answer + timer!
    assert.strictEqual(failErrors.length, 0, `Runner JS errors: ${failErrors.join('; ')}`);
    assert.ok((await failPage.textContent('#questionText')).includes(`Practical Q1 ${ts}`));
    await failPage.click('.option-card:has-text("Option A1")');
    await failPage.waitForTimeout(400);
    await failPage.click('#nextBtn');
    assert.ok((await failPage.textContent('#questionText')).includes(`Practical Q2 ${ts}`));
    await failPage.click('.option-card:has-text("False")');
    await failPage.waitForTimeout(400);

    // Reload browser and confirm timer & saved response persist
    await failPage.reload();
    const timerTxt = await failPage.textContent('#timerDisplay');
    assert.ok(timerTxt && timerTxt !== '--:--:--' && !timerTxt.startsWith('00:00:00'), `Timer must persist across refresh (got ${timerTxt})`);
    const firstChoiceChecked = await failPage.isChecked('.option-card.selected:has-text("Option A1") input[type="radio"]');
    assert.strictEqual(firstChoiceChecked, true, 'Saved answer for Q1 must survive refresh');

    // Submit exam -> Confirm -> Result page (10/30 -> FAIL)
    await failPage.click('#finishExamBtn');
    await failPage.waitForSelector('#confirmSubmitBtn', { state: 'visible' });
    await Promise.all([failPage.waitForNavigation(), failPage.click('#confirmSubmitBtn')]);
    assert.ok(failPage.url().includes('/exams/results/'));
    const failResultText = await failPage.textContent('body');
    assert.ok(failResultText.includes('STAGE 2 / PRACTICAL'), 'Result must show STAGE 2 / PRACTICAL badge');
    assert.ok(failResultText.includes('10 / 30'), 'Result must show 10 / 30');
    await stuFailCtx.close();

    const progFail = await CourseAssessmentProgress.findOne({ studentId: stuFail._id, courseId: course._id });
    assert.strictEqual(progFail.practicalStatus, 'failed');
    assert.strictEqual(progFail.liveStatus, 'locked', 'Failed practical must NOT unlock Live');
    console.log('  ✔ Tests 4-9, 11 Passed: Runner, refresh recovery, auto-eval (10/30 FAIL), Live remains locked.');

    // 12. Candidate B answers all 3 questions right (30/30 >= 20 -> PASS) -> Live UNLOCKED
    const passCookies = await loginAndStart(stuPass);
    const stuPassCtx = await browser.newContext();
    const passPair = passCookies.split(';')[0].split('=');
    await stuPassCtx.addCookies([{ name: passPair[0], value: passPair[1], domain: '127.0.0.1', path: '/' }]);
    const passPage = await stuPassCtx.newPage();

    await passPage.goto(`${baseUrl}/exams/${pracExam.slug}`);
    await passPage.check('#acknowledgeRules');
    await Promise.all([passPage.waitForNavigation(), passPage.click('#beginExamBtn')]);
    await passPage.click('.option-card:has-text("Option A1")');
    await passPage.waitForTimeout(300);
    await passPage.click('#nextBtn');
    await passPage.click('.option-card:has-text("True")');
    await passPage.waitForTimeout(300);
    await passPage.click('#nextBtn');
    await passPage.click('.option-card:has-text("Choice X")');
    await passPage.waitForTimeout(400);
    await passPage.click('#finishExamBtn');
    await passPage.waitForSelector('#confirmSubmitBtn', { state: 'visible' });
    await Promise.all([passPage.waitForNavigation(), passPage.click('#confirmSubmitBtn')]);
    assert.ok((await passPage.textContent('body')).includes('30 / 30'));
    await stuPassCtx.close();

    const progPass = await CourseAssessmentProgress.findOne({ studentId: stuPass._id, courseId: course._id });
    assert.strictEqual(progPass.practicalStatus, 'passed');
    assert.strictEqual(progPass.practicalMarks, 30);
    assert.strictEqual(progPass.liveStatus, 'eligible', 'Passed practical must unlock Live');

    // 10. Verify in Admin Exam Results (/admin/exam-results?tab=practical & detail view)
    await adminPage.goto(`${baseUrl}/admin/exam-results?tab=practical&examinationId=${pracExam._id}`);
    const adminResBody = await adminPage.textContent('body');
    assert.ok(adminResBody.includes('Prac Pass Student') && adminResBody.includes('30 / 30'));
    assert.ok(adminResBody.includes('Prac Fail Student') && adminResBody.includes('10 / 30'));
    await Promise.all([adminPage.waitForNavigation(), adminPage.click('a:has-text("View")')]);
    assert.ok((await adminPage.textContent('body')).includes(`Practical Q1 ${ts}`));
    await adminCtx.close();
    console.log('  ✔ Tests 10 & 12 Passed: Practical PASS (30/30) unlocks Live & appears in Exam Results.');

    console.log('\n🎉 ALL UNIFIED PRACTICAL EXAM REGRESSION TESTS PASSED!');
  } finally {
    if (browser) await browser.close();
    await CourseAssessmentProgress.deleteMany({ studentId: { $in: [stuFail?._id, stuPass?._id].filter(Boolean) } });
    await ExamResponse.deleteMany({ studentId: { $in: [stuFail?._id, stuPass?._id].filter(Boolean) } });
    await ExamResult.deleteMany({ studentId: { $in: [stuFail?._id, stuPass?._id].filter(Boolean) } });
    await ExamAttempt.deleteMany({ studentId: { $in: [stuFail?._id, stuPass?._id, stuNoTheory?._id].filter(Boolean) } });
    await EmailOTP.deleteMany({ email: { $in: [stuFail?.email, stuPass?.email, stuNoTheory?.email].filter(Boolean) } });
    if (pracExam) await Examination.deleteOne({ _id: pracExam._id });
    if (q1) await QuestionBank.deleteOne({ _id: q1._id });
    if (q2) await QuestionBank.deleteOne({ _id: q2._id });
    if (q3) await QuestionBank.deleteOne({ _id: q3._id });
    if (stuFail) await CertificateStudent.deleteOne({ _id: stuFail._id });
    if (stuPass) await CertificateStudent.deleteOne({ _id: stuPass._id });
    if (stuNoTheory) await CertificateStudent.deleteOne({ _id: stuNoTheory._id });
    if (course) await Course.deleteOne({ _id: course._id });
    if (admin) await User.deleteOne({ _id: admin._id });
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
