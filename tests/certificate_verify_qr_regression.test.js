/**
 * tests/certificate_verify_qr_regression.test.js
 * Regression tests for the original Student Academic Portal QR verification flow (/verify/:certificateId):
 * 1. QR URL in certificate.controller.js points to /verify/:certificateId.
 * 2. Valid certificate renders views/verify.ejs (HTTP 200) with student name and certificate number.
 * 3. Invalid certificate ID returns HTTP 404.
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
  console.log('🧪 RUNNING LEGACY /verify/:certificateId QR VERIFICATION TESTS');
  console.log('=============================================================\n');

  const ctrlSrc = fs.readFileSync('controllers/certificate.controller.js', 'utf8');
  assert.ok(ctrlSrc.includes('/verify/${encodeURIComponent('), 'QR URL must point to /verify/:certificateId');
  console.log('  ✔ Test 1 Passed: QR generation targets /verify/:certificateId.');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  let course, student;

  try {
    course = await Course.create({
      title: `QR Course ${ts}`,
      slug: `qr-course-${ts}`,
      passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012',
    });

    student = await CertificateStudent.create({
      fullName: 'QR Portal Student',
      email: `portal_qr_${ts}@example.com`,
      courseId: course._id,
      certificateNumber: `MMC-QR-${ts}`,
      isActive: true,
    });

    const validRes = await makeRequest(port, `/verify/${encodeURIComponent(student.certificateNumber)}`);
    assert.strictEqual(validRes.statusCode, 200);
    assert.ok(validRes.body.includes('QR Portal Student'), 'Student Academic Portal must display student name');
    assert.ok(validRes.body.includes(student.certificateNumber), 'Student Academic Portal must display certificate number');
    console.log('  ✔ Test 2 Passed: GET /verify/:certificateId renders Student Academic Portal (200).');

    const invalidRes = await makeRequest(port, `/verify/NONEXISTENT-${ts}`);
    assert.strictEqual(invalidRes.statusCode, 404);
    console.log('  ✔ Test 3 Passed: Invalid certificate returns 404.');

    console.log('\n🎉 ALL LEGACY /verify/:certificateId QR VERIFICATION TESTS PASSED!');
  } finally {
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
