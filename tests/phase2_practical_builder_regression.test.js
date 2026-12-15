/**
 * tests/phase2_practical_builder_regression.test.js
 * Regression + Playwright verification for Practical Examination Builder:
 * 1. New Practical exams are created through the unified Question Bank builder (/admin/practical-examinations/create -> POST /admin/examinations).
 * 2. 30-mark validation and one-published-practical-per-course rule (409 conflict; unpublish allows second exam while preserving active attempts).
 * 3. Theory-failed students remain blocked; Theory-passed students run Practical in Playwright with snapshot protection.
 * 4. Historical legacy Practical submissions remain viewable and evaluable (/admin/practical-submissions, /admin/practical-submissions/:attemptId, /admin/exam-results/exam/:id).
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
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
const PracticalTask = require('../models/PracticalTask');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResponse = require('../models/ExamResponse');
const ExamResult = require('../models/ExamResult');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const EmailOTP = require('../models/EmailOTP');

const ARTIFACT_DIR = process.env.SCREENSHOT_DIR || '';

function makeRequest(port, { method = 'GET', path: reqPath, cookies = '', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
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
  console.log('🧪 RUNNING PRACTICAL BUILDER & COMPATIBILITY REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const ts = Date.now();
  const baseUrl = `http://127.0.0.1:${port}`;

  let admin, course, stuPass, stuFail, stuLegacy;
  let pracQ10, pracQ20, theoryQ, browser;
  const createdExamIds = [];
  const createdTaskIds = [];
  const createdAttemptIds = [];

  try {
    admin = await User.create({
      name: 'Prac Builder Admin',
      email: `pb_adm_${ts}@example.com`,
      password: 'TestPass123!',
    });
    course = await Course.create({
      title: `PB Course ${ts}`,
      slug: `pb-c-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });
    stuPass = await CertificateStudent.create({
      fullName: 'PB Pass Student',
      email: `pb_pass_${ts}@example.com`,
      courseId: course._id,
      certificateNumber: `MMC-PBP-${ts}`,
      isActive: true,
    });
    stuFail = await CertificateStudent.create({
      fullName: 'PB Fail Student',
      email: `pb_fail_${ts}@example.com`,
      courseId: course._id,
      certificateNumber: `MMC-PBF-${ts}`,
      isActive: true,
    });
    stuLegacy = await CertificateStudent.create({
      fullName: 'PB Legacy Student',
      email: `pb_leg_${ts}@example.com`,
      courseId: course._id,
      certificateNumber: `MMC-PBL-${ts}`,
      isActive: true,
    });

    theoryQ = await QuestionBank.create({
      questionText: `PB Theory Q ${ts}`,
      category: 'Theory',
      questionType: 'single_choice',
      options: [{ optionId: 'a', text: 'Yes' }, { optionId: 'b', text: 'No' }],
      correctAnswers: ['a'],
      marks: 20,
      status: 'active',
    });
    pracQ10 = await QuestionBank.create({
      questionText: `PB Practical Task 1 ${ts}`,
      category: 'Practical',
      questionType: 'descriptive',
      marks: 10,
      markingGuideline: 'Step 1 criteria',
      status: 'active',
    });
    pracQ20 = await QuestionBank.create({
      questionText: `PB Practical Task 2 ${ts}`,
      category: 'Practical',
      questionType: 'descriptive',
      marks: 20,
      markingGuideline: 'Step 2 criteria',
      status: 'active',
    });

    await CourseAssessmentProgress.create({
      studentId: stuPass._id,
      courseId: course._id,
      theoryStatus: 'passed',
      theoryMarks: 18,
      theoryPercentage: 90,
      practicalStatus: 'eligible',
    });
    await CourseAssessmentProgress.create({
      studentId: stuFail._id,
      courseId: course._id,
      theoryStatus: 'failed',
      theoryMarks: 8,
      theoryPercentage: 40,
      practicalStatus: 'locked',
    });

    const loginRes = await makeRequest(port, {
      method: 'POST',
      path: '/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: 'TestPass123!' }),
    });
    const adminCookies = loginRes.cookies;

    // 1. Unauthenticated access redirects once to /auth/login
    const unauthResp = await makeRequest(port, { path: '/admin/practical-examinations/create' });
    assert.ok([302, 303].includes(unauthResp.statusCode), 'Unauthenticated request must redirect cleanly');

    // 2. Playwright UI: Verify /admin/practical-examinations/create renders unified Question Bank builder & creates exam
    browser = await chromium.launch({ headless: true });
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await adminPage.goto(`${baseUrl}/auth/login`);
    await adminPage.fill('input[name="email"]', admin.email);
    await adminPage.fill('input[name="password"]', 'TestPass123!');
    await Promise.all([
      adminPage.waitForNavigation(),
      adminPage.click('button[type="submit"]'),
    ]);

    await adminPage.goto(`${baseUrl}/admin/practical-examinations/create`, { waitUntil: 'networkidle' });
    const createBody = await adminPage.textContent('body');
    assert.ok(createBody.includes('Create Practical Examination'), 'Create Practical page loads');
    assert.strictEqual(await adminPage.locator('input[name="submissionEmail"]').count(), 0, 'Legacy submissionEmail builder form must no longer be used for new exams');
    assert.strictEqual(await adminPage.locator('form[action="/admin/examinations"]').count(), 1, 'Unified form posts to /admin/examinations');
    assert.ok(await adminPage.locator(`#q_${pracQ10._id}`).isVisible(), 'Practical Q10 visible in unified builder');
    assert.ok(await adminPage.locator(`#q_${pracQ20._id}`).isVisible(), 'Practical Q20 visible in unified builder');
    assert.ok(!(await adminPage.locator(`#q_${theoryQ._id}`).isVisible()), 'Theory question must be hidden in Practical builder');
    if (ARTIFACT_DIR) await adminPage.screenshot({ path: path.join(ARTIFACT_DIR, 'practical_admin_create.png'), fullPage: true });

    const pracTitle1 = `Browser Unified Prac ${ts}`;
    await adminPage.fill('input[name="title"]', pracTitle1);
    await adminPage.selectOption('select[name="courseId"]', String(course._id));
    await adminPage.fill('input[name="passingMarks"]', '18');
    await adminPage.check(`input.js-question-checkbox[value="${pracQ10._id}"]`);
    await adminPage.check(`input.js-question-checkbox[value="${pracQ20._id}"]`);

    await Promise.all([
      adminPage.waitForNavigation({ waitUntil: 'networkidle' }),
      adminPage.click('button[type="submit"]'),
    ]);

    const pracExam = await Examination.findOne({ title: pracTitle1 });
    assert.ok(pracExam, 'Unified Practical exam must be persisted');
    createdExamIds.push(pracExam._id);
    assert.strictEqual(pracExam.stage, 'practical');
    assert.strictEqual(pracExam.totalMarks, 30);
    assert.strictEqual(pracExam.durationMinutes, 65);
    assert.strictEqual(pracExam.passingMarks, 18);
    assert.strictEqual(pracExam.selectedQuestions.length, 2);
    assert.strictEqual(pracExam.status, 'draft');
    console.log('  ✔ Tests 1-2 Passed: Unified Question Bank builder creates Practical exam from /admin/practical-examinations/create.');

    // Verify /admin/practical-examinations lists the new Practical exam with question marks and edit link -> /admin/examinations/:id/edit
    await adminPage.goto(`${baseUrl}/admin/practical-examinations`, { waitUntil: 'networkidle' });
    const listHtml = await adminPage.content();
    assert.ok(listHtml.includes(pracTitle1));
    assert.ok(listHtml.includes(`/admin/examinations/${pracExam._id}/edit`), 'Edit action points to unified editor');
    if (ARTIFACT_DIR) await adminPage.screenshot({ path: path.join(ARTIFACT_DIR, 'practical_admin_list.png'), fullPage: true });

    // 3. 30-mark validation & one-published-practical-per-course rule
    const badMarkDraft = await Examination.create({
      title: `BadMarks Prac ${ts}`,
      slug: `badmarks-prac-${ts}`,
      category: 'Practical',
      courseId: course._id,
      stage: 'practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 18,
      status: 'draft',
      questionSelectionMode: 'manual',
      selectedQuestions: [pracQ10._id], // only 10 marks (< 30)
    });
    createdExamIds.push(badMarkDraft._id);

    const failPub = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${badMarkDraft._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
    });
    assert.strictEqual(failPub.statusCode, 400, 'Publishing Practical exam whose Question Bank marks != 30 must fail');

    // Publish valid 30-mark pracExam
    const okPub1 = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
    });
    assert.strictEqual(okPub1.statusCode, 200, 'Publishing valid 30-mark Practical exam must succeed');

    // Update badMarkDraft to 30 marks, then confirm conflict (409) while pracExam is already published
    badMarkDraft.selectedQuestions = [pracQ10._id, pracQ20._id];
    await badMarkDraft.save();
    const conflictPub = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${badMarkDraft._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
    });
    assert.strictEqual(conflictPub.statusCode, 409, 'Publishing a second Practical exam in the same course must return 409');
    assert.ok(JSON.parse(conflictPub.body).message.includes(pracExam.title));
    console.log('  ✔ Test 3 Passed: 30-mark publish gate & one-published-practical-per-course rule verified.');

    // 4. Student eligibility & snapshot isolation
    async function loginStudent(stu) {
      await makeRequest(port, {
        method: 'POST',
        path: '/exams/send-otp',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: stu.email, slug: pracExam.slug }),
      });
      const otpDoc = await EmailOTP.findOne({ email: stu.email }).sort({ createdAt: -1 });
      const verRes = await makeRequest(port, {
        method: 'POST',
        path: '/exams/verify-otp',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: stu.email, otp: otpDoc.otp, studentId: String(stu._id), slug: pracExam.slug }),
      });
      return verRes.cookies;
    }

    const failCookies = await loginStudent(stuFail);
    const failStart = await makeRequest(port, { method: 'POST', path: `/exams/${pracExam._id}/start`, cookies: failCookies });
    assert.strictEqual(failStart.statusCode, 403, 'Theory-failed student blocked from Practical');

    const passCookies = await loginStudent(stuPass);
    const portalRes = await makeRequest(port, { method: 'GET', path: '/exams', cookies: passCookies, headers: { Accept: 'text/html' } });
    assert.strictEqual(portalRes.statusCode, 200);
    assert.ok(portalRes.body.includes(pracExam.slug), 'Portal displays Practical exam for Theory-passed student');

    const startPass = await makeRequest(port, { method: 'POST', path: `/exams/${pracExam._id}/start`, cookies: passCookies });
    assert.strictEqual(startPass.statusCode, 200);
    assert.strictEqual(JSON.parse(startPass.body).redirectUrl, `/exams/${pracExam.slug}/runner`);
    const activeAttempt = await ExamAttempt.findOne({ examinationId: pracExam._id, studentId: stuPass._id });
    assert.ok(activeAttempt);
    createdAttemptIds.push(activeAttempt._id);

    // Mutate underlying QuestionBank text AFTER attempt started -> snapshot remains isolated
    const origQText = pracQ10.questionText;
    await QuestionBank.updateOne({ _id: pracQ10._id }, { $set: { questionText: 'MUTATED QUESTION TEXT AFTER START' } });

    const stuCtx = await browser.newContext();
    await stuCtx.setExtraHTTPHeaders({ Cookie: passCookies });
    const stuPage = await stuCtx.newPage();
    await stuPage.goto(`${baseUrl}/exams/${pracExam.slug}/runner`, { waitUntil: 'load' });
    const runnerBody = await stuPage.textContent('body');
    assert.ok(runnerBody.includes(origQText), 'Snapshotted question text must remain intact');
    assert.ok(!runnerBody.includes('MUTATED QUESTION TEXT AFTER START'), 'Post-start question edit must not affect active attempt');
    if (ARTIFACT_DIR) await stuPage.screenshot({ path: path.join(ARTIFACT_DIR, 'practical_student_runner.png'), fullPage: true });
    await stuCtx.close();

    // Unpublish pracExam: existing active attempt still loads; second draft can now publish
    const unpubRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'draft' }),
    });
    assert.strictEqual(unpubRes.statusCode, 200);
    const activeStillLoads = await makeRequest(port, { method: 'GET', path: `/exams/${pracExam.slug}/runner`, cookies: passCookies, headers: { Accept: 'text/html' } });
    assert.strictEqual(activeStillLoads.statusCode, 200, 'Active attempt still works after unpublish');

    const okPub2 = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${badMarkDraft._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
    });
    assert.strictEqual(okPub2.statusCode, 200, 'Second exam publishes cleanly once first is unpublished');
    console.log('  ✔ Test 4 Passed: Eligibility, active snapshot isolation & unpublish safety verified.');

    // 5. Historical legacy Practical submission compatibility (view + evaluate + progress sync)
    const legacyExam = await Examination.create({
      title: `Legacy Historical Prac ${ts}`,
      slug: `legacy-hist-prac-${ts}`,
      category: 'Practical',
      courseId: course._id,
      stage: 'practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 15,
      submissionEmail: 'legacy@mathsmanthra.in',
      practicalInstructions: 'Legacy emailed submission.',
      status: 'draft',
    });
    createdExamIds.push(legacyExam._id);

    const legacyTask = await PracticalTask.create({
      examinationId: legacyExam._id,
      title: 'Historical Legacy Task 1',
      description: 'Legacy PDF submission task',
      maxMarks: 30,
      displayOrder: 1,
    });
    createdTaskIds.push(legacyTask._id);

    await CourseAssessmentProgress.create({
      studentId: stuLegacy._id,
      courseId: course._id,
      theoryStatus: 'passed',
      theoryMarks: 16,
      theoryPercentage: 80,
      practicalStatus: 'submitted',
      liveStatus: 'locked',
    });

    const legacyAttempt = await ExamAttempt.create({
      examinationId: legacyExam._id,
      studentId: stuLegacy._id,
      attemptNumber: 1,
      status: 'submitted',
      practicalSubmissionConfirmed: true,
      startedAt: new Date(Date.now() - 25 * 60 * 1000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 40 * 60 * 1000),
      questionSnapshot: [],
      practicalTaskSnapshot: [{
        originalTaskId: legacyTask._id,
        title: legacyTask.title,
        description: legacyTask.description,
        instructions: '',
        maxMarks: 30,
        attachments: [],
        displayOrder: 1,
      }],
    });
    createdAttemptIds.push(legacyAttempt._id);

    const subListRes = await makeRequest(port, { path: '/admin/practical-submissions', cookies: adminCookies });
    assert.strictEqual(subListRes.statusCode, 200);
    assert.ok(subListRes.body.includes(stuLegacy.fullName) && subListRes.body.includes('min'), 'Legacy submission appears in /admin/practical-submissions');

    const subShowRes = await makeRequest(port, { path: `/admin/practical-submissions/${legacyAttempt._id}`, cookies: adminCookies });
    assert.strictEqual(subShowRes.statusCode, 200, 'Historical legacy submission review page must load');
    assert.ok(subShowRes.body.includes('Evaluate Practical Submission'));

    const overMarksRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-submissions/${legacyAttempt._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marks: 35 }),
    });
    assert.strictEqual(overMarksRes.statusCode, 400, '>30 marks rejected on legacy practical evaluation');

    const legacyPassEval = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-submissions/${legacyAttempt._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marks: 24, feedback: 'Historical legacy pass verified' }),
    });
    assert.strictEqual(legacyPassEval.statusCode, 200);
    const legacyResultId = JSON.parse(legacyPassEval.body).result._id;

    // Also confirm /admin/exam-results/exam/:id opens cleanly for historical legacy Practical result
    await adminPage.goto(`${baseUrl}/admin/exam-results/exam/${legacyResultId}`, { waitUntil: 'networkidle' });
    const legacyDetailText = await adminPage.textContent('body');
    assert.ok(legacyDetailText.includes(stuLegacy.fullName) && legacyDetailText.includes('PASSED'), 'Legacy Practical result opens cleanly in Exam Results detail view');

    const legProg = await CourseAssessmentProgress.findOne({ studentId: stuLegacy._id, courseId: course._id });
    assert.strictEqual(legProg.practicalStatus, 'passed');
    assert.strictEqual(legProg.liveStatus, 'eligible', 'Evaluating historical legacy Practical submission as PASS unlocks Live');

    await adminCtx.close();
    console.log('  ✔ Test 5 Passed: Historical legacy Practical submissions remain viewable, evaluable, and sync progression.');
    console.log('\n🎉 ALL PRACTICAL BUILDER & COMPATIBILITY REGRESSION TESTS PASSED!');
  } finally {
    if (browser) await browser.close();
    await Promise.all([
      ExamResponse.deleteMany({ attemptId: { $in: createdAttemptIds } }),
      ExamResult.deleteMany({ attemptId: { $in: createdAttemptIds } }),
      ExamAttempt.deleteMany({ _id: { $in: createdAttemptIds } }),
      CourseAssessmentProgress.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id, stuLegacy?._id].filter(Boolean) } }),
      PracticalTask.deleteMany({ _id: { $in: createdTaskIds } }),
      Examination.deleteMany({ _id: { $in: createdExamIds } }),
      QuestionBank.deleteMany({ _id: { $in: [theoryQ?._id, pracQ10?._id, pracQ20?._id].filter(Boolean) } }),
      EmailOTP.deleteMany({ email: { $in: [stuPass?.email, stuFail?.email, stuLegacy?.email].filter(Boolean) } }),
      CertificateStudent.deleteMany({ _id: { $in: [stuPass?._id, stuFail?._id, stuLegacy?._id].filter(Boolean) } }),
      Course.deleteMany({ _id: course?._id }),
      User.deleteMany({ _id: admin?._id }),
    ]);
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
