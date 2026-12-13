/**
 * tests/phase2_cron_expiry_regression.test.js
 * Regression tests for GET /api/cron/expire-practical-attempts:
 * 1. Unauthorized requests (missing or invalid CRON_SECRET) return 401.
 * 2. Authorized cron request finalizes expired practical attempt (auto_submitted),
 *    leaves unexpired attempt in_progress, creates 1 ExamResult, and syncs CourseAssessmentProgress.
 * 3. Repeated and concurrent cron calls are idempotent (no duplicate results).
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
process.env.CRON_SECRET = 'test-cron-secret-12345';

const app = require('../app');
const connectDB = require('../config/db');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');

function makeRequest(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

async function runTests() {
  console.log('\n=============================================================');
  console.log('🧪 RUNNING PHASE 2 SCHEDULED CRON EXPIRY REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  let course, student1, student2, pracExam, expiredAttempt, activeAttempt;

  try {
    course = await Course.create({
      title: `Cron Course ${ts}`,
      slug: `cron-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    student1 = await CertificateStudent.create({
      fullName: 'Cron Student 1',
      email: `cron1_${ts}@example.com`,
      courseId: course._id,
      certificateNumber: `MMC-CR1-${ts}`,
      isActive: true,
    });

    student2 = await CertificateStudent.create({
      fullName: 'Cron Student 2',
      email: `cron2_${ts}@example.com`,
      courseId: course._id,
      certificateNumber: `MMC-CR2-${ts}`,
      isActive: true,
    });

    pracExam = await Examination.create({
      title: `Cron Practical ${ts}`,
      slug: `cron-prac-${ts}`,
      category: 'Test',
      courseId: course._id,
      stage: 'practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 15,
      status: 'published',
    });

    expiredAttempt = await ExamAttempt.create({
      examinationId: pracExam._id,
      studentId: student1._id,
      attemptNumber: 1,
      status: 'in_progress',
      startedAt: new Date(Date.now() - 70 * 60000),
      expiresAt: new Date(Date.now() - 5 * 60000),
      activeAttemptLock: student1._id,
      questionSnapshot: [],
    });

    activeAttempt = await ExamAttempt.create({
      examinationId: pracExam._id,
      studentId: student2._id,
      attemptNumber: 1,
      status: 'in_progress',
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60000),
      activeAttemptLock: student2._id,
      questionSnapshot: [],
    });

    // 1. Unauthorized requests rejected
    const noAuth = await makeRequest(port, '/api/cron/expire-practical-attempts');
    assert.strictEqual(noAuth.statusCode, 401);
    const badAuth = await makeRequest(port, '/api/cron/expire-practical-attempts', { Authorization: 'Bearer wrong' });
    assert.strictEqual(badAuth.statusCode, 401);
    console.log('  ✔ Test 1 Passed: Unauthorized cron requests rejected (401).');

    // 2. Concurrent authorized cron calls
    const [res1, res2] = await Promise.all([
      makeRequest(port, '/api/cron/expire-practical-attempts', { Authorization: `Bearer ${process.env.CRON_SECRET}` }),
      makeRequest(port, '/api/cron/expire-practical-attempts', { Authorization: `Bearer ${process.env.CRON_SECRET}` }),
    ]);
    assert.strictEqual(res1.statusCode, 200);
    assert.strictEqual(res2.statusCode, 200);
    const totalFinalized = JSON.parse(res1.body).finalizedCount + JSON.parse(res2.body).finalizedCount;
    assert.strictEqual(totalFinalized, 1, 'Concurrent cron calls must finalize the expired attempt exactly once');

    const reloadedExpired = await ExamAttempt.findById(expiredAttempt._id);
    const reloadedActive = await ExamAttempt.findById(activeAttempt._id);
    assert.strictEqual(reloadedExpired.status, 'auto_submitted');
    assert.strictEqual(reloadedActive.status, 'in_progress');

    const resultCount = await ExamResult.countDocuments({ attemptId: expiredAttempt._id });
    assert.strictEqual(resultCount, 1, 'Exactly one pending ExamResult must be created');

    const progress = await CourseAssessmentProgress.findOne({ studentId: student1._id, courseId: course._id });
    assert.strictEqual(progress.practicalStatus, 'submitted');
    assert.strictEqual(progress.liveStatus, 'locked');
    console.log('  ✔ Test 2 Passed: Concurrent cron calls idempotent, expired -> auto_submitted, active -> in_progress.');

    // 3. Repeated cron call finalizes 0
    const res3 = await makeRequest(port, '/api/cron/expire-practical-attempts', { Authorization: `Bearer ${process.env.CRON_SECRET}` });
    assert.strictEqual(res3.statusCode, 200);
    assert.strictEqual(JSON.parse(res3.body).finalizedCount, 0);
    console.log('  ✔ Test 3 Passed: Repeated cron call returns finalizedCount: 0.');

    console.log('\n🎉 ALL PHASE 2 SCHEDULED CRON EXPIRY REGRESSION TESTS PASSED!');
  } finally {
    await CourseAssessmentProgress.deleteMany({ studentId: { $in: [student1?._id, student2?._id] } });
    await ExamResult.deleteMany({ studentId: { $in: [student1?._id, student2?._id] } });
    await ExamAttempt.deleteMany({ studentId: { $in: [student1?._id, student2?._id] } });
    if (pracExam) await Examination.deleteOne({ _id: pracExam._id });
    if (student1) await CertificateStudent.deleteOne({ _id: student1._id });
    if (student2) await CertificateStudent.deleteOne({ _id: student2._id });
    if (course) await Course.deleteOne({ _id: course._id });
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
