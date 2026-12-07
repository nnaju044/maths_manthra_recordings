/**
 * tests/exam_runner_and_result_regression.test.js
 * Regression tests for:
 * 1. Runner EJS template renders valid JS with question data, no syntax errors, and renders questions in Playwright Chromium.
 * 2. Expired attempt redirects from GET /exams/:slug/runner to /exams/results/:attemptId.
 * 3. Authorized student can view GET /exams/results/:attemptId (HTTP 200).
 * 4. Unauthorized student cannot access another student's result.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const { chromium } = require('playwright');

const env = dotenv.parse(fs.readFileSync('.env'));
const isolatedUri = (env.MONGO_URI || env.MONGODB_URI).replace('/maths_mantras?', '/maths_mantras_test_isolated?');
process.env.MONGO_URI = isolatedUri;
process.env.MONGODB_URI = isolatedUri;
process.env.NODE_ENV = 'test';

const app = require('../app');
const connectDB = require('../config/db');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');
const QuestionBank = require('../models/QuestionBank');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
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
  assert.ok(otpDoc, `OTP must be created for ${email}`);
  const verifyRes = await makeRequest(port, {
    method: 'POST',
    path: '/exams/verify-otp',
    cookies: sendRes.cookies,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(email)}&otp=${otpDoc.otp}`,
  });
  return verifyRes.cookies;
}

async function runTests() {
  console.log('\n=============================================================');
  console.log('🧪 RUNNING EXAM RUNNER & RESULT PAGE REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const emailA = `runner_a_${ts}@example.com`;
  const emailB = `runner_b_${ts}@example.com`;
  let course, studentA, studentB, question, exam;

  try {
    course = await Course.create({
      title: `Runner Course ${ts}`,
      slug: `runner-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    studentA = await CertificateStudent.create({
      fullName: 'Student A',
      email: emailA,
      courseId: course._id,
      certificateNumber: `MMC-A-${ts}`,
      isActive: true,
    });

    studentB = await CertificateStudent.create({
      fullName: 'Student B',
      email: emailB,
      courseId: course._id,
      certificateNumber: `MMC-B-${ts}`,
      isActive: true,
    });

    question = await QuestionBank.create({
      category: 'Algebra',
      questionType: 'single_choice',
      questionText: 'What is 5 + 7?',
      options: [
        { optionId: 'a', text: '10' },
        { optionId: 'b', text: '12' },
        { optionId: 'c', text: '14' },
        { optionId: 'd', text: '15' },
      ],
      correctOptionIds: ['b'],
      marks: 2,
      status: 'active',
    });

    exam = await Examination.create({
      title: `Runner Exam ${ts}`,
      slug: `runner-exam-${ts}`,
      category: 'Algebra',
      courseId: course._id,
      durationMinutes: 30,
      totalMarks: 2,
      maxAttempts: 1,
      passPercentage: 40,
      status: 'published',
      showResultsImmediately: true,
      questionSelectionMode: 'manual',
      selectedQuestions: [question._id],
    });

    const cookiesA = await authenticateStudent(port, emailA);
    const cookiesB = await authenticateStudent(port, emailB);

    // 1. Start attempt for Student A
    const startRes = await makeRequest(port, {
      method: 'POST',
      path: `/exams/${exam._id}/start`,
      cookies: cookiesA,
    });
    assert.strictEqual(startRes.statusCode, 303);

    // 2. Verify runner HTML & Playwright browser rendering
    console.log('--- TEST 1: Runner renders valid JS and displays question text in browser ---');
    const runnerRes = await makeRequest(port, {
      method: 'GET',
      path: `/exams/${exam.slug}/runner`,
      cookies: cookiesA,
    });
    assert.strictEqual(runnerRes.statusCode, 200);
    assert.ok(runnerRes.body.includes('What is 5 + 7?'), 'Rendered runner HTML must contain question JSON');
    assert.ok(!runnerRes.body.includes('const questions = ;'), 'Must not contain malformed empty questions assignment');

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await page.setExtraHTTPHeaders({ Cookie: cookiesA });
      await page.goto(`http://127.0.0.1:${port}/exams/${exam.slug}/runner`, { waitUntil: 'load' });
      const renderedText = await page.textContent('#questionText');
      assert.strictEqual(pageErrors.length, 0, `Runner must have no JS errors, got: ${pageErrors.join(', ')}`);
      assert.strictEqual(renderedText.trim(), 'What is 5 + 7?', 'Browser must render actual question text');
      console.log('  ✔ Test 1 Passed: Question rendered in browser with 0 JS errors.');
    } finally {
      await browser.close();
    }

    // 3. Expire attempt and verify redirect to /exams/results/:attemptId
    console.log('--- TEST 2: Expired attempt redirects to /exams/results/:attemptId ---');
    const attempt = await ExamAttempt.findOne({ examinationId: exam._id, studentId: studentA._id });
    assert.ok(attempt, 'Attempt must exist');
    await ExamAttempt.updateOne({ _id: attempt._id }, { expiresAt: new Date(Date.now() - 60000) });

    const expiredRes = await makeRequest(port, {
      method: 'GET',
      path: `/exams/${exam.slug}/runner`,
      cookies: cookiesA,
    });
    assert.strictEqual(expiredRes.statusCode, 302);
    assert.strictEqual(expiredRes.headers.location, `/exams/results/${attempt._id}`, 'Must redirect to /exams/results/:attemptId');
    console.log('  ✔ Test 2 Passed: Expired attempt redirected to', expiredRes.headers.location);

    // 4. Authorized student can access result page (HTTP 200)
    console.log('--- TEST 3: Authorized student accesses result page (HTTP 200) ---');
    const resultRes = await makeRequest(port, {
      method: 'GET',
      path: expiredRes.headers.location,
      cookies: cookiesA,
    });
    assert.strictEqual(resultRes.statusCode, 200, `Expected 200 for authorized student, got ${resultRes.statusCode}`);
    assert.ok(resultRes.body.includes(exam.title), 'Result page must display exam title');
    console.log('  ✔ Test 3 Passed: Result page returned HTTP 200 for authorized student.');

    // 5. Unauthorized student B cannot access Student A's result
    console.log('--- TEST 4: Another student cannot access Student A result ---');
    const unauthRes = await makeRequest(port, {
      method: 'GET',
      path: expiredRes.headers.location,
      cookies: cookiesB,
    });
    assert.strictEqual(unauthRes.statusCode, 302, 'Unauthorized student must be redirected');
    assert.strictEqual(unauthRes.headers.location, '/exams');
    console.log('  ✔ Test 4 Passed: Unauthorized student rejected and redirected to /exams.');

    console.log('\n🎉 ALL EXAM RUNNER & RESULT PAGE REGRESSION TESTS PASSED!');
  } finally {
    if (exam) await ExamAttempt.deleteMany({ examinationId: exam._id });
    if (exam) await Examination.deleteOne({ _id: exam._id });
    if (question) await QuestionBank.deleteOne({ _id: question._id });
    if (studentA) await CertificateStudent.deleteOne({ _id: studentA._id });
    if (studentB) await CertificateStudent.deleteOne({ _id: studentB._id });
    if (course) await Course.deleteOne({ _id: course._id });
    await EmailOTP.deleteMany({ email: { $in: [emailA, emailB] } });
    server.close();
    await mongoose.disconnect();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
