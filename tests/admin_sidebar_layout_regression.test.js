/**
 * tests/admin_sidebar_layout_regression.test.js
 * Verifies shared admin sidebar coverage across all admin routes, edit subpages, and viewports.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const { chromium } = require('playwright');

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
const QuestionBank = require('../models/QuestionBank');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const LiveExaminationSession = require('../models/LiveExaminationSession');

function fetchPage(port, reqPath, cookies = '') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers: {
          Accept: 'text/html',
          ...(cookies ? { Cookie: cookies } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  console.log('\n=============================================================');
  console.log('🧪 RUNNING COMPLETE ADMIN SIDEBAR COVERAGE REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const ts = Date.now();

  let admin, course, student, question, pracExam, attempt, examResult, liveSess, browser;
  try {
    admin = await User.create({ name: 'Sidebar Admin', email: `sb_adm_${ts}@example.com`, password: 'TestPass123!' });
    course = await Course.create({ title: `SB Course ${ts}`, slug: `sb-c-${ts}`, passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012' });
    student = await CertificateStudent.create({ fullName: 'SB Student', email: `sb_stu_${ts}@example.com`, courseId: course._id, certificateNumber: `MMC-SB-${ts}`, isActive: true });
    question = await QuestionBank.create({
      questionText: `SB Q ${ts}`,
      questionType: 'single_choice',
      category: 'Test',
      options: [{ optionId: 'a', text: '1' }, { optionId: 'b', text: '2' }],
      correctAnswers: ['a'],
      marks: 1,
    });
    pracExam = await Examination.create({ title: `SB Prac ${ts}`, slug: `sb-pr-${ts}`, category: 'Practical', courseId: course._id, stage: 'practical', durationMinutes: 65, totalMarks: 30, passingMarks: 15, status: 'published' });
    attempt = await ExamAttempt.create({ examinationId: pracExam._id, studentId: student._id, attemptNumber: 1, status: 'submitted', startedAt: new Date(), expiresAt: new Date(Date.now() + 60000), questionSnapshot: [] });
    examResult = await ExamResult.create({ attemptId: attempt._id, examinationId: pracExam._id, studentId: student._id, attemptNumber: 1, obtainedMarks: 22, totalAvailableMarks: 30, percentage: 73.33, isPassed: true, resultStatus: 'finalized' });
    liveSess = await LiveExaminationSession.create({ studentId: student._id, courseId: course._id, scheduledAt: new Date(), attendanceStatus: 'present', marks: 40, passingMarks: 25, resultStatus: 'passed' });

    const loginRes = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ email: admin.email, password: 'TestPass123!' });
      const req = http.request({ hostname: '127.0.0.1', port, path: '/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        res.resume();
        res.on('end', () => resolve({ cookies: (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ') }));
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
    const cookies = loginRes.cookies;

    const pages = [
      '/admin/dashboard',
      '/admin/courses',
      '/admin/courses/create',
      `/admin/courses/${course._id}/edit`,
      '/admin/videos',
      '/admin/videos/create',
      '/admin/certificates',
      '/admin/certificates/create',
      '/admin/certificates/upload',
      `/admin/certificates/${student._id}/edit`,
      '/admin/examinations/dashboard',
      '/admin/examinations',
      '/admin/examinations/create',
      `/admin/examinations/${pracExam._id}/edit`,
      '/admin/exam-results',
      '/admin/exam-results?tab=eligible',
      `/admin/exam-results/exam/${examResult._id}`,
      `/admin/exam-results/live/${liveSess._id}`,
      '/admin/practical-examinations',
      '/admin/practical-examinations/create',
      `/admin/practical-examinations/${pracExam._id}/edit`,
      `/admin/practical-examinations/${pracExam._id}/tasks`,
      '/admin/practical-submissions',
      `/admin/practical-submissions/${attempt._id}`,
      '/admin/questions',
      '/admin/questions/create',
      '/admin/questions/import',
      `/admin/questions/${question._id}/edit`,
      '/admin/live-examinations',
      '/admin/certifications',
    ];

    for (const url of pages) {
      const res = await fetchPage(port, url, cookies);
      assert.strictEqual(res.statusCode, 200, `${url} must return HTTP 200 (got ${res.statusCode})`);
      const sidebarCount = (res.body.match(/id="adminSidebar"/g) || []).length;
      assert.strictEqual(sidebarCount, 1, `${url} must render exactly 1 shared #adminSidebar (got ${sidebarCount})`);
      assert.ok(res.body.includes('/admin/exam-results'), `${url} must include Exam Results sidebar link`);
      if (url.startsWith('/admin/exam-results')) {
        assert.ok(res.body.includes('href="/admin/exam-results" class="sidebar-link active"'), `${url} must highlight Exam Results link`);
      }
      console.log(`  ✔ Verified shared sidebar on ${url}`);
    }

    // Playwright Desktop (1280x800) & Mobile (390x844) visibility on Exam Results + View Result
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${port}/auth/login`);
    await page.fill('input[name="email"]', admin.email);
    await page.fill('input[name="password"]', 'TestPass123!');
    await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);

    await page.goto(`http://127.0.0.1:${port}/admin/exam-results`);
    assert.strictEqual(await page.isVisible('#adminSidebar'), true, 'Desktop sidebar visible on Exam Results');
    if (process.env.SCREENSHOT_DIR) {
      await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/exam_results_list_sidebar.png`, fullPage: true });
    }
    await Promise.all([page.waitForNavigation(), page.click('a:has-text("View")')]);
    assert.strictEqual(await page.isVisible('#adminSidebar'), true, 'Desktop sidebar retained on View Result detail page');
    if (process.env.SCREENSHOT_DIR) {
      await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/exam_result_detail_sidebar.png`, fullPage: true });
    }

    await page.setViewportSize({ width: 390, height: 844 });
    assert.strictEqual(await page.isVisible('#sidebarToggle'), true, 'Mobile sidebar toggle visible at 390px');
    await page.click('#sidebarToggle');
    assert.strictEqual(await page.isVisible('#adminSidebar'), true, 'Mobile sidebar drawer opens when toggled');
    await ctx.close();
    console.log('  ✔ Playwright desktop & mobile sidebar verification passed on Exam Results & View Result.');

    console.log('\n🎉 ALL 30 ADMIN PAGES RENDERED WITH SHARED SIDEBAR!');
  } finally {
    if (browser) await browser.close();
    await LiveExaminationSession.deleteMany({ studentId: student?._id });
    await ExamResult.deleteMany({ studentId: student?._id });
    await ExamAttempt.deleteMany({ studentId: student?._id });
    if (pracExam) await Examination.deleteOne({ _id: pracExam._id });
    if (question) await QuestionBank.deleteOne({ _id: question._id });
    if (student) await CertificateStudent.deleteOne({ _id: student._id });
    if (course) await Course.deleteOne({ _id: course._id });
    if (admin) await User.deleteOne({ _id: admin._id });
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
