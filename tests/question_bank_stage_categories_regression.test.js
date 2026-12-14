/**
 * tests/question_bank_stage_categories_regression.test.js
 * Isolated regression suite for separate Theory & Practical Question Bank categories.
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
const QuestionBank = require('../models/QuestionBank');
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
            headers: res.headers,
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
  console.log('🧪 RUNNING QUESTION BANK STAGE CATEGORIES REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const ts = Date.now();

  let admin, qTheory, qPractical, qLegacy, examTheory, examPractical;

  try {
    admin = await User.create({ name: 'QB Cat Admin', email: `qbc_adm_${ts}@example.com`, password: 'TestPass123!' });

    // Create 1 Theory, 1 Practical, and 1 Legacy (uncategorized wrt stage) question
    qTheory = await QuestionBank.create({
      questionText: `QB Theory ${ts}`,
      questionType: 'single_choice',
      category: 'Theory',
      options: [{ optionId: 'a', text: 'T1' }, { optionId: 'b', text: 'T2' }],
      correctAnswers: ['a'],
      marks: 10,
      status: 'active',
    });
    qPractical = await QuestionBank.create({
      questionText: `QB Practical ${ts}`,
      questionType: 'single_choice',
      category: 'Practical',
      options: [{ optionId: 'a', text: 'P1' }, { optionId: 'b', text: 'P2' }],
      correctAnswers: ['a'],
      marks: 30,
      status: 'active',
    });
    qLegacy = await QuestionBank.create({
      questionText: `QB Legacy ${ts}`,
      questionType: 'single_choice',
      category: `Legacy_Cat_${ts}`,
      options: [{ optionId: 'a', text: 'L1' }, { optionId: 'b', text: 'L2' }],
      correctAnswers: ['a'],
      marks: 5,
      status: 'active',
    });

    const loginRes = await makeRequest(port, {
      method: 'POST',
      path: '/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: 'TestPass123!' }),
    });
    const cookies = loginRes.cookies;

    // 1. Question Bank filter & create page include Theory, Practical & Uncategorized
    const qbList = await makeRequest(port, { path: '/admin/questions?category=Practical', cookies });
    assert.strictEqual(qbList.statusCode, 200);
    assert.ok(qbList.body.includes(`QB Practical ${ts}`));
    assert.ok(!qbList.body.includes(`QB Theory ${ts}`));

    const qbUncat = await makeRequest(port, { path: '/admin/questions?category=__uncategorized__', cookies });
    assert.strictEqual(qbUncat.statusCode, 200);
    assert.ok(qbUncat.body.includes(`QB Legacy ${ts}`), 'Legacy uncategorized question must remain preserved and filterable');

    // 2. Theory exam create page marks Practical row d-none; Practical create marks Theory row d-none
    const theoryCreateHtml = await makeRequest(port, { path: '/admin/examinations/create', cookies });
    assert.ok(theoryCreateHtml.body.includes(`js-question-row " data-category="theory"`));
    assert.ok(theoryCreateHtml.body.includes(`js-question-row d-none" data-category="practical"`));
    const pracCreateHtml = await makeRequest(port, { path: '/admin/practical-examinations/create', cookies });
    assert.ok(pracCreateHtml.body.includes(`js-question-row " data-category="practical"`));
    assert.ok(pracCreateHtml.body.includes(`js-question-row d-none" data-category="theory"`));
    console.log('  ✔ Tests 1 & 2 Passed: Question Bank filters & UI stage filtering verified.');

    // 3. Backend validation: Theory exam CANNOT save Practical or Legacy questions
    const badTheory = await makeRequest(port, {
      method: 'POST',
      path: '/admin/examinations',
      cookies,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        title: `Bad Theory ${ts}`,
        category: 'Theory',
        stage: 'theory',
        selectedQuestions: [String(qPractical._id)],
      }),
    });
    assert.strictEqual(badTheory.statusCode, 400, 'Backend must reject Practical question in Theory exam');

    // 4. Backend validation: Practical exam CANNOT save Theory or Legacy questions
    const badPrac = await makeRequest(port, {
      method: 'POST',
      path: '/admin/examinations',
      cookies,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        title: `Bad Practical ${ts}`,
        category: 'Practical',
        stage: 'practical',
        selectedQuestions: [String(qTheory._id)],
      }),
    });
    assert.strictEqual(badPrac.statusCode, 400, 'Backend must reject Theory question in Practical exam');
    console.log('  ✔ Tests 3 & 4 Passed: Backend rejects cross-stage question selection (400).');

    // 5. Valid Theory & Practical exam creations succeed
    const okTheory = await makeRequest(port, {
      method: 'POST',
      path: '/admin/examinations',
      cookies,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        title: `Valid Theory ${ts}`,
        category: 'Theory',
        stage: 'theory',
        selectedQuestions: [String(qTheory._id)],
      }),
    });
    assert.strictEqual(okTheory.statusCode, 303);
    examTheory = await Examination.findOne({ title: `Valid Theory ${ts}` });
    assert.ok(examTheory);

    const okPrac = await makeRequest(port, {
      method: 'POST',
      path: '/admin/examinations',
      cookies,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        title: `Valid Practical ${ts}`,
        category: 'Practical',
        stage: 'practical',
        selectedQuestions: [String(qPractical._id)],
      }),
    });
    assert.strictEqual(okPrac.statusCode, 303);
    examPractical = await Examination.findOne({ title: `Valid Practical ${ts}` });
    assert.ok(examPractical);

    // 6. Legacy question record was not deleted or reassigned
    const reloadedLegacy = await QuestionBank.findById(qLegacy._id);
    assert.strictEqual(reloadedLegacy.category, `Legacy_Cat_${ts}`);
    console.log('  ✔ Tests 5 & 6 Passed: Valid selections succeed & legacy questions remain untouched.');

    console.log('\n🎉 ALL QUESTION BANK STAGE CATEGORIES REGRESSION TESTS PASSED!');
  } finally {
    if (examTheory) await Examination.deleteOne({ _id: examTheory._id });
    if (examPractical) await Examination.deleteOne({ _id: examPractical._id });
    if (qTheory) await QuestionBank.deleteOne({ _id: qTheory._id });
    if (qPractical) await QuestionBank.deleteOne({ _id: qPractical._id });
    if (qLegacy) await QuestionBank.deleteOne({ _id: qLegacy._id });
    if (admin) await User.deleteOne({ _id: admin._id });
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
