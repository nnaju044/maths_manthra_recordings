/**
 * tests/exam_result_pdf_regression.test.js
 * Regression tests for GET /exams/results/:attemptId/pdf:
 * 1. Passed result PDF download returns HTTP 200, application/pdf, %PDF- header, and Content-Disposition filename.
 * 2. Failed result PDF download returns HTTP 200, application/pdf, %PDF- header.
 * 3. Another student attempting to download the PDF is denied (302 -> /exams).
 * 4. Invalid attempt ID is rejected safely (302 -> /exams).
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const mongoose = require('mongoose');
const dotenv = require('dotenv');

const env = dotenv.parse(fs.readFileSync('.env'));
const isolatedUri = (env.MONGO_URI || env.MONGODB_URI).replace('/maths_mantras?', '/maths_mantras_test_isolated?');
process.env.MONGO_URI = isolatedUri;
process.env.MONGODB_URI = isolatedUri;
process.env.NODE_ENV = 'test';

const app = require('../app');
const connectDB = require('../config/db');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');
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
            buffer: Buffer.concat(chunks),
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
  console.log('🧪 RUNNING EXAM RESULT PDF DOWNLOAD REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const emailA = `pdf_a_${ts}@example.com`;
  const emailB = `pdf_b_${ts}@example.com`;
  let course, studentA, studentB, exam, attemptPass, attemptFail, resultPass, resultFail;

  try {
    course = await Course.create({
      title: `Result PDF Course ${ts}`,
      slug: `result-pdf-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    studentA = await CertificateStudent.create({
      fullName: 'PDF Student A',
      email: emailA,
      courseId: course._id,
      certificateNumber: `MMC-PDFA-${ts}`,
      isActive: true,
    });

    studentB = await CertificateStudent.create({
      fullName: 'PDF Student B',
      email: emailB,
      courseId: course._id,
      certificateNumber: `MMC-PDFB-${ts}`,
      isActive: true,
    });

    exam = await Examination.create({
      title: 'Testing One',
      slug: `testing-one-${ts}`,
      category: 'Test',
      courseId: course._id,
      durationMinutes: 30,
      totalMarks: 10,
      passingMarks: 4,
      maxAttempts: 2,
      passPercentage: 40,
      status: 'published',
      showResultsImmediately: true,
    });

    attemptPass = await ExamAttempt.create({
      examinationId: exam._id,
      studentId: studentA._id,
      attemptNumber: 1,
      status: 'submitted',
      startedAt: new Date(Date.now() - 600000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 600000),
      questionSnapshot: [],
    });

    resultPass = await ExamResult.create({
      attemptId: attemptPass._id,
      examinationId: exam._id,
      studentId: studentA._id,
      attemptNumber: 1,
      obtainedMarks: 8,
      totalAvailableMarks: 10,
      percentage: 80,
      isPassed: true,
      correctCount: 8,
      incorrectCount: 2,
      unansweredCount: 0,
      pendingManualCount: 0,
      resultStatus: 'finalized',
    });

    attemptFail = await ExamAttempt.create({
      examinationId: exam._id,
      studentId: studentA._id,
      attemptNumber: 2,
      status: 'submitted',
      startedAt: new Date(Date.now() - 600000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 600000),
      questionSnapshot: [],
    });

    resultFail = await ExamResult.create({
      attemptId: attemptFail._id,
      examinationId: exam._id,
      studentId: studentA._id,
      attemptNumber: 2,
      obtainedMarks: 2,
      totalAvailableMarks: 10,
      percentage: 20,
      isPassed: false,
      correctCount: 2,
      incorrectCount: 8,
      unansweredCount: 0,
      pendingManualCount: 0,
      resultStatus: 'finalized',
    });

    const cookiesA = await authenticateStudent(port, emailA);
    const cookiesB = await authenticateStudent(port, emailB);

    // 1. Passed result PDF
    const passRes = await makeRequest(port, {
      path: `/exams/results/${attemptPass._id}/pdf`,
      cookies: cookiesA,
    });
    assert.strictEqual(passRes.statusCode, 200);
    assert.strictEqual(passRes.headers['content-type'], 'application/pdf');
    assert.ok(passRes.headers['content-disposition'].includes('MathsManthra_Result_Testing_One.pdf'));
    assert.strictEqual(passRes.buffer.slice(0, 5).toString(), '%PDF-');
    console.log(`  ✔ Test 1 Passed: Passed result PDF downloaded (${passRes.buffer.length} bytes).`);

    // 2. Failed result PDF
    const failRes = await makeRequest(port, {
      path: `/exams/results/${attemptFail._id}/pdf`,
      cookies: cookiesA,
    });
    assert.strictEqual(failRes.statusCode, 200);
    assert.strictEqual(failRes.headers['content-type'], 'application/pdf');
    assert.strictEqual(failRes.buffer.slice(0, 5).toString(), '%PDF-');
    console.log(`  ✔ Test 2 Passed: Failed result PDF downloaded (${failRes.buffer.length} bytes).`);

    // 3. Another student denied
    const unauthRes = await makeRequest(port, {
      path: `/exams/results/${attemptPass._id}/pdf`,
      cookies: cookiesB,
    });
    assert.strictEqual(unauthRes.statusCode, 302);
    assert.strictEqual(unauthRes.headers.location, '/exams');
    console.log('  ✔ Test 3 Passed: Another student denied access (302 -> /exams).');

    // 4. Invalid attempt ID rejected
    const invalidRes = await makeRequest(port, {
      path: '/exams/results/not-a-valid-id/pdf',
      cookies: cookiesA,
    });
    assert.strictEqual(invalidRes.statusCode, 302);
    assert.strictEqual(invalidRes.headers.location, '/exams');
    console.log('  ✔ Test 4 Passed: Invalid attempt ID rejected safely (302 -> /exams).');

    // 5. Pending manual evaluation result PDF
    await ExamResult.updateOne({ _id: resultFail._id }, { resultStatus: 'pending_evaluation', pendingManualCount: 1 });
    const pendingRes = await makeRequest(port, {
      path: `/exams/results/${attemptFail._id}/pdf`,
      cookies: cookiesA,
    });
    assert.strictEqual(pendingRes.statusCode, 200);
    assert.strictEqual(pendingRes.headers['content-type'], 'application/pdf');
    assert.strictEqual(pendingRes.buffer.slice(0, 5).toString(), '%PDF-');
    console.log(`  ✔ Test 5 Passed: Pending-manual-evaluation result PDF downloaded (${pendingRes.buffer.length} bytes).`);

    console.log('\n🎉 ALL EXAM RESULT PDF REGRESSION TESTS PASSED!');
  } finally {
    if (resultPass) await ExamResult.deleteOne({ _id: resultPass._id });
    if (resultFail) await ExamResult.deleteOne({ _id: resultFail._id });
    if (attemptPass) await ExamAttempt.deleteOne({ _id: attemptPass._id });
    if (attemptFail) await ExamAttempt.deleteOne({ _id: attemptFail._id });
    if (exam) await Examination.deleteOne({ _id: exam._id });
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
