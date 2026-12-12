/**
 * tests/admin_examination_quick_delete_regression.test.js
 * Regression tests for Quick Delete in /admin/examinations:
 * 1. Unauthorized deletion request rejected (302 -> /auth/login).
 * 2. Invalid examination ID returns 400.
 * 3. Examination with no attempts is permanently deleted (200, archived: false).
 * 4. Examination with existing attempts is safely archived (200, archived: true) and historical ExamResult remains intact.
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
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');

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
  console.log('🧪 RUNNING ADMIN EXAMINATION QUICK DELETE REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const adminEmail = `exam_del_admin_${ts}@example.com`;
  let admin, unusedExam, usedExam, attempt, result;

  try {
    admin = await User.create({
      name: 'Exam Delete Admin',
      email: adminEmail,
      password: 'TestPass123!',
    });

    unusedExam = await Examination.create({
      title: `Unused Exam ${ts}`,
      slug: `unused-exam-${ts}`,
      category: 'Test',
      durationMinutes: 30,
      totalMarks: 10,
      maxAttempts: 1,
      passPercentage: 40,
      status: 'draft',
    });

    usedExam = await Examination.create({
      title: `Used Exam ${ts}`,
      slug: `used-exam-${ts}`,
      category: 'Test',
      durationMinutes: 30,
      totalMarks: 10,
      maxAttempts: 1,
      passPercentage: 40,
      status: 'published',
    });

    const studentId = new mongoose.Types.ObjectId();
    attempt = await ExamAttempt.create({
      examinationId: usedExam._id,
      studentId,
      attemptNumber: 1,
      status: 'submitted',
      startedAt: new Date(Date.now() - 60000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
      questionSnapshot: [],
    });

    result = await ExamResult.create({
      attemptId: attempt._id,
      examinationId: usedExam._id,
      studentId,
      attemptNumber: 1,
      obtainedMarks: 8,
      totalAvailableMarks: 10,
      percentage: 80,
      isPassed: true,
      resultStatus: 'finalized',
    });

    // 1. Unauthorized delete rejected
    const unauthRes = await makeRequest(port, {
      method: 'DELETE',
      path: `/admin/examinations/${unusedExam._id}`,
    });
    assert.strictEqual(unauthRes.statusCode, 302);
    assert.strictEqual(unauthRes.headers.location, '/auth/login');
    console.log('  ✔ Test 1 Passed: Unauthorized delete rejected (302 -> /auth/login).');

    // Login as admin
    const loginRes = await makeRequest(port, {
      method: 'POST',
      path: '/auth/login',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent(adminEmail)}&password=${encodeURIComponent('TestPass123!')}`,
    });
    const adminCookies = loginRes.cookies;
    assert.ok(adminCookies, 'Admin session cookie must be set');

    // 2. Invalid ID returns 400
    const invalidRes = await makeRequest(port, {
      method: 'DELETE',
      path: '/admin/examinations/invalid-id-123',
      cookies: adminCookies,
    });
    assert.strictEqual(invalidRes.statusCode, 400);
    console.log('  ✔ Test 2 Passed: Invalid examination ID returns 400.');

    // 3. Unused examination is deleted
    const delRes = await makeRequest(port, {
      method: 'DELETE',
      path: `/admin/examinations/${unusedExam._id}`,
      cookies: adminCookies,
    });
    assert.strictEqual(delRes.statusCode, 200);
    const delJson = JSON.parse(delRes.body);
    assert.strictEqual(delJson.success, true);
    assert.strictEqual(delJson.archived, false);
    assert.strictEqual(await Examination.findById(unusedExam._id), null);
    console.log('  ✔ Test 3 Passed: Examination with no attempts permanently deleted.');

    // 4. Used examination is safely archived and historical result preserved
    const archRes = await makeRequest(port, {
      method: 'DELETE',
      path: `/admin/examinations/${usedExam._id}`,
      cookies: adminCookies,
    });
    assert.strictEqual(archRes.statusCode, 200);
    const archJson = JSON.parse(archRes.body);
    assert.strictEqual(archJson.success, true);
    assert.strictEqual(archJson.archived, true);
    const reloadedUsed = await Examination.findById(usedExam._id);
    assert.strictEqual(reloadedUsed.status, 'archived');
    assert.ok(await ExamResult.findById(result._id), 'Historical ExamResult must remain intact');
    console.log('  ✔ Test 4 Passed: Examination with attempts safely archived and historical result preserved.');

    console.log('\n🎉 ALL ADMIN EXAMINATION QUICK DELETE REGRESSION TESTS PASSED!');
  } finally {
    if (result) await ExamResult.deleteOne({ _id: result._id });
    if (attempt) await ExamAttempt.deleteOne({ _id: attempt._id });
    if (usedExam) await Examination.deleteOne({ _id: usedExam._id });
    if (unusedExam) await Examination.deleteOne({ _id: unusedExam._id });
    if (admin) await User.deleteOne({ _id: admin._id });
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
