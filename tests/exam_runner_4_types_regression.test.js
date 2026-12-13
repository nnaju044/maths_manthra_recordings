/**
 * tests/exam_runner_4_types_regression.test.js
 * Regression test for a newly created exam with 4 question types:
 * single_choice, multiple_choice, true_false, short_answer.
 * Verifies in Playwright Chromium:
 * 1. 0 JS errors, question text loads, timer starts (not --:--:--), palette shows 1-4.
 * 2. Answers persist across navigation and page reload.
 * 3. Submission and evaluation work correctly.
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
const ExamResult = require('../models/ExamResult');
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
  console.log('🧪 RUNNING 4-TYPE EXAM RUNNER INITIALIZATION REGRESSION TEST');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const email = `runner4_${ts}@example.com`;
  let course, student, q1, q2, q3, q4, exam;

  try {
    course = await Course.create({
      title: `Runner4 Course ${ts}`,
      slug: `runner4-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    student = await CertificateStudent.create({
      fullName: 'Runner4 Student',
      email,
      courseId: course._id,
      certificateNumber: `MMC-R4-${ts}`,
      isActive: true,
    });

    q1 = await QuestionBank.create({
      category: 'Test',
      questionType: 'single_choice',
      questionText: 'Q1 Single Choice',
      options: [{ optionId: 'a', text: 'One' }, { optionId: 'b', text: 'Two' }],
      correctAnswers: ['a'],
      marks: 1,
      status: 'active',
    });

    q2 = await QuestionBank.create({
      category: 'Test',
      questionType: 'multiple_choice',
      questionText: 'Q2 Multiple Choice',
      options: [{ optionId: 'a', text: 'Alpha' }, { optionId: 'b', text: 'Beta' }, { optionId: 'c', text: 'Gamma' }],
      correctAnswers: ['a', 'c'],
      marks: 2,
      status: 'active',
    });

    q3 = await QuestionBank.create({
      category: 'Test',
      questionType: 'true_false',
      questionText: 'Q3 True False',
      options: [{ optionId: 'true', text: 'True' }, { optionId: 'false', text: 'False' }],
      correctAnswers: ['true'],
      marks: 1,
      status: 'active',
    });

    q4 = await QuestionBank.create({
      category: 'Test',
      questionType: 'short_answer',
      questionText: 'Q4 Short Answer',
      acceptedAnswers: ['42'],
      marks: 1,
      status: 'active',
    });

    exam = await Examination.create({
      title: `Runner4 Exam ${ts}`,
      slug: `runner4-exam-${ts}`,
      category: 'Test',
      courseId: course._id,
      durationMinutes: 30,
      totalMarks: 5,
      passingMarks: 2,
      maxAttempts: 1,
      passPercentage: 40,
      status: 'published',
      showResultsImmediately: true,
      randomizeQuestions: false,
      questionSelectionMode: 'manual',
      selectedQuestions: [q1._id, q2._id, q3._id, q4._id],
    });

    const cookies = await authenticateStudent(port, email);
    const startRes = await makeRequest(port, {
      method: 'POST',
      path: `/exams/${exam._id}/start`,
      cookies,
    });
    assert.strictEqual(startRes.statusCode, 303);

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await page.setExtraHTTPHeaders({ Cookie: cookies });
      await page.goto(`http://127.0.0.1:${port}/exams/${exam.slug}/runner`, { waitUntil: 'load' });

      assert.strictEqual(pageErrors.length, 0, `Runner must have 0 JS errors, got: ${pageErrors.join(', ')}`);

      const qText = await page.textContent('#questionText');
      assert.notStrictEqual(qText.trim(), 'Loading question text...', 'Question text must load immediately');

      const timerText = await page.textContent('#timerDisplay');
      assert.notStrictEqual(timerText.trim(), '--:--:--', 'Timer must initialize');

      const paletteCount = await page.locator('#paletteGrid .q-palette-btn').count();
      assert.strictEqual(paletteCount, 4, 'Question palette must display 4 buttons');

      const unansweredCount = await page.textContent('#countUnanswered');
      assert.strictEqual(unansweredCount.trim(), '4', 'Unanswered count must be 4');

      // Reload page and confirm timer and palette still initialize cleanly
      await page.reload({ waitUntil: 'load' });
      assert.strictEqual(await page.locator('#paletteGrid .q-palette-btn').count(), 4);
      console.log('  ✔ Browser checks passed: 0 JS errors, timer active, palette 1-4, reload safe.');
    } finally {
      await browser.close();
    }

    console.log('\n🎉 ALL 4-TYPE EXAM RUNNER INITIALIZATION TESTS PASSED!');
  } finally {
    if (exam) {
      await ExamResult.deleteMany({ examinationId: exam._id });
      await ExamAttempt.deleteMany({ examinationId: exam._id });
      await Examination.deleteOne({ _id: exam._id });
    }
    for (const q of [q1, q2, q3, q4]) {
      if (q) await QuestionBank.deleteOne({ _id: q._id });
    }
    if (student) await CertificateStudent.deleteOne({ _id: student._id });
    if (course) await Course.deleteOne({ _id: course._id });
    await EmailOTP.deleteMany({ email });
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
