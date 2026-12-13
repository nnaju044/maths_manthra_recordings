/**
 * tests/phase4_certification_regression.test.js
 * Isolated regression suite for Phase 4: Certificate & Progress Card.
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
const {
  generateAssessmentCertificatePdf,
  generateProgressCardPdf,
} = require('../services/assessmentPdf.service');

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
            headers: res.headers,
            body: Buffer.concat(chunks),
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
  console.log('🧪 RUNNING PHASE 4 CERTIFICATION & PROGRESS CARD TESTS');
  console.log('=============================================================\n');

  await connectDB();
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const ts = Date.now();

  let admin, course, studentEligible, studentIneligible, progEligible, progIneligible;

  try {
    admin = await User.create({
      name: 'Cert Admin',
      email: `cert_adm_${ts}@example.com`,
      password: 'TestPass123!',
    });
    course = await Course.create({
      title: `Cert Course ${ts}`,
      slug: `cert-c-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });
    studentEligible = await CertificateStudent.create({
      fullName: 'Eligible Student',
      email: `cert_el_${ts}@example.com`,
      courseId: course._id,
      certificateNumber: `MMC-CE-${ts}`,
      isActive: true,
    });
    studentIneligible = await CertificateStudent.create({
      fullName: 'Ineligible Student',
      email: `cert_in_${ts}@example.com`,
      courseId: course._id,
      certificateNumber: `MMC-CI-${ts}`,
      isActive: true,
    });

    progEligible = await CourseAssessmentProgress.create({
      studentId: studentEligible._id,
      courseId: course._id,
      theoryStatus: 'passed',
      theoryMarks: 18,
      theoryPercentage: 90,
      practicalStatus: 'passed',
      practicalMarks: 25,
      liveStatus: 'passed',
      liveMarks: 44,
    });

    progIneligible = await CourseAssessmentProgress.create({
      studentId: studentIneligible._id,
      courseId: course._id,
      theoryStatus: 'passed',
      theoryMarks: 16,
      theoryPercentage: 80,
      practicalStatus: 'passed',
      practicalMarks: 22,
      liveStatus: 'failed',
      liveMarks: 12,
    });

    await LiveExaminationSession.create({
      studentId: studentEligible._id,
      courseId: course._id,
      scheduledAt: new Date(),
      attendanceStatus: 'present',
      marks: 44,
      passingMarks: 25,
      feedback: 'Strong live defense',
      resultStatus: 'passed',
    });

    const loginRes = await makeRequest(port, {
      method: 'POST',
      path: '/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: 'TestPass123!' }),
    });
    const adminCookies = loginRes.cookies;

    // 1. Ineligible student rejection
    const inelCert = await makeRequest(port, {
      method: 'POST',
      path: `/admin/certifications/${progIneligible._id}/certificate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    });
    assert.strictEqual(inelCert.statusCode, 403, 'Ineligible student certificate approval must be rejected (403)');
    console.log('  ✔ Test 1 Passed: Ineligible student rejected (403).');

    // 2 & 3. Independent Certificate approval (Progress Card remains unapproved)
    const appCert = await makeRequest(port, {
      method: 'POST',
      path: `/admin/certifications/${progEligible._id}/certificate`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    });
    assert.strictEqual(appCert.statusCode, 200);
    let updatedProg = await CourseAssessmentProgress.findById(progEligible._id);
    assert.strictEqual(updatedProg.certificateApproved, true);
    assert.strictEqual(updatedProg.progressCardApproved, false, 'Approving certificate must not approve progress card');
    assert.ok(updatedProg.certificateApprovedBy, 'Audit user recorded');
    assert.ok(updatedProg.certificateApprovedAt, 'Audit timestamp recorded');
    console.log('  ✔ Tests 2 & 3 Passed: Certificate approved independently with audit trail.');

    // 4. Independent Progress Card approval
    const appCard = await makeRequest(port, {
      method: 'POST',
      path: `/admin/certifications/${progEligible._id}/progress-card`,
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    });
    assert.strictEqual(appCard.statusCode, 200);
    updatedProg = await CourseAssessmentProgress.findById(progEligible._id);
    assert.strictEqual(updatedProg.progressCardApproved, true);
    assert.ok(updatedProg.progressCardApprovedBy, 'Progress card audit user recorded');
    console.log('  ✔ Test 4 Passed: Progress card approved independently with audit trail.');

    // 5. PDF generation & No QR code check
    const certPdf = await generateAssessmentCertificatePdf({
      studentName: studentEligible.fullName,
      courseTitle: course.title,
      certificateTitle: 'CERTIFICATE OF COMPLETION',
      completionDate: new Date(),
    });
    assert.ok(certPdf.slice(0, 5).toString('utf8') === '%PDF-', 'Certificate PDF must be valid PDF');
    assert.ok(!certPdf.toString('latin1').includes('/verify/'), 'Certificate PDF must not contain QR verify URL');

    const cardPdf = await generateProgressCardPdf({
      studentName: studentEligible.fullName,
      studentIdCode: studentEligible.certificateNumber,
      courseTitle: course.title,
      theory: { marks: 18, maxMarks: 20, percentage: 90, status: 'passed' },
      practical: { marks: 25, maxMarks: 30, status: 'passed', feedback: 'Good practical' },
      live: { marks: 44, maxMarks: 50, status: 'passed', feedback: 'Strong live defense' },
    });
    assert.ok(cardPdf.slice(0, 5).toString('utf8') === '%PDF-', 'Progress Card PDF must be valid PDF');
    assert.ok(!cardPdf.toString('latin1').includes('/verify/'), 'Progress Card PDF must not contain QR verify URL');
    console.log('  ✔ Test 5 Passed: Certificate & Progress Card PDFs valid and contain no QR code.');

    console.log('\n🎉 ALL PHASE 4 CERTIFICATION & PROGRESS CARD TESTS PASSED!');
  } finally {
    await LiveExaminationSession.deleteMany({ studentId: { $in: [studentEligible?._id, studentIneligible?._id].filter(Boolean) } });
    await CourseAssessmentProgress.deleteMany({ studentId: { $in: [studentEligible?._id, studentIneligible?._id].filter(Boolean) } });
    if (studentEligible) await CertificateStudent.deleteOne({ _id: studentEligible._id });
    if (studentIneligible) await CertificateStudent.deleteOne({ _id: studentIneligible._id });
    if (course) await Course.deleteOne({ _id: course._id });
    if (admin) await User.deleteOne({ _id: admin._id });
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
