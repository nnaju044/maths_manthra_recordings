/**
 * tests/practical_descriptive_workflow_regression.test.js
 * End-to-end Playwright + HTTP regression test for Practical Descriptive Workflow:
 * 1. Add Question UI: Theory -> Single Choice default, Practical -> auto Descriptive, switch back -> Single Choice.
 * 2. Edit Question UI: Practical loads Descriptive, switching Category updates Question Type properly.
 * 3. Backend validation rejects Practical + non-descriptive questionType on create & update; Theory MCQ unaffected.
 * 4. Student Practical exam runner displays large textarea, autosaves written answer, persists across reload, submits as pending_evaluation.
 * 5. Admin manual evaluation on /admin/exam-results/exam/:id handles FAIL (keeps Live locked), PASS (unlocks Live), and atomic 409 concurrency guard.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const jwt = require('jsonwebtoken');
const { chromium } = require('playwright');

const env = dotenv.parse(fs.readFileSync('.env'));
const isolatedUri = (env.MONGO_URI || env.MONGODB_URI).replace('/maths_mantras?', '/maths_mantras_test_isolated?');
process.env.MONGO_URI = isolatedUri;
process.env.MONGODB_URI = isolatedUri;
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
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const EmailOTP = require('../models/EmailOTP');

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
          const setCookies = res.headers['set-cookie'] || [];
          const cookieStr = setCookies.map((c) => c.split(';')[0]).join('; ');
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            cookies: cookieStr || cookies,
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function authenticateStudent(port, email) {
  const sendRes = await makeRequest(port, {
    method: 'POST',
    path: '/exams/send-otp',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(email)}`,
  });
  const otpDoc = await EmailOTP.findOne({ email }).sort({ createdAt: -1 });
  assert.ok(otpDoc, `OTP must exist for ${email}`);
  const verifyRes = await makeRequest(port, {
    method: 'POST',
    path: '/exams/verify-otp',
    cookies: sendRes.cookies,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(email)}&otp=${encodeURIComponent(otpDoc.otp)}`,
  });
  return verifyRes.cookies;
}

async function run() {
  console.log('\n=== RUNNING PRACTICAL DESCRIPTIVE WORKFLOW REGRESSION TEST ===');
  await connectDB();
  assert.strictEqual(
    mongoose.connection.name,
    'maths_mantras_test_isolated',
    'Must run on maths_mantras_test_isolated'
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ headless: true });

  const ts = Date.now();
  const cleanup = {
    questionIds: [],
    examIds: [],
    studentIds: [],
    courseIds: [],
    attemptIds: [],
  };

  try {
    let adminUser = await User.findOne({ status: 'active' });
    if (!adminUser) {
      adminUser = await User.create({
        name: `Admin Desc ${ts}`,
        email: `admindesc_${ts}@mathsmanthra.com`,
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

    // ── 1. Playwright UI: Add Question Category -> Type switching ─────────────
    console.log('1. Testing Add Question Category -> Question Type auto-selection in Playwright...');
    const adminCtx = await browser.newContext();
    await adminCtx.addCookies([
      { name: 'mm_token', value: adminToken, domain: '127.0.0.1', path: '/' },
    ]);
    const adminPage = await adminCtx.newPage();

    await adminPage.goto(`${baseUrl}/admin/questions/create`, { waitUntil: 'networkidle' });
    assert.strictEqual(await adminPage.inputValue('#questionTypeSelect'), 'single_choice', 'Default type should be single_choice');

    // Click Practical quick pick
    await adminPage.click('#catBtnPractical');
    assert.strictEqual(await adminPage.inputValue('#questionCategoryInput'), 'Practical');
    assert.strictEqual(await adminPage.inputValue('#questionTypeSelect'), 'descriptive', 'Practical must auto-select descriptive');
    assert.ok(!(await adminPage.isVisible('#singleChoiceConfig')), 'MCQ panel must be hidden for Practical');
    assert.ok(await adminPage.isVisible('#descriptiveConfig'), 'Descriptive panel must be visible for Practical');

    // Switch back to Theory
    await adminPage.click('#catBtnTheory');
    assert.strictEqual(await adminPage.inputValue('#questionTypeSelect'), 'single_choice', 'Switching back to Theory should restore single_choice');
    assert.ok(await adminPage.isVisible('#singleChoiceConfig'), 'MCQ panel visible again for Theory');
    assert.ok(!(await adminPage.isVisible('#descriptiveConfig')), 'Descriptive panel hidden for Theory');

    // Switch to Practical again and submit a 30-mark descriptive question via real UI
    await adminPage.click('#catBtnPractical');
    const qText = `Derive the Laplace transform step-by-step (${ts})`;
    const qRubric = '10 marks: definition integral; 10 marks: integration by parts; 10 marks: convergence bounds.';
    await adminPage.fill('input[name="topic"]', 'Calculus Practical');
    await adminPage.fill('textarea[name="questionText"]', qText);
    await adminPage.locator('#descriptiveConfig textarea[name="markingGuideline"]').fill(qRubric);
    await adminPage.fill('input[name="marks"]', '30');

    await Promise.all([
      adminPage.waitForNavigation({ waitUntil: 'networkidle' }),
      adminPage.click('button[type="submit"]'),
    ]);

    const createdPracticalQ = await QuestionBank.findOne({ questionText: qText });
    assert.ok(createdPracticalQ, 'Practical descriptive question must be created from UI');
    cleanup.questionIds.push(createdPracticalQ._id);
    assert.strictEqual(createdPracticalQ.category, 'Practical');
    assert.strictEqual(createdPracticalQ.questionType, 'descriptive');
    assert.strictEqual(createdPracticalQ.marks, 30);
    assert.strictEqual(createdPracticalQ.markingGuideline, qRubric);
    assert.strictEqual((createdPracticalQ.options || []).length, 0, 'Descriptive question must have no MCQ options');

    // ── 2. Playwright UI: Edit Question page ──────────────────────────────────
    console.log('2. Testing Edit Question page with Practical descriptive & Category switching...');
    await adminPage.goto(`${baseUrl}/admin/questions/${createdPracticalQ._id}/edit`, { waitUntil: 'networkidle' });
    assert.strictEqual(await adminPage.inputValue('#questionCategoryInput'), 'Practical');
    assert.strictEqual(await adminPage.inputValue('#questionTypeSelect'), 'descriptive');
    assert.ok(await adminPage.isVisible('#descriptiveConfig'), 'Edit view shows descriptive config');
    assert.ok(!(await adminPage.isVisible('#singleChoiceConfig')), 'Edit view hides MCQ panel');

    // Test switching Edit category to Theory and back to Practical in browser (without saving)
    await adminPage.click('#catBtnTheory');
    assert.strictEqual(await adminPage.inputValue('#questionTypeSelect'), 'single_choice');
    await adminPage.click('#catBtnPractical');
    assert.strictEqual(await adminPage.inputValue('#questionTypeSelect'), 'descriptive');

    // ── 3. Backend validation: reject Practical + MCQ; allow Theory MCQ ───────
    console.log('3. Verifying backend validation rejects Practical MCQ and preserves Theory MCQ...');
    const badCreateRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/questions',
      cookies: adminCookie,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        questionText: `Invalid Practical MCQ ${ts}`,
        category: 'Practical',
        questionType: 'single_choice',
        optionText_A: 'Option 1',
        optionText_B: 'Option 2',
        correctSingle: 'A',
        marks: '1',
      }).toString(),
    });
    assert.strictEqual(badCreateRes.statusCode, 400, 'Backend must reject Practical + single_choice');

    const badUpdateRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/questions/${createdPracticalQ._id}`,
      cookies: adminCookie,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        questionText: qText,
        category: 'Practical',
        questionType: 'single_choice',
        marks: '30',
      }).toString(),
    });
    assert.strictEqual(badUpdateRes.statusCode, 400, 'Backend update must reject Practical + single_choice');

    // Valid Theory MCQ creation still works
    const theoryQParams = new URLSearchParams();
    theoryQParams.append('questionText', `Theory MCQ ${ts}`);
    theoryQParams.append('category', 'Theory');
    theoryQParams.append('questionType', 'single_choice');
    theoryQParams.append('optionIds[]', 'A');
    theoryQParams.append('optionTexts[]', 'Two');
    theoryQParams.append('optionIds[]', 'B');
    theoryQParams.append('optionTexts[]', 'Three');
    theoryQParams.append('singleCorrectOption', 'A');
    theoryQParams.append('marks', '20');
    const theoryQRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/questions',
      cookies: adminCookie,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: theoryQParams.toString(),
    });
    assert.strictEqual(theoryQRes.statusCode, 303, 'Theory single_choice must redirect on create');
    assert.strictEqual(theoryQRes.headers.location, '/admin/questions', 'Theory single_choice must redirect to /admin/questions');
    const theoryQ = await QuestionBank.findOne({ questionText: `Theory MCQ ${ts}` });
    assert.ok(theoryQ, 'Theory MCQ must be persisted');
    assert.strictEqual(theoryQ.questionType, 'single_choice');
    cleanup.questionIds.push(theoryQ._id);

    // ── 4. Seed Course, 2 Students (Theory Passed), Practical Exam ────────────
    console.log('4. Seeding Practical examination and Theory-passed students...');
    const course = await Course.create({
      title: `Descriptive Practical Course ${ts}`,
      slug: `desc-practical-course-${ts}`,
      description: 'Test course',
      passwordHash: 'test-hash-123',
      isPublished: true,
    });
    cleanup.courseIds.push(course._id);

    const [studentFail, studentPass] = await Promise.all([
      CertificateStudent.create({
        studentId: `STU-FAIL-${ts}`,
        certificateNumber: `CERT-FAIL-${ts}`,
        fullName: 'Student Practical Fail',
        email: `pfail_${ts}@example.com`,
        courseId: course._id,
        courseName: course.title,
      }),
      CertificateStudent.create({
        studentId: `STU-PASS-${ts}`,
        certificateNumber: `CERT-PASS-${ts}`,
        fullName: 'Student Practical Pass',
        email: `ppass_${ts}@example.com`,
        courseId: course._id,
        courseName: course.title,
      }),
    ]);
    cleanup.studentIds.push(studentFail._id, studentPass._id);

    const theoryExam = await Examination.create({
      title: `Theory Exam ${ts}`,
      slug: `theory-desc-${ts}`,
      courseId: course._id,
      stage: 'theory',
      category: 'Theory',
      durationMinutes: 30,
      totalMarks: 20,
      passingMarks: 15,
      status: 'published',
      selectedQuestions: [theoryQ._id],
    });
    cleanup.examIds.push(theoryExam._id);

    const practicalExam = await Examination.create({
      title: `Practical Exam ${ts}`,
      slug: `practical-desc-${ts}`,
      courseId: course._id,
      stage: 'practical',
      category: 'Practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 20,
      status: 'published',
      questionSelectionMode: 'manual',
      selectedQuestions: [createdPracticalQ._id],
      maxAttempts: 2,
    });
    cleanup.examIds.push(practicalExam._id);

    // Both students passed Theory
    for (const st of [studentFail, studentPass]) {
      await CourseAssessmentProgress.create({
        studentId: st._id,
        courseId: course._id,
        theoryStatus: 'passed',
        theoryMarks: 18,
        theoryPercentage: 90,
        practicalStatus: 'eligible',
        liveStatus: 'locked',
      });
    }

    // ── 5. Student A takes Practical Descriptive Exam in Playwright ───────────
    console.log('5. Running Student Practical Exam in Playwright (textarea, autosave, reload persistence, submit)...');
    const stACookies = await authenticateStudent(port, studentFail.email);

    const studentCtx = await browser.newContext();
    await studentCtx.setExtraHTTPHeaders({ Cookie: stACookies });
    const studentPage = await studentCtx.newPage();

    const startRes = await makeRequest(port, {
      method: 'POST',
      path: `/exams/${practicalExam._id}/start`,
      cookies: stACookies,
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(startRes.statusCode, 200, 'Theory-passed student can start Practical exam');
    const runnerUrl = `${baseUrl}${JSON.parse(startRes.body).redirectUrl}`;

    const jsErrors = [];
    studentPage.on('pageerror', (e) => jsErrors.push(e.message));
    await studentPage.goto(runnerUrl, { waitUntil: 'load' });
    assert.strictEqual(jsErrors.length, 0, `Runner should have 0 JS errors, got: ${jsErrors.join('; ')}`);

    const textarea = studentPage.locator('textarea').first();
    await textarea.waitFor({ state: 'visible' });
    const rowsAttr = await textarea.getAttribute('rows');
    assert.ok(Number(rowsAttr) >= 8, `Descriptive textarea should have large rows (>=8), got ${rowsAttr}`);

    const writtenAnswer = 'Step 1: L{f(t)} = integral from 0 to infinity of e^(-st) f(t) dt.\nStep 2: Apply integration by parts.';
    const savePromise = studentPage.waitForResponse(
      (res) => res.url().includes('/save-answer') && res.request().method() === 'POST'
    );
    await textarea.fill(writtenAnswer);
    const saveHttpRes = await savePromise;
    assert.strictEqual(saveHttpRes.status(), 200, 'Descriptive answer autosave must succeed');

    // Refresh browser & verify persistence + timer still running
    await studentPage.reload({ waitUntil: 'load' });
    const persistedVal = await studentPage.locator('textarea').first().inputValue();
    assert.strictEqual(persistedVal, writtenAnswer, 'Written descriptive answer must persist after page reload');
    const timerText = await studentPage.locator('#timerDisplay').innerText();
    assert.ok(timerText !== '--:--:--', `Timer must run after reload, got ${timerText}`);

    // Submit exam via Submit modal
    await studentPage.click('#sidebarSubmitBtn');
    await studentPage.waitForSelector('#submitModal.show');
    await Promise.all([
      studentPage.waitForNavigation({ waitUntil: 'load' }),
      studentPage.click('#confirmSubmitBtn'),
    ]);

    const resultA = await ExamResult.findOne({ studentId: studentFail._id, examinationId: practicalExam._id });
    assert.ok(resultA, 'ExamResult must exist after practical submission');
    cleanup.attemptIds.push(resultA.attemptId);
    assert.strictEqual(resultA.resultStatus, 'pending_evaluation', 'Descriptive exam must be pending_evaluation');
    assert.strictEqual(resultA.isPassed, false);
    assert.strictEqual(resultA.pendingManualCount, 1);

    let progressA = await CourseAssessmentProgress.findOne({ studentId: studentFail._id, courseId: course._id });
    assert.strictEqual(progressA.practicalStatus, 'submitted');
    assert.strictEqual(progressA.liveStatus, 'locked', 'Live must stay locked while pending evaluation');

    // ── 6. Admin Evaluates Student A as FAIL (<20) in Playwright UI ───────────
    console.log('6. Admin manually evaluating Student A in Playwright UI (FAIL -> Live remains locked)...');
    await adminPage.goto(`${baseUrl}/admin/exam-results/exam/${resultA._id}`, { waitUntil: 'networkidle' });
    const evalCardText = await adminPage.locator('#manualEvaluationCard').innerText();
    assert.ok(evalCardText.includes('Step 1: L{f(t)}'), 'Admin view shows candidate written answer');
    assert.ok(evalCardText.includes('convergence bounds'), 'Admin view shows evaluation guideline');

    const respA = await ExamResponse.findOne({ attemptId: resultA.attemptId });
    await adminPage.fill(`#marks_${respA._id}`, '14');
    await adminPage.fill(`#comment_${respA._id}`, 'Incomplete convergence proof');
    await adminPage.fill('#evalFeedbackInput', 'Needs deeper derivation.');
    await Promise.all([
      adminPage.waitForNavigation({ waitUntil: 'networkidle' }),
      adminPage.click('#finalizeEvaluationBtn'),
    ]);

    const finalizedA = await ExamResult.findById(resultA._id);
    assert.strictEqual(finalizedA.resultStatus, 'finalized');
    assert.strictEqual(finalizedA.obtainedMarks, 14);
    assert.strictEqual(finalizedA.isPassed, false, '14 < 20 must FAIL');

    progressA = await CourseAssessmentProgress.findOne({ studentId: studentFail._id, courseId: course._id });
    assert.strictEqual(progressA.practicalStatus, 'failed');
    assert.strictEqual(progressA.liveStatus, 'locked', 'Live must remain locked when Practical fails');

    // Re-evaluating finalized result must return 409
    const dupEvalRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/exam-results/exam/${resultA._id}/evaluate`,
      cookies: adminCookie,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({ [`marks_${respA._id}`]: '28', feedback: 'Override attempt' }).toString(),
    });
    assert.strictEqual(dupEvalRes.statusCode, 409, 'Finalized result cannot be overwritten silently');

    // ── 7. Student B: Concurrency guard + Practical PASS unlocks Live ─────────
    console.log('7. Testing concurrent evaluation 409 guard and Practical PASS unlocking Live...');
    const attemptB = await ExamAttempt.create({
      examinationId: practicalExam._id,
      studentId: studentPass._id,
      attemptNumber: 1,
      status: 'submitted',
      startedAt: new Date(Date.now() - 10 * 60 * 1000),
      expiresAt: new Date(Date.now() + 55 * 60 * 1000),
      submittedAt: new Date(),
      questionSnapshot: [
        {
          questionId: createdPracticalQ._id,
          questionText: qText,
          questionType: 'descriptive',
          options: [],
          marks: 30,
          negativeMarks: 0,
        },
      ],
    });
    cleanup.attemptIds.push(attemptB._id);

    const respB = await ExamResponse.create({
      attemptId: attemptB._id,
      examinationId: practicalExam._id,
      studentId: studentPass._id,
      snapshotQuestionId: attemptB.questionSnapshot[0]._id,
      originalQuestionId: createdPracticalQ._id,
      studentAnswer: 'Full derivation completed accurately.',
      isAnswered: true,
      evaluationStatus: 'pending_manual',
      maxMarks: 30,
      awardedMarks: 0,
    });

    const resultB = await ExamResult.create({
      examinationId: practicalExam._id,
      attemptId: attemptB._id,
      studentId: studentPass._id,
      attemptNumber: 1,
      totalAvailableMarks: 30,
      obtainedMarks: 0,
      percentage: 0,
      pendingManualCount: 1,
      isPassed: false,
      resultStatus: 'pending_evaluation',
    });

    const [eval1, eval2] = await Promise.all([
      makeRequest(port, {
        method: 'POST',
        path: `/admin/exam-results/exam/${resultB._id}/evaluate`,
        cookies: adminCookie,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ [`marks_${respB._id}`]: '26', feedback: 'Strong practical solution.' }).toString(),
      }),
      makeRequest(port, {
        method: 'POST',
        path: `/admin/exam-results/exam/${resultB._id}/evaluate`,
        cookies: adminCookie,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ [`marks_${respB._id}`]: '10', feedback: 'Conflicting grade.' }).toString(),
      }),
    ]);

    const statuses = [eval1.statusCode, eval2.statusCode].sort();
    assert.deepStrictEqual(statuses, [200, 409], `Expected one 200 and one 409, got ${statuses}`);

    const finalizedB = await ExamResult.findById(resultB._id);
    const updatedRespB = await ExamResponse.findById(respB._id);
    const progressB = await CourseAssessmentProgress.findOne({ studentId: studentPass._id, courseId: course._id });

    assert.strictEqual(finalizedB.resultStatus, 'finalized');
    assert.strictEqual(finalizedB.obtainedMarks, updatedRespB.awardedMarks);
    // Notice either 26 (PASS) or 10 (FAIL) won cleanly without corruption; let's verify consistency:
    if (finalizedB.obtainedMarks === 26) {
      assert.strictEqual(finalizedB.isPassed, true);
      assert.strictEqual(progressB.practicalStatus, 'passed');
      assert.strictEqual(progressB.liveStatus, 'eligible', 'Practical PASS must unlock Live');
    } else {
      assert.strictEqual(finalizedB.obtainedMarks, 10);
      assert.strictEqual(finalizedB.isPassed, false);
      assert.strictEqual(progressB.liveStatus, 'locked');
    }

    // Explicitly verify Practical PASS unlocks Live if 10 won the race
    if (finalizedB.obtainedMarks !== 26) {
      const attemptC = await ExamAttempt.create({
        examinationId: practicalExam._id,
        studentId: studentPass._id,
        attemptNumber: 2,
        status: 'submitted',
        startedAt: new Date(Date.now() - 10 * 60 * 1000),
        expiresAt: new Date(Date.now() + 55 * 60 * 1000),
        submittedAt: new Date(),
        questionSnapshot: [
          {
            questionId: createdPracticalQ._id,
            questionText: qText,
            questionType: 'descriptive',
            options: [],
            marks: 30,
            negativeMarks: 0,
          },
        ],
      });
      cleanup.attemptIds.push(attemptC._id);
      const respC = await ExamResponse.create({
        attemptId: attemptC._id,
        examinationId: practicalExam._id,
        studentId: studentPass._id,
        snapshotQuestionId: attemptC.questionSnapshot[0]._id,
        originalQuestionId: createdPracticalQ._id,
        studentAnswer: 'Full derivation completed.',
        isAnswered: true,
        evaluationStatus: 'pending_manual',
        maxMarks: 30,
        awardedMarks: 0,
      });
      const resultC = await ExamResult.create({
        examinationId: practicalExam._id,
        attemptId: attemptC._id,
        studentId: studentPass._id,
        attemptNumber: 2,
        totalAvailableMarks: 30,
        obtainedMarks: 0,
        percentage: 0,
        pendingManualCount: 1,
        isPassed: false,
        resultStatus: 'pending_evaluation',
      });
      const passEval = await makeRequest(port, {
        method: 'POST',
        path: `/admin/exam-results/exam/${resultC._id}/evaluate`,
        cookies: adminCookie,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ [`marks_${respC._id}`]: '25', feedback: 'Approved' }).toString(),
      });
      assert.strictEqual(passEval.statusCode, 200);
      const progressPass = await CourseAssessmentProgress.findOne({ studentId: studentPass._id, courseId: course._id });
      assert.strictEqual(progressPass.practicalStatus, 'passed');
      assert.strictEqual(progressPass.liveStatus, 'eligible', 'Practical PASS must unlock Live');
    }

    await adminCtx.close();
    await studentCtx.close();
    console.log('✅ All Practical Descriptive Workflow tests passed!');
  } finally {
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
    console.error('❌ Practical Descriptive Workflow test failed:', err);
    process.exit(1);
  });
