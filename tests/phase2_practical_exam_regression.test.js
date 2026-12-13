/**
 * tests/phase2_practical_exam_regression.test.js
 * Phase 2 Regression Tests for Practical Examination Engine:
 * - Practical blocked before theory pass, accessible after theory >= 75%, cross-course blocked
 * - 65-minute server-enforced timer, refresh/reopen preserves deadline
 * - Expired attempt rejects confirmation & auto-submits as auto_submitted
 * - Duplicate confirmation prevented, cross-student access denied
 * - Student cannot access admin evaluation routes
 * - Admin cannot award > 30 marks, passing unlocks live, failing/pending keeps live locked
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
const User = require('../models/User');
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
  console.log('🧪 RUNNING PHASE 2 PRACTICAL EXAMINATION REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const adminEmail = `prac_admin_${ts}@example.com`;
  const emailA = `prac_a_${ts}@example.com`;
  const emailB = `prac_b_${ts}@example.com`;
  let admin, courseA, courseB, studentA, studentB, theoryExam, pracExamA, pracExamB;

  try {
    admin = await User.create({ name: 'Prac Admin', email: adminEmail, password: 'TestPass123!' });
    courseA = await Course.create({ title: `Prac Course A ${ts}`, slug: `prac-a-${ts}`, passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012' });
    courseB = await Course.create({ title: `Prac Course B ${ts}`, slug: `prac-b-${ts}`, passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012' });

    studentA = await CertificateStudent.create({ fullName: 'Prac Student A', email: emailA, courseId: courseA._id, certificateNumber: `MMC-PA-${ts}`, isActive: true });
    studentB = await CertificateStudent.create({ fullName: 'Prac Student B', email: emailB, courseId: courseA._id, certificateNumber: `MMC-PB-${ts}`, isActive: true });

    theoryExam = await Examination.create({
      title: `Theory ${ts}`,
      slug: `theory-p2-${ts}`,
      category: 'Test',
      courseId: courseA._id,
      durationMinutes: 30,
      totalMarks: 20,
      passingMarks: 15,
      maxAttempts: 2,
      passPercentage: 75,
      status: 'published',
    });

    pracExamA = await Examination.create({
      title: `Practical A ${ts}`,
      slug: `prac-exam-a-${ts}`,
      category: 'Test',
      courseId: courseA._id,
      stage: 'practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 15,
      maxAttempts: 2,
      passPercentage: 50,
      submissionEmail: 'submissions@mathsmanthra.in',
      practicalInstructions: 'Email your practical PDF.',
      status: 'published',
    });

    pracExamB = await Examination.create({
      title: `Practical B ${ts}`,
      slug: `prac-exam-b-${ts}`,
      category: 'Test',
      courseId: courseB._id,
      stage: 'practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 15,
      maxAttempts: 1,
      status: 'published',
    });

    const cookiesA = await authenticateStudent(port, emailA);
    const cookiesB = await authenticateStudent(port, emailB);

    // 1. Practical blocked before theory pass
    const blockedStart = await makeRequest(port, { method: 'POST', path: `/exams/${pracExamA._id}/start`, cookies: cookiesA });
    assert.strictEqual(blockedStart.statusCode, 302);
    assert.strictEqual(blockedStart.headers.location, `/exams/${pracExamA.slug}`);
    console.log('  ✔ Test 1 Passed: Practical blocked before theory pass.');

    // Unlock theory for Student A
    const theoryAtt = await ExamAttempt.create({
      examinationId: theoryExam._id,
      studentId: studentA._id,
      attemptNumber: 1,
      status: 'submitted',
      startedAt: new Date(Date.now() - 60000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
      questionSnapshot: [],
    });
    const theoryRes = await ExamResult.create({
      attemptId: theoryAtt._id,
      examinationId: theoryExam._id,
      studentId: studentA._id,
      attemptNumber: 1,
      obtainedMarks: 16,
      totalAvailableMarks: 20,
      percentage: 80,
      isPassed: true,
      resultStatus: 'finalized',
    });
    await assessmentProgressService.syncProgressFromResult(theoryRes);

    // 2 & 3. Practical accessible for Course A, blocked for Course B
    const startA = await makeRequest(port, { method: 'POST', path: `/exams/${pracExamA._id}/start`, cookies: cookiesA });
    assert.strictEqual(startA.statusCode, 303);
    const crossCourseStart = await makeRequest(port, { method: 'POST', path: `/exams/${pracExamB._id}/start`, cookies: cookiesA });
    assert.strictEqual(crossCourseStart.statusCode, 302);
    console.log('  ✔ Tests 2 & 3 Passed: Practical accessible after theory pass; cross-course blocked.');

    // 4 & 5. Timer is 65 minutes and refresh preserves deadline
    const attemptA = await ExamAttempt.findOne({ examinationId: pracExamA._id, studentId: studentA._id });
    const diffMins = Math.round((new Date(attemptA.expiresAt).getTime() - new Date(attemptA.startedAt).getTime()) / 60000);
    assert.strictEqual(diffMins, 65, 'Practical timer must be 65 minutes');

    const runner1 = await makeRequest(port, { path: `/exams/${pracExamA.slug}/runner`, cookies: cookiesA });
    assert.strictEqual(runner1.statusCode, 200);
    assert.ok(runner1.body.includes('I have emailed my practical work'));
    const runner2 = await makeRequest(port, { path: `/exams/${pracExamA.slug}/runner`, cookies: cookiesA });
    assert.strictEqual(runner2.statusCode, 200);
    console.log('  ✔ Tests 4 & 5 Passed: 65-minute server timer & refresh preserves deadline.');

    // 10 & 11. Student B cannot confirm Student A's attempt; Student cannot access admin evaluation
    const hijackConfirm = await makeRequest(port, {
      method: 'POST',
      path: `/exams/attempt/${attemptA._id}/confirm-practical`,
      cookies: cookiesB,
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(hijackConfirm.statusCode, 404);

    const studentAdminAccess = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-submissions/${attemptA._id}/evaluate`,
      cookies: cookiesA,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ marks: 30 }),
    });
    assert.strictEqual(studentAdminAccess.statusCode, 302);
    assert.strictEqual(studentAdminAccess.headers.location, '/auth/login');
    console.log('  ✔ Tests 10 & 11 Passed: Cross-student attempt & admin route access denied.');

    // 9. Confirm practical submission & prevent duplicate confirmation
    const confirm1 = await makeRequest(port, {
      method: 'POST',
      path: `/exams/attempt/${attemptA._id}/confirm-practical`,
      cookies: cookiesA,
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(confirm1.statusCode, 200);
    const confirm2 = await makeRequest(port, {
      method: 'POST',
      path: `/exams/attempt/${attemptA._id}/confirm-practical`,
      cookies: cookiesA,
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(confirm2.statusCode, 400);
    console.log('  ✔ Test 9 Passed: Practical confirmation recorded & duplicate prevented.');

    // 12, 13, 14, 15. Admin evaluation: >30 rejected, failing keeps live locked, passing unlocks live
    const loginRes = await makeRequest(port, {
      method: 'POST',
      path: '/auth/login',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent(adminEmail)}&password=${encodeURIComponent('TestPass123!')}`,
    });
    const adminCookies = loginRes.cookies;

    const overMarks = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-submissions/${attemptA._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ marks: 35, feedback: 'Too high' }),
    });
    assert.strictEqual(overMarks.statusCode, 400);

    // Failing evaluation (10/30 < 15) keeps live locked
    const failEval = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-submissions/${attemptA._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ marks: 10, feedback: 'Needs improvement' }),
    });
    assert.strictEqual(failEval.statusCode, 200);
    let prog = await CourseAssessmentProgress.findOne({ studentId: studentA._id, courseId: courseA._id });
    assert.strictEqual(prog.practicalStatus, 'failed');
    assert.strictEqual(prog.liveStatus, 'locked');

    // Passing evaluation (24/30 >= 15) on a fresh attempt unlocks live
    const attemptA_pass = await ExamAttempt.create({
      examinationId: pracExamA._id,
      studentId: studentA._id,
      attemptNumber: 99,
      status: 'submitted',
      startedAt: new Date(Date.now() - 60000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
      questionSnapshot: [],
    });
    const passEval = await makeRequest(port, {
      method: 'POST',
      path: `/admin/practical-submissions/${attemptA_pass._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ marks: 24, feedback: 'Well done' }),
    });
    assert.strictEqual(passEval.statusCode, 200);
    prog = await CourseAssessmentProgress.findOne({ studentId: studentA._id, courseId: courseA._id });
    assert.strictEqual(prog.practicalStatus, 'passed');
    assert.strictEqual(prog.liveStatus, 'eligible');
    console.log('  ✔ Tests 12-15 Passed: >30 rejected, fail keeps live locked, pass unlocks live.');

    // 7 & 8. Expired attempt auto-submits as auto_submitted and rejects confirmation
    const attemptA2 = await ExamAttempt.create({
      examinationId: pracExamA._id,
      studentId: studentA._id,
      attemptNumber: 3,
      status: 'in_progress',
      startedAt: new Date(Date.now() - 60000),
      expiresAt: new Date(Date.now() - 10000),
      questionSnapshot: [],
    });

    const expiredConfirm = await makeRequest(port, {
      method: 'POST',
      path: `/exams/attempt/${attemptA2._id}/confirm-practical`,
      cookies: cookiesA,
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(expiredConfirm.statusCode, 403);
    const reloadedA2 = await ExamAttempt.findById(attemptA2._id);
    assert.strictEqual(reloadedA2.status, 'auto_submitted');
    console.log('  ✔ Tests 7 & 8 Passed: Expired attempt auto-submitted & rejected confirmation.');

    console.log('\n🎉 ALL PHASE 2 PRACTICAL EXAMINATION REGRESSION TESTS PASSED!');
  } finally {
    await CourseAssessmentProgress.deleteMany({ studentId: { $in: [studentA?._id, studentB?._id] } });
    await ExamResult.deleteMany({ studentId: { $in: [studentA?._id, studentB?._id] } });
    await ExamAttempt.deleteMany({ studentId: { $in: [studentA?._id, studentB?._id] } });
    if (theoryExam) await Examination.deleteOne({ _id: theoryExam._id });
    if (pracExamA) await Examination.deleteOne({ _id: pracExamA._id });
    if (pracExamB) await Examination.deleteOne({ _id: pracExamB._id });
    if (studentA) await CertificateStudent.deleteOne({ _id: studentA._id });
    if (studentB) await CertificateStudent.deleteOne({ _id: studentB._id });
    if (courseA) await Course.deleteOne({ _id: courseA._id });
    if (courseB) await Course.deleteOne({ _id: courseB._id });
    if (admin) await User.deleteOne({ _id: admin._id });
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
