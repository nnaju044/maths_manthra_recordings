process.env.NODE_ENV = 'test';
require('dotenv').config();
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

if (process.env.MONGO_URI) {
    process.env.MONGO_URI = process.env.MONGO_URI.replace(/\/[^/?]+(\?|$)/, '/maths_mantras_test_isolated$1');
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const emailService = require('../services/email.service');
const app = require('../app');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const User = require('../models/User');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');

async function run() {
    console.log('\n=============================================================');
    console.log('🧪 RUNNING REPORT CARD WORKFLOW REGRESSION TESTS');
    console.log('=============================================================\n');

    await mongoose.connect(process.env.MONGO_URI);
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    let capturedDocUrl = '';
    const origSend = emailService.sendCourseCompletionDocumentsEmail;
    emailService.sendCourseCompletionDocumentsEmail = async (p) => {
        capturedDocUrl = p.documentsUrl;
        return { messageId: 'rc-1' };
    };

    const adminUser = await User.findOne() || await User.create({
        name: 'Test Admin RC',
        email: `testadmin_rc_${Date.now()}@example.com`,
        password: 'password123',
        role: 'SUPER_ADMIN'
    });
    const cookie = `mm_token=${jwt.sign({ id: adminUser._id, role: adminUser.role }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;

    const course = await Course.create({
        title: `Report Card Course ${Date.now()}`,
        slug: `rc-course-${Date.now()}`,
        description: 'Test',
        price: 100,
        passwordHash: 'test-hash'
    });

    const student = await CertificateStudent.create({
        fullName: 'Meera Krishnan',
        email: `meera_rc_${Date.now()}@example.com`,
        phone: '9999999999',
        certificateNumber: `MM-RC-${Date.now()}`,
        courseId: course._id,
        courseName: course.title,
        isActive: true
    });

    const progress = await CourseAssessmentProgress.create({
        studentId: student._id,
        courseId: course._id,
        theoryStatus: 'passed',
        theoryMarks: 18,
        practicalStatus: 'passed',
        practicalMarks: 26,
        liveStatus: 'passed',
        liveMarks: 45
    });

    try {
        // 0. Unauthenticated / non-admin blocked from admin report-card routes
        for (const [method, path] of [
            ['GET', `/admin/certifications/${progress._id}/report-card`],
            ['POST', `/admin/certifications/${progress._id}/report-card`],
            ['GET', `/admin/certifications/${progress._id}/report-card/preview-pdf`]
        ]) {
            const unauth = await fetch(`${baseUrl}${path}`, { method, redirect: 'manual' });
            assert.strictEqual(unauth.status, 302, `${method} ${path} must reject unauthenticated access`);
            assert.ok((unauth.headers.get('location') || '').includes('/auth/login'));
        }
        console.log('  ✔ Test 0 Passed: Unauthenticated/student requests blocked from admin report-card routes.');

        // 1. Release blocked when report card is not_started
        const blockRes = await fetch(`${baseUrl}/admin/certifications/${progress._id}/release`, {
            method: 'POST',
            headers: { Cookie: cookie, Accept: 'application/json' }
        });
        assert.strictEqual(blockRes.status, 400, 'Release must be blocked before report card completion');
        console.log('  ✔ Test 1 Passed: Certificate release blocked when report card is not started.');

        // 2. Save as Draft
        const draftRes = await fetch(`${baseUrl}/admin/certifications/${progress._id}/report-card`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                intent: 'draft',
                theoryPerformanceFeedback: 'Good conceptual clarity.',
                placementEligibility: 'not_assessed'
            })
        });
        assert.strictEqual(draftRes.status, 200);
        const draftData = await draftRes.json();
        assert.strictEqual(draftData.reportCard.status, 'draft');
        console.log('  ✔ Test 2 Passed: Report card saved as Draft.');

        // 3. Required field validation on Complete
        const badCompleteRes = await fetch(`${baseUrl}/admin/certifications/${progress._id}/report-card`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                intent: 'complete',
                theoryPerformanceFeedback: 'Good conceptual clarity.'
            })
        });
        assert.strictEqual(badCompleteRes.status, 400, 'Missing required feedback must be rejected');
        console.log('  ✔ Test 3 Passed: Required field validation enforced on completion.');

        // 4. Mark as Completed & Preview PDF
        const completeRes = await fetch(`${baseUrl}/admin/certifications/${progress._id}/report-card`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                intent: 'complete',
                theoryPerformanceFeedback: 'Strong understanding of core mathematical concepts.',
                theoryKeyStrengths: 'Accuracy and speed',
                practicalPerformanceFeedback: 'Demonstrated structured lesson planning.',
                practicalSkillsDemonstrated: 'Clear board work and activity design',
                livePerformanceFeedback: 'Confident and engaging teaching delivery.',
                liveCommunicationPresentation: 'Clear voice modulation',
                overallPerformanceSummary: 'Consistently strong performance across all three stages.',
                overallFinalRemarks: 'Recommended for certification.',
                placementEligibility: 'eligible',
                recommendedNextSteps: 'Proceed to teaching internship.'
            })
        });
        assert.strictEqual(completeRes.status, 200);
        assert.strictEqual((await completeRes.json()).reportCard.status, 'completed');

        const previewRes = await fetch(`${baseUrl}/admin/certifications/${progress._id}/report-card/preview-pdf`, {
            headers: { Cookie: cookie }
        });
        assert.strictEqual(previewRes.status, 200);
        assert.ok((previewRes.headers.get('content-type') || '').includes('application/pdf'));
        fs.writeFileSync('/tmp/report_card_preview.pdf', Buffer.from(await previewRes.arrayBuffer()));

        const afterPreview = await CourseAssessmentProgress.findById(progress._id).lean();
        assert.strictEqual(afterPreview.certificateApproved, false, 'Preview must not approve certificate');
        assert.strictEqual(afterPreview.progressCardApproved, false, 'Preview must not approve progress card');
        assert.strictEqual(afterPreview.documentAccessTokenHash, null, 'Preview must not generate release token');
        console.log('  ✔ Test 4 Passed: Report card completed and preview PDF generated with zero release side effects.');

        // 5. Release Documents & verify snapshot preservation on post-release edit
        const relRes = await fetch(`${baseUrl}/admin/certifications/${progress._id}/release`, {
            method: 'POST',
            headers: { Cookie: cookie, Accept: 'application/json' }
        });
        assert.strictEqual(relRes.status, 200);
        assert.ok(capturedDocUrl.includes('/exams/documents/'));

        await fetch(`${baseUrl}/admin/certifications/${progress._id}/report-card`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                intent: 'complete',
                theoryPerformanceFeedback: 'EDITED AFTER RELEASE',
                practicalPerformanceFeedback: 'EDITED AFTER RELEASE',
                livePerformanceFeedback: 'EDITED AFTER RELEASE',
                overallPerformanceSummary: 'EDITED AFTER RELEASE'
            })
        });
        const afterEdit = await CourseAssessmentProgress.findById(progress._id).lean();
        assert.strictEqual(afterEdit.reportCard.releasedSnapshot.overall.performanceSummary, 'Consistently strong performance across all three stages.', 'Released snapshot must remain unchanged after post-release edit');

        const docToken = capturedDocUrl.split('/exams/documents/')[1];
        const studentPdfRes = await fetch(`${baseUrl}/exams/documents/${docToken}/progress-card-pdf`);
        assert.strictEqual(studentPdfRes.status, 200);
        assert.ok((studentPdfRes.headers.get('content-type') || '').includes('application/pdf'));
        console.log('  ✔ Test 5 Passed: Released snapshot preserved after post-release edit & student download succeeds.');

        console.log('\n🎉 ALL REPORT CARD WORKFLOW REGRESSION TESTS PASSED!');
    } finally {
        emailService.sendCourseCompletionDocumentsEmail = origSend;
        await CourseAssessmentProgress.deleteMany({ _id: progress._id });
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
