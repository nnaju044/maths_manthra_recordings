/**
 * tests/phase2_practical_builder_regression.test.js
 * Isolated regression + Playwright visual verification for Phase 2 Practical Examination Builder.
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
const Examination = require('../models/Examination');
const PracticalTask = require('../models/PracticalTask');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');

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
  console.log('🧪 RUNNING PRACTICAL BUILDER & RUNNER REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const ts = Date.now();
  const baseUrl = `http://127.0.0.1:${port}`;

  let admin, course, stuPass, stuFail, pracExam, pracExam2, theoryExam, browser;

  try {
    admin = await User.create({ name: 'Prac Builder Admin', email: `pb_adm_${ts}@example.com`, password: 'TestPass123!' });
    course = await Course.create({ title: `PB Course ${ts}`, slug: `pb-c-${ts}`, passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012' });
    stuPass = await CertificateStudent.create({ fullName: 'PB Pass Student', email: `pb_pass_${ts}@example.com`, courseId: course._id, certificateNumber: `MMC-PBP-${ts}`, isActive: true });
    stuFail = await CertificateStudent.create({ fullName: 'PB Fail Student', email: `pb_fail_${ts}@example.com`, courseId: course._id, certificateNumber: `MMC-PBF-${ts}`, isActive: true });

    theoryExam = await Examination.create({ title: `PB Theory ${ts}`, slug: `pb-th-${ts}`, category: 'Theory', courseId: course._id, stage: 'theory', durationMinutes: 30, totalMarks: 20, passingMarks: 15, status: 'published' });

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

    // 1. Admin creates practical examination
    const createRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/practical-examinations',
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Practical Exam ${ts}`,
        courseId: course._id,
        submissionEmail: 'practical@mathsmanthra.in',
        durationMinutes: 65,
        passingMarks: 18,
        practicalInstructions: 'Submit clean PDF solutions by email.',
      }),
    });
    assert.strictEqual(createRes.statusCode, 201);
    pracExam = JSON.parse(createRes.body).exam;
    assert.strictEqual(pracExam.stage, 'practical');
    assert.strictEqual(pracExam.totalMarks, 30);
    assert.strictEqual(pracExam.durationMinutes, 65);
    console.log('  ✔ Test 1 Passed: Practical examination created.');

    // 2 & 3. Add 2 tasks (20 marks) -> publish must fail; add 3rd task (10 marks) -> publish succeeds
    const t1Res = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/tasks`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Task Alpha', description: 'First part', instructions: 'Show steps', maxMarks: 10 }),
    });
    const t2Res = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/tasks`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Task Beta', description: 'Second part', instructions: 'Verify proof', maxMarks: 10 }),
    });
    const t1 = JSON.parse(t1Res.body).task;
    const t2 = JSON.parse(t2Res.body).task;

    const failPub = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
    });
    assert.strictEqual(failPub.statusCode, 400, 'Publishing with 20/30 marks must fail');

    const t3Res = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/tasks`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Task Gamma', description: 'Third part', instructions: 'Analyze graph', maxMarks: 10 }),
    });
    const t3 = JSON.parse(t3Res.body).task;

    // 4. Edit & Reorder tasks
    await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/tasks/${t3._id}/update`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Task Gamma Edited', maxMarks: 10 }),
    });
    const reorderRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/tasks/reorder`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderedTaskIds: [t3._id, t1._id, t2._id] }),
    });
    const reordered = JSON.parse(reorderRes.body).tasks;
    assert.strictEqual(reordered[0].title, 'Task Gamma Edited');

    // 5. Publish with 30 marks succeeds
    const okPub = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
    });
    assert.strictEqual(okPub.statusCode, 200);
    console.log('  ✔ Tests 2-5 Passed: 30-mark validation, task edit/reorder, and publish verified.');

    // 6-10. Playwright browser verification + screenshots
    browser = await chromium.launch({ headless: true });

    // Admin context
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await adminPage.goto(`${baseUrl}/auth/login`);
    await adminPage.fill('input[name="email"]', admin.email);
    await adminPage.fill('input[name="password"]', 'TestPass123!');
    await Promise.all([
      adminPage.waitForNavigation(),
      adminPage.click('button[type="submit"]'),
    ]);

    await adminPage.goto(`${baseUrl}/admin/practical-examinations`);
    assert.ok((await adminPage.textContent('body')).includes(`Practical Exam ${ts}`));
    if (ARTIFACT_DIR) await adminPage.screenshot({ path: path.join(ARTIFACT_DIR, 'practical_admin_list.png'), fullPage: true });

    await adminPage.goto(`${baseUrl}/admin/practical-examinations/create`);
    assert.ok((await adminPage.textContent('body')).includes('Create Practical Examination'));
    if (ARTIFACT_DIR) await adminPage.screenshot({ path: path.join(ARTIFACT_DIR, 'practical_admin_create.png'), fullPage: true });

    // Verify unauthenticated request redirects once to /auth/login (no loop)
    const unauthResp = await makeRequest(port, { path: `/admin/practical-examinations/${pracExam._id}/tasks` });
    assert.ok([302, 303].includes(unauthResp.statusCode), 'Unauthenticated request must redirect to /auth/login');

    // Verify browser HTML Create Exam flow -> 303 -> Task Builder -> Add Task -> Reload (no ERR_TOO_MANY_REDIRECTS)
    await adminPage.fill('input[name="title"]', `Browser Prac ${ts}`);
    await adminPage.fill('input[name="submissionEmail"]', 'practical@mathsmanthra.in');
    const [postResp] = await Promise.all([
      adminPage.waitForResponse((r) => r.url().endsWith('/admin/practical-examinations') && r.request().method() === 'POST'),
      adminPage.click('button[type="submit"]'),
    ]);
    assert.strictEqual(postResp.status(), 303, 'Create Exam POST must respond with HTTP 303 See Other');
    await adminPage.waitForURL(/\/admin\/practical-examinations\/[0-9a-f]{24}\/tasks/);
    const browserCreatedUrl = adminPage.url();
    const browserCreatedId = browserCreatedUrl.match(/\/practical-examinations\/([0-9a-f]{24})\/tasks/)[1];
    await adminPage.fill('input[name="title"]', 'Browser Added Task');
    await adminPage.fill('input[name="maxMarks"]', '30');
    await Promise.all([
      adminPage.waitForNavigation(),
      adminPage.click('button:has-text("Add Task")'),
    ]);
    await adminPage.reload();
    assert.ok((await adminPage.textContent('body')).includes('Browser Added Task'), 'Task builder reload must work without redirect loop');
    await PracticalTask.deleteMany({ examinationId: browserCreatedId });
    await Examination.deleteOne({ _id: browserCreatedId });

    await adminPage.goto(`${baseUrl}/admin/practical-examinations/${pracExam._id}/tasks`);
    assert.ok((await adminPage.textContent('body')).includes('Task Gamma Edited'));
    if (ARTIFACT_DIR) await adminPage.screenshot({ path: path.join(ARTIFACT_DIR, 'practical_task_builder.png'), fullPage: true });
    await adminCtx.close();

    // Helper for student OTP login
    async function loginStudent(stu) {
      await makeRequest(port, {
        method: 'POST',
        path: '/exams/send-otp',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: stu.email, slug: pracExam.slug }),
      });
      const EmailOTP = require('../models/EmailOTP');
      const otpDoc = await EmailOTP.findOne({ email: stu.email }).sort({ createdAt: -1 });
      const verRes = await makeRequest(port, {
        method: 'POST',
        path: '/exams/verify-otp',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: stu.email, otp: otpDoc.otp, studentId: String(stu._id), slug: pracExam.slug }),
      });
      return verRes.cookies;
    }

    // Theory-failed student blocked
    const failCookies = await loginStudent(stuFail);
    const failStart = await makeRequest(port, { method: 'POST', path: `/exams/${pracExam._id}/start`, cookies: failCookies });
    assert.strictEqual(failStart.statusCode, 403);

    // Theory-passed student sees Practical unlocked on existing /exams portal link, starts & sees all 3 tasks in Playwright
    const passCookies = await loginStudent(stuPass);
    const portalRes = await makeRequest(port, { method: 'GET', path: '/exams', cookies: passCookies, headers: { Accept: 'text/html' } });
    assert.strictEqual(portalRes.statusCode, 200);
    assert.ok(portalRes.body.includes(pracExam.slug), 'Existing /exams portal must display Practical exam after Theory pass');

    await makeRequest(port, { method: 'POST', path: `/exams/${pracExam._id}/start`, cookies: passCookies });
    const attempt = await ExamAttempt.findOne({ examinationId: pracExam._id, studentId: stuPass._id });
    assert.ok(attempt);

    // Edit & delete tasks AFTER attempt started: active attempt snapshot must remain protected!
    await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/tasks/${t3._id}/update`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'SHOULD NOT MUTATE ACTIVE ATTEMPT', maxMarks: 10 }),
    });
    await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/tasks/${t2._id}/delete`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
    });

    const stuCtx = await browser.newContext();
    const cookiePair = passCookies.split(';')[0].split('=');
    await stuCtx.addCookies([{ name: cookiePair[0], value: cookiePair[1], domain: '127.0.0.1', path: '/' }]);
    const stuPage = await stuCtx.newPage();
    await stuPage.goto(`${baseUrl}/exams/${pracExam.slug}/runner`);
    const runnerBody = await stuPage.textContent('body');
    assert.ok(runnerBody.includes('Task Gamma Edited'), 'Snapshotted task 1 must remain intact despite admin edit');
    assert.ok(!runnerBody.includes('SHOULD NOT MUTATE ACTIVE ATTEMPT'), 'Post-start task edit must not affect active attempt');
    assert.ok(runnerBody.includes('Task Alpha'), 'Task 2 must appear');
    assert.ok(runnerBody.includes('Task Beta'), 'Deleted task must still remain in active attempt snapshot');
    assert.ok(runnerBody.includes('practical@mathsmanthra.in'), 'Submission email must appear');
    if (ARTIFACT_DIR) await stuPage.screenshot({ path: path.join(ARTIFACT_DIR, 'practical_student_runner.png'), fullPage: true });
    const timerBeforeReload = await stuPage.textContent('#practicalTimer');
    await stuPage.reload();
    const timerAfterReload = await stuPage.textContent('#practicalTimer');
    assert.ok(timerBeforeReload && timerBeforeReload !== '--:--:--', 'Timer active before reload');
    assert.ok(timerAfterReload && timerAfterReload !== '--:--:--', 'Timer survives reload');
    await stuCtx.close();

    // 10b. One-published-practical-per-course rule & unpublish-active-attempt preservation
    const draft2Res = await makeRequest(port, {
      method: 'POST',
      path: '/admin/practical-examinations',
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Practical Exam Draft 2 ${ts}`,
        courseId: course._id,
        submissionEmail: 'practical@mathsmanthra.in',
        durationMinutes: 65,
        passingMarks: 15,
      }),
    });
    assert.strictEqual(draft2Res.statusCode, 201, 'Second practical draft in same course must be allowed');
    pracExam2 = JSON.parse(draft2Res.body).exam;
    await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam2._id}/tasks`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Draft2 Full Task', maxMarks: 30 }),
    });
    const conflictPub = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam2._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
    });
    assert.strictEqual(conflictPub.statusCode, 409, 'Publishing a second practical exam in same course must fail (409)');
    assert.ok(JSON.parse(conflictPub.body).message.includes(pracExam.title), 'Error must name conflicting published exam');

    // Unpublish pracExam: existing active attempt still runs & confirms; second draft can now publish
    const unpubRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'draft' }),
    });
    assert.strictEqual(unpubRes.statusCode, 200);
    const activeRunnerStillWorks = await makeRequest(port, { method: 'GET', path: `/exams/${pracExam.slug}/runner`, cookies: passCookies, headers: { Accept: 'text/html' } });
    assert.strictEqual(activeRunnerStillWorks.statusCode, 200, 'Active attempt must still load after unpublish');

    const okPub2 = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-examinations/${pracExam2._id}/publish`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
    });
    assert.strictEqual(okPub2.statusCode, 200, 'Second practical exam can publish once first is unpublished');

    // 11-13. Confirmation, admin submissions timestamps, evaluation unlocks Live
    const confRes = await makeRequest(port, { method: 'POST', path: `/exams/attempt/${attempt._id}/confirm-practical`, cookies: passCookies });
    assert.strictEqual(confRes.statusCode, 200);
    const subRes = await makeRequest(port, { path: '/admin/practical-submissions', cookies: adminCookies });
    assert.strictEqual(subRes.statusCode, 200);
    assert.ok(subRes.body.includes('min') && subRes.body.includes('Manual'));

    const evalRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-submissions/${attempt._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marks: 22, feedback: 'Great practical work' }),
    });
    assert.strictEqual(evalRes.statusCode, 200);
    const finalProg = await CourseAssessmentProgress.findOne({ studentId: stuPass._id, courseId: course._id });
    assert.strictEqual(finalProg.liveStatus, 'eligible');
    console.log('  ✔ Tests 6-13 Passed: Runner displays ordered tasks, email confirm, timestamps, & Live unlock verified.');

    console.log('\n🎉 ALL PRACTICAL BUILDER & RUNNER REGRESSION TESTS PASSED!');
  } finally {
    if (browser) await browser.close();
    await CourseAssessmentProgress.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id].filter(Boolean) } });
    await ExamResult.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id].filter(Boolean) } });
    await ExamAttempt.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id].filter(Boolean) } });
    if (pracExam) await PracticalTask.deleteMany({ examinationId: pracExam._id });
    if (pracExam2) await PracticalTask.deleteMany({ examinationId: pracExam2._id });
    if (pracExam) await Examination.deleteOne({ _id: pracExam._id });
    if (pracExam2) await Examination.deleteOne({ _id: pracExam2._id });
    if (theoryExam) await Examination.deleteOne({ _id: theoryExam._id });
    if (stuPass) await CertificateStudent.deleteOne({ _id: stuPass._id });
    if (stuFail) await CertificateStudent.deleteOne({ _id: stuFail._id });
    if (course) await Course.deleteOne({ _id: course._id });
    if (admin) await User.deleteOne({ _id: admin._id });
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
