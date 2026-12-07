/**
 * tests/certificate_verify_qr_regression.test.js
 * Regression tests for the dedicated public certificate verification page & QR destination:
 * 1. QR URL in certificate.controller.js points to /certificate/verify/:certificateId.
 * 2. Valid certificate displays as Valid with student name, certificate ID, course name, and issue date.
 * 3. Public verification never exposes email or phone.
 * 4. Invalid certificate ID displays as Invalid (HTTP 404).
 * 5. Revoked ExamCertificate displays as Invalid/Revoked (HTTP 403), never Valid.
 * 6. Page includes self-contained <style> CSS (no external Tailwind CDN dependency).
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
const ExamCertificate = require('../models/ExamCertificate');

function makeRequest(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

async function runTests() {
  console.log('\n=============================================================');
  console.log('🧪 RUNNING CERTIFICATE QR & PUBLIC VERIFICATION TESTS');
  console.log('=============================================================\n');

  // 1. Verify QR URL in controller
  const ctrlSrc = fs.readFileSync('controllers/certificate.controller.js', 'utf8');
  assert.ok(ctrlSrc.includes('/certificate/verify/${encodeURIComponent('), 'QR URL must point to /certificate/verify/:certificateId');
  console.log('  ✔ Test 1 Passed: QR generation targets /certificate/verify/:certificateId.');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const secretEmail = `private_qr_${ts}@example.com`;
  const secretPhone = '9876543210';
  let course, student, exam, validExamCert, revokedExamCert;

  try {
    course = await Course.create({
      title: `QR Course ${ts}`,
      slug: `qr-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    student = await CertificateStudent.create({
      fullName: 'QR Test Student',
      email: secretEmail,
      phone: secretPhone,
      courseId: course._id,
      certificateNumber: `MMC-QR-${ts}`,
      isActive: true,
    });

    exam = await Examination.create({
      title: `QR Exam ${ts}`,
      slug: `qr-exam-${ts}`,
      category: 'Test',
      courseId: course._id,
      durationMinutes: 30,
      totalMarks: 10,
      maxAttempts: 1,
      passPercentage: 40,
      status: 'published',
    });

    validExamCert = await ExamCertificate.create({
      certificateNumber: `MMC-EXV-${ts}`,
      verificationToken: `tok-valid-${ts}`,
      studentId: student._id,
      examinationId: exam._id,
      attemptId: new mongoose.Types.ObjectId(),
      resultId: new mongoose.Types.ObjectId(),
      status: 'valid',
    });

    revokedExamCert = await ExamCertificate.create({
      certificateNumber: `MMC-EXR-${ts}`,
      verificationToken: `tok-revoked-${ts}`,
      studentId: student._id,
      examinationId: exam._id,
      attemptId: new mongoose.Types.ObjectId(),
      resultId: new mongoose.Types.ObjectId(),
      status: 'revoked',
      revocationReason: 'Test revocation',
    });

    // 2. Valid legacy certificate
    const validRes = await makeRequest(port, `/certificate/verify/${encodeURIComponent(student.certificateNumber)}`);
    assert.strictEqual(validRes.statusCode, 200);
    assert.ok(validRes.body.includes('Valid Certificate'));
    assert.ok(validRes.body.includes('QR Test Student'));
    assert.ok(validRes.body.includes(student.certificateNumber));
    assert.ok(validRes.body.includes(course.title));
    assert.ok(validRes.body.includes('<style>'), 'Must include self-contained CSS');
    assert.ok(!validRes.body.includes(secretEmail), 'Must never expose student email');
    assert.ok(!validRes.body.includes(secretPhone), 'Must never expose student phone');
    console.log('  ✔ Test 2 Passed: Valid certificate renders 200 with self-contained CSS and no PII.');

    // 3. Valid ExamCertificate via verificationToken
    const examValidRes = await makeRequest(port, `/certificate/verify/${encodeURIComponent(validExamCert.verificationToken)}`);
    assert.strictEqual(examValidRes.statusCode, 200);
    assert.ok(examValidRes.body.includes('Valid Certificate'));
    assert.ok(examValidRes.body.includes(exam.title));
    assert.ok(!examValidRes.body.includes(secretEmail));
    console.log('  ✔ Test 3 Passed: Valid ExamCertificate renders 200 without PII.');

    // 4. Invalid certificate ID
    const invalidRes = await makeRequest(port, `/certificate/verify/NONEXISTENT-${ts}`);
    assert.strictEqual(invalidRes.statusCode, 404);
    assert.ok(invalidRes.body.includes('Invalid Certificate'));
    assert.ok(!invalidRes.body.includes('Valid Certificate'));
    console.log('  ✔ Test 4 Passed: Invalid certificate returns 404 Invalid Certificate.');

    // 5. Revoked ExamCertificate
    const revokedRes = await makeRequest(port, `/certificate/verify/${encodeURIComponent(revokedExamCert.certificateNumber)}`);
    assert.strictEqual(revokedRes.statusCode, 403);
    assert.ok(revokedRes.body.includes('Invalid Certificate (Revoked)'));
    assert.ok(!revokedRes.body.includes('Valid Certificate'));
    console.log('  ✔ Test 5 Passed: Revoked certificate returns 403 Invalid Certificate (Revoked).');

    // 6. Legacy /verify/:certificateId redirects to /certificate/verify/:certificateId
    const legacyRes = await makeRequest(port, `/verify/${encodeURIComponent(student.certificateNumber)}`);
    assert.strictEqual(legacyRes.statusCode, 302);
    assert.strictEqual(
      legacyRes.body.includes('Found. Redirecting to /certificate/verify/'),
      true,
      'Legacy /verify/:id must redirect to /certificate/verify/:id'
    );
    console.log('  ✔ Test 6 Passed: Legacy /verify/:certificateId redirects to /certificate/verify/:certificateId.');

    console.log('\n🎉 ALL CERTIFICATE QR & PUBLIC VERIFICATION TESTS PASSED!');
  } finally {
    if (validExamCert) await ExamCertificate.deleteOne({ _id: validExamCert._id });
    if (revokedExamCert) await ExamCertificate.deleteOne({ _id: revokedExamCert._id });
    if (exam) await Examination.deleteOne({ _id: exam._id });
    if (student) await CertificateStudent.deleteOne({ _id: student._id });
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
