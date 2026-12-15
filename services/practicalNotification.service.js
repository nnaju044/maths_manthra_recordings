/**
 * services/practicalNotification.service.js
 * Idempotent, audited Practical PASS email dispatch and retry workflow.
 * Never sends notification on FAIL, never leaks SMTP secrets, and preserves
 * saved ExamResult/CourseAssessmentProgress even if SMTP delivery fails.
 */
const ExamResult = require('../models/ExamResult');
const Examination = require('../models/Examination');
const CertificateStudent = require('../models/CertificateStudent');
const emailService = require('./email.service');

const STALE_PENDING_WINDOW_MS = 2 * 60 * 1000;

/**
 * Send (or retry) Practical PASS email exactly once for a finalized passed Practical ExamResult.
 */
async function dispatchPracticalPassEmail(examResultId, { allowRetry = false } = {}) {
  const result = await ExamResult.findById(examResultId).lean();
  if (!result) {
    return { attempted: false, sent: false, status: 'not_applicable', reason: 'Result not found.' };
  }

  const [exam, student] = await Promise.all([
    Examination.findById(result.examinationId).populate('courseId', 'title').lean(),
    CertificateStudent.findById(result.studentId).select('fullName email courseName').lean(),
  ]);

  if (!exam || (exam.stage || 'theory') !== 'practical' || result.resultStatus !== 'finalized' || result.isPassed !== true) {
    return {
      attempted: false,
      sent: false,
      status: result.practicalPassEmail?.status || 'not_applicable',
      reason: 'Notification applies only to finalized passed Practical examination results.',
    };
  }

  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_EMAIL !== 'true') {
    return {
      attempted: false,
      sent: false,
      skippedTestMode: true,
      status: result.practicalPassEmail?.status || 'not_applicable',
    };
  }

  const recipient = String((student && student.email) || result.practicalPassEmail?.recipient || '').trim();
  if (!recipient) {
    const failureReason = 'Candidate email address is missing.';
    await ExamResult.updateOne(
      { _id: result._id },
      {
        $set: {
          'practicalPassEmail.status': 'failed',
          'practicalPassEmail.recipient': '',
          'practicalPassEmail.lastAttemptAt': new Date(),
          'practicalPassEmail.failureReason': failureReason,
        },
        $inc: { 'practicalPassEmail.attemptsCount': 1 },
      }
    );
    return { attempted: true, sent: false, status: 'failed', recipient: '', failureReason };
  }

  const retryConditions = [
    { 'practicalPassEmail.status': { $in: [null, 'not_applicable', 'failed'] } },
    { 'practicalPassEmail.status': { $exists: false } },
  ];
  if (allowRetry) {
    retryConditions.push({
      'practicalPassEmail.status': 'pending',
      'practicalPassEmail.lastAttemptAt': { $lt: new Date(Date.now() - STALE_PENDING_WINDOW_MS) },
    });
  }

  // Atomic lock prevents duplicate emails across concurrent requests or repeated evaluations
  const claimed = await ExamResult.findOneAndUpdate(
    {
      _id: result._id,
      isPassed: true,
      resultStatus: 'finalized',
      $or: retryConditions,
    },
    {
      $set: {
        'practicalPassEmail.status': 'pending',
        'practicalPassEmail.recipient': recipient,
        'practicalPassEmail.lastAttemptAt': new Date(),
        'practicalPassEmail.failureReason': '',
      },
      $inc: { 'practicalPassEmail.attemptsCount': 1 },
    },
    { new: true }
  ).lean();

  if (!claimed) {
    const latest = await ExamResult.findById(result._id).select('practicalPassEmail').lean();
    const currentStatus = latest?.practicalPassEmail?.status || 'not_applicable';
    if (currentStatus === 'sent') {
      return {
        attempted: false,
        sent: false,
        alreadySent: true,
        status: 'sent',
        recipient: latest.practicalPassEmail.recipient || recipient,
        sentAt: latest.practicalPassEmail.sentAt || null,
      };
    }
    return {
      attempted: false,
      sent: false,
      inProgress: true,
      status: currentStatus,
    };
  }

  const courseTitle =
    (exam.courseId && exam.courseId.title) ||
    (student && student.courseName) ||
    exam.title ||
    'Course';

  try {
    const mailRes = await emailService.sendPracticalPassEmail(recipient, {
      studentName: (student && student.fullName) || 'Candidate',
      courseTitle,
      examTitle: exam.title || 'Practical Examination',
      marks: result.obtainedMarks,
      totalMarks: result.totalAvailableMarks || exam.totalMarks || 30,
      feedback: result.feedback || '',
    });

    const sentAt = new Date();
    const messageId = String((mailRes && mailRes.messageId) || '');
    await ExamResult.updateOne(
      { _id: result._id },
      {
        $set: {
          'practicalPassEmail.status': 'sent',
          'practicalPassEmail.recipient': recipient,
          'practicalPassEmail.sentAt': sentAt,
          'practicalPassEmail.failureReason': '',
          'practicalPassEmail.messageId': messageId,
        },
      }
    );

    return {
      attempted: true,
      sent: true,
      status: 'sent',
      recipient,
      sentAt,
      messageId,
    };
  } catch (err) {
    const diag = emailService.categorizeSmtpError(err);
    const failureReason = `${diag.category}: ${diag.description}`.slice(0, 300);
    await ExamResult.updateOne(
      { _id: result._id },
      {
        $set: {
          'practicalPassEmail.status': 'failed',
          'practicalPassEmail.recipient': recipient,
          'practicalPassEmail.failureReason': failureReason,
        },
      }
    );
    console.warn('[Practical PASS Email] Delivery failed (PASS result preserved):', failureReason);
    return {
      attempted: true,
      sent: false,
      status: 'failed',
      recipient,
      failureReason,
    };
  }
}

module.exports = {
  dispatchPracticalPassEmail,
};
