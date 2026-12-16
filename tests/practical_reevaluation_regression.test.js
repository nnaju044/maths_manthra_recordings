process.env.NODE_ENV = 'test';
require('dotenv').config();
const assert = require('assert');
const http = require('http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

if (process.env.MONGO_URI) {
    process.env.MONGO_URI = process.env.MONGO_URI.replace(/\/[^/?]+(\?|$)/, '/maths_mantras_test_isolated$1');
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const practicalNotificationService = require('../services/practicalNotification.service');
const app = require('../app');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const User = require('../models/User');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');

async function run() {
    console.log('\n=============================================================');
    console.log('🧪 RUNNING PRACTICAL RE-EVALUATION REGRESSION TESTS');
    console.log('=============================================================\n');

    await mongoose.connect(process.env.MONGO_URI);

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let emailDispatchCount = 0;
    const origDispatch = practicalNotificationService.dispatchPracticalPassEmail;
    practicalNotificationService.dispatchPracticalPassEmail = async () => {
        emailDispatchCount++;
        return { attempted: true, sent: true, status: 'sent' };
    };

    const adminUser = await User.findOne() || await User.create({
        name: 'Test Admin Reeval',
        email: `testadmin_reeval_${Date.now()}@example.com`,
        password: 'password123',
        role: 'SUPER_ADMIN'
    });
    const token = jwt.sign({ id: adminUser._id, role: adminUser.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const cookie = `mm_token=${token}`;

    const course = await Course.create({
        title: `Practical Reeval Course ${Date.now()}`,
        slug: `practical-reeval-${Date.now()}`,
        description: 'Test',
        price: 100,
        passwordHash: 'test-hash'
    });

    const student = await CertificateStudent.create({
        fullName: 'Practical Reeval Student',
        email: `preeval_student_${Date.now()}@example.com`,
        phone: '9999999999',
        certificateNumber: `MM-PREEVAL-${Date.now()}`,
        courseId: course._id,
        courseName: course.title,
        isActive: true
    });

    const exam = await Examination.create({
        title: 'Practical Reeval Exam',
        slug: `practical-reeval-exam-${Date.now()}`,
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

    await CourseAssessmentProgress.create({
        studentId: student._id,
        courseId: course._id,
        theoryStatus: 'passed',
        practicalStatus: 'submitted',
        liveStatus: 'locked'
    });

    try {
        // 1. Invalid marks (> 30 or < 0) rejected
        for (const badMarks of [31, -1]) {
            const badRes = await fetch(`${baseUrl}/admin/practical-submissions/${attempt._id}/evaluate`, {
                method: 'POST',
                headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ marks: badMarks, feedback: 'Invalid' })
            });
            assert.strictEqual(badRes.status, 400, `Marks ${badMarks} should be rejected with 400`);
        }
        console.log('  ✔ Test 1 Passed: Marks > 30 and < 0 rejected (400).');

        // 2. First-time evaluation: 20/30 (FAIL under 22.5 threshold)
        const eval1 = await fetch(`${baseUrl}/admin/practical-submissions/${attempt._id}/evaluate`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ marks: 20, feedback: 'Needs improvement' })
        });
        assert.strictEqual(eval1.status, 200);
        const res1 = await ExamResult.findOne({ attemptId: attempt._id }).lean();
        assert.strictEqual(res1.obtainedMarks, 20);
        assert.strictEqual(res1.isPassed, false);
        assert.strictEqual(emailDispatchCount, 0);
        let prog = await CourseAssessmentProgress.findOne({ studentId: student._id, courseId: course._id }).lean();
        assert.strictEqual(prog.practicalStatus, 'failed');
        assert.strictEqual(prog.liveStatus, 'locked');
        console.log('  ✔ Test 2 Passed: First-time evaluation 20/30 = FAIL, Live locked.');

        // 3. Re-evaluate: 20 -> 25 (FAIL -> PASS, unlocks Live, records history, sends email)
        const eval2 = await fetch(`${baseUrl}/admin/practical-submissions/${attempt._id}/evaluate`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ marks: 25, feedback: 'Good work' })
        });
        assert.strictEqual(eval2.status, 200);
        const res2 = await ExamResult.findOne({ attemptId: attempt._id }).lean();
        assert.strictEqual(res2.obtainedMarks, 25);
        assert.strictEqual(res2.isPassed, true);
        assert.strictEqual(res2.evaluationHistory.length, 1);
        assert.strictEqual(res2.evaluationHistory[0].previousMarks, 20);
        assert.strictEqual(res2.evaluationHistory[0].revisedMarks, 25);
        assert.strictEqual(emailDispatchCount, 1);
        prog = await CourseAssessmentProgress.findOne({ studentId: student._id, courseId: course._id }).lean();
        assert.strictEqual(prog.practicalStatus, 'passed');
        assert.strictEqual(prog.liveStatus, 'eligible');
        console.log('  ✔ Test 3 Passed: Re-evaluation 20 -> 25 = PASS, Live unlocked, history & email recorded.');

        // 4. Re-submit unchanged marks & feedback -> no duplicate notification or history
        const evalSame = await fetch(`${baseUrl}/admin/practical-submissions/${attempt._id}/evaluate`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ marks: 25, feedback: 'Good work' })
        });
        assert.strictEqual(evalSame.status, 200);
        const resSame = await ExamResult.findOne({ attemptId: attempt._id }).lean();
        assert.strictEqual(resSame.evaluationHistory.length, 1, 'Unchanged re-evaluation should not add history');
        assert.strictEqual(emailDispatchCount, 1, 'Unchanged re-evaluation should not send duplicate email');
        console.log('  ✔ Test 4 Passed: Unchanged re-evaluation does not duplicate email or history.');

        // 5. Re-evaluate: 25 -> 15 (PASS -> FAIL, revokes Live eligibility)
        const eval3 = await fetch(`${baseUrl}/admin/practical-submissions/${attempt._id}/evaluate`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ marks: 15, feedback: 'Score corrected' })
        });
        assert.strictEqual(eval3.status, 200);
        const res3 = await ExamResult.findOne({ attemptId: attempt._id }).lean();
        assert.strictEqual(res3.obtainedMarks, 15);
        assert.strictEqual(res3.isPassed, false);
        assert.strictEqual(res3.evaluationHistory.length, 2);
        prog = await CourseAssessmentProgress.findOne({ studentId: student._id, courseId: course._id }).lean();
        assert.strictEqual(prog.practicalStatus, 'failed');
        assert.strictEqual(prog.liveStatus, 'locked');
        console.log('  ✔ Test 5 Passed: Re-evaluation 25 -> 15 = FAIL, Live eligibility revoked, history preserved.');

        console.log('\n🎉 ALL PRACTICAL RE-EVALUATION REGRESSION TESTS PASSED!');
    } finally {
        practicalNotificationService.dispatchPracticalPassEmail = origDispatch;
        await ExamResult.deleteMany({ attemptId: attempt._id });
        await ExamAttempt.deleteMany({ _id: attempt._id });
        await CourseAssessmentProgress.deleteMany({ studentId: student._id, courseId: course._id });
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
