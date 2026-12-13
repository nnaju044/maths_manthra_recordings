/**
 * tests/phase3_live_exam_regression.test.js
 * Isolated regression suite for Phase 3: Live Examination Management.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const mongoose = require('mongoose');
const dotenv = require('dotenv');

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
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const LiveExaminationSession = require('../models/LiveExaminationSession');
const emailService = require('../services/email.service');

function makeRequest(port, { method = 'GET', path, cookies = '', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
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
  console.log('🧪 RUNNING PHASE 3 LIVE EXAMINATION REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const ts = Date.now();

  let admin, courseA, courseB, studentA, studentB;
  const origSendSchedule = emailService.sendLiveScheduleEmail;
  const origSendResult = emailService.sendLiveResultEmail;

  try {
    admin = await User.create({
      name: 'Live Admin',
      email: `live_adm_${ts}@example.com`,
      password: 'TestPass123!',
    });
    courseA = await Course.create({
      title: `Live Course A ${ts}`,
      slug: `live-ca-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });
    courseB = await Course.create({
      title: `Live Course B ${ts}`,
      slug: `live-cb-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });
    studentA = await CertificateStudent.create({
      fullName: 'Live Student A',
      email: `live_sa_${ts}@example.com`,
      courseId: courseA._id,
      certificateNumber: `MMC-LA-${ts}`,
      isActive: true,
    });
    studentB = await CertificateStudent.create({
      fullName: 'Live Student B',
      email: `live_sb_${ts}@example.com`,
      courseId: courseA._id,
      certificateNumber: `MMC-LB-${ts}`,
      isActive: true,
    });

    // Student A passed Theory (18/20) & Practical (24/30) in Course A
    await CourseAssessmentProgress.create({
      studentId: studentA._id,
      courseId: courseA._id,
      theoryStatus: 'passed',
      theoryMarks: 18,
      theoryPercentage: 90,
      practicalStatus: 'passed',
      practicalMarks: 24,
      liveStatus: 'eligible',
    });

    // Student B failed Practical in Course A
    await CourseAssessmentProgress.create({
      studentId: studentB._id,
      courseId: courseA._id,
      theoryStatus: 'passed',
      theoryMarks: 16,
      theoryPercentage: 80,
      practicalStatus: 'failed',
      practicalMarks: 10,
      liveStatus: 'locked',
    });

    const loginRes = await makeRequest(port, {
      method: 'POST',
      path: '/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: 'TestPass123!' }),
    });
    const adminCookies = loginRes.cookies;

    // 1. Practical-fail rejection
    const failSched = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/schedule',
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: studentB._id,
        courseId: courseA._id,
        scheduledAt: new Date(Date.now() + 86400000).toISOString(),
        passingMarks: 25,
      }),
    });
    assert.strictEqual(failSched.statusCode, 403, 'Practical-failed student must be rejected (403)');

    // 2. Course isolation: Student A passed Course A, must NOT be schedulable in Course B
    const crossSched = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/schedule',
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: studentA._id,
        courseId: courseB._id,
        scheduledAt: new Date(Date.now() + 86400000).toISOString(),
        passingMarks: 25,
      }),
    });
    assert.strictEqual(crossSched.statusCode, 403, 'Cross-course scheduling must be rejected (403)');
    console.log('  ✔ Tests 1, 2 & 9 Passed: Practical-fail & cross-course scheduling rejected (403).');

    // 3 & 10. Schedule with simulated email failure -> record still saved
    emailService.sendLiveScheduleEmail = async () => {
      throw new Error('Simulated SMTP outage');
    };
    const okSched = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/schedule',
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: studentA._id,
        courseId: courseA._id,
        scheduledAt: new Date(Date.now() + 86400000).toISOString(),
        passingMarks: 30,
      }),
    });
    assert.strictEqual(okSched.statusCode, 201, 'Eligible student scheduling must succeed despite email failure');
    const sess1 = JSON.parse(okSched.body).session;
    const progAfterSched = await CourseAssessmentProgress.findOne({ studentId: studentA._id, courseId: courseA._id });
    assert.strictEqual(progAfterSched.liveStatus, 'scheduled');
    console.log('  ✔ Tests 3 & 10a Passed: Scheduling saved & email failure did not roll back.');

    // 4 & 5. Attendance absent -> evaluation rejected (400)
    const absentRes = await makeRequest(port, {
      method: 'POST',
      path: `/admin/live-examinations/${sess1._id}/attendance`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attendanceStatus: 'absent' }),
    });
    assert.strictEqual(absentRes.statusCode, 200);

    const evalAbsent = await makeRequest(port, {
      method: 'POST',
      path: `/admin/live-examinations/${sess1._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marks: 40, feedback: 'Should fail' }),
    });
    assert.strictEqual(evalAbsent.statusCode, 400, 'Absent student evaluation must be rejected (400)');
    console.log('  ✔ Tests 4 & 5 Passed: Attendance marked & absent student evaluation rejected.');

    // 6. Marks validation (>50 rejected)
    await makeRequest(port, {
      method: 'POST',
      path: `/admin/live-examinations/${sess1._id}/attendance`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attendanceStatus: 'present' }),
    });
    const badMarks = await makeRequest(port, {
      method: 'POST',
      path: `/admin/live-examinations/${sess1._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marks: 55, feedback: 'Too high' }),
    });
    assert.strictEqual(badMarks.statusCode, 400, 'Marks > 50 must be rejected (400)');
    console.log('  ✔ Test 6 Passed: Marks > 50 rejected (400).');

    // 7 & 10b. Pass evaluation with email failure -> saved, theory/practical preserved, duplicate rejected (409)
    emailService.sendLiveResultEmail = async () => {
      throw new Error('Simulated SMTP outage');
    };
    const passEval = await makeRequest(port, {
      method: 'POST',
      path: `/admin/live-examinations/${sess1._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marks: 42, feedback: 'Excellent live defense' }),
    });
    assert.strictEqual(passEval.statusCode, 200);
    const progFinal = await CourseAssessmentProgress.findOne({ studentId: studentA._id, courseId: courseA._id });
    assert.strictEqual(progFinal.liveStatus, 'passed');
    assert.strictEqual(progFinal.liveMarks, 42);
    assert.strictEqual(progFinal.theoryMarks, 18, 'Theory marks preserved');
    assert.strictEqual(progFinal.practicalMarks, 24, 'Practical marks preserved');

    const dupEval = await makeRequest(port, {
      method: 'POST',
      path: `/admin/live-examinations/${sess1._id}/evaluate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marks: 10, feedback: 'Overwrite' }),
    });
    assert.strictEqual(dupEval.statusCode, 409, 'Duplicate evaluation must return 409');
    console.log('  ✔ Tests 7, 8 & 10b Passed: Pass progression, theory/practical preserved, duplicate 409, email failure safe.');

    console.log('\n🎉 ALL PHASE 3 LIVE EXAMINATION REGRESSION TESTS PASSED!');
  } finally {
    emailService.sendLiveScheduleEmail = origSendSchedule;
    emailService.sendLiveResultEmail = origSendResult;
    await LiveExaminationSession.deleteMany({ studentId: { $in: [studentA?._id, studentB?._id].filter(Boolean) } });
    await CourseAssessmentProgress.deleteMany({ studentId: { $in: [studentA?._id, studentB?._id].filter(Boolean) } });
    if (studentA) await CertificateStudent.deleteOne({ _id: studentA._id });
    if (studentB) await CertificateStudent.deleteOne({ _id: studentB._id });
    if (courseA) await Course.deleteOne({ _id: courseA._id });
    if (courseB) await Course.deleteOne({ _id: courseB._id });
    if (admin) await User.deleteOne({ _id: admin._id });
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
