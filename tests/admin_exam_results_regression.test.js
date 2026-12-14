/**
 * tests/admin_exam_results_regression.test.js
 * Isolated regression suite for Admin Exam Results & Passed Students Management.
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
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const ExamResponse = require('../models/ExamResponse');
const QuestionBank = require('../models/QuestionBank');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const LiveExaminationSession = require('../models/LiveExaminationSession');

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
  console.log('🧪 RUNNING ADMIN EXAM RESULTS REGRESSION TESTS');
  console.log('=============================================================\n');

  await connectDB();
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const ts = Date.now();

  let admin, course, stuPass, stuFail, examTheory, examPrac, q1, att1, att2, attPrac, resPass1, resPass2, resFail, resPrac, liveSess;

  try {
    admin = await User.create({ name: 'Res Admin', email: `res_adm_${ts}@example.com`, password: 'TestPass123!' });
    course = await Course.create({ title: `Res Course ${ts}`, slug: `res-c-${ts}`, passwordHash: '$2a$10$testhashfortestingonly1234567890123456789012' });
    stuPass = await CertificateStudent.create({ fullName: `PassStu ${ts}`, email: `res_p_${ts}@example.com`, courseId: course._id, certificateNumber: `MMC-RP-${ts}`, isActive: true });
    stuFail = await CertificateStudent.create({ fullName: `FailStu ${ts}`, email: `res_f_${ts}@example.com`, courseId: course._id, certificateNumber: `MMC-RF-${ts}`, isActive: true });

    examTheory = await Examination.create({ title: `Res Theory ${ts}`, slug: `res-th-${ts}`, category: 'Test', courseId: course._id, stage: 'theory', durationMinutes: 30, totalMarks: 20, passingMarks: 15, status: 'published' });
    examPrac = await Examination.create({ title: `Res Prac ${ts}`, slug: `res-pr-${ts}`, category: 'Test', courseId: course._id, stage: 'practical', durationMinutes: 65, totalMarks: 30, passingMarks: 15, status: 'published' });

    q1 = await QuestionBank.create({
      questionText: `Res Question ${ts}`,
      questionType: 'single_choice',
      category: 'Test',
      options: [{ optionId: 'opt1', text: 'Answer One' }, { optionId: 'opt2', text: 'Answer Two' }],
      correctAnswers: ['opt1'],
      marks: 10,
    });
    const deletedQId = new mongoose.Types.ObjectId();

    att1 = await ExamAttempt.create({ examinationId: examTheory._id, studentId: stuPass._id, attemptNumber: 1, status: 'submitted', startedAt: new Date(), expiresAt: new Date(Date.now() + 60000), questionSnapshot: [] });
    att2 = await ExamAttempt.create({
      examinationId: examTheory._id,
      studentId: stuPass._id,
      attemptNumber: 2,
      status: 'submitted',
      startedAt: new Date(Date.now() - 300000),
      submittedAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
      questionSnapshot: [
        {
          questionId: q1._id,
          questionText: q1.questionText,
          questionType: 'single_choice',
          options: q1.options,
          marks: 10,
          privateAnswerKeys: { correctAnswers: ['opt1'] },
        },
        {
          questionId: deletedQId,
          questionText: 'Deleted Question Snapshot Text',
          questionType: 'single_choice',
          options: [{ optionId: 'x', text: 'Choice X' }],
          marks: 10,
          privateAnswerKeys: { correctAnswers: ['x'] },
        },
      ],
    });
    await ExamResponse.create([
      {
        attemptId: att2._id,
        examinationId: examTheory._id,
        studentId: stuPass._id,
        snapshotQuestionId: att2.questionSnapshot[0]._id,
        originalQuestionId: q1._id,
        studentAnswer: 'opt1',
        isCorrect: true,
        marksAwarded: 10,
      },
      {
        attemptId: att2._id,
        examinationId: examTheory._id,
        studentId: stuPass._id,
        snapshotQuestionId: att2.questionSnapshot[1]._id,
        originalQuestionId: deletedQId,
        studentAnswer: 'x',
        isCorrect: true,
        marksAwarded: 8,
      },
    ]);
    attPrac = await ExamAttempt.create({ examinationId: examPrac._id, studentId: stuPass._id, attemptNumber: 1, status: 'submitted', startedAt: new Date(), expiresAt: new Date(Date.now() + 60000), questionSnapshot: [] });

    resPass1 = await ExamResult.create({ attemptId: att1._id, examinationId: examTheory._id, studentId: stuPass._id, attemptNumber: 1, obtainedMarks: 16, totalAvailableMarks: 20, percentage: 80, isPassed: true, resultStatus: 'finalized' });
    resPass2 = await ExamResult.create({ attemptId: att2._id, examinationId: examTheory._id, studentId: stuPass._id, attemptNumber: 2, obtainedMarks: 18, totalAvailableMarks: 20, percentage: 90, isPassed: true, resultStatus: 'finalized' });
    resPrac = await ExamResult.create({ attemptId: attPrac._id, examinationId: examPrac._id, studentId: stuPass._id, attemptNumber: 1, obtainedMarks: 24, totalAvailableMarks: 30, percentage: 80, isPassed: true, resultStatus: 'finalized' });

    const attFail = await ExamAttempt.create({ examinationId: examTheory._id, studentId: stuFail._id, attemptNumber: 1, status: 'submitted', startedAt: new Date(), expiresAt: new Date(Date.now() + 60000), questionSnapshot: [] });
    resFail = await ExamResult.create({ attemptId: attFail._id, examinationId: examTheory._id, studentId: stuFail._id, attemptNumber: 1, obtainedMarks: 8, totalAvailableMarks: 20, percentage: 40, isPassed: false, resultStatus: 'finalized' });

    liveSess = await LiveExaminationSession.create({ studentId: stuPass._id, courseId: course._id, scheduledAt: new Date(), attendanceStatus: 'present', marks: 40, passingMarks: 25, resultStatus: 'passed' });

    await CourseAssessmentProgress.create({
      studentId: stuPass._id,
      courseId: course._id,
      theoryStatus: 'passed',
      theoryMarks: 18,
      theoryPercentage: 90,
      practicalStatus: 'passed',
      practicalMarks: 24,
      liveStatus: 'passed',
      liveMarks: 40,
      certificateApproved: true,
      progressCardApproved: false,
    });

    await CourseAssessmentProgress.create({
      studentId: stuFail._id,
      courseId: course._id,
      theoryStatus: 'failed',
      theoryMarks: 8,
      theoryPercentage: 40,
      practicalStatus: 'locked',
      liveStatus: 'locked',
    });

    // 10. Unauthorized access rejected
    const unauth = await makeRequest(port, { path: '/admin/exam-results' });
    assert.strictEqual(unauth.statusCode, 302, 'Unauthorized request must redirect to login');

    const loginRes = await makeRequest(port, {
      method: 'POST',
      path: '/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: 'TestPass123!' }),
    });
    const cookies = loginRes.cookies;

    // 1-4, 8-9. Passed/Failed/Practical/Live/Search
    const passedRes = await makeRequest(port, { path: `/admin/exam-results?tab=passed&search=${encodeURIComponent(stuPass.email)}`, cookies });
    assert.strictEqual(passedRes.statusCode, 200);
    const passedJson = JSON.parse(passedRes.body);
    assert.ok(passedJson.rows.some((r) => r.stage === 'theory' && r.status === 'passed'), 'Passed theory shown');
    assert.ok(passedJson.rows.some((r) => r.stage === 'practical' && r.status === 'passed'), 'Passed practical shown');
    assert.ok(passedJson.rows.some((r) => r.stage === 'live' && r.status === 'passed'), 'Passed live shown');

    const failedRes = await makeRequest(port, { path: `/admin/exam-results?tab=failed&search=${encodeURIComponent(stuFail.email)}`, cookies });
    const failedJson = JSON.parse(failedRes.body);
    assert.strictEqual(failedJson.rows.length, 1);
    assert.strictEqual(failedJson.rows[0].status, 'failed');

    // 5-7. Certification Eligible tab + independent approvals
    const eligRes = await makeRequest(port, { path: `/admin/exam-results?tab=eligible&courseId=${course._id}`, cookies });
    const eligJson = JSON.parse(eligRes.body);
    assert.strictEqual(eligJson.eligibleRows.length, 1, 'Only 3-stage passed student is eligible');
    assert.strictEqual(eligJson.eligibleRows[0].certificateApproved, true);
    assert.strictEqual(eligJson.eligibleRows[0].progressCardApproved, false);

    // 5b. Detail view (JSON + HTML, originalQuestionId populate + deleted question snapshot fallback)
    const detailRes = await makeRequest(port, { path: `/admin/exam-results/exam/${resPass2._id}`, cookies });
    assert.strictEqual(detailRes.statusCode, 200);
    const detailJson = JSON.parse(detailRes.body);
    assert.strictEqual(detailJson.previousAttempts.length, 2, 'Previous attempts included');
    assert.strictEqual(detailJson.responses.length, 2);
    assert.strictEqual(detailJson.responses[0].studentAnswerDisplay, 'Answer One');
    assert.strictEqual(detailJson.responses[0].correctAnswerDisplay, 'Answer One');
    assert.strictEqual(detailJson.responses[1].questionText, 'Deleted Question Snapshot Text');

    const detailHtml = await makeRequest(port, {
      path: `/admin/exam-results/exam/${resPass2._id}`,
      cookies,
      headers: { Accept: 'text/html' },
    });
    assert.strictEqual(detailHtml.statusCode, 200);
    assert.ok(detailHtml.body.includes('id="adminSidebar"'), 'Detail HTML must include admin sidebar');
    assert.ok(detailHtml.body.includes('Deleted Question Snapshot Text'), 'Detail HTML must render snapshot question');
    assert.ok(detailHtml.body.includes('Attempt History'), 'Detail HTML must render attempt history');

    console.log('  ✔ All 11 Exam Results assertions passed!');
    console.log('\n🎉 ALL ADMIN EXAM RESULTS REGRESSION TESTS PASSED!');
  } finally {
    await LiveExaminationSession.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id].filter(Boolean) } });
    await CourseAssessmentProgress.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id].filter(Boolean) } });
    await ExamResponse.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id].filter(Boolean) } });
    await ExamResult.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id].filter(Boolean) } });
    await ExamAttempt.deleteMany({ studentId: { $in: [stuPass?._id, stuFail?._id].filter(Boolean) } });
    if (q1) await QuestionBank.deleteOne({ _id: q1._id });
    if (examTheory) await Examination.deleteOne({ _id: examTheory._id });
    if (examPrac) await Examination.deleteOne({ _id: examPrac._id });
    if (stuPass) await CertificateStudent.deleteOne({ _id: stuPass._id });
    if (stuFail) await CertificateStudent.deleteOne({ _id: stuFail._id });
    if (course) await Course.deleteOne({ _id: course._id });
    if (admin) await User.deleteOne({ _id: admin._id });
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
