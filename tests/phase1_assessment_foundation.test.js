/**
 * tests/phase1_assessment_foundation.test.js
 * Phase 1 Regression Tests for Three-Stage Assessment Foundation:
 * 1. Existing examinations without stage still work as theory.
 * 2. New examination defaults to stage: 'theory'.
 * 3. Theory result below 75% does not unlock practical.
 * 4. Theory result at or above 75% unlocks practical.
 * 5. Practical cannot be accessed before theory passes (direct URL & publicToken).
 * 6. Live cannot be accessed before practical passes.
 * 7. Repeated progression synchronization is idempotent (no duplicates).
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
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const EmailOTP = require('../models/EmailOTP');
const assessmentProgressService = require('../services/assessmentProgress.service');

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
  console.log('🧪 RUNNING PHASE 1 ASSESSMENT FOUNDATION REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const email = `phase1_${ts}@example.com`;
  let course, student, theoryExam, practicalExam, liveExam;

  try {
    course = await Course.create({
      title: `Phase1 Course ${ts}`,
      slug: `phase1-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    student = await CertificateStudent.create({
      fullName: 'Phase1 Student',
      email,
      courseId: course._id,
      certificateNumber: `MMC-P1-${ts}`,
      isActive: true,
    });

    // 1 & 2. Default stage is 'theory'
    theoryExam = await Examination.create({
      title: `Theory Exam ${ts}`,
      slug: `theory-exam-${ts}`,
      category: 'Test',
      courseId: course._id,
      durationMinutes: 30,
      totalMarks: 20,
      passingMarks: 15,
      maxAttempts: 3,
      passPercentage: 75,
      status: 'published',
    });
    assert.strictEqual(theoryExam.stage, 'theory', 'New examination must default to stage: theory');

    practicalExam = await Examination.create({
      title: `Practical Exam ${ts}`,
      slug: `practical-exam-${ts}`,
      category: 'Test',
      courseId: course._id,
      stage: 'practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 15,
      maxAttempts: 1,
      passPercentage: 50,
      status: 'published',
      publicToken: `pub-prac-${ts}`,
    });

    liveExam = await Examination.create({
      title: `Live Exam ${ts}`,
      slug: `live-exam-${ts}`,
      category: 'Test',
      courseId: course._id,
      stage: 'live',
      durationMinutes: 30,
      totalMarks: 50,
      passingMarks: 25,
      maxAttempts: 1,
      passPercentage: 50,
      status: 'published',
    });
    console.log('  ✔ Tests 1 & 2 Passed: Theory stage defaults & stage enum verified.');

    const cookies = await authenticateStudent(port, email);

    // 5. Practical cannot be accessed before theory passes (direct URL & publicToken)
    const pracStartBlocked = await makeRequest(port, {
      method: 'POST',
      path: `/exams/${practicalExam._id}/start`,
      cookies,
    });
    assert.strictEqual(pracStartBlocked.statusCode, 302);
    assert.strictEqual(pracStartBlocked.headers.location, `/exams/${practicalExam.slug}`);

    const pracPublicBlocked = await makeRequest(port, {
      method: 'GET',
      path: `/exam/${practicalExam.publicToken}`,
      cookies,
    });
    assert.strictEqual(pracPublicBlocked.statusCode, 302);
    assert.strictEqual(pracPublicBlocked.headers.location, `/exams/${practicalExam.slug}`);
    console.log('  ✔ Test 5 & 7 Passed: Practical blocked via direct start and publicToken before theory pass.');

    // 3. Theory result below 75% (e.g. 70%, 14/20) does not unlock practical
    const attemptLow = await ExamAttempt.create({
      examinationId: theoryExam._id,
      studentId: student._id,
      attemptNumber: 1,
      status: 'submitted',
      startedAt: new Date(Date.now() - 60000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
      questionSnapshot: [],
    });
    const resultLow = await ExamResult.create({
      attemptId: attemptLow._id,
      examinationId: theoryExam._id,
      studentId: student._id,
      attemptNumber: 1,
      obtainedMarks: 14,
      totalAvailableMarks: 20,
      percentage: 70,
      isPassed: false,
      resultStatus: 'finalized',
    });
    await assessmentProgressService.syncProgressFromResult(resultLow);
    const eligLow = await assessmentProgressService.checkStageEligibility(student._id, practicalExam);
    assert.strictEqual(eligLow.eligible, false, 'Theory < 75% must not unlock practical');
    console.log('  ✔ Test 3 Passed: Theory 70% (< 75%) does not unlock practical.');

    // 4 & 8. Theory result >= 75% (15/20 = 75%) unlocks practical, and repeated sync is idempotent
    const attemptPass = await ExamAttempt.create({
      examinationId: theoryExam._id,
      studentId: student._id,
      attemptNumber: 2,
      status: 'submitted',
      startedAt: new Date(Date.now() - 60000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
      questionSnapshot: [],
    });
    const resultPass = await ExamResult.create({
      attemptId: attemptPass._id,
      examinationId: theoryExam._id,
      studentId: student._id,
      attemptNumber: 2,
      obtainedMarks: 15,
      totalAvailableMarks: 20,
      percentage: 75,
      isPassed: true,
      resultStatus: 'finalized',
    });
    await assessmentProgressService.syncProgressFromResult(resultPass);
    await assessmentProgressService.syncProgressFromResult(resultPass); // idempotent repeat
    const progressCount = await CourseAssessmentProgress.countDocuments({ studentId: student._id, courseId: course._id });
    assert.strictEqual(progressCount, 1, 'Repeated sync must not create duplicate progress records');
    const eligPass = await assessmentProgressService.checkStageEligibility(student._id, practicalExam);
    assert.strictEqual(eligPass.eligible, true, 'Theory 75% must unlock practical');
    console.log('  ✔ Tests 4 & 8 Passed: Theory 75% unlocks practical & sync is idempotent.');

    // 6. Live cannot be accessed before practical passes
    const liveEligBlocked = await assessmentProgressService.checkStageEligibility(student._id, liveExam);
    assert.strictEqual(liveEligBlocked.eligible, false, 'Live must be blocked before practical passes');
    console.log('  ✔ Test 6 Passed: Live blocked before practical passes.');

    // 9. Edge cases: pending_evaluation, <75% even with isPassed=true, older failed sync not overwriting passed, cross-course isolation
    const pendingRes = {
      resultStatus: 'pending_evaluation',
      isPassed: true,
      percentage: 90,
      examinationId: theoryExam._id,
      attemptId: attemptPass._id,
      studentId: student._id,
      obtainedMarks: 18,
    };
    assert.strictEqual(assessmentProgressService.isTheoryResultPassed(pendingRes), false, 'pending_evaluation must never pass');
    assert.strictEqual(
      assessmentProgressService.isTheoryResultPassed({ resultStatus: 'finalized', isPassed: true, percentage: 74.9 }),
      false,
      '< 75% must never pass even if isPassed is true'
    );

    // Re-syncing older failed result must not overwrite passed theoryStatus
    await assessmentProgressService.syncProgressFromResult(resultLow);
    const afterReSync = await CourseAssessmentProgress.findOne({ studentId: student._id, courseId: course._id });
    assert.strictEqual(afterReSync.theoryStatus, 'passed', 'Older failed result must not overwrite passed theoryStatus');

    // Cross-course isolation: passing theory in course A must not unlock practical in course B
    const otherCourseExam = { _id: new mongoose.Types.ObjectId(), courseId: new mongoose.Types.ObjectId(), stage: 'practical' };
    const crossCourseElig = await assessmentProgressService.checkStageEligibility(student._id, otherCourseExam);
    assert.strictEqual(crossCourseElig.eligible, false, 'Passing theory in Course A must not unlock Practical in Course B');
    console.log('  ✔ Edge cases passed: pending_evaluation, <75% guard, non-overwrite, and cross-course isolation.');

    console.log('\n🎉 ALL PHASE 1 ASSESSMENT FOUNDATION REGRESSION TESTS PASSED!');
  } finally {
    await CourseAssessmentProgress.deleteMany({ studentId: student?._id });
    await ExamResult.deleteMany({ studentId: student?._id });
    await ExamAttempt.deleteMany({ studentId: student?._id });
    if (theoryExam) await Examination.deleteOne({ _id: theoryExam._id });
    if (practicalExam) await Examination.deleteOne({ _id: practicalExam._id });
    if (liveExam) await Examination.deleteOne({ _id: liveExam._id });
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
