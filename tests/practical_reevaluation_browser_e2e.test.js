process.env.NODE_ENV = 'test';
require('dotenv').config();
const assert = require('assert');
const http = require('http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { chromium } = require('playwright');

if (process.env.MONGO_URI) {
    process.env.MONGO_URI = process.env.MONGO_URI.replace(/\/[^/?]+(\?|$)/, '/maths_mantras_test_isolated$1');
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const emailService = require('../services/email.service');
const app = require('../app');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const LiveExaminationSession = require('../models/LiveExaminationSession');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const User = require('../models/User');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');

async function run() {
    console.log('\n=============================================================');
    console.log('🧪 RUNNING PRACTICAL RE-EVALUATION PLAYWRIGHT E2E TESTS');
    console.log('=============================================================\n');

    await mongoose.connect(process.env.MONGO_URI);

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let failCorrectionSmtp = true;
    let correctionEmailsSent = 0;
    const origCorrectionSend = emailService.sendPracticalCorrectionEmail;
    emailService.sendPracticalCorrectionEmail = async () => {
        if (failCorrectionSmtp) throw new Error('Mocked correction SMTP failure');
        correctionEmailsSent++;
        return { messageId: `corr-${correctionEmailsSent}` };
    };

    const origReleaseSend = emailService.sendCourseCompletionDocumentsEmail;
    let capturedDocUrl = '';
    emailService.sendCourseCompletionDocumentsEmail = async (payload) => {
        capturedDocUrl = payload.documentsUrl;
        return { messageId: 'rel-1' };
    };

    const adminUser = await User.findOne() || await User.create({
        name: 'Test Admin E2E',
        email: `testadmin_e2e_${Date.now()}@example.com`,
        password: 'password123',
        role: 'SUPER_ADMIN'
    });
    const token = jwt.sign({ id: adminUser._id, role: adminUser.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const cookieHeader = `mm_token=${token}`;

    const course = await Course.create({
        title: `Reeval E2E Course ${Date.now()}`,
        slug: `reeval-e2e-${Date.now()}`,
        description: 'Test',
        price: 100,
        passwordHash: 'test-hash'
    });

    const student = await CertificateStudent.create({
        fullName: 'Reeval E2E Student',
        email: `reeval_e2e_${Date.now()}@example.com`,
        phone: '9999999999',
        certificateNumber: `MM-E2E-${Date.now()}`,
        courseId: course._id,
        courseName: course.title,
        isActive: true
    });

    const exam = await Examination.create({
        title: 'Reeval E2E Practical',
        slug: `reeval-e2e-prac-${Date.now()}`,
        stage: 'practical',
        category: 'Practical',
        courseId: course._id,
        durationMinutes: 70,
        totalMarks: 30,
        passingMarks: 22.5,
        status: 'published',
        isActive: true
    });

    const attempt = await ExamAttempt.create({
        examinationId: exam._id,
        studentId: student._id,
        attemptNumber: 1,
        status: 'submitted',
        startedAt: new Date(Date.now() - 10000),
        submittedAt: new Date(),
        expiresAt: new Date(Date.now() + 60000)
    });

    await ExamResult.create({
        attemptId: attempt._id,
        examinationId: exam._id,
        studentId: student._id,
        attemptNumber: 1,
        obtainedMarks: 25,
        totalAvailableMarks: 30,
        percentage: 83.33,
        isPassed: true,
        resultStatus: 'finalized',
        finalizedAt: new Date(),
        feedback: 'Initial pass',
        evaluatedBy: adminUser._id
    });

    const liveSession = await LiveExaminationSession.create({
        studentId: student._id,
        courseId: course._id,
        scheduledAt: new Date(),
        attendanceStatus: 'present',
        marks: 42,
        passingMarks: 25,
        resultStatus: 'passed',
        feedback: 'Live passed'
    });

    const progress = await CourseAssessmentProgress.create({
        studentId: student._id,
        courseId: course._id,
        theoryStatus: 'passed',
        theoryMarks: 18,
        practicalStatus: 'passed',
        practicalAttemptId: attempt._id,
        practicalMarks: 25,
        liveStatus: 'passed',
        liveMarks: 42
    });

    const browser = await chromium.launch({ headless: true });

    try {
        // Release documents first to get a valid secure link
        const relRes = await fetch(`${baseUrl}/admin/certifications/${progress._id}/release`, {
            method: 'POST',
            headers: { Cookie: cookieHeader, Accept: 'application/json' }
        });
        assert.strictEqual(relRes.status, 200);
        assert.ok(capturedDocUrl.includes('/exams/documents/'), 'Should generate secure document link');
        const docToken = capturedDocUrl.split('/exams/documents/')[1];

        // Part 1: Playwright Admin Browser Workflow
        const context = await browser.newContext();
        await context.addCookies([{ name: 'mm_token', value: token, domain: '127.0.0.1', path: '/' }]);
        const page = await context.newPage();

        await page.goto(`${baseUrl}/admin/practical-submissions/${attempt._id}`, { waitUntil: 'networkidle' });
        const initialMarks = await page.inputValue('input[name="marks"]');
        const initialFeedback = await page.inputValue('textarea[name="feedback"]');
        assert.strictEqual(initialMarks, '25', 'Existing marks must be prefilled');
        assert.strictEqual(initialFeedback, 'Initial pass', 'Existing feedback must be prefilled');

        await page.fill('input[name="marks"]', '15');
        await page.fill('textarea[name="feedback"]', 'Revised fail');
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle' }),
            page.click('button[type="submit"]')
        ]);

        // Reopen and verify persisted values
        await page.goto(`${baseUrl}/admin/practical-submissions/${attempt._id}`, { waitUntil: 'networkidle' });
        const updatedMarks = await page.inputValue('input[name="marks"]');
        const updatedFeedback = await page.inputValue('textarea[name="feedback"]');
        assert.strictEqual(updatedMarks, '15', 'Revised marks must persist');
        assert.strictEqual(updatedFeedback, 'Revised fail', 'Revised feedback must persist');
        console.log('  ✔ Part 1 Passed (Playwright): Reopened finalized submission, edited 25 -> 15, and verified persistence.');

        // Part 2: Live history intact & document link blocked
        const savedResult = await ExamResult.findOne({ attemptId: attempt._id }).lean();
        assert.strictEqual(savedResult.evaluationHistory.length, 1);
        assert.strictEqual(savedResult.evaluationHistory[0].previousMarks, 25);
        assert.strictEqual(savedResult.evaluationHistory[0].revisedMarks, 15);
        assert.strictEqual(savedResult.practicalCorrectionEmail.status, 'failed');

        const savedLive = await LiveExaminationSession.findById(liveSession._id).lean();
        assert.strictEqual(savedLive.marks, 42, 'Historical Live marks must remain intact');

        const docPageRes = await fetch(`${baseUrl}/exams/documents/${docToken}`);
        assert.strictEqual(docPageRes.status, 403, 'Existing secure document link must be denied when Practical is failed');
        const certPdfRes = await fetch(`${baseUrl}/exams/documents/${docToken}/certificate-pdf`);
        assert.strictEqual(certPdfRes.status, 403, 'Certificate PDF download must be denied');
        const cardPdfRes = await fetch(`${baseUrl}/exams/documents/${docToken}/progress-card-pdf`);
        assert.strictEqual(cardPdfRes.status, 403, 'Progress Card PDF download must be denied');
        console.log('  ✔ Part 2 Passed: Live history preserved, certification locked, and secure document links denied (403).');

        // Part 3: Correction email retry & deduplication
        failCorrectionSmtp = false;
        const retry1 = await fetch(`${baseUrl}/admin/practical-submissions/${attempt._id}/retry-correction-email`, {
            method: 'POST',
            headers: { Cookie: cookieHeader, Accept: 'application/json' }
        });
        const retry1Data = await retry1.json();
        assert.strictEqual(retry1Data.emailStatus, 'sent');
        assert.strictEqual(correctionEmailsSent, 1);

        const retry2 = await fetch(`${baseUrl}/admin/practical-submissions/${attempt._id}/retry-correction-email`, {
            method: 'POST',
            headers: { Cookie: cookieHeader, Accept: 'application/json' }
        });
        const retry2Data = await retry2.json();
        assert.strictEqual(retry2Data.alreadySent, true);
        assert.strictEqual(correctionEmailsSent, 1, 'Repeated retry must not send duplicate email');
        console.log('  ✔ Part 3 Passed: Correction email retry succeeded and repeated retry did not duplicate.');

        console.log('\n🎉 ALL PRACTICAL RE-EVALUATION PLAYWRIGHT E2E TESTS PASSED!');
    } finally {
        await browser.close();
        emailService.sendPracticalCorrectionEmail = origCorrectionSend;
        emailService.sendCourseCompletionDocumentsEmail = origReleaseSend;
        await ExamResult.deleteMany({ attemptId: attempt._id });
        await ExamAttempt.deleteMany({ _id: attempt._id });
        await LiveExaminationSession.deleteMany({ _id: liveSession._id });
        await CourseAssessmentProgress.deleteMany({ _id: progress._id });
        await Examination.deleteMany({ _id: exam._id });
        await CertificateStudent.deleteMany({ _id: student._id });
        await Course.deleteMany({ _id: course._id });
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        if (app.locals?.sessionStore?.close) await app.locals.sessionStore.close();
        await mongoose.disconnect();
    }
}

run().catch(err => {
    console.error('❌ Test failed:', err);
    process.exitCode = 1;
});
