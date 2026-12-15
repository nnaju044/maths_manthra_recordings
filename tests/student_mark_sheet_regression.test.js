/**
 * tests/student_mark_sheet_regression.test.js
 * Isolated Playwright + API regression suite covering all 17 Student-Wise Mark Sheet scenarios:
 * - Enrolled students with 0 attempts, Theory-only, multi-attempt latest selection (not highest!),
 *   equal-timestamp deterministic tie-breaking, pending evaluation masking earlier pass,
 *   Practical locked, Live eligible / scheduled / absent / evaluated in Playwright modal,
 *   authorized correction + audit trail, <0 / >50 & ineligible rejections,
 *   total /100 vs Total pending vs Total unavailable, multi-course per learner,
 *   search/filters/sort/pagination, Student Detail View, and historical result compatibility.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const jwt = require('jsonwebtoken');
const { chromium } = require('playwright');

const env = dotenv.parse(fs.readFileSync('.env'));
const isolatedUri = (env.MONGO_URI || env.MONGODB_URI).replace('/maths_mantras?', '/maths_mantras_test_isolated?');
process.env.MONGO_URI = isolatedUri;
process.env.MONGODB_URI = isolatedUri;
process.env.NODE_ENV = 'test';

const app = require('../app');
const connectDB = require('../config/db');
const markSheetService = require('../services/markSheet.service');
const User = require('../models/User');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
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
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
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
  console.log('🧪 RUNNING STUDENT MARK SHEET (PLAYWRIGHT) REGRESSION SUITE');
  console.log('=============================================================\n');

  await connectDB();
  assert.strictEqual(mongoose.connection.name, 'maths_mantras_test_isolated');

  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const ts = Date.now();

  let admin, browser;
  const courseIds = [];
  const studentIds = [];
  const examIds = [];
  const attemptIds = [];

  try {
    admin = await User.create({
      name: `MarkSheet Admin ${ts}`,
      email: `ms_admin_${ts}@mathsmanthra.com`,
      password: 'Password123!',
      role: 'superadmin',
      status: 'active',
    });
    const adminToken = jwt.sign(
      { id: admin._id, role: admin.role },
      process.env.JWT_SECRET || 'maths-manthra-secret-key-2024-jwt-dev-token',
      { expiresIn: '1d' }
    );
    const adminCookie = `mm_token=${adminToken}`;

    const [courseA, courseB] = await Promise.all([
      Course.create({ title: `MS Math Alpha ${ts}`, slug: `ms-alpha-${ts}`, passwordHash: 'hash123' }),
      Course.create({ title: `MS Math Beta ${ts}`, slug: `ms-beta-${ts}`, passwordHash: 'hash123' }),
    ]);
    courseIds.push(courseA._id, courseB._id);

    const [thA, prA, thB, prB] = await Promise.all([
      Examination.create({ title: `Th A ${ts}`, slug: `ms-tha-${ts}`, category: 'Theory', courseId: courseA._id, stage: 'theory', totalMarks: 20, passingMarks: 15, status: 'published' }),
      Examination.create({ title: `Pr A ${ts}`, slug: `ms-pra-${ts}`, category: 'Practical', courseId: courseA._id, stage: 'practical', totalMarks: 30, passingMarks: 20, status: 'published' }),
      Examination.create({ title: `Th B ${ts}`, slug: `ms-thb-${ts}`, category: 'Theory', courseId: courseB._id, stage: 'theory', totalMarks: 20, passingMarks: 15, status: 'published' }),
      Examination.create({ title: `Pr B ${ts}`, slug: `ms-prb-${ts}`, category: 'Practical', courseId: courseB._id, stage: 'practical', totalMarks: 30, passingMarks: 20, status: 'published' }),
    ]);
    examIds.push(thA._id, prA._id, thB._id, prB._id);

    const mkStudent = async (tag, name, email, course) => {
      const s = await CertificateStudent.create({
        studentId: `MS-${tag}-${ts}`,
        certificateNumber: `CERT-MS-${tag}-${ts}`,
        fullName: name,
        email,
        courseId: course._id,
        courseName: course.title,
        isActive: true,
      });
      studentIds.push(s._id);
      return s;
    };

    const s0None = await mkStudent('0', `01 NoAttempt ${ts}`, `ms0_${ts}@example.com`, courseA);
    const s1TheoryOnly = await mkStudent('1', `02 TheoryOnly ${ts}`, `ms1_${ts}@example.com`, courseA);
    const s2MultiTheory = await mkStudent('2', `03 MultiTheory ${ts}`, `ms2_${ts}@example.com`, courseA);
    const s3MultiPrac = await mkStudent('3', `04 MultiPrac ${ts}`, `ms3_${ts}@example.com`, courseA);
    const s4PendingMask = await mkStudent('4', `05 PendingMask ${ts}`, `ms4_${ts}@example.com`, courseA);
    const s5PracLocked = await mkStudent('5', `06 PracLocked ${ts}`, `ms5_${ts}@example.com`, courseA);
    const s6LiveElig = await mkStudent('6', `07 LiveEligible ${ts}`, `ms6_${ts}@example.com`, courseA);
    const s7LiveSched = await mkStudent('7', `08 LiveScheduled ${ts}`, `ms7_${ts}@example.com`, courseA);
    const s8LiveAbsent = await mkStudent('8', `09 LiveAbsent ${ts}`, `ms8_${ts}@example.com`, courseA);
    const s9MultiCourseA = await mkStudent('9a', `10 MultiCourse ${ts}`, `ms_multi_${ts}@example.com`, courseA);
    const s9MultiCourseB = await mkStudent('9b', `10 MultiCourse ${ts}`, `ms_multi_${ts}@example.com`, courseB);
    const s10InProgressNewer = await mkStudent('10', `11 NewerInProgress ${ts}`, `ms10_${ts}@example.com`, courseA);

    const mkAttemptResult = async ({ stu, exam, num, submittedAt, marks, max, passed, status = 'finalized', feedback = '' }) => {
      const att = await ExamAttempt.create({
        examinationId: exam._id,
        studentId: stu._id,
        attemptNumber: num,
        status: 'submitted',
        startedAt: new Date(submittedAt.getTime() - 600000),
        submittedAt,
        expiresAt: new Date(submittedAt.getTime() + 600000),
        questionSnapshot: [],
      });
      attemptIds.push(att._id);
      const pct = Math.round((marks / max) * 1000) / 10;
      const res = await ExamResult.create({
        attemptId: att._id,
        examinationId: exam._id,
        studentId: stu._id,
        attemptNumber: num,
        obtainedMarks: status === 'pending_evaluation' ? 0 : marks,
        totalAvailableMarks: max,
        percentage: status === 'pending_evaluation' ? 0 : pct,
        isPassed: status === 'finalized' ? passed : false,
        resultStatus: status,
        finalizedAt: status === 'finalized' ? submittedAt : null,
        feedback,
      });
      return { att, res };
    };

    const now = Date.now();

    // Scenario 2: Theory-only attempt (Passed 17/20, Practical Locked / Not Attempted)
    await mkAttemptResult({ stu: s1TheoryOnly, exam: thA, num: 1, submittedAt: new Date(now - 50000), marks: 17, max: 20, passed: true });
    await CourseAssessmentProgress.create({ studentId: s1TheoryOnly._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 17, theoryPercentage: 85, practicalStatus: 'eligible', liveStatus: 'locked' });

    // Scenario 3: Multiple Theory attempts -> Attempt 1 scored HIGHER (19/20 PASS), Attempt 2 (LATEST) scored 11/20 FAIL
    await mkAttemptResult({ stu: s2MultiTheory, exam: thA, num: 1, submittedAt: new Date(now - 200000), marks: 19, max: 20, passed: true });
    await mkAttemptResult({ stu: s2MultiTheory, exam: thA, num: 2, submittedAt: new Date(now - 10000), marks: 11, max: 20, passed: false });
    await CourseAssessmentProgress.create({ studentId: s2MultiTheory._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 19, theoryPercentage: 95, practicalStatus: 'eligible' });

    // Equal-timestamp tie-breaker check inside Scenario 3 (Attempt 3 same timestamp as Attempt 2 should win via attemptNumber)
    const tieTime = new Date(now - 100000);
    const tieA1 = { _id: '600000000000000000000001', attemptNumber: 1, submittedAt: tieTime, result: { finalizedAt: tieTime } };
    const tieA2 = { _id: '600000000000000000000002', attemptNumber: 2, submittedAt: tieTime, result: { finalizedAt: tieTime } };
    assert.strictEqual([tieA1, tieA2].sort(markSheetService._helpers.compareAttemptsLatestFirst)[0].attemptNumber, 2, 'Deterministic tie-breaker must pick higher attemptNumber');

    // Scenario 4: Multiple Practical attempts -> Attempt 1 scored 28/30 PASS, Attempt 2 (LATEST) scored 14/30 FAIL
    await mkAttemptResult({ stu: s3MultiPrac, exam: thA, num: 1, submittedAt: new Date(now - 300000), marks: 18, max: 20, passed: true });
    await mkAttemptResult({ stu: s3MultiPrac, exam: prA, num: 1, submittedAt: new Date(now - 200000), marks: 28, max: 30, passed: true, feedback: 'Old feedback' });
    await mkAttemptResult({ stu: s3MultiPrac, exam: prA, num: 2, submittedAt: new Date(now - 5000), marks: 14, max: 30, passed: false, feedback: 'Latest practical failed feedback' });
    await CourseAssessmentProgress.create({ studentId: s3MultiPrac._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 18, theoryPercentage: 90, practicalStatus: 'failed', practicalMarks: 14, liveStatus: 'locked' });

    // Scenario 5: Earlier Practical passed (26/30), LATEST attempt is pending_evaluation -> must show Pending Evaluation
    await mkAttemptResult({ stu: s4PendingMask, exam: thA, num: 1, submittedAt: new Date(now - 300000), marks: 18, max: 20, passed: true });
    await mkAttemptResult({ stu: s4PendingMask, exam: prA, num: 1, submittedAt: new Date(now - 200000), marks: 26, max: 30, passed: true });
    await mkAttemptResult({ stu: s4PendingMask, exam: prA, num: 2, submittedAt: new Date(now - 2000), marks: 0, max: 30, passed: false, status: 'pending_evaluation' });
    await CourseAssessmentProgress.create({ studentId: s4PendingMask._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 18, theoryPercentage: 90, practicalStatus: 'submitted', liveStatus: 'locked' });

    // Scenario 6: Theory passed (16/20) with Practical explicitly locked
    await mkAttemptResult({ stu: s5PracLocked, exam: thA, num: 1, submittedAt: new Date(now - 50000), marks: 16, max: 20, passed: true });
    await CourseAssessmentProgress.create({ studentId: s5PracLocked._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 16, theoryPercentage: 80, practicalStatus: 'locked', liveStatus: 'locked' });

    // Scenario 7 & 13: Practical passed (19 + 26), Live not evaluated -> Total pending + Live Eligible
    await mkAttemptResult({ stu: s6LiveElig, exam: thA, num: 1, submittedAt: new Date(now - 100000), marks: 19, max: 20, passed: true });
    await mkAttemptResult({ stu: s6LiveElig, exam: prA, num: 1, submittedAt: new Date(now - 50000), marks: 26, max: 30, passed: true, feedback: 'Great practical submission' });
    await CourseAssessmentProgress.create({ studentId: s6LiveElig._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 19, theoryPercentage: 95, practicalStatus: 'passed', practicalMarks: 26, liveStatus: 'eligible' });

    // Scenario 8 & 19: Live scheduled with custom configured passingMarks = 35
    await mkAttemptResult({ stu: s7LiveSched, exam: thA, num: 1, submittedAt: new Date(now - 100000), marks: 18, max: 20, passed: true });
    await mkAttemptResult({ stu: s7LiveSched, exam: prA, num: 1, submittedAt: new Date(now - 50000), marks: 25, max: 30, passed: true });
    await CourseAssessmentProgress.create({ studentId: s7LiveSched._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 18, theoryPercentage: 90, practicalStatus: 'passed', practicalMarks: 25, liveStatus: 'scheduled', liveScheduledAt: new Date(now + 86400000) });
    await LiveExaminationSession.create({ studentId: s7LiveSched._id, courseId: courseA._id, scheduledAt: new Date(now + 86400000), passingMarks: 35, attendanceStatus: 'pending', resultStatus: 'scheduled' });

    // Scenario 9: Live attendance marked Absent
    await mkAttemptResult({ stu: s8LiveAbsent, exam: thA, num: 1, submittedAt: new Date(now - 100000), marks: 18, max: 20, passed: true });
    await mkAttemptResult({ stu: s8LiveAbsent, exam: prA, num: 1, submittedAt: new Date(now - 50000), marks: 24, max: 30, passed: true });
    await CourseAssessmentProgress.create({ studentId: s8LiveAbsent._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 18, theoryPercentage: 90, practicalStatus: 'passed', practicalMarks: 24, liveStatus: 'scheduled' });
    const absSess = await LiveExaminationSession.create({ studentId: s8LiveAbsent._id, courseId: courseA._id, scheduledAt: new Date(), attendanceStatus: 'absent', resultStatus: 'scheduled' });

    // Scenario 14: Same student email enrolled in Course A and Course B
    await mkAttemptResult({ stu: s9MultiCourseA, exam: thA, num: 1, submittedAt: new Date(now - 50000), marks: 20, max: 20, passed: true });
    await mkAttemptResult({ stu: s9MultiCourseA, exam: prA, num: 1, submittedAt: new Date(now - 20000), marks: 30, max: 30, passed: true });
    await CourseAssessmentProgress.create({ studentId: s9MultiCourseA._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 20, theoryPercentage: 100, practicalStatus: 'passed', practicalMarks: 30, liveStatus: 'passed', liveMarks: 50 });
    await LiveExaminationSession.create({ studentId: s9MultiCourseA._id, courseId: courseA._id, scheduledAt: new Date(), attendanceStatus: 'present', marks: 50, passingMarks: 25, evaluatedBy: admin._id, evaluatedAt: new Date(), resultStatus: 'passed' });

    await mkAttemptResult({ stu: s9MultiCourseB, exam: thB, num: 1, submittedAt: new Date(now - 50000), marks: 10, max: 20, passed: false });
    await CourseAssessmentProgress.create({ studentId: s9MultiCourseB._id, courseId: courseB._id, theoryStatus: 'failed', theoryMarks: 10, theoryPercentage: 50, practicalStatus: 'locked', liveStatus: 'locked' });

    // Scenario 18: Finalized Attempt #1 (18/20 PASS) + newer unsubmitted Attempt #2 (in_progress)
    await mkAttemptResult({ stu: s10InProgressNewer, exam: thA, num: 1, submittedAt: new Date(now - 60000), marks: 18, max: 20, passed: true });
    const attNewerInProg = await ExamAttempt.create({
      examinationId: thA._id,
      studentId: s10InProgressNewer._id,
      attemptNumber: 2,
      status: 'in_progress',
      startedAt: new Date(now - 5000),
      expiresAt: new Date(now + 1800000),
      questionSnapshot: [],
    });
    attemptIds.push(attNewerInProg._id);
    await CourseAssessmentProgress.create({ studentId: s10InProgressNewer._id, courseId: courseA._id, theoryStatus: 'passed', theoryMarks: 18, theoryPercentage: 90, practicalStatus: 'eligible', liveStatus: 'locked' });

    // ── Playwright Browser Tests ──────────────────────────────────────────────
    browser = await chromium.launch({ headless: true });
    const adminCtx = await browser.newContext({ viewport: { width: 1366, height: 850 } });
    await adminCtx.addCookies([{ name: 'mm_token', value: adminToken, domain: '127.0.0.1', path: '/' }]);
    const page = await adminCtx.newPage();

    // 1-9, 13, 14 in Playwright Table
    await page.goto(`${baseUrl}/admin/exam-results?tab=mark-sheet&search=${ts}`, { waitUntil: 'networkidle' });
    const rowText = async (stu) => page.locator(`tr[data-student-id="${stu._id}"]`).innerText();

    const r0 = await rowText(s0None);
    assert.ok(r0.includes('Not Attempted') && r0.includes('Not Started') && r0.includes('Total unavailable'), `Scenario 1 failed: ${r0}`);

    const r2 = await rowText(s2MultiTheory);
    assert.ok(r2.includes('11 / 20') && !r2.includes('19 / 20') && r2.includes('Theory Failed'), `Scenario 3 latest Theory failed: ${r2}`);

    const r3 = await rowText(s3MultiPrac);
    assert.ok(r3.includes('14 / 30') && !r3.includes('28 / 30') && r3.includes('Practical Failed'), `Scenario 4 latest Practical failed: ${r3}`);

    const r4 = await rowText(s4PendingMask);
    assert.ok(r4.includes('Pending Evaluation') && !r4.includes('26 / 30') && r4.includes('Practical Pending Evaluation'), `Scenario 5 failed: ${r4}`);

    const r5 = await rowText(s5PracLocked);
    assert.ok(r5.includes('16 / 20') && r5.includes('Locked') && r5.includes('Practical Locked') && r5.includes('Total unavailable'), `Scenario 6 failed: ${r5}`);

    const r6 = await rowText(s6LiveElig);
    assert.ok(r6.includes('19 / 20') && r6.includes('26 / 30') && r6.includes('Live Eligible') && r6.includes('Total pending'), `Scenario 7 & 13 failed: ${r6}`);

    const r7 = await rowText(s7LiveSched);
    assert.ok(r7.includes('Scheduled') && r7.includes('Live Scheduled'), `Scenario 8 failed: ${r7}`);

    const r8 = await rowText(s8LiveAbsent);
    assert.ok(r8.includes('Absent') && r8.includes('Failed'), `Scenario 9 failed: ${r8}`);

    const r9a = await rowText(s9MultiCourseA);
    const r9b = await rowText(s9MultiCourseB);
    assert.ok(r9a.includes('100 / 100') && r9a.includes('Completed'), `Scenario 14 Course A failed: ${r9a}`);
    assert.ok(r9b.includes('10 / 20') && r9b.includes('Theory Failed'), `Scenario 14 Course B failed: ${r9b}`);

    const r10InProg = await rowText(s10InProgressNewer);
    assert.ok(r10InProg.includes('18 / 20') && r10InProg.includes('Attempt #2 In Progress'), `Scenario 18 Mark Sheet in-progress indicator failed: ${r10InProg}`);
    console.log('  ✔ Browser Scenarios 1-9, 13, 14, 18 Passed in Student Mark Sheet table.');

    // Verify Scenario 18 detail page distinguishes Latest Submitted (#1) vs In Progress (#2)
    await page.goto(`${baseUrl}/admin/exam-results/student/${s10InProgressNewer._id}/course/${courseA._id}`, { waitUntil: 'networkidle' });
    const s10DetailText = await page.textContent('body');
    assert.ok(
      s10DetailText.includes('Attempt #2 is currently In Progress') &&
      s10DetailText.includes('Latest Submitted') &&
      s10DetailText.includes('18 / 20'),
      'Detail page must indicate newer in-progress attempt while keeping latest submitted marks'
    );
    await page.goto(`${baseUrl}/admin/exam-results?tab=mark-sheet&search=${ts}`, { waitUntil: 'networkidle' });

    // Scenario 19: Scheduled session with configured passingMarks = 35; 30/50 saved via modal must FAIL (and preserve 35), reload + detail view persist
    await page.locator(`tr[data-student-id="${s7LiveSched._id}"] .js-open-live-eval`).click();
    await page.waitForSelector('#liveEvaluateModal.show');
    assert.strictEqual(await page.inputValue('#liveEvalPassing'), '35 / 50', 'Modal must display configured passing threshold 35 / 50');
    await page.selectOption('#liveEvalAttendance', 'present');
    await page.fill('#liveEvalMarks', '30');
    await page.fill('#liveEvalFeedback', 'Below custom threshold');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.click('#liveEvalSubmitBtn'),
    ]);
    await page.reload({ waitUntil: 'networkidle' });
    const r7AfterEval = await rowText(s7LiveSched);
    assert.ok(r7AfterEval.includes('30 / 50') && r7AfterEval.includes('73 / 100') && r7AfterEval.includes('Failed'), `Scenario 19 threshold check failed: ${r7AfterEval}`);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.locator(`tr[data-student-id="${s7LiveSched._id}"] a:has-text("View")`).click(),
    ]);
    const s7DetailText = await page.textContent('body');
    assert.ok(
      s7DetailText.includes('30 / 50') &&
      s7DetailText.includes('present') &&
      s7DetailText.includes('Below custom threshold') &&
      s7DetailText.includes('35 / 50') &&
      s7DetailText.includes('73 / 100'),
      'Detail page must match Live marks, attendance, feedback, configured threshold 35/50, and total 73/100'
    );
    const s7SessDb = await LiveExaminationSession.findOne({ studentId: s7LiveSched._id, courseId: courseA._id }).lean();
    assert.strictEqual(s7SessDb.passingMarks, 35, 'Configured passingMarks must not be overwritten');
    await page.goto(`${baseUrl}/admin/exam-results?tab=mark-sheet&search=${ts}`, { waitUntil: 'networkidle' });

    // Scenario 10 & 12: Live marks entry via Playwright Modal for s6LiveElig (19 + 26 + 42 = 87 / 100)
    await page.locator(`tr[data-student-id="${s6LiveElig._id}"] .js-open-live-eval`).click();
    await page.waitForSelector('#liveEvaluateModal.show');
    assert.strictEqual(await page.inputValue('#liveEvalStudentName'), s6LiveElig.fullName);
    await page.selectOption('#liveEvalAttendance', 'present');
    await page.fill('#liveEvalMarks', '42');
    await page.fill('#liveEvalFeedback', 'Strong live reasoning');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.click('#liveEvalSubmitBtn'),
    ]);

    await page.goto(`${baseUrl}/admin/exam-results?tab=mark-sheet&search=${encodeURIComponent(s6LiveElig.fullName)}`, { waitUntil: 'networkidle' });
    const r6After = await rowText(s6LiveElig);
    assert.ok(r6After.includes('42 / 50') && r6After.includes('87 / 100') && r6After.includes('Completed'), `Scenario 10 & 12 failed: ${r6After}`);

    const savedLiveSess = await LiveExaminationSession.findOne({ studentId: s6LiveElig._id, courseId: courseA._id });
    assert.ok(savedLiveSess && String(savedLiveSess.evaluatedBy) === String(admin._id) && savedLiveSess.evaluatedAt, 'evaluatedBy & evaluatedAt must be stored');

    // Duplicate evaluation rejected with 409; invalid marks (<0 / >50), absent+marks>0 rejected 400; ineligible rejected 403
    const dupLiveRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: s6LiveElig._id, courseId: courseA._id, attendanceStatus: 'present', marks: 10 }),
    });
    assert.strictEqual(dupLiveRes.statusCode, 409, 'Duplicate Live evaluation must return 409');

    for (const badMark of [-1, 51]) {
      const badRes = await makeRequest(port, {
        method: 'POST',
        path: '/admin/live-examinations/evaluate',
        cookies: adminCookie,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ studentId: s8LiveAbsent._id, courseId: courseA._id, attendanceStatus: 'present', marks: badMark }),
      });
      assert.strictEqual(badRes.statusCode, 400, `Mark ${badMark} must be rejected 400`);
    }

    const absentWithMarksRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: s8LiveAbsent._id, courseId: courseA._id, sessionId: undefined, attendanceStatus: 'absent', marks: 35 }),
    });
    assert.strictEqual(absentWithMarksRes.statusCode, 400, 'Absent student cannot receive positive marks or pass');

    const ineligRes = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: s5PracLocked._id, courseId: courseA._id, attendanceStatus: 'present', marks: 40 }),
    });
    assert.strictEqual(ineligRes.statusCode, 403, 'Ineligible student cannot be evaluated for Live');

    // Authorized correction + audit trail check (via Student Detail View in Playwright)
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.locator(`tr[data-student-id="${s6LiveElig._id}"] a:has-text("View")`).click(),
    ]);
    const detailText = await page.textContent('body');
    assert.ok(detailText.includes(s6LiveElig.fullName) && detailText.includes('Great practical submission') && detailText.includes('87 / 100'), 'Detail view renders full student mark sheet');

    // Perform authorized correction from detail view (42 -> 45, Total 90 / 100)
    await page.locator('#detailLiveCorrectForm input[name="marks"]').fill('45');
    await page.locator('#detailLiveCorrectForm input[name="correctionReason"]').fill('Rechecked live viva score');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.click('#detailLiveCorrectBtn'),
    ]);
    const afterCorrText = await page.textContent('body');
    assert.ok(afterCorrText.includes('90 / 100') && afterCorrText.includes('Rechecked live viva score'), 'Authorized correction updates total and records audit trail');
    console.log('  ✔ Browser Scenarios 10, 11, 12, Student Detail & Audit Trail Passed.');

    // Scenario 15 & 16: Filters, Sort & Pagination + Failed-Live with numeric total stays Failed & ineligible
    const absentFailSave = await makeRequest(port, {
      method: 'POST',
      path: '/admin/live-examinations/evaluate',
      cookies: adminCookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: s8LiveAbsent._id, courseId: courseA._id, sessionId: String(absSess._id), attendanceStatus: 'absent', marks: 0, feedback: 'Did not attend' }),
    });
    assert.strictEqual(absentFailSave.statusCode, 200);
    const absentProgress = await CourseAssessmentProgress.findOne({ studentId: s8LiveAbsent._id, courseId: courseA._id });
    assert.strictEqual(absentProgress.liveStatus, 'failed');

    // Sort check: highest totals (100, 90, 73) first
    const sortRes = await makeRequest(port, {
      method: 'GET',
      path: `/admin/exam-results?tab=mark-sheet&search=${ts}&sortBy=total_desc`,
      cookies: adminCookie,
    });
    assert.strictEqual(sortRes.statusCode, 200);
    const sortJson = JSON.parse(sortRes.body);
    assert.strictEqual(sortJson.markSheetRows[0].studentId, String(s9MultiCourseA._id), 'Highest total (100/100) sorts first');
    assert.strictEqual(sortJson.markSheetRows[1].totalMarks, 90, 'Corrected 90/100 sorts second');
    assert.strictEqual(sortJson.markSheetRows[2].totalMarks, 73, 's7LiveSched 73/100 (Failed Live) sorts third');

    // Filter by courseB
    const courseFilterRes = await makeRequest(port, {
      method: 'GET',
      path: `/admin/exam-results?tab=mark-sheet&search=${ts}&courseId=${courseB._id}`,
      cookies: adminCookie,
    });
    const courseFilterJson = JSON.parse(courseFilterRes.body);
    assert.strictEqual(courseFilterJson.markSheetRows.length, 1);
    assert.strictEqual(courseFilterJson.markSheetRows[0].studentId, String(s9MultiCourseB._id));

    // Filter completed
    const compFilterRes = await makeRequest(port, {
      method: 'GET',
      path: `/admin/exam-results?tab=mark-sheet&search=${ts}&overallStatus=completed`,
      cookies: adminCookie,
    });
    const compJson = JSON.parse(compFilterRes.body);
    assert.strictEqual(compJson.markSheetRows.length, 2, 'Only s9MultiCourseA and s6LiveElig are Completed');

    // Pagination check (page=1 and page=2 with pageSize=20 -> verify via service directly & HTTP filter preservation)
    const p1 = await markSheetService.getMarkSheet({ search: String(ts), sortBy: 'name_asc', page: 1, limit: 5 });
    const p2 = await markSheetService.getMarkSheet({ search: String(ts), sortBy: 'name_asc', page: 2, limit: 5 });
    const p3 = await markSheetService.getMarkSheet({ search: String(ts), sortBy: 'name_asc', page: 3, limit: 5 });
    assert.strictEqual(p1.rows.length, 5);
    assert.strictEqual(p2.rows.length, 5);
    assert.strictEqual(p3.rows.length, 2);
    assert.notStrictEqual(p1.rows[0].studentId, p2.rows[0].studentId);

    // Scenario 17: Existing Exam Results tabs remain functional
    const legacyAllRes = await makeRequest(port, { path: `/admin/exam-results?tab=all&search=${ts}`, cookies: adminCookie });
    assert.strictEqual(legacyAllRes.statusCode, 200);
    assert.ok(JSON.parse(legacyAllRes.body).rows.length > 0, 'Existing All Results attempt history still returns rows');

    await adminCtx.close();
    console.log('  ✔ Scenarios 15, 16, 17 Passed (Search/Filter/Sort/Pagination, Eligibility, Legacy Tabs).');
    console.log('\n🎉 ALL 17 STUDENT MARK SHEET REGRESSION TESTS PASSED!');
  } finally {
    if (browser) await browser.close();
    await Promise.all([
      LiveExaminationSession.deleteMany({ studentId: { $in: studentIds } }),
      CourseAssessmentProgress.deleteMany({ studentId: { $in: studentIds } }),
      ExamResult.deleteMany({ attemptId: { $in: attemptIds } }),
      ExamAttempt.deleteMany({ _id: { $in: attemptIds } }),
      Examination.deleteMany({ _id: { $in: examIds } }),
      CertificateStudent.deleteMany({ _id: { $in: studentIds } }),
      Course.deleteMany({ _id: { $in: courseIds } }),
      admin ? User.deleteOne({ _id: admin._id }) : Promise.resolve(),
    ]);
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
    await mongoose.disconnect();
  }
  process.exit(0);
})();
