/**
 * controllers/admin/certification.controller.js
 * Admin management for Stage 4: Independent Certificate & Progress Card approvals.
 */
const mongoose = require('mongoose');
const CourseAssessmentProgress = require('../../models/CourseAssessmentProgress');
const liveNotificationService = require('../../services/liveNotification.service');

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
