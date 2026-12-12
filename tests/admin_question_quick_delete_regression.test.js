/**
 * tests/admin_question_quick_delete_regression.test.js
 * Regression tests for Quick Delete in /admin/questions:
 * 1. Unauthorized user cannot delete a question (redirected to /auth/login).
 * 2. Invalid question ID returns 400.
 * 3. Unused question is deleted cleanly (200, archived: false).
 * 4. Question referenced in an Examination is safely archived instead of deleted (200, archived: true).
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
const QuestionBank = require('../models/QuestionBank');
const Examination = require('../models/Examination');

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
  console.log('🧪 RUNNING ADMIN QUESTION QUICK DELETE REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const ts = Date.now();
  const adminEmail = `quick_del_admin_${ts}@example.com`;
  let admin, unusedQ, usedQ, exam;

  try {
    admin = await User.create({
      name: 'Quick Delete Admin',
      email: adminEmail,
      password: 'TestPass123!',
    });

    unusedQ = await QuestionBank.create({
      category: 'Test',
      questionType: 'single_choice',
      questionText: 'Unused question to delete',
      options: [{ optionId: 'a', text: '1' }, { optionId: 'b', text: '2' }],
      correctOptionIds: ['a'],
      marks: 1,
      status: 'active',
    });

    usedQ = await QuestionBank.create({
      category: 'Test',
      questionType: 'single_choice',
      questionText: 'Used question in exam',
      options: [{ optionId: 'a', text: '1' }, { optionId: 'b', text: '2' }],
      correctOptionIds: ['a'],
      marks: 1,
      status: 'active',
    });

    exam = await Examination.create({
      title: `Quick Del Exam ${ts}`,
      slug: `quick-del-exam-${ts}`,
      category: 'Test',
      durationMinutes: 30,
      totalMarks: 1,
      maxAttempts: 1,
      passPercentage: 40,
      status: 'published',
      questionSelectionMode: 'manual',
      selectedQuestions: [usedQ._id],
    });

    // 1. Unauthorized delete rejected
    const unauthRes = await makeRequest(port, {
      method: 'DELETE',
      path: `/admin/questions/${unusedQ._id}`,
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
      path: '/admin/questions/invalid-id-123',
      cookies: adminCookies,
    });
    assert.strictEqual(invalidRes.statusCode, 400);
    console.log('  ✔ Test 2 Passed: Invalid question ID returns 400.');

    // 3. Unused question is deleted
    const delRes = await makeRequest(port, {
      method: 'DELETE',
      path: `/admin/questions/${unusedQ._id}`,
      cookies: adminCookies,
    });
    assert.strictEqual(delRes.statusCode, 200);
    const delJson = JSON.parse(delRes.body);
    assert.strictEqual(delJson.success, true);
    assert.strictEqual(delJson.archived, false);
    assert.strictEqual(await QuestionBank.findById(unusedQ._id), null);
    console.log('  ✔ Test 3 Passed: Unused question deleted cleanly.');

    // 4. Used question is safely archived instead of deleted
    const archRes = await makeRequest(port, {
      method: 'DELETE',
      path: `/admin/questions/${usedQ._id}`,
      cookies: adminCookies,
    });
    assert.strictEqual(archRes.statusCode, 200);
    const archJson = JSON.parse(archRes.body);
    assert.strictEqual(archJson.success, true);
    assert.strictEqual(archJson.archived, true);
    const reloadedUsed = await QuestionBank.findById(usedQ._id);
    assert.strictEqual(reloadedUsed.status, 'archived');
    console.log('  ✔ Test 4 Passed: Question used in exam was safely archived instead of deleted.');

    console.log('\n🎉 ALL ADMIN QUESTION QUICK DELETE REGRESSION TESTS PASSED!');
  } finally {
    if (exam) await Examination.deleteOne({ _id: exam._id });
    if (usedQ) await QuestionBank.deleteOne({ _id: usedQ._id });
    if (unusedQ) await QuestionBank.deleteOne({ _id: unusedQ._id });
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
