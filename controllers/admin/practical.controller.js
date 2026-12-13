/**
 * controllers/admin/practical.controller.js
 * Admin listing and manual evaluation for Practical Examination submissions.
 */
const crypto = require('crypto');
const ExamAttempt = require('../../models/ExamAttempt');
const ExamResult = require('../../models/ExamResult');
const Examination = require('../../models/Examination');
const assessmentProgressService = require('../../services/assessmentProgress.service');
const emailService = require('../../services/email.service');

/**
 * Server-side sweep to auto-finalize any expired in-progress practical attempts
 * even if the student closed the browser and never revisited the portal.
 */
async function autoFinalizeExpiredPracticalAttempts(practicalExamIds) {
  const ids = Array.isArray(practicalExamIds)
    ? practicalExamIds
    : await Examination.find({ stage: 'practical' }).distinct('_id');
  if (!ids || ids.length === 0) return { finalizedCount: 0 };

  const now = new Date();
  const expiredAttempts = await ExamAttempt.find({
    examinationId: { $in: ids },
    status: 'in_progress',
    expiresAt: { $lt: now },
  });

  let finalizedCount = 0;
  for (const att of expiredAttempts) {
    const locked = await ExamAttempt.findOneAndUpdate(
      { _id: att._id, status: 'in_progress' },
      { $set: { status: 'auto_submitted', submittedAt: att.expiresAt, activeAttemptLock: null } },
      { new: true }
    );
    if (locked) {
      finalizedCount += 1;
      const resDoc = await ExamResult.findOneAndUpdate(
        { attemptId: locked._id },
        {
          $setOnInsert: {
            attemptId: locked._id,
            examinationId: locked.examinationId,
            studentId: locked.studentId,
            attemptNumber: locked.attemptNumber,
            obtainedMarks: 0,
            totalAvailableMarks: 30,
            percentage: 0,
            pendingManualCount: 1,
            isPassed: false,
            resultStatus: 'pending_evaluation',
          },
        },
        { upsert: true, new: true }
      );
      await assessmentProgressService.syncProgressFromResult(resDoc).catch(() => {});
    }
  }
  return { finalizedCount };
}

exports.autoFinalizeExpiredPracticalAttempts = autoFinalizeExpiredPracticalAttempts;

/**
 * GET /api/cron/expire-practical-attempts
 * Vercel Cron endpoint secured by CRON_SECRET Bearer token.
 */
exports.cronExpirePracticalAttempts = async (req, res) => {
  try {
    const secret = (process.env.CRON_SECRET || '').trim();
    const authHeader = String(req.headers.authorization || '').trim();
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const provided = match ? match[1].trim() : '';

    const secretBuf = Buffer.from(secret, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');

    console.info('[Cron Expire Practical] Auth diagnostics:', {
      hasCronSecret: Boolean(process.env.CRON_SECRET),
      trimmedSecretLength: secret.length,
      hasAuthHeader: Boolean(req.headers.authorization),
      hasBearerPrefix: /^Bearer\s+/i.test(authHeader),
      authHeaderLength: authHeader.length,
      tokenLengthMatches: Boolean(secret) && providedBuf.length === secretBuf.length,
    });

    if (
      !secret ||
      providedBuf.length !== secretBuf.length ||
      !crypto.timingSafeEqual(providedBuf, secretBuf)
    ) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { finalizedCount } = await autoFinalizeExpiredPracticalAttempts();
    return res.status(200).json({ success: true, finalizedCount });
  } catch (err) {
    console.error('[Cron Expire Practical] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Cron execution failed' });
  }
};

/**
 * GET /admin/practical-submissions
 * List all practical examination attempts for admin review.
 */
exports.index = async (req, res, next) => {
  try {
    const practicalExamIds = await Examination.find({ stage: 'practical' }).distinct('_id');
    await autoFinalizeExpiredPracticalAttempts(practicalExamIds);
    const attempts = await ExamAttempt.find({ examinationId: { $in: practicalExamIds } })
      .sort({ createdAt: -1 })
      .populate({ path: 'examinationId', populate: { path: 'courseId', select: 'title' } })
      .populate('studentId', 'fullName email studentId')
      .lean();

    const attemptIds = attempts.map((a) => a._id);
    const results = await ExamResult.find({ attemptId: { $in: attemptIds } }).lean();
    const resultMap = new Map(results.map((r) => [String(r.attemptId), r]));

    const rows = attempts.map((a) => ({
      attempt: a,
      result: resultMap.get(String(a._id)) || null,
    }));

    return res.render('admin/examinations/practical-list', {
      title: 'Practical Submissions — Maths Manthra',
      layout: 'layouts/admin',
      currentPage: 'practical-submissions',
      rows,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /admin/practical-submissions/:attemptId
 * View an individual practical submission for grading.
 */
exports.show = async (req, res, next) => {
  try {
    const { attemptId } = req.params;
    if (!/^[0-9a-fA-F]{24}$/.test(String(attemptId || ''))) {
      req.flash('error', 'Invalid attempt ID.');
      return res.redirect('/admin/practical-submissions');
    }

    const attempt = await ExamAttempt.findById(attemptId)
      .populate({ path: 'examinationId', populate: { path: 'courseId', select: 'title' } })
      .populate('studentId', 'fullName email studentId')
      .lean();

    if (!attempt || !attempt.examinationId || attempt.examinationId.stage !== 'practical') {
      req.flash('error', 'Practical submission not found.');
      return res.redirect('/admin/practical-submissions');
    }

    const result = await ExamResult.findOne({ attemptId: attempt._id }).lean();

    return res.render('admin/examinations/practical-review', {
      title: 'Evaluate Practical Submission — Maths Manthra',
      layout: 'layouts/admin',
      currentPage: 'practical-submissions',
      attempt,
      exam: attempt.examinationId,
      student: attempt.studentId,
      result,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /admin/practical-submissions/:attemptId/evaluate
 * Save marks (0-30) and feedback, finalize ExamResult, sync progression, and notify student.
 */
exports.evaluate = async (req, res) => {
  try {
    const { attemptId } = req.params;
    if (!/^[0-9a-fA-F]{24}$/.test(String(attemptId || ''))) {
      return res.status(400).json({ success: false, message: 'Invalid attempt ID.' });
    }

    const attempt = await ExamAttempt.findById(attemptId)
      .populate('examinationId')
      .populate('studentId', 'fullName email');

    if (!attempt || !attempt.examinationId || attempt.examinationId.stage !== 'practical') {
      return res.status(404).json({ success: false, message: 'Practical submission not found.' });
    }

    if (attempt.status === 'in_progress') {
      return res.status(400).json({ success: false, message: 'Cannot evaluate an in-progress attempt before submission or expiry.' });
    }

    const rawMarks = Number(req.body.marks);
    if (!Number.isFinite(rawMarks) || rawMarks < 0 || rawMarks > 30) {
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.status(400).json({ success: false, message: 'Marks must be a number between 0 and 30.' });
      }
      req.flash('error', 'Marks must be a number between 0 and 30.');
      return res.redirect(`/admin/practical-submissions/${attemptId}`);
    }

    const exam = attempt.examinationId;
    const totalAvailableMarks = 30;
    const passingMarks = Number(exam.passingMarks || 15);
    const isPassed = rawMarks >= passingMarks;
    const percentage = Math.round((rawMarks / totalAvailableMarks) * 10000) / 100;
    const feedback = String(req.body.feedback || '').trim();

    let examResult;
    try {
      examResult = await ExamResult.findOneAndUpdate(
        { attemptId: attempt._id, resultStatus: { $ne: 'finalized' } },
        {
          $set: {
            examinationId: exam._id,
            studentId: attempt.studentId._id,
            attemptNumber: attempt.attemptNumber,
            obtainedMarks: rawMarks,
            totalAvailableMarks,
            percentage,
            isPassed,
            pendingManualCount: 0,
            resultStatus: 'finalized',
            finalizedAt: new Date(),
            feedback,
            evaluatedBy: req.user ? req.user._id : null,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    } catch (upsertErr) {
      if (upsertErr && upsertErr.code === 11000) {
        examResult = null;
      } else {
        throw upsertErr;
      }
    }

    if (!examResult) {
      const conflictMsg = 'This practical submission has already been evaluated and finalized.';
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.status(409).json({ success: false, message: conflictMsg });
      }
      req.flash('error', conflictMsg);
      return res.redirect(`/admin/practical-submissions/${attemptId}`);
    }

    await assessmentProgressService.syncProgressFromResult(examResult);

    // Send email notification (non-blocking: delivery failure must not corrupt saved result)
    let emailSent = false;
    if (process.env.NODE_ENV !== 'test' && attempt.studentId && attempt.studentId.email) {
      try {
        await emailService.sendPracticalResultEmail(attempt.studentId.email, {
          studentName: attempt.studentId.fullName,
          examTitle: exam.title,
          marks: rawMarks,
          totalMarks: 30,
          isPassed,
          feedback,
        });
        emailSent = true;
      } catch (mailErr) {
        console.warn('[Practical Evaluate] Email notification failed (result saved):', mailErr.message);
      }
    }

    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(200).json({
        success: true,
        message: 'Practical evaluation saved.',
        result: examResult,
        emailSent,
      });
    }

    req.flash('success', `Practical evaluation saved (${rawMarks}/30 — ${isPassed ? 'PASSED' : 'FAILED'}).`);
    return res.redirect(`/admin/practical-submissions/${attemptId}`);
  } catch (err) {
    console.error('[Practical Evaluate] Error:', err.message);
    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(500).json({ success: false, message: 'Failed to save practical evaluation.' });
    }
    req.flash('error', 'Failed to save practical evaluation.');
    return res.redirect('/admin/practical-submissions');
  }
};
