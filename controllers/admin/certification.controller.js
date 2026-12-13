/**
 * controllers/admin/certification.controller.js
 * Admin management for Stage 4: Independent Certificate & Progress Card approvals.
 */
const mongoose = require('mongoose');
const CourseAssessmentProgress = require('../../models/CourseAssessmentProgress');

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
