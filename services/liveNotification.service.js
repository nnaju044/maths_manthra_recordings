/**
 * services/liveNotification.service.js
 * Idempotent final Live result email & approved document link notification orchestrator.
 * - Uses Student Mark Sheet rules (latest Theory / Practical / Live marks + total/100).
 * - Includes Certificate / Progress Card download links ONLY when independently approved.
 * - Preserves saved marks/progression on SMTP failure, records failure reason, and supports safe retry.
 */
const LiveExaminationSession = require('../models/LiveExaminationSession');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const markSheetService = require('./markSheet.service');
const emailService = require('./email.service');

const STALE_PENDING_WINDOW_MS = 2 * 60 * 1000;

function resolveBaseUrl(reqOrBaseUrl) {
  if (typeof reqOrBaseUrl === 'string' && reqOrBaseUrl.trim()) {
    return reqOrBaseUrl.trim().replace(/\/$/, '');
  }
  const req = reqOrBaseUrl;
  if (req && typeof req.get === 'function' && req.get('host')) {
    return `${req.protocol}://${req.get('host')}`.replace(/\/$/, '');
  }
  const envUrl = process.env.APP_URL || process.env.BASE_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '');
  return (envUrl || 'http://localhost:3000').replace(/\/$/, '');
}

/**
 * Dispatch consolidated Final Assessment Result email after Live evaluation (or correction/retry).
 */
async function dispatchFinalLiveResultEmail(
  sessionId,
  { allowRetry = false, isCorrection = false, baseUrl = '' } = {}
) {
  const session = await LiveExaminationSession.findById(sessionId)
    .populate('studentId', 'fullName email')
    .populate('courseId', 'title')
    .lean();

  if (!session || !['passed', 'failed'].includes(session.resultStatus)) {
    return { attempted: false, sent: false, status: session?.finalResultEmail?.status || 'not_applicable', reason: 'Live session is not finalized.' };
  }

  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_EMAIL !== 'true') {
    return {
      attempted: false,
      sent: false,
      skippedTestMode: true,
      status: session.finalResultEmail?.status || 'not_applicable',
    };
  }

  const studentId = String(session.studentId?._id || session.studentId);
  const courseId = String(session.courseId?._id || session.courseId);
  const recipient = String(session.studentId?.email || session.finalResultEmail?.recipient || '').trim();

  if (!recipient) {
    const failureReason = 'Candidate email address is missing.';
    await LiveExaminationSession.updateOne(
      { _id: session._id },
      {
        $set: {
          'finalResultEmail.status': 'failed',
          'finalResultEmail.recipient': '',
          'finalResultEmail.lastAttemptAt': new Date(),
          'finalResultEmail.failureReason': failureReason,
        },
        $inc: { 'finalResultEmail.attemptsCount': 1 },
      }
    );
    return { attempted: true, sent: false, status: 'failed', failureReason };
  }

  const claimConditions = [
    { 'finalResultEmail.status': { $in: [null, 'not_applicable', 'failed'] } },
    { 'finalResultEmail.status': { $exists: false } },
  ];
  if (allowRetry) {
    claimConditions.push({
      'finalResultEmail.status': 'pending',
      'finalResultEmail.lastAttemptAt': { $lt: new Date(Date.now() - STALE_PENDING_WINDOW_MS) },
    });
  }

  const claimed = await LiveExaminationSession.findOneAndUpdate(
    {
      _id: session._id,
      resultStatus: { $in: ['passed', 'failed'] },
      $or: claimConditions,
    },
    {
      $set: {
        'finalResultEmail.status': 'pending',
        'finalResultEmail.recipient': recipient,
        'finalResultEmail.lastAttemptAt': new Date(),
        'finalResultEmail.failureReason': '',
      },
      $inc: { 'finalResultEmail.attemptsCount': 1 },
    },
    { new: true }
  ).lean();

  if (!claimed) {
    const latest = await LiveExaminationSession.findById(session._id).select('finalResultEmail').lean();
    const curStatus = latest?.finalResultEmail?.status || 'not_applicable';
    if (curStatus === 'sent') {
      return {
        attempted: false,
        sent: false,
        alreadySent: true,
        status: 'sent',
        recipient: latest.finalResultEmail.recipient || recipient,
        sentAt: latest.finalResultEmail.sentAt || null,
      };
    }
    return { attempted: false, sent: false, inProgress: true, status: curStatus };
  }

  const detail = await markSheetService.getStudentCourseMarkSheetDetail(studentId, courseId);
  const progress = detail?.progress || await CourseAssessmentProgress.findOne({ studentId, courseId }).lean();

  const allStagesPassed = Boolean(
    detail
      ? detail.theory.state === 'passed' && detail.practical.state === 'passed' && detail.live.state === 'passed'
      : progress && progress.theoryStatus === 'passed' && progress.practicalStatus === 'passed' && progress.liveStatus === 'passed'
  );

  const certificateApproved = Boolean(allStagesPassed && progress?.certificateApproved);
  const progressCardApproved = Boolean(allStagesPassed && progress?.progressCardApproved);

  const resolvedBase = resolveBaseUrl(baseUrl);
  const certificateUrl = certificateApproved ? `${resolvedBase}/exams/certifications/${courseId}/certificate-pdf` : null;
  const progressCardUrl = progressCardApproved ? `${resolvedBase}/exams/certifications/${courseId}/progress-card-pdf` : null;

  const outcomeSnapshot = session.attendanceStatus === 'absent'
    ? 'absent'
    : session.resultStatus === 'passed'
      ? 'passed'
      : 'failed';

  try {
    const mailRes = await emailService.sendFinalAssessmentResultEmail(recipient, {
      studentName: detail?.studentName || session.studentId?.fullName || 'Student',
      courseTitle: detail?.courseTitle || session.courseId?.title || 'Course',
      theory: detail?.theory || { marksDisplay: 'N/A', statusLabel: 'N/A' },
      practical: detail?.practical || { marksDisplay: 'N/A', statusLabel: 'N/A', feedback: '' },
      live: detail?.live || {
        marks: session.marks,
        maxMarks: 50,
        marksDisplay: session.marks !== null && session.marks !== undefined ? `${session.marks} / 50` : 'N/A',
        statusLabel: session.resultStatus === 'passed' ? 'Passed' : 'Failed',
        attendanceStatus: session.attendanceStatus,
        feedback: session.feedback || '',
      },
      totalDisplay: detail?.totalDisplay || 'Total unavailable',
      overallStatus: detail?.overallStatus || (allStagesPassed ? 'Completed' : 'Failed'),
      allStagesPassed,
      isCorrection,
      certificateApproved,
      certificateUrl,
      progressCardApproved,
      progressCardUrl,
    });

    const sentAt = new Date();
    const messageId = String((mailRes && mailRes.messageId) || '');
    await LiveExaminationSession.updateOne(
      { _id: session._id },
      {
        $set: {
          'finalResultEmail.status': 'sent',
          'finalResultEmail.outcomeSnapshot': outcomeSnapshot,
          'finalResultEmail.includedCertificateLink': Boolean(certificateUrl),
          'finalResultEmail.includedProgressCardLink': Boolean(progressCardUrl),
          'finalResultEmail.recipient': recipient,
          'finalResultEmail.sentAt': sentAt,
          'finalResultEmail.failureReason': '',
          'finalResultEmail.messageId': messageId,
          ...(certificateUrl ? { 'documentLinksEmail.certificateLinkSent': true } : {}),
          ...(progressCardUrl ? { 'documentLinksEmail.progressCardLinkSent': true } : {}),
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
      includedCertificateLink: Boolean(certificateUrl),
      includedProgressCardLink: Boolean(progressCardUrl),
    };
  } catch (err) {
    const diag = emailService.categorizeSmtpError(err);
    const failureReason = `${diag.category}: ${diag.description}`.slice(0, 300);
    await LiveExaminationSession.updateOne(
      { _id: session._id },
      {
        $set: {
          'finalResultEmail.status': 'failed',
          'finalResultEmail.outcomeSnapshot': outcomeSnapshot,
          'finalResultEmail.recipient': recipient,
          'finalResultEmail.failureReason': failureReason,
        },
      }
    );
    console.warn('[Final Live Result Email] Delivery failed (Live marks preserved):', failureReason);
    return { attempted: true, sent: false, status: 'failed', recipient, failureReason };
  }
}

/**
 * Send follow-up email when Certificate and/or Progress Card are approved after Live evaluation,
 * without resending duplicate final result marks emails.
 */
async function dispatchApprovedDocumentsEmail(progressId, { baseUrl = '', allowRetry = false } = {}) {
  const progress = await CourseAssessmentProgress.findById(progressId)
    .populate('studentId', 'fullName email')
    .populate('courseId', 'title')
    .lean();

  if (!progress) {
    return { attempted: false, sent: false, reason: 'Assessment progress record not found.' };
  }

  const isEligible =
    progress.theoryStatus === 'passed' &&
    progress.practicalStatus === 'passed' &&
    progress.liveStatus === 'passed';

  if (!isEligible || (!progress.certificateApproved && !progress.progressCardApproved)) {
    return { attempted: false, sent: false, reason: 'No approved certification documents available to notify.' };
  }

  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_EMAIL !== 'true') {
    return { attempted: false, sent: false, skippedTestMode: true };
  }

  const studentId = String(progress.studentId?._id || progress.studentId);
  const courseId = String(progress.courseId?._id || progress.courseId);
  const recipient = String(progress.studentId?.email || '').trim();
  if (!recipient) {
    return { attempted: false, sent: false, status: 'failed', reason: 'Candidate email address is missing.' };
  }

  const session = await LiveExaminationSession.findOne({
    studentId,
    courseId,
    resultStatus: 'passed',
  }).sort({ evaluatedAt: -1, updatedAt: -1 });

  if (!session) {
    return { attempted: false, sent: false, reason: 'Passed Live examination session not found.' };
  }

  const docState = session.documentLinksEmail || {};
  const needsCert = Boolean(progress.certificateApproved && !docState.certificateLinkSent);
  const needsCard = Boolean(progress.progressCardApproved && !docState.progressCardLinkSent);

  if (!needsCert && !needsCard && docState.status === 'sent' && !allowRetry) {
    return { attempted: false, sent: false, alreadySent: true, status: 'sent' };
  }

  // Allow claiming when status is not actively pending, or stale pending on retry
  const claimConditions = [
    { 'documentLinksEmail.status': { $in: [null, 'not_applicable', 'failed', 'sent'] } },
    { 'documentLinksEmail.status': { $exists: false } },
  ];
  if (allowRetry) {
    claimConditions.push({
      'documentLinksEmail.status': 'pending',
      'documentLinksEmail.lastAttemptAt': { $lt: new Date(Date.now() - STALE_PENDING_WINDOW_MS) },
    });
  }

  const claimed = await LiveExaminationSession.findOneAndUpdate(
    { _id: session._id, resultStatus: 'passed', $or: claimConditions },
    {
      $set: {
        'documentLinksEmail.status': 'pending',
        'documentLinksEmail.recipient': recipient,
        'documentLinksEmail.lastAttemptAt': new Date(),
        'documentLinksEmail.failureReason': '',
      },
      $inc: { 'documentLinksEmail.attemptsCount': 1 },
    },
    { new: true }
  ).lean();

  if (!claimed) {
    return { attempted: false, sent: false, inProgress: true, status: 'pending' };
  }

  const resolvedBase = resolveBaseUrl(baseUrl);
  const certificateUrl = progress.certificateApproved ? `${resolvedBase}/exams/certifications/${courseId}/certificate-pdf` : null;
  const progressCardUrl = progress.progressCardApproved ? `${resolvedBase}/exams/certifications/${courseId}/progress-card-pdf` : null;

  try {
    const mailRes = await emailService.sendApprovedDocumentsEmail(recipient, {
      studentName: progress.studentId?.fullName || 'Student',
      courseTitle: progress.courseId?.title || 'Course',
      certificateApproved: Boolean(progress.certificateApproved),
      certificateUrl,
      progressCardApproved: Boolean(progress.progressCardApproved),
      progressCardUrl,
    });

    const sentAt = new Date();
    const messageId = String((mailRes && mailRes.messageId) || '');
    await LiveExaminationSession.updateOne(
      { _id: session._id },
      {
        $set: {
          'documentLinksEmail.status': 'sent',
          'documentLinksEmail.certificateLinkSent': Boolean(progress.certificateApproved),
          'documentLinksEmail.progressCardLinkSent': Boolean(progress.progressCardApproved),
          'documentLinksEmail.recipient': recipient,
          'documentLinksEmail.sentAt': sentAt,
          'documentLinksEmail.failureReason': '',
          'documentLinksEmail.messageId': messageId,
        },
      }
    );

    return { attempted: true, sent: true, status: 'sent', recipient, sentAt, messageId };
  } catch (err) {
    const diag = emailService.categorizeSmtpError(err);
    const failureReason = `${diag.category}: ${diag.description}`.slice(0, 300);
    await LiveExaminationSession.updateOne(
      { _id: session._id },
      {
        $set: {
          'documentLinksEmail.status': 'failed',
          'documentLinksEmail.recipient': recipient,
          'documentLinksEmail.failureReason': failureReason,
        },
      }
    );
    console.warn('[Approved Documents Email] Delivery failed:', failureReason);
    return { attempted: true, sent: false, status: 'failed', recipient, failureReason };
  }
}

module.exports = {
  resolveBaseUrl,
  dispatchFinalLiveResultEmail,
  dispatchApprovedDocumentsEmail,
};
