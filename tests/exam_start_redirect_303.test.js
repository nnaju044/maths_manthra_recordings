/**
 * tests/exam_start_redirect_303.test.js
 * Focused integration test for POST /exams/:id/start -> 303 -> GET /exams/:slug/runner.
 * Runs exclusively against maths_mantras_test_isolated.
 */
const assert = require('assert');
const http = require('http');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const fs = require('fs');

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

async function runTests() {
  console.log('\n=============================================================');
  console.log('🧪 RUNNING EXAM START 303 REDIRECT & RUNNER INTEGRATION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated', 'Must run on maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const testEmail = `start_303_test_${ts}@example.com`;
  let course, student, question, exam;

  try {
    course = await Course.create({
      title: `Start 303 Course ${ts}`,
      slug: `start-303-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    student = await CertificateStudent.create({
      fullName: 'Start 303 Student',
      email: testEmail,
      courseId: course._id,
      certificateNumber: `MMC-TEST-${ts}`,
      isActive: true,
    });

    question = await QuestionBank.create({
      category: 'Test',
      questionType: 'single_choice',
      questionText: 'What is 2 + 2?',
      options: [
        { optionId: 'a', text: '3' },
        { optionId: 'b', text: '4' },
        { optionId: 'c', text: '5' },
        { optionId: 'd', text: '6' },
      ],
      correctOptionIds: ['b'],
      marks: 1,
      status: 'active',
    });

    exam = await Examination.create({
      title: `Start 303 Exam ${ts}`,
      slug: `start-303-exam-${ts}`,
      category: 'Test',
      courseId: course._id,
      durationMinutes: 30,
      totalMarks: 1,
      maxAttempts: 1,
      passPercentage: 40,
      status: 'published',
      questionSelectionMode: 'manual',
      selectedQuestions: [question._id],
    });

    // Authenticate via OTP flow
    const sendRes = await makeRequest(port, {
      method: 'POST',
      path: '/exams/send-otp',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent(testEmail)}`,
    });

    const otpDoc = await EmailOTP.findOne({ email: testEmail }).sort({ createdAt: -1 });
    assert.ok(otpDoc, 'OTP must be created');

    const verifyRes = await makeRequest(port, {
      method: 'POST',
      path: '/exams/verify-otp',
      cookies: sendRes.cookies,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent(testEmail)}&otp=${otpDoc.otp}`,
    });
    const sessionCookies = verifyRes.cookies;
    assert.ok(sessionCookies, 'Session cookie must be set after OTP verification');

    // 1. POST /exams/:id/start -> 303 -> /exams/:slug/runner
    console.log('--- TEST 1: POST /exams/:id/start returns 303 with Location /exams/:slug/runner ---');
    const startRes = await makeRequest(port, {
      method: 'POST',
      path: `/exams/${exam._id}/start`,
      cookies: sessionCookies,
    });
    assert.strictEqual(startRes.statusCode, 303, `Expected 303, got ${startRes.statusCode}`);
    assert.strictEqual(startRes.headers.location, `/exams/${exam.slug}/runner`, 'Location must point to /exams/:slug/runner');
    console.log('  ✔ Test 1 Passed: POST /exams/:id/start returned 303 ->', startRes.headers.location);

    // 2. Follow redirect with GET -> 200
    console.log('--- TEST 2: GET /exams/:slug/runner returns 200 with exam and active attempt ---');
    const runnerRes = await makeRequest(port, {
      method: 'GET',
      path: startRes.headers.location,
      cookies: sessionCookies,
    });
    assert.strictEqual(runnerRes.statusCode, 200, `Expected 200, got ${runnerRes.statusCode}`);
    assert.ok(runnerRes.body.includes(exam.title), 'Runner page must display the exam title');
    console.log('  ✔ Test 2 Passed: GET /exams/:slug/runner returned 200 and rendered exam.');

    // 3. Re-submitting POST /exams/:id/start or refreshing runner does not create duplicate attempt
    console.log('--- TEST 3: No duplicate attempt created on re-start or refresh ---');
    const startAgainRes = await makeRequest(port, {
      method: 'POST',
      path: `/exams/${exam._id}/start`,
      cookies: sessionCookies,
    });
    assert.strictEqual(startAgainRes.statusCode, 303);
    const attemptCount = await ExamAttempt.countDocuments({ examinationId: exam._id, studentId: student._id });
    assert.strictEqual(attemptCount, 1, 'Must have exactly 1 attempt');
    console.log('  ✔ Test 3 Passed: Attempt count remains 1.');

    // 4. Verify POST /exams/:slug/runner (what happens if a client preserves POST on 302) returns 404
    console.log('--- TEST 4: POST /exams/:slug/runner reproduces 404 ---');
    const postRunnerRes = await makeRequest(port, {
      method: 'POST',
      path: `/exams/${exam.slug}/runner`,
      cookies: sessionCookies,
    });
    assert.strictEqual(postRunnerRes.statusCode, 404, 'POST /exams/:slug/runner must return 404');
    console.log('  ✔ Test 4 Passed: POST /exams/:slug/runner returns 404 (explaining 302 method-preservation failure).');

    // 5. Exhausted attempts check
    console.log('--- TEST 5: Exhausted attempts rejected cleanly ---');
    await ExamAttempt.updateOne({ examinationId: exam._id, studentId: student._id }, { status: 'submitted', activeAttemptLock: null });
    const exhaustedRes = await makeRequest(port, {
      method: 'POST',
      path: `/exams/${exam._id}/start`,
      cookies: sessionCookies,
    });
    assert.ok([302, 303].includes(exhaustedRes.statusCode), 'Exhausted attempt must redirect back to instructions');
    assert.strictEqual(exhaustedRes.headers.location, `/exams/${exam.slug}`);
    const finalCount = await ExamAttempt.countDocuments({ examinationId: exam._id, studentId: student._id });
    assert.strictEqual(finalCount, 1, 'Exhausted attempt must not create a second attempt');
    console.log('  ✔ Test 5 Passed: Exhausted attempts rejected without creating new attempt.');

    console.log('\n🎉 ALL EXAM START 303 REDIRECT & RUNNER INTEGRATION TESTS PASSED!');
  } finally {
    if (exam) await ExamAttempt.deleteMany({ examinationId: exam._id });
    if (exam) await Examination.deleteOne({ _id: exam._id });
    if (question) await QuestionBank.deleteOne({ _id: question._id });
    if (student) await CertificateStudent.deleteOne({ _id: student._id });
    if (course) await Course.deleteOne({ _id: course._id });
    await EmailOTP.deleteMany({ email: testEmail });
    server.close();
    await mongoose.disconnect();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Integration test failed:', err);
    process.exit(1);
  });
