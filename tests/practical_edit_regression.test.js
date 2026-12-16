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

const app = require('../app');
const Examination = require('../models/Examination');
const QuestionBank = require('../models/QuestionBank');
const ExamAttempt = require('../models/ExamAttempt');
const User = require('../models/User');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');

async function run() {
    console.log('\n=============================================================');
    console.log('🧪 RUNNING PRACTICAL EXAMINATION EDIT REGRESSION TESTS');
    console.log('=============================================================\n');

    await mongoose.connect(process.env.MONGO_URI);

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const adminUser = await User.findOne() || await User.create({
        name: 'Test Admin Practical Edit',
        email: `testadmin_pedit_${Date.now()}@example.com`,
        password: 'password123',
        role: 'SUPER_ADMIN'
    });

    const token = jwt.sign({ id: adminUser._id, role: adminUser.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const cookie = `mm_token=${token}`;

    const course = await Course.create({
        title: `Practical Edit Course ${Date.now()}`,
        slug: `practical-edit-course-${Date.now()}`,
        description: 'Test',
        price: 100,
        passwordHash: 'test-hash'
    });

    const student = await CertificateStudent.create({
        fullName: 'Practical Edit Student',
        email: `pedit_student_${Date.now()}@example.com`,
        phone: '9999999999',
        certificateNumber: `MM-PEDIT-${Date.now()}`,
        courseId: course._id,
        courseName: course.title,
        isActive: true
    });

    const q1 = await QuestionBank.create({
        questionText: 'Practical Q1',
        questionType: 'descriptive',
        category: 'Practical',
        marks: 15,
        isActive: true
    });

    const q2 = await QuestionBank.create({
        questionText: 'Practical Q2',
        questionType: 'descriptive',
        category: 'Practical',
        marks: 15,
        isActive: true
    });

    const exam = await Examination.create({
        title: 'Original Practical Exam',
        slug: `orig-practical-${Date.now()}`,
        stage: 'practical',
        category: 'Practical',
        courseId: course._id,
        description: 'Original desc',
        practicalInstructions: 'Original instructions',
        submissionEmail: 'practical@mathsmanthra.in',
        durationMinutes: 65,
        totalMarks: 30,
        passingMarks: 15,
        selectedQuestions: [q1._id, q2._id],
        status: 'published',
        isActive: true
    });

    const attempt = await ExamAttempt.create({
        examinationId: exam._id,
        studentId: student._id,
        attemptNumber: 1,
        status: 'in_progress',
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 65 * 60 * 1000)
    });

    try {
        // 1. Unauthorized edit rejected
        const unauthRes = await fetch(`${baseUrl}/admin/practical-examinations/${exam._id}/update`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: 'title=Hacked&durationMinutes=70&totalMarks=30&passingMarks=22.5',
            redirect: 'manual'
        });
        assert.ok([302, 401, 403].includes(unauthRes.status), `Expected 302/401/403 for unauthenticated edit, got ${unauthRes.status}`);
        console.log('  ✔ Test 1 Passed: Unauthorized edit rejected.');

        // 2. Reject invalid passingMarks (> totalMarks)
        const invalidMarksRes = await fetch(`${baseUrl}/admin/practical-examinations/${exam._id}/update`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                title: 'Updated Practical Exam',
                courseId: String(course._id),
                durationMinutes: 70,
                totalMarks: 30,
                passingMarks: 35
            })
        });
        assert.strictEqual(invalidMarksRes.status, 400, `Expected 400 for passingMarks > totalMarks, got ${invalidMarksRes.status}`);
        console.log('  ✔ Test 2 Passed: Invalid passingMarks (> totalMarks) rejected.');

        // 3. Reject invalid duration (<= 0)
        const invalidDurationRes = await fetch(`${baseUrl}/admin/practical-examinations/${exam._id}/update`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                title: 'Updated Practical Exam',
                courseId: String(course._id),
                durationMinutes: 0,
                totalMarks: 30,
                passingMarks: 22.5
            })
        });
        assert.strictEqual(invalidDurationRes.status, 400, `Expected 400 for duration <= 0, got ${invalidDurationRes.status}`);
        console.log('  ✔ Test 3 Passed: Invalid duration (<= 0) rejected.');

        // 4. Valid edit: duration 70, totalMarks 30, passingMarks 22.5
        const validRes = await fetch(`${baseUrl}/admin/practical-examinations/${exam._id}/update`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                title: 'Updated Practical Exam',
                courseId: String(course._id),
                description: 'Updated desc',
                practicalInstructions: 'Updated instructions',
                submissionEmail: 'practical@mathsmanthra.in',
                durationMinutes: 70,
                totalMarks: 30,
                passingMarks: 22.5
            })
        });
        assert.strictEqual(validRes.status, 200, `Expected 200 on valid update, got ${validRes.status}`);

        const updatedExam = await Examination.findById(exam._id).lean();
        assert.strictEqual(updatedExam.title, 'Updated Practical Exam');
        assert.strictEqual(updatedExam.durationMinutes, 70);
        assert.strictEqual(updatedExam.totalMarks, 30);
        assert.strictEqual(updatedExam.passingMarks, 22.5);
        assert.strictEqual(updatedExam.selectedQuestions.length, 2, 'Questions must be preserved');
        assert.strictEqual(String(updatedExam.selectedQuestions[0]), String(q1._id), 'Question order must be preserved');
        assert.strictEqual(String(updatedExam.selectedQuestions[1]), String(q2._id), 'Question order must be preserved');

        const existingAttempt = await ExamAttempt.findById(attempt._id).lean();
        assert.strictEqual(existingAttempt.status, 'in_progress', 'Existing attempt status must not be altered');
        console.log('  ✔ Test 4 Passed: Practical exam updated (70 min, 30 max, 22.5 passing) with questions and attempts preserved.');

        console.log('\n🎉 ALL PRACTICAL EXAMINATION EDIT REGRESSION TESTS PASSED!');
    } finally {
        await ExamAttempt.deleteMany({ _id: attempt._id });
        await Examination.deleteMany({ _id: exam._id });
        await QuestionBank.deleteMany({ _id: { $in: [q1._id, q2._id] } });
        await CertificateStudent.deleteMany({ _id: student._id });
        await Course.deleteMany({ _id: course._id });
        if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
        }
        await new Promise(resolve => server.close(resolve));
        if (app.locals && app.locals.sessionStore && typeof app.locals.sessionStore.close === 'function') {
            await app.locals.sessionStore.close();
        }
        await mongoose.disconnect();
    }
}

run().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
