/**
 * tests/exam_multiple_choice_regression.test.js
 * Regression tests for MULTIPLE_CHOICE & SINGLE_CHOICE in the student exam runner:
 * 1. Creates a multiple_choice question (4 options, 2 correct) and a single_choice question.
 * 2. Starts an exam attempt and opens the runner in Playwright Chromium.
 * 3. Verifies all 4 options appear as checkboxes, selects 2, navigates away and back, and confirms persistence.
 * 4. Submits and verifies server-side evaluation scores both questions accurately.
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
  console.log('🧪 RUNNING MULTIPLE CHOICE RUNNER & EVALUATION REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const email = `mc_test_${ts}@example.com`;
  let course, student, mcQuestion, scQuestion, exam;

  try {
    course = await Course.create({
      title: `MC Course ${ts}`,
      slug: `mc-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    student = await CertificateStudent.create({
      fullName: 'MC Student',
      email,
      courseId: course._id,
      certificateNumber: `MMC-MC-${ts}`,
      isActive: true,
    });

    mcQuestion = await QuestionBank.create({
      category: 'Math',
      questionType: 'multiple_choice',
      questionText: 'Select prime numbers:',
      options: [
        { optionId: 'a', text: '2' },
        { optionId: 'b', text: '4' },
        { optionId: 'c', text: '3' },
        { optionId: 'd', text: '6' },
      ],
      correctAnswers: ['a', 'c'],
      marks: 2,
      status: 'active',
    });

    scQuestion = await QuestionBank.create({
      category: 'Math',
      questionType: 'single_choice',
      questionText: 'What is 1 + 1?',
      options: [
        { optionId: 'a', text: '2' },
        { optionId: 'b', text: '3' },
      ],
      correctAnswers: ['a'],
      marks: 1,
      status: 'active',
    });

    exam = await Examination.create({
      title: `MC Exam ${ts}`,
      slug: `mc-exam-${ts}`,
      category: 'Math',
      courseId: course._id,
      durationMinutes: 30,
      totalMarks: 3,
      passingMarks: 2,
      maxAttempts: 1,
      passPercentage: 50,
      status: 'published',
      showResultsImmediately: true,
      randomizeQuestions: false,
      questionSelectionMode: 'manual',
      selectedQuestions: [mcQuestion._id, scQuestion._id],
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
      await page.setExtraHTTPHeaders({ Cookie: cookies });
      await page.goto(`http://127.0.0.1:${port}/exams/${exam.slug}/runner`, { waitUntil: 'load' });

      // Navigate to the multiple_choice question if single_choice loaded first
      let checkboxCount = await page.locator('#optionsContainer input[type="checkbox"]').count();
      if (checkboxCount === 0) {
        await page.locator('#optionsContainer .option-card').nth(0).click();
        await page.waitForTimeout(700);
        await page.click('#nextBtn');
        checkboxCount = await page.locator('#optionsContainer input[type="checkbox"]').count();
        assert.strictEqual(checkboxCount, 4, 'All 4 multiple_choice options must render as checkboxes');
        await page.locator('#optionsContainer .option-card').nth(0).click();
        await page.locator('#optionsContainer .option-card').nth(2).click();
        await page.click('#prevBtn');
        await page.click('#nextBtn');
      } else {
        assert.strictEqual(checkboxCount, 4, 'All 4 multiple_choice options must render as checkboxes');
        await page.locator('#optionsContainer .option-card').nth(0).click();
        await page.locator('#optionsContainer .option-card').nth(2).click();
        await page.waitForTimeout(700);
        await page.click('#nextBtn');
        const radioCount = await page.locator('#optionsContainer input[type="radio"]').count();
        assert.strictEqual(radioCount, 2, 'Single choice must render 2 radio buttons');
        await page.locator('#optionsContainer .option-card').nth(0).click();
        await page.click('#prevBtn');
      }
      const checked0 = await page.locator('#optionsContainer input[type="checkbox"]').nth(0).isChecked();
      const checked2 = await page.locator('#optionsContainer input[type="checkbox"]').nth(2).isChecked();
      assert.strictEqual(checked0, true, 'First checkbox selection must persist');
      assert.strictEqual(checked2, true, 'Third checkbox selection must persist');
      await page.waitForTimeout(800); // allow debounced autosave to complete
      console.log('  ✔ Browser check passed: 4 checkboxes rendered, multi-selection persisted across navigation.');
    } finally {
      await browser.close();
    }

    // Submit attempt and verify evaluation
    const attempt = await ExamAttempt.findOne({ examinationId: exam._id, studentId: student._id });
    assert.ok(attempt, 'Attempt must exist');
    const submitRes = await makeRequest(port, {
      method: 'POST',
      path: `/exams/attempt/${attempt._id}/submit`,
      cookies,
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(submitRes.statusCode, 200);

    const result = await ExamResult.findOne({ attemptId: attempt._id });
    assert.ok(result, 'ExamResult must be created');
    assert.strictEqual(result.correctCount, 2, 'Both multiple_choice and single_choice must be marked correct');
    assert.strictEqual(result.obtainedMarks, 3, 'Total obtained marks must be 3');
    assert.strictEqual(result.isPassed, true, 'Student must pass');
    console.log('  ✔ Evaluation check passed: multiple_choice + single_choice scored 3/3 (PASS).');

    console.log('\n🎉 ALL MULTIPLE CHOICE RUNNER & EVALUATION TESTS PASSED!');
  } finally {
    if (exam) {
      await ExamResult.deleteMany({ examinationId: exam._id });
      await ExamAttempt.deleteMany({ examinationId: exam._id });
      await Examination.deleteOne({ _id: exam._id });
    }
    if (mcQuestion) await QuestionBank.deleteOne({ _id: mcQuestion._id });
    if (scQuestion) await QuestionBank.deleteOne({ _id: scQuestion._id });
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
