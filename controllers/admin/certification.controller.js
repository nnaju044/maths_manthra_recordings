/**
 * controllers/admin/certification.controller.js
 * Admin management for Stage 4: Independent Certificate & Progress Card approvals.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const CourseAssessmentProgress = require('../../models/CourseAssessmentProgress');
const liveNotificationService = require('../../services/liveNotification.service');
const emailService = require('../../services/email.service');

const DOCUMENT_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function hashDocumentToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

// Note: Rotating JWT_SECRET / SESSION_SECRET / DOCUMENT_TOKEN_SECRET will make existing
// documentAccessTokenEncrypted values undecryptable until the admin regenerates the link.
function getTokenEncryptionKey() {
  const secret = process.env.DOCUMENT_TOKEN_SECRET || process.env.JWT_SECRET || process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error('Token encryption secret is not configured.');
  }
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptDocumentToken(rawToken) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getTokenEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(rawToken), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptDocumentToken(payload) {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split(':');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const encrypted = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getTokenEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch (_) {
    return null;
  }
}

function buildBaseUrl(req) {
  const configured = (process.env.APP_URL || process.env.BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  return `${proto}://${req.get('host')}`;
}

function safeRedirect(req, res, targetUrl) {
  if (res.headersSent) return;
  if (req.session && typeof req.session.save === 'function') {
    return req.session.save(() => {
      if (!res.headersSent) {
        return res.redirect(303, targetUrl);
      }
    });
  }
  return res.redirect(303, targetUrl);
}

function wantsJson(req) {
  return (
    req.xhr ||
    (req.headers.accept && req.headers.accept.includes('application/json'))
  );
}

function isEligibleForCertification(progress) {
  return (
    progress &&
    progress.theoryStatus === 'passed' &&
    progress.practicalStatus === 'passed' &&
    progress.liveStatus === 'passed'
  );
}

/**
 * GET /admin/certifications
 */
exports.index = async (req, res, next) => {
  try {
    const records = await CourseAssessmentProgress.find({
      theoryStatus: 'passed',
      practicalStatus: 'passed',
      liveStatus: 'passed',
    })
      .populate('studentId', 'fullName email studentId')
      .populate('courseId', 'title slug')
      .populate('certificateApprovedBy', 'name email')
      .populate('progressCardApprovedBy', 'name email')
      .sort({ updatedAt: -1 })
      .lean();

    if (wantsJson(req)) {
      return res.json({ success: true, records });
    }

    return res.render('admin/examinations/certifications', {
      title: 'Certification & Progress Card Approvals — Admin',
      layout: 'layouts/admin',
      currentPage: 'certifications',
      records,
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/certifications/:progressId/certificate
 */
exports.toggleCertificate = async (req, res, next) => {
  try {
    const { progressId } = req.params;
    const action = req.body.action === 'reject' ? 'reject' : 'approve';

    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      return res.status(400).json({ success: false, message: 'Invalid progressId.' });
    }

    const progress = await CourseAssessmentProgress.findById(progressId);
    if (!progress) {
      return res.status(404).json({ success: false, message: 'Assessment progress record not found.' });
    }

    if (!isEligibleForCertification(progress)) {
      return res.status(403).json({
        success: false,
        message: 'Student is not eligible: all three stages (Theory, Practical, Live) must be passed.',
      });
    }

    const approved = action === 'approve';
    progress.certificateApproved = approved;
    progress.certificateApprovedBy = approved ? (req.session?.userId || req.session?.adminId || req.user?._id || null) : null;
    progress.certificateApprovedAt = approved ? new Date() : null;
    await progress.save();

    if (wantsJson(req)) {
      return res.json({ success: true, progress });
    }
    return res.redirect('/admin/certifications');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/certifications/:progressId/progress-card
 */
exports.toggleProgressCard = async (req, res, next) => {
  try {
    const { progressId } = req.params;
    const action = req.body.action === 'reject' ? 'reject' : 'approve';

    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      return res.status(400).json({ success: false, message: 'Invalid progressId.' });
    }

    const progress = await CourseAssessmentProgress.findById(progressId);
    if (!progress) {
      return res.status(404).json({ success: false, message: 'Assessment progress record not found.' });
    }

    if (!isEligibleForCertification(progress)) {
      return res.status(403).json({
        success: false,
        message: 'Student is not eligible: all three stages (Theory, Practical, Live) must be passed.',
      });
    }

    const approved = action === 'approve';
    progress.progressCardApproved = approved;
    progress.progressCardApprovedBy = approved ? (req.session?.userId || req.session?.adminId || req.user?._id || null) : null;
    progress.progressCardApprovedAt = approved ? new Date() : null;
    await progress.save();

    if (wantsJson(req)) {
      return res.json({ success: true, progress });
    }
    return res.redirect('/admin/certifications');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/certifications/:progressId/notify-documents
 * Safely notify candidate of newly/currently approved Certificate and/or Progress Card links
 * without resending duplicate final result marks emails.
 */
exports.notifyApprovedDocuments = async (req, res, next) => {
  const redirectBack = req.body?.redirectTo || '/admin/certifications';
  const sendErr = (statusCode, msg) => {
    if (wantsJson(req)) return res.status(statusCode).json({ success: false, message: msg });
    req.flash('error', msg);
    return safeRedirect(req, res, redirectBack);
  };

  try {
    const { progressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      return sendErr(400, 'Invalid progressId.');
    }

    const progress = await CourseAssessmentProgress.findById(progressId).lean();
    if (!progress) {
      return sendErr(404, 'Assessment progress record not found.');
    }
    if (!isEligibleForCertification(progress)) {
      return sendErr(403, 'Student has not passed all three stages.');
    }
    if (!progress.certificateApproved && !progress.progressCardApproved) {
      return sendErr(400, 'Approve at least one document (Certificate or Progress Card) before sending document links.');
    }

    const emailOutcome = await liveNotificationService.dispatchApprovedDocumentsEmail(progress._id, {
      baseUrl: liveNotificationService.resolveBaseUrl(req),
      allowRetry: Boolean(req.body?.retry),
    });

    if (wantsJson(req)) {
      const ok = Boolean(emailOutcome.sent || emailOutcome.alreadySent);
      return res.status(ok ? 200 : 502).json({
        success: ok,
        message: emailOutcome.sent
          ? 'Approved document links email sent.'
          : emailOutcome.alreadySent
            ? 'Document links for current approvals were already sent.'
            : emailOutcome.failureReason || emailOutcome.reason || 'Failed to send document links email.',
        notification: emailOutcome,
      });
    }

    if (emailOutcome.sent) {
      req.flash('success', `Approved document links sent to ${emailOutcome.recipient}.`);
    } else if (emailOutcome.alreadySent) {
      req.flash('info', 'Current approved document links were already sent to this candidate.');
    } else {
      req.flash('error', `Could not send document links: ${emailOutcome.failureReason || emailOutcome.reason || 'SMTP error'}`);
    }
    return safeRedirect(req, res, redirectBack);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/certifications/:progressId/release
 * Unified approval & release of both Certificate and Progress Card + one email with secure link.
 */
exports.releaseDocuments = async (req, res, next) => {
  try {
    const { progressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Invalid progress ID.' });
      req.flash('error', 'Invalid progress ID.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    const progress = await CourseAssessmentProgress.findById(progressId)
      .populate('studentId', 'fullName email')
      .populate('courseId', 'title slug');

    if (!progress) {
      if (wantsJson(req)) return res.status(404).json({ success: false, message: 'Assessment progress not found.' });
      req.flash('error', 'Assessment progress not found.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    if (!isEligibleForCertification(progress)) {
      const msg = 'Student must pass Theory, Practical, and Live examinations before documents can be released.';
      if (wantsJson(req)) return res.status(403).json({ success: false, message: msg });
      req.flash('error', msg);
      return safeRedirect(req, res, '/admin/certifications');
    }

    if (!progress.studentId || !progress.courseId) {
      const msg = 'Student or course record is missing for this progression.';
      if (wantsJson(req)) return res.status(400).json({ success: false, message: msg });
      req.flash('error', msg);
      return safeRedirect(req, res, '/admin/certifications');
    }

    if (progress.reportCard?.status !== 'completed') {
      const msg = 'Report Card Information must be completed before approving and releasing documents.';
      if (wantsJson(req)) return res.status(400).json({ success: false, message: msg });
      req.flash('error', msg);
      return safeRedirect(req, res, '/admin/certifications');
    }

    const adminId = req.session?.userId || req.session?.adminId || req.user?._id || null;
    const now = new Date();

    if (!progress.certificateApproved) {
      progress.certificateApproved = true;
      progress.certificateApprovedBy = adminId;
      progress.certificateApprovedAt = now;
    }
    if (!progress.progressCardApproved) {
      progress.progressCardApproved = true;
      progress.progressCardApprovedBy = adminId;
      progress.progressCardApprovedAt = now;
    }

    // Snapshot completed report card at release time so post-release edits do not silently alter released PDFs
    if (!progress.reportCard.releasedSnapshot) {
      const rcObj = progress.reportCard.toObject ? progress.reportCard.toObject() : { ...progress.reportCard };
      delete rcObj.releasedSnapshot;
      progress.reportCard.releasedSnapshot = rcObj;
    }

    // Reuse valid token if not expired/revoked, otherwise generate a new one
    let rawToken = null;
    const hasValidToken =
      progress.documentAccessTokenHash &&
      !progress.documentAccessTokenRevokedAt &&
      (!progress.documentAccessTokenExpiresAt || progress.documentAccessTokenExpiresAt > now);

    if (!hasValidToken) {
      rawToken = crypto.randomBytes(32).toString('hex');
      progress.documentAccessTokenHash = hashDocumentToken(rawToken);
      progress.documentAccessTokenEncrypted = encryptDocumentToken(rawToken);
      progress.documentAccessTokenExpiresAt = new Date(now.getTime() + DOCUMENT_TOKEN_TTL_MS);
      progress.documentAccessTokenRevokedAt = null;
    }

    await progress.save();

    // Deduplicate email: only send if not already sent
    let emailStatus = progress.documentReleaseEmail?.status || 'not_sent';
    let emailError = '';
    if (emailStatus !== 'sent') {
      if (!rawToken) {
        rawToken = decryptDocumentToken(progress.documentAccessTokenEncrypted);
      }
      if (!rawToken) {
        // Fallback if legacy record has no encrypted token
        rawToken = crypto.randomBytes(32).toString('hex');
        progress.documentAccessTokenHash = hashDocumentToken(rawToken);
        progress.documentAccessTokenEncrypted = encryptDocumentToken(rawToken);
        progress.documentAccessTokenExpiresAt = new Date(now.getTime() + DOCUMENT_TOKEN_TTL_MS);
        progress.documentAccessTokenRevokedAt = null;
      }

      const recipient = progress.studentId.email;
      const documentsUrl = `${buildBaseUrl(req)}/exams/documents/${rawToken}`;
      progress.documentReleaseEmail = {
        status: 'sending',
        sentAt: null,
        recipient: recipient || '',
        failureReason: '',
        lastAttemptAt: new Date(),
      };
      await progress.save();

      try {
        await emailService.sendCourseCompletionDocumentsEmail({
          to: recipient,
          studentName: progress.studentId.fullName,
          courseName: progress.courseId.title,
          documentsUrl,
        });
        progress.documentReleaseEmail.status = 'sent';
        progress.documentReleaseEmail.sentAt = new Date();
        progress.documentReleaseEmail.failureReason = '';
        emailStatus = 'sent';
      } catch (err) {
        emailError = err.message || 'SMTP delivery failed';
        progress.documentReleaseEmail.status = 'failed';
        progress.documentReleaseEmail.failureReason = emailError;
        emailStatus = 'failed';
      }
      await progress.save();
    }

    if (wantsJson(req)) {
      return res.json({
        success: true,
        progress,
        emailStatus,
        emailError,
      });
    }

    if (emailStatus === 'sent') {
      req.flash('success', `Documents approved & released. Email sent to ${progress.studentId.email}.`);
    } else {
      req.flash('warning', `Documents approved & released, but email failed: ${emailError}. You can retry sending.`);
    }
    return safeRedirect(req, res, '/admin/certifications');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/certifications/:progressId/retry-email
 */
exports.retryReleaseEmail = async (req, res, next) => {
  try {
    const { progressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Invalid progress ID.' });
      req.flash('error', 'Invalid progress ID.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    const progress = await CourseAssessmentProgress.findById(progressId)
      .populate('studentId', 'fullName email')
      .populate('courseId', 'title slug');

    if (!progress || !progress.certificateApproved || !progress.progressCardApproved) {
      const msg = 'Documents must be approved before resending email.';
      if (wantsJson(req)) return res.status(400).json({ success: false, message: msg });
      req.flash('error', msg);
      return safeRedirect(req, res, '/admin/certifications');
    }

    if (!isEligibleForCertification(progress)) {
      const msg = 'Student is not eligible for certification documents.';
      if (wantsJson(req)) return res.status(403).json({ success: false, message: msg });
      req.flash('error', msg);
      return safeRedirect(req, res, '/admin/certifications');
    }

    const now = new Date();
    const hasValidToken =
      progress.documentAccessTokenHash &&
      !progress.documentAccessTokenRevokedAt &&
      (!progress.documentAccessTokenExpiresAt || progress.documentAccessTokenExpiresAt > now);

    const rawToken = hasValidToken ? decryptDocumentToken(progress.documentAccessTokenEncrypted) : null;
    if (!rawToken) {
      const msg = 'This is an older secure link. Please regenerate the secure link before resending the email.';
      if (wantsJson(req)) return res.status(400).json({ success: false, message: msg });
      req.flash('error', msg);
      return safeRedirect(req, res, '/admin/certifications');
    }

    const recipient = progress.studentId?.email || '';
    const documentsUrl = `${buildBaseUrl(req)}/exams/documents/${rawToken}`;

    progress.documentReleaseEmail = {
      status: 'sending',
      sentAt: null,
      recipient,
      failureReason: '',
      lastAttemptAt: now,
    };
    await progress.save();

    try {
      await emailService.sendCourseCompletionDocumentsEmail({
        to: recipient,
        studentName: progress.studentId?.fullName,
        courseName: progress.courseId?.title,
        documentsUrl,
      });
      progress.documentReleaseEmail.status = 'sent';
      progress.documentReleaseEmail.sentAt = new Date();
      progress.documentReleaseEmail.failureReason = '';
      await progress.save();

      if (wantsJson(req)) return res.json({ success: true, emailStatus: 'sent' });
      req.flash('success', `Documents email sent to ${recipient}.`);
    } catch (err) {
      const failureReason = err.message || 'SMTP delivery failed';
      progress.documentReleaseEmail.status = 'failed';
      progress.documentReleaseEmail.failureReason = failureReason;
      await progress.save();

      if (wantsJson(req)) return res.status(200).json({ success: false, emailStatus: 'failed', failureReason });
      req.flash('error', `Email retry failed: ${failureReason}`);
    }

    return safeRedirect(req, res, '/admin/certifications');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/certifications/:progressId/regenerate-link
 */
exports.regenerateDocumentLink = async (req, res, next) => {
  try {
    const { progressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Invalid progress ID.' });
      req.flash('error', 'Invalid progress ID.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    const progress = await CourseAssessmentProgress.findById(progressId);
    if (!progress) {
      if (wantsJson(req)) return res.status(404).json({ success: false, message: 'Assessment progress not found.' });
      req.flash('error', 'Assessment progress not found.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    const now = new Date();
    const rawToken = crypto.randomBytes(32).toString('hex');
    progress.documentAccessTokenHash = hashDocumentToken(rawToken);
    progress.documentAccessTokenEncrypted = encryptDocumentToken(rawToken);
    progress.documentAccessTokenExpiresAt = new Date(now.getTime() + DOCUMENT_TOKEN_TTL_MS);
    progress.documentAccessTokenRevokedAt = null;
    await progress.save();

    const documentsUrl = `${buildBaseUrl(req)}/exams/documents/${rawToken}`;
    if (wantsJson(req)) {
      return res.json({ success: true, documentsUrl });
    }
    req.flash('success', 'Secure document link regenerated. Previous link is now revoked.');
    return safeRedirect(req, res, '/admin/certifications');
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /admin/certifications/:progressId/report-card
 */
exports.reportCardPage = async (req, res, next) => {
  try {
    const { progressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      req.flash('error', 'Invalid progress ID.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    const progress = await CourseAssessmentProgress.findById(progressId)
      .populate('studentId', 'fullName email certificateNumber batchName')
      .populate('courseId', 'title slug')
      .populate('reportCard.updatedBy', 'name email')
      .populate('reportCard.completedBy', 'name email')
      .lean();

    if (!progress) {
      req.flash('error', 'Assessment progress not found.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    return res.render('admin/examinations/report-card-form', {
      title: 'Report Card Information — Admin',
      layout: 'layouts/admin',
      currentPage: 'certifications',
      progress,
      eligible: isEligibleForCertification(progress),
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/certifications/:progressId/report-card
 */
exports.saveReportCard = async (req, res, next) => {
  try {
    const { progressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Invalid progress ID.' });
      req.flash('error', 'Invalid progress ID.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    const progress = await CourseAssessmentProgress.findById(progressId);
    if (!progress) {
      if (wantsJson(req)) return res.status(404).json({ success: false, message: 'Assessment progress not found.' });
      req.flash('error', 'Assessment progress not found.');
      return safeRedirect(req, res, '/admin/certifications');
    }

    const intent = req.body.intent === 'complete' ? 'complete' : 'draft';
    const placementVal = ['not_assessed', 'eligible', 'not_eligible'].includes(req.body.placementEligibility)
      ? req.body.placementEligibility
      : 'not_assessed';

    const existingSnapshot = progress.reportCard?.releasedSnapshot || null;
    const rcData = {
      status: intent === 'complete' ? 'completed' : 'draft',
      theory: {
        performanceFeedback: String(req.body.theoryPerformanceFeedback || '').trim(),
        keyStrengths: String(req.body.theoryKeyStrengths || '').trim(),
        areasForImprovement: String(req.body.theoryAreasForImprovement || '').trim(),
      },
      practical: {
        performanceFeedback: String(req.body.practicalPerformanceFeedback || '').trim(),
        skillsDemonstrated: String(req.body.practicalSkillsDemonstrated || '').trim(),
        keyStrengths: String(req.body.practicalKeyStrengths || '').trim(),
        areasForImprovement: String(req.body.practicalAreasForImprovement || '').trim(),
      },
      live: {
        performanceFeedback: String(req.body.livePerformanceFeedback || '').trim(),
        communicationPresentation: String(req.body.liveCommunicationPresentation || '').trim(),
        subjectKnowledgeConfidence: String(req.body.liveSubjectKnowledgeConfidence || '').trim(),
        classroomDelivery: String(req.body.liveClassroomDelivery || '').trim(),
        areasForImprovement: String(req.body.liveAreasForImprovement || '').trim(),
      },
      overall: {
        performanceSummary: String(req.body.overallPerformanceSummary || '').trim(),
        keyStrengths: String(req.body.overallKeyStrengths || '').trim(),
        recommendedImprovements: String(req.body.overallRecommendedImprovements || '').trim(),
        finalRemarks: String(req.body.overallFinalRemarks || '').trim(),
      },
      nextSteps: {
        placementEligibility: placementVal,
        recommendedNextSteps: String(req.body.recommendedNextSteps || '').trim(),
        furtherLearning: String(req.body.furtherLearning || '').trim(),
      },
      updatedBy: req.session?.userId || req.session?.adminId || req.user?._id || null,
      updatedAt: new Date(),
      completedBy: intent === 'complete'
        ? (req.session?.userId || req.session?.adminId || req.user?._id || null)
        : (progress.reportCard?.completedBy || null),
      completedAt: intent === 'complete' ? new Date() : (progress.reportCard?.completedAt || null),
      releasedSnapshot: existingSnapshot,
    };

    if (intent === 'complete') {
      const missing = [];
      if (!rcData.theory.performanceFeedback) missing.push('Theory Performance Feedback');
      if (!rcData.practical.performanceFeedback) missing.push('Practical Performance Feedback');
      if (!rcData.live.performanceFeedback) missing.push('Live Performance Feedback');
      if (!rcData.overall.performanceSummary) missing.push('Overall Performance Summary');
      if (missing.length > 0) {
        const msg = `Please complete required fields before marking as Completed: ${missing.join(', ')}.`;
        if (wantsJson(req)) return res.status(400).json({ success: false, message: msg });
        req.flash('error', msg);
        return safeRedirect(req, res, `/admin/certifications/${progressId}/report-card`);
      }
    }

    progress.reportCard = rcData;
    await progress.save();

    if (wantsJson(req)) {
      return res.json({ success: true, reportCard: progress.reportCard });
    }
    req.flash('success', intent === 'complete' ? 'Report Card marked as Completed.' : 'Report Card saved as Draft.');
    return safeRedirect(req, res, `/admin/certifications/${progressId}/report-card`);
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /admin/certifications/:progressId/report-card/preview-pdf
 */
exports.previewReportCardPdf = async (req, res, next) => {
  try {
    const { progressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(progressId)) {
      return res.status(400).send('Invalid progress ID.');
    }

    const progress = await CourseAssessmentProgress.findById(progressId)
      .populate('studentId', 'fullName email certificateNumber batchName')
      .populate('courseId', 'title slug')
      .populate('reportCard.updatedBy', 'name')
      .lean();

    if (!progress) {
      return res.status(404).send('Assessment progress not found.');
    }

    const { generateProgressCardPdf } = require('../../services/assessmentPdf.service');
    const pdfBuffer = await generateProgressCardPdf({
      studentName: progress.studentId?.fullName || 'Student',
      studentIdCode: progress.studentId?.certificateNumber || '',
      courseTitle: progress.courseId?.title || 'Course',
      batchName: progress.studentId?.batchName || '',
      examDate: progress.liveEndedAt || progress.practicalSubmittedAt || progress.theorySubmittedAt || progress.updatedAt,
      theory: { marks: progress.theoryMarks, maxMarks: 20, status: progress.theoryStatus },
      practical: { marks: progress.practicalMarks, maxMarks: 30, status: progress.practicalStatus },
      live: { marks: progress.liveMarks, maxMarks: 50, status: progress.liveStatus },
      reportCard: progress.reportCard || null,
      certificateEligible: isEligibleForCertification(progress),
      examinerName: progress.reportCard?.updatedBy?.name || '',
      generatedAt: new Date(),
    });

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="progress-card-preview-${progressId}.pdf"`,
      'Cache-Control': 'no-store',
    });
    return res.send(pdfBuffer);
  } catch (err) {
    return next(err);
  }
};
