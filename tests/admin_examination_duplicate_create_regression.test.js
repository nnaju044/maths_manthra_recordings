/**
 * tests/admin_examination_duplicate_create_regression.test.js
 * Isolated regression test for duplicate examination creation prevention.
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
const Examination = require('../models/Examination');

function makeRequest(port, { method = 'GET', path, cookies = '', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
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
  console.log('🧪 RUNNING ADMIN EXAMINATION DUPLICATE CREATE REGRESSION TEST');
  console.log('=============================================================\n');

  await connectDB();
  await Examination.syncIndexes();
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const ts = Date.now();
  const title = `Dup Test Exam ${ts}`;
  let admin;

  try {
    admin = await User.create({
      name: 'Dup Admin',
      email: `dup_adm_${ts}@example.com`,
      password: 'TestPass123!',
    });

    const loginRes = await makeRequest(port, {
      method: 'POST',
      path: '/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: 'TestPass123!' }),
    });
    const adminCookies = loginRes.cookies;

    // 1. Repeated submission with same submissionToken creates only 1 record
    const token = `tok-${ts}`;
    const payload = JSON.stringify({
      title,
      category: 'Test',
      stage: 'practical',
      durationMinutes: 65,
      totalMarks: 30,
      passingMarks: 15,
      submissionToken: token,
    });
    await Promise.all([
      makeRequest(port, {
        method: 'POST',
        path: '/admin/examinations',
        cookies: adminCookies,
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      }),
      makeRequest(port, {
        method: 'POST',
        path: '/admin/examinations',
        cookies: adminCookies,
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      }),
    ]);

    const countSameToken = await Examination.countDocuments({ title });
    assert.strictEqual(countSameToken, 1, 'Repeated submission with same token must create exactly 1 record');
    console.log('  ✔ Test 1 Passed: Repeated submission with same token created 1 record.');

    // 2. Legitimate second examination with same title & new token succeeds
    await makeRequest(port, {
      method: 'POST',
      path: '/admin/examinations',
      cookies: adminCookies,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        category: 'Test',
        stage: 'practical',
        durationMinutes: 65,
        totalMarks: 30,
        passingMarks: 15,
        submissionToken: `tok2-${ts}`,
      }),
    });
    const countSameTitle = await Examination.countDocuments({ title });
    assert.strictEqual(countSameTitle, 2, 'Two legitimate examinations with same title must be allowed');
    console.log('  ✔ Test 2 Passed: Two legitimate examinations with same title allowed.');

    console.log('\n🎉 ALL ADMIN EXAMINATION DUPLICATE CREATE TESTS PASSED!');
  } finally {
    await Examination.deleteMany({ title });
    if (admin) await User.deleteOne({ _id: admin._id });
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
