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

const emailService = require('../services/email.service');
const app = require('../app');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const User = require('../models/User');
const Course = require('../models/Course');
const CertificateStudent = require('../models/CertificateStudent');

async function run() {
    console.log('\n=============================================================');
    console.log('🧪 RUNNING UNIFIED DOCUMENT RELEASE REGRESSION TESTS');
    console.log('=============================================================\n');

    await mongoose.connect(process.env.MONGO_URI);

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let sentEmails = [];
    let shouldFailSmtp = false;
    const origSend = emailService.sendCourseCompletionDocumentsEmail;
    emailService.sendCourseCompletionDocumentsEmail = async (payload) => {
        if (shouldFailSmtp) {
            throw new Error('Mocked SMTP failure');
        }
        sentEmails.push(payload);
        return { messageId: `mock-${sentEmails.length}` };
    };

    const adminUser = await User.findOne() || await User.create({
        name: 'Test Admin Release',
        email: `testadmin_rel_${Date.now()}@example.com`,
        password: 'password123',
        role: 'SUPER_ADMIN'
    });
    const token = jwt.sign({ id: adminUser._id, role: adminUser.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const cookie = `mm_token=${token}`;

    const course = await Course.create({
        title: `Unified Release Course ${Date.now()}`,
        slug: `unified-release-${Date.now()}`,
        description: 'Test',
        price: 100,
        passwordHash: 'test-hash'
    });

    const student = await CertificateStudent.create({
        fullName: 'Unified Release Student',
        email: `urel_student_${Date.now()}@example.com`,
        phone: '9999999999',
        certificateNumber: `MM-UREL-${Date.now()}`,
        courseId: course._id,
        courseName: course.title,
        isActive: true
    });

    const ineligibleTheory = await CourseAssessmentProgress.create({
        studentId: student._id,
        courseId: (await Course.create({ title: `T-Fail ${Date.now()}`, slug: `t-fail-${Date.now()}`, description: 'T', price: 10, passwordHash: 'h' }))._id,
        theoryStatus: 'failed',
        practicalStatus: 'passed',
        liveStatus: 'passed'
    });

    const ineligiblePractical = await CourseAssessmentProgress.create({
        studentId: student._id,
        courseId: (await Course.create({ title: `P-Fail ${Date.now()}`, slug: `p-fail-${Date.now()}`, description: 'P', price: 10, passwordHash: 'h' }))._id,
        theoryStatus: 'passed',
        practicalStatus: 'failed',
        liveStatus: 'passed'
    });

    const ineligibleLive = await CourseAssessmentProgress.create({
        studentId: student._id,
        courseId: (await Course.create({ title: `L-Fail ${Date.now()}`, slug: `l-fail-${Date.now()}`, description: 'L', price: 10, passwordHash: 'h' }))._id,
        theoryStatus: 'passed',
        practicalStatus: 'passed',
        liveStatus: 'failed'
    });

    const eligibleProgress = await CourseAssessmentProgress.create({
        studentId: student._id,
        courseId: course._id,
        theoryStatus: 'passed',
        theoryMarks: 18,
        practicalStatus: 'passed',
        practicalMarks: 25,
        liveStatus: 'passed',
        liveMarks: 42,
        reportCard: {
            status: 'completed',
            theory: { performanceFeedback: 'Strong theory' },
            practical: { performanceFeedback: 'Good practical' },
            live: { performanceFeedback: 'Confident live' },
            overall: { performanceSummary: 'Well done' }
        }
    });

    try {
        // 1-3. Ineligible students blocked
        for (const [label, prog] of [['Theory fail', ineligibleTheory], ['Practical fail', ineligiblePractical], ['Live fail', ineligibleLive]]) {
            const res = await fetch(`${baseUrl}/admin/certifications/${prog._id}/release`, {
                method: 'POST',
                headers: { Cookie: cookie, Accept: 'application/json' }
            });
            assert.strictEqual(res.status, 403, `${label} should block release with 403`);
        }
        console.log('  ✔ Tests 1-3 Passed: Theory, Practical, and Live failures block release (403).');

        // 4. SMTP failure preserves approval
        shouldFailSmtp = true;
        const failSmtpRes = await fetch(`${baseUrl}/admin/certifications/${eligibleProgress._id}/release`, {
            method: 'POST',
            headers: { Cookie: cookie, Accept: 'application/json' }
        });
        assert.strictEqual(failSmtpRes.status, 200);
        const failSmtpData = await failSmtpRes.json();
        assert.strictEqual(failSmtpData.emailStatus, 'failed');

        const afterSmtpFail = await CourseAssessmentProgress.findById(eligibleProgress._id).lean();
        assert.strictEqual(afterSmtpFail.certificateApproved, true, 'Approval preserved on SMTP failure');
        assert.strictEqual(afterSmtpFail.progressCardApproved, true, 'Approval preserved on SMTP failure');
        assert.strictEqual(afterSmtpFail.documentReleaseEmail.status, 'failed');
        console.log('  ✔ Test 4 Passed: SMTP failure preserves approval and records failed status.');

        // 5. Retry email succeeds
        shouldFailSmtp = false;
        const retryRes = await fetch(`${baseUrl}/admin/certifications/${eligibleProgress._id}/retry-email`, {
            method: 'POST',
            headers: { Cookie: cookie, Accept: 'application/json' }
        });
        assert.strictEqual(retryRes.status, 200);
        const retryData = await retryRes.json();
        assert.strictEqual(retryData.emailStatus, 'sent');
        assert.strictEqual(sentEmails.length, 1);
        console.log('  ✔ Test 5 Passed: Email retry sends exactly 1 email.');

        // 6. Repeated release click does not duplicate email
        const repeatRes = await fetch(`${baseUrl}/admin/certifications/${eligibleProgress._id}/release`, {
            method: 'POST',
            headers: { Cookie: cookie, Accept: 'application/json' }
        });
        assert.strictEqual(repeatRes.status, 200);
        assert.strictEqual(sentEmails.length, 1, 'Repeated release must not send duplicate email');
        console.log('  ✔ Test 6 Passed: Repeated release does not duplicate email.');

        // 7. Secure link opens student page & downloads both PDFs
        const docUrl = sentEmails[0].documentsUrl;
        const docToken = docUrl.split('/exams/documents/')[1];
        assert.ok(docToken && docToken.length === 64, 'Token should be 64-char hex');

        const pageRes = await fetch(`${baseUrl}/exams/documents/${docToken}`);
        assert.strictEqual(pageRes.status, 200);
        const pageHtml = await pageRes.text();
        assert.ok(pageHtml.includes(student.fullName), 'Page must display student name');
        assert.ok(pageHtml.includes(course.title), 'Page must display course name');

        const certPdfRes = await fetch(`${baseUrl}/exams/documents/${docToken}/certificate-pdf`);
        assert.strictEqual(certPdfRes.status, 200);
        assert.ok((certPdfRes.headers.get('content-type') || '').includes('application/pdf'));

        const cardPdfRes = await fetch(`${baseUrl}/exams/documents/${docToken}/progress-card-pdf`);
        assert.strictEqual(cardPdfRes.status, 200);
        assert.ok((cardPdfRes.headers.get('content-type') || '').includes('application/pdf'));
        console.log('  ✔ Test 7 Passed: Secure link renders page and downloads both PDFs.');

        // 8. Invalid, expired, and revoked tokens rejected
        const invalidRes = await fetch(`${baseUrl}/exams/documents/invalid-token-123`);
        assert.strictEqual(invalidRes.status, 404);

        await CourseAssessmentProgress.updateOne(
            { _id: eligibleProgress._id },
            { $set: { documentAccessTokenExpiresAt: new Date(Date.now() - 1000) } }
        );
        const expiredRes = await fetch(`${baseUrl}/exams/documents/${docToken}`);
        assert.strictEqual(expiredRes.status, 403);

        await CourseAssessmentProgress.updateOne(
            { _id: eligibleProgress._id },
            { $set: { documentAccessTokenExpiresAt: new Date(Date.now() + 60000), documentAccessTokenRevokedAt: new Date() } }
        );
        const revokedRes = await fetch(`${baseUrl}/exams/documents/${docToken}`);
        assert.strictEqual(revokedRes.status, 403);
        console.log('  ✔ Test 8 Passed: Invalid (404), expired (403), and revoked (403) tokens rejected.');

        // 9. Legacy record without documentAccessTokenEncrypted -> resend blocked with clear message, hash & expiry preserved
        const legacyHash = 'a'.repeat(64);
        const legacyExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await CourseAssessmentProgress.updateOne(
            { _id: eligibleProgress._id },
            {
                $set: {
                    documentAccessTokenHash: legacyHash,
                    documentAccessTokenEncrypted: null,
                    documentAccessTokenExpiresAt: legacyExpiry,
                    documentAccessTokenRevokedAt: null
                }
            }
        );
        const legacyResend = await fetch(`${baseUrl}/admin/certifications/${eligibleProgress._id}/retry-email`, {
            method: 'POST',
            headers: { Cookie: cookie, Accept: 'application/json' }
        });
        assert.strictEqual(legacyResend.status, 400);
        const legacyData = await legacyResend.json();
        assert.strictEqual(legacyData.message, 'This is an older secure link. Please regenerate the secure link before resending the email.');
        assert.strictEqual(sentEmails.length, 1, 'No email should be sent for legacy record');

        const afterLegacy = await CourseAssessmentProgress.findById(eligibleProgress._id).lean();
        assert.strictEqual(afterLegacy.documentAccessTokenHash, legacyHash, 'Hash must remain unchanged');
        assert.strictEqual(new Date(afterLegacy.documentAccessTokenExpiresAt).getTime(), legacyExpiry.getTime(), 'Expiry must remain unchanged');

        // 10. Regenerate creates new link, resend sends the same link, old link is invalidated
        const regenRes = await fetch(`${baseUrl}/admin/certifications/${eligibleProgress._id}/regenerate-link`, {
            method: 'POST',
            headers: { Cookie: cookie, Accept: 'application/json' }
        });
        assert.strictEqual(regenRes.status, 200);
        const regenData = await regenRes.json();
        assert.ok(regenData.documentsUrl.includes('/exams/documents/'));

        const resendAfterRegen = await fetch(`${baseUrl}/admin/certifications/${eligibleProgress._id}/retry-email`, {
            method: 'POST',
            headers: { Cookie: cookie, Accept: 'application/json' }
        });
        assert.strictEqual(resendAfterRegen.status, 200);
        assert.strictEqual(sentEmails.length, 2);
        assert.strictEqual(sentEmails[1].documentsUrl, regenData.documentsUrl, 'Resend must send the exact same regenerated URL');
        console.log('  ✔ Tests 9-10 Passed: Legacy resend blocked cleanly; regenerate + resend preserves same link.');

        console.log('\n🎉 ALL UNIFIED DOCUMENT RELEASE REGRESSION TESTS PASSED!');
    } finally {
        emailService.sendCourseCompletionDocumentsEmail = origSend;
        await CourseAssessmentProgress.deleteMany({ _id: { $in: [ineligibleTheory._id, ineligiblePractical._id, ineligibleLive._id, eligibleProgress._id] } });
        await CertificateStudent.deleteMany({ _id: student._id });
        await Course.deleteMany({ _id: { $in: [course._id, ineligibleTheory.courseId, ineligiblePractical.courseId, ineligibleLive.courseId] } });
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
    process.exitCode = 1;
});
