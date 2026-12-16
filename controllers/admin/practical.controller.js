/**
 * controllers/admin/practical.controller.js
 * Admin listing and manual evaluation for Practical Examination submissions.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const ExamAttempt = require('../../models/ExamAttempt');
const ExamResult = require('../../models/ExamResult');
const Examination = require('../../models/Examination');
const Course = require('../../models/Course');
const PracticalTask = require('../../models/PracticalTask');
const assessmentProgressService = require('../../services/assessmentProgress.service');
const practicalNotificationService = require('../../services/practicalNotification.service');

function wantsJson(req) {
  return Boolean(req.xhr || (req.headers.accept && req.headers.accept.includes('application/json')));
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

function parseAttachmentsInput(rawLabel, rawUrl, rawText) {
  const list = [];
  if (rawUrl && String(rawUrl).trim()) {
    list.push({
      label: String(rawLabel || 'Reference Material').trim(),
      url: String(rawUrl).trim(),
    });
  }
  if (rawText && String(rawText).trim()) {
    const lines = String(rawText).split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const sep = line.indexOf('|');
      if (sep > 0) {
        list.push({ label: line.slice(0, sep).trim(), url: line.slice(sep + 1).trim() });
      } else {
        list.push({ label: line, url: line });
      }
    }
  }
  return list;
}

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
      if (Array.isArray(locked.questionSnapshot) && locked.questionSnapshot.length > 0) {
        const { finalizeAttempt } = require('../exam.student.controller');
        await finalizeAttempt(locked._id, 'auto_submitted');
      } else {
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
      return safeRedirect(req, res, '/admin/practical-submissions');
    }

    const attempt = await ExamAttempt.findById(attemptId)
      .populate({ path: 'examinationId', populate: { path: 'courseId', select: 'title' } })
      .populate('studentId', 'fullName email studentId')
      .lean();

    if (!attempt || !attempt.examinationId || attempt.examinationId.stage !== 'practical') {
      req.flash('error', 'Practical submission not found.');
      return safeRedirect(req, res, '/admin/practical-submissions');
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
      return safeRedirect(req, res, `/admin/practical-submissions/${attemptId}`);
    }

    const exam = attempt.examinationId;
    const totalAvailableMarks = 30;
    const passingMarks = Number(exam.passingMarks || 15);
    const isPassed = rawMarks >= passingMarks;
    const percentage = Math.round((rawMarks / totalAvailableMarks) * 10000) / 100;
    const feedback = String(req.body.feedback || '').trim();

    const adminId = req.session?.userId || req.session?.adminId || (req.user ? req.user._id : null);
    const existingResult = await ExamResult.findOne({ attemptId: attempt._id });

    let examResult;
    let isReevaluation = false;
    let prevIsPassed = false;
    let marksChanged = true;
    let materiallyChanged = true;

    if (existingResult && existingResult.resultStatus === 'finalized') {
      isReevaluation = true;
      prevIsPassed = Boolean(existingResult.isPassed);
      const prevMarks = Number(existingResult.obtainedMarks);
      const prevFeedback = String(existingResult.feedback || '').trim();
      marksChanged = prevMarks !== rawMarks;
      materiallyChanged = marksChanged || prevFeedback !== feedback;

      if (materiallyChanged) {
        existingResult.evaluationHistory = existingResult.evaluationHistory || [];
        existingResult.evaluationHistory.push({
          previousMarks: prevMarks,
          previousFeedback: prevFeedback,
          evaluatedBy: existingResult.evaluatedBy || null,
          evaluatedAt: existingResult.finalizedAt || existingResult.updatedAt || null,
          revisedMarks: rawMarks,
          revisedFeedback: feedback,
          revisedBy: adminId,
          revisedAt: new Date(),
        });
      }

      existingResult.examinationId = exam._id;
      existingResult.studentId = attempt.studentId._id;
      existingResult.attemptNumber = attempt.attemptNumber;
      existingResult.obtainedMarks = rawMarks;
      existingResult.totalAvailableMarks = totalAvailableMarks;
      existingResult.percentage = percentage;
      existingResult.isPassed = isPassed;
      existingResult.pendingManualCount = 0;
      existingResult.finalizedAt = new Date();
      existingResult.feedback = feedback;
      existingResult.evaluatedBy = adminId;
      try {
        examResult = await existingResult.save();
      } catch (saveErr) {
        if (saveErr && saveErr.name === 'VersionError') {
          const conflictMsg = 'This practical evaluation was updated concurrently by another admin. Please refresh and try again.';
          if (req.xhr || req.headers.accept?.includes('application/json')) {
            return res.status(409).json({ success: false, message: conflictMsg });
          }
          req.flash('error', conflictMsg);
          return safeRedirect(req, res, `/admin/practical-submissions/${attemptId}`);
        }
        throw saveErr;
      }
    } else {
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
            evaluatedBy: adminId,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    await assessmentProgressService.syncProgressFromResult(examResult);

    // If a re-evaluation changes the latest Practical attempt from PASS to FAIL,
    // revoke practicalStatus and Live eligibility (when no Live session exists yet).
    if (isReevaluation && !isPassed && exam.courseId) {
      const CourseAssessmentProgress = require('../../models/CourseAssessmentProgress');
      const LiveExaminationSession = require('../../models/LiveExaminationSession');
      const hasLiveSession = await LiveExaminationSession.exists({
        studentId: attempt.studentId._id,
        courseId: exam.courseId,
      });
      const progressUpdate = {
        practicalStatus: 'failed',
        practicalMarks: rawMarks,
      };
      if (!hasLiveSession) {
        progressUpdate.liveStatus = 'locked';
      }
      await CourseAssessmentProgress.updateOne(
        { studentId: attempt.studentId._id, courseId: exam.courseId, practicalAttemptId: attempt._id },
        { $set: progressUpdate }
      );
    }

    // Send Practical PASS email when evaluated as PASS (never on feedback-only changes)
    let emailOutcome = { attempted: false, sent: false, status: 'not_applicable' };
    if (isPassed && (!isReevaluation || (marksChanged && !prevIsPassed))) {
      emailOutcome = await practicalNotificationService.dispatchPracticalPassEmail(examResult._id);
    } else if (isReevaluation && prevIsPassed && !isPassed && marksChanged) {
      // PASS -> FAIL correction notification (deduplicated)
      const currentCorrectionStatus = examResult.practicalCorrectionEmail?.status || 'not_applicable';
      if (currentCorrectionStatus !== 'sent') {
        const emailService = require('../../services/email.service');
        const recipient = attempt.studentId?.email || '';
        examResult.practicalCorrectionEmail = {
          status: 'pending',
          sentAt: null,
          recipient,
          failureReason: '',
          lastAttemptAt: new Date(),
        };
        await examResult.save();

        try {
          await emailService.sendPracticalCorrectionEmail({
            to: recipient,
            studentName: attempt.studentId?.fullName || 'Student',
            courseName: exam.title,
            obtainedMarks: rawMarks,
            totalMarks: totalAvailableMarks,
            passingMarks,
          });
          examResult.practicalCorrectionEmail.status = 'sent';
          examResult.practicalCorrectionEmail.sentAt = new Date();
          examResult.practicalCorrectionEmail.failureReason = '';
          emailOutcome = { attempted: true, sent: true, status: 'sent' };
        } catch (emailErr) {
          examResult.practicalCorrectionEmail.status = 'failed';
          examResult.practicalCorrectionEmail.failureReason = emailErr.message || 'SMTP error';
          emailOutcome = { attempted: true, sent: false, status: 'failed', failureReason: emailErr.message };
        }
        await examResult.save();
      }
    }

    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(200).json({
        success: true,
        message: 'Practical evaluation saved.',
        result: examResult,
        emailSent: Boolean(emailOutcome.sent),
        emailStatus: emailOutcome,
      });
    }

    req.flash('success', `Practical evaluation saved (${rawMarks}/30 — ${isPassed ? 'PASSED' : 'FAILED'}).`);
    return safeRedirect(req, res, `/admin/practical-submissions/${attemptId}`);
  } catch (err) {
    console.error('[Practical Evaluate] Error:', err.message);
    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(500).json({ success: false, message: 'Failed to save practical evaluation.' });
    }
    req.flash('error', 'Failed to save practical evaluation.');
    return safeRedirect(req, res, '/admin/practical-submissions');
  }
};

/**
 * GET /admin/practical-examinations
 * List all Practical Examinations with task counts & total marks.
 */
exports.listExams = async (req, res, next) => {
  try {
    const QuestionBank = require('../../models/QuestionBank');
    const exams = await Examination.find({ stage: 'practical' })
      .populate('courseId', 'title slug')
      .populate('selectedQuestions', 'marks')
      .sort({ createdAt: -1 })
      .lean();

    const examIds = exams.map((e) => e._id);
    const [tasks, attemptCounts] = await Promise.all([
      PracticalTask.find({ examinationId: { $in: examIds } }).lean(),
      ExamAttempt.aggregate([
        { $match: { examinationId: { $in: examIds } } },
        { $group: { _id: '$examinationId', count: { $sum: 1 } } },
      ]),
    ]);

    const taskStatsMap = new Map();
    for (const t of tasks) {
      const k = String(t.examinationId);
      const prev = taskStatsMap.get(k) || { count: 0, totalMarks: 0 };
      prev.count += 1;
      prev.totalMarks += Number(t.maxMarks || 0);
      taskStatsMap.set(k, prev);
    }

    const attemptCountMap = new Map(attemptCounts.map((c) => [String(c._id), c.count]));

    const rows = exams.map((exam) => {
      const selectedList = Array.isArray(exam.selectedQuestions) ? exam.selectedQuestions : [];
      const selectedMarks = selectedList.reduce((sum, q) => sum + Number(q.marks || 0), 0);
      const stats = taskStatsMap.get(String(exam._id)) || { count: 0, totalMarks: 0 };
      const usesQuestionBank = selectedList.length > 0;
      return {
        ...exam,
        questionCount: usesQuestionBank ? selectedList.length : stats.count,
        questionTotalMarks: usesQuestionBank ? selectedMarks : stats.totalMarks,
        taskCount: stats.count,
        taskTotalMarks: stats.totalMarks,
        submissionCount: attemptCountMap.get(String(exam._id)) || 0,
      };
    });

    if (wantsJson(req)) {
      return res.json({ success: true, exams: rows });
    }

    return res.render('admin/examinations/practical-exams', {
      title: 'Practical Examinations — Admin',
      layout: 'layouts/admin',
      currentPage: 'practical-examinations',
      exams: rows,
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /admin/practical-examinations/create
 */
exports.createExamPage = async (req, res, next) => {
  try {
    const QuestionBank = require('../../models/QuestionBank');
    const [courses, categories, availableQuestions] = await Promise.all([
      Course.find({ isActive: true }).select('title slug').sort({ title: 1 }),
      QuestionBank.distinct('category'),
      QuestionBank.find({ status: 'active' }).select('questionText questionType category topic marks difficulty'),
    ]);
    return res.render('admin/examinations/create', {
      title: 'Create Practical Examination — Maths Manthra',
      layout: 'layouts/admin',
      currentPage: 'practical-examinations',
      courses,
      categories,
      availableQuestions,
      examination: null,
      defaultStage: 'practical',
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/practical-examinations
 */
exports.storeExam = async (req, res, next) => {
  try {
    const {
      title = '',
      courseId = '',
      description = '',
      practicalInstructions = '',
      submissionEmail = '',
      durationMinutes = 65,
      passingMarks = 15,
    } = req.body;

    if (!String(title).trim()) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Examination title is required.' });
      req.flash('error', 'Examination title is required.');
      return safeRedirect(req, res, '/admin/practical-examinations/create');
    }

    const parsedDuration = Math.max(1, parseInt(durationMinutes, 10) || 65);
    const parsedPassing = Number(passingMarks);
    if (!Number.isFinite(parsedPassing) || parsedPassing < 1 || parsedPassing > 30) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Passing marks must be between 1 and 30.' });
      req.flash('error', 'Passing marks must be between 1 and 30.');
      return safeRedirect(req, res, '/admin/practical-examinations/create');
    }

    const exam = await Examination.create({
      title: String(title).trim(),
      category: 'Practical',
      courseId: mongoose.Types.ObjectId.isValid(courseId) ? courseId : null,
      description: String(description).trim(),
      instructions: String(practicalInstructions).trim() || 'Complete the practical tasks and email your work before the timer expires.',
      practicalInstructions: String(practicalInstructions).trim(),
      submissionEmail: String(submissionEmail).trim(),
      stage: 'practical',
      durationMinutes: parsedDuration,
      totalMarks: 30,
      passingMarks: parsedPassing,
      maxAttempts: 3,
      status: 'draft',
      createdBy: req.user?._id || null,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ success: true, exam });
    }
    req.flash('success', `Practical examination "${exam.title}" created. Add practical tasks totaling 30 marks before publishing.`);
    return safeRedirect(req, res, `/admin/practical-examinations/${exam._id}/tasks`);
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /admin/practical-examinations/:id/edit
 */
exports.editExamPage = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      req.flash('error', 'Invalid examination ID.');
      return safeRedirect(req, res, '/admin/practical-examinations');
    }

    const [exam, courses] = await Promise.all([
      Examination.findOne({ _id: id, stage: 'practical' }).lean(),
      Course.find({}).select('title slug').sort({ title: 1 }).lean(),
    ]);

    if (!exam) {
      req.flash('error', 'Practical examination not found.');
      return safeRedirect(req, res, '/admin/practical-examinations');
    }

    return res.render('admin/examinations/practical-form', {
      title: 'Edit Practical Examination — Admin',
      layout: 'layouts/admin',
      currentPage: 'practical-examinations',
      exam,
      courses,
      isEdit: true,
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/practical-examinations/:id/update
 */
exports.updateExam = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid examination ID.' });
    }

    const exam = await Examination.findOne({ _id: id, stage: 'practical' });
    if (!exam) {
      return res.status(404).json({ success: false, message: 'Practical examination not found.' });
    }

    const {
      title,
      courseId,
      description = '',
      practicalInstructions = '',
      submissionEmail = '',
      durationMinutes = 65,
      totalMarks = 30,
      passingMarks = 15,
    } = req.body;

    if (!String(title || '').trim()) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Title is required.' });
      req.flash('error', 'Title is required.');
      return safeRedirect(req, res, `/admin/practical-examinations/${id}/edit`);
    }

    const parsedDuration = Number(durationMinutes);
    if (!Number.isFinite(parsedDuration) || parsedDuration <= 0) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Duration must be greater than 0.' });
      req.flash('error', 'Duration must be greater than 0.');
      return safeRedirect(req, res, `/admin/practical-examinations/${id}/edit`);
    }

    const parsedTotal = Number(totalMarks);
    if (!Number.isFinite(parsedTotal) || parsedTotal <= 0) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Total marks must be greater than 0.' });
      req.flash('error', 'Total marks must be greater than 0.');
      return safeRedirect(req, res, `/admin/practical-examinations/${id}/edit`);
    }

    const parsedPassing = Number(passingMarks);
    if (!Number.isFinite(parsedPassing) || parsedPassing < 1 || parsedPassing > parsedTotal) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: `Passing marks must be between 1 and ${parsedTotal}.` });
      req.flash('error', `Passing marks must be between 1 and ${parsedTotal}.`);
      return safeRedirect(req, res, `/admin/practical-examinations/${id}/edit`);
    }

    exam.title = String(title).trim();
    exam.courseId = mongoose.Types.ObjectId.isValid(courseId) ? courseId : null;
    exam.description = String(description).trim();
    exam.practicalInstructions = String(practicalInstructions).trim();
    exam.instructions = String(practicalInstructions).trim() || exam.instructions;
    exam.submissionEmail = String(submissionEmail).trim();
    exam.durationMinutes = Math.round(parsedDuration);
    exam.totalMarks = parsedTotal;
    exam.passingMarks = parsedPassing;
    exam.updatedBy = req.user?._id || null;
    await exam.save();

    if (wantsJson(req)) {
      return res.json({ success: true, exam });
    }
    req.flash('success', 'Practical examination updated.');
    return safeRedirect(req, res, '/admin/practical-examinations');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/practical-examinations/:id/publish
 * Publish or unpublish a Practical Examination. Enforces sum(tasks.maxMarks) === 30 before publishing.
 */
exports.togglePublish = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid examination ID.' });
    }

    const exam = await Examination.findOne({ _id: id, stage: 'practical' });
    if (!exam) {
      return res.status(404).json({ success: false, message: 'Practical examination not found.' });
    }

    const targetStatus = req.body.status === 'draft' || (exam.status === 'published' && req.body.status !== 'published')
      ? 'draft'
      : 'published';

    if (targetStatus === 'published') {
      if (exam.courseId) {
        const alreadyPublished = await Examination.findOne({
          _id: { $ne: exam._id },
          courseId: exam.courseId,
          stage: 'practical',
          status: 'published',
        })
          .select('title')
          .lean();
        if (alreadyPublished) {
          const msg = `Cannot publish: "${alreadyPublished.title}" is already published for this course. Please unpublish it first.`;
          if (wantsJson(req)) {
            return res.status(409).json({ success: false, message: msg, conflictingExamTitle: alreadyPublished.title });
          }
          req.flash('error', msg);
          return safeRedirect(req, res, '/admin/practical-examinations');
        }
      }

      const QuestionBank = require('../../models/QuestionBank');
      const selectedQIds = Array.isArray(exam.selectedQuestions) ? exam.selectedQuestions : [];
      if (selectedQIds.length > 0) {
        const picked = await QuestionBank.find({ _id: { $in: selectedQIds }, status: { $ne: 'archived' } }).select('marks').lean();
        const totalMarksSum = picked.reduce((sum, q) => sum + Number(q.marks || 0), 0);
        const expectedTotal = Number(exam.totalMarks || 30);
        if (totalMarksSum !== expectedTotal) {
          const msg = `Cannot publish: Selected Question Bank marks (${totalMarksSum}) must equal ${expectedTotal} marks.`;
          if (wantsJson(req)) {
            return res.status(400).json({ success: false, message: msg, totalMarksSum });
          }
          req.flash('error', msg);
          return safeRedirect(req, res, `/admin/examinations/${id}/edit`);
        }
      } else {
        const tasks = await PracticalTask.find({ examinationId: exam._id }).lean();
        const totalTaskMarks = tasks.reduce((sum, t) => sum + Number(t.maxMarks || 0), 0);
        if (tasks.length === 0 || totalTaskMarks !== 30) {
          const msg = 'Cannot publish: Select Question Bank questions totaling 30 marks first.';
          if (wantsJson(req)) {
            return res.status(400).json({ success: false, message: msg, totalTaskMarks });
          }
          req.flash('error', msg);
          return safeRedirect(req, res, `/admin/examinations/${id}/edit`);
        }
      }
    }

    exam.status = targetStatus;
    exam.updatedBy = req.user?._id || null;
    await exam.save();

    if (wantsJson(req)) {
      return res.json({ success: true, exam });
    }
    req.flash('success', `Practical examination ${targetStatus === 'published' ? 'published' : 'unpublished'}.`);
    return safeRedirect(req, res, '/admin/practical-examinations');
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /admin/practical-examinations/:id/tasks
 */
exports.tasksPage = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      req.flash('error', 'Invalid examination ID.');
      return safeRedirect(req, res, '/admin/practical-examinations');
    }

    const [exam, tasks] = await Promise.all([
      Examination.findOne({ _id: id, stage: 'practical' }).populate('courseId', 'title').lean(),
      PracticalTask.find({ examinationId: id }).sort({ displayOrder: 1, createdAt: 1 }).lean(),
    ]);

    if (!exam) {
      req.flash('error', 'Practical examination not found.');
      return safeRedirect(req, res, '/admin/practical-examinations');
    }

    const totalTaskMarks = tasks.reduce((sum, t) => sum + Number(t.maxMarks || 0), 0);

    if (wantsJson(req)) {
      return res.json({ success: true, exam, tasks, totalTaskMarks });
    }

    return res.render('admin/examinations/practical-tasks', {
      title: `Task Builder — ${exam.title}`,
      layout: 'layouts/admin',
      currentPage: 'practical-examinations',
      exam,
      tasks,
      totalTaskMarks,
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/practical-examinations/:id/tasks
 */
exports.addTask = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid examination ID.' });
    }

    const exam = await Examination.findOne({ _id: id, stage: 'practical' }).lean();
    if (!exam) {
      return res.status(404).json({ success: false, message: 'Practical examination not found.' });
    }

    const { title = '', description = '', instructions = '', maxMarks, attachmentLabel, attachmentUrl, attachmentsText, displayOrder } = req.body;
    const parsedMarks = Number(maxMarks);

    if (!String(title).trim()) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Task title is required.' });
      req.flash('error', 'Task title is required.');
      return safeRedirect(req, res, `/admin/practical-examinations/${id}/tasks`);
    }

    if (!Number.isFinite(parsedMarks) || parsedMarks < 1 || parsedMarks > 30) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Task marks must be between 1 and 30.' });
      req.flash('error', 'Task marks must be between 1 and 30.');
      return safeRedirect(req, res, `/admin/practical-examinations/${id}/tasks`);
    }

    const existingCount = await PracticalTask.countDocuments({ examinationId: id });
    const order = parseInt(displayOrder, 10) || existingCount + 1;
    const attachments = Array.isArray(req.body.attachments)
      ? req.body.attachments
      : parseAttachmentsInput(attachmentLabel, attachmentUrl, attachmentsText);

    const task = await PracticalTask.create({
      examinationId: id,
      title: String(title).trim(),
      description: String(description).trim(),
      instructions: String(instructions).trim(),
      maxMarks: parsedMarks,
      attachments,
      displayOrder: Math.max(1, order),
    });

    if (wantsJson(req)) {
      return res.status(201).json({ success: true, task });
    }
    req.flash('success', `Task "${task.title}" added.`);
    return safeRedirect(req, res, `/admin/practical-examinations/${id}/tasks`);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/practical-examinations/:id/tasks/:taskId/update
 */
exports.updateTask = async (req, res, next) => {
  try {
    const { id, taskId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(taskId)) {
      return res.status(400).json({ success: false, message: 'Invalid ID.' });
    }

    const task = await PracticalTask.findOne({ _id: taskId, examinationId: id });
    if (!task) {
      return res.status(404).json({ success: false, message: 'Practical task not found.' });
    }

    const { title, description, instructions, maxMarks, attachmentLabel, attachmentUrl, attachmentsText, displayOrder } = req.body;
    if (title !== undefined) {
      if (!String(title).trim()) {
        return res.status(400).json({ success: false, message: 'Task title cannot be empty.' });
      }
      task.title = String(title).trim();
    }
    if (description !== undefined) task.description = String(description).trim();
    if (instructions !== undefined) task.instructions = String(instructions).trim();
    if (maxMarks !== undefined) {
      const parsedMarks = Number(maxMarks);
      if (!Number.isFinite(parsedMarks) || parsedMarks < 1 || parsedMarks > 30) {
        return res.status(400).json({ success: false, message: 'Task marks must be between 1 and 30.' });
      }
      task.maxMarks = parsedMarks;
    }
    if (displayOrder !== undefined && displayOrder !== '') {
      task.displayOrder = Math.max(1, parseInt(displayOrder, 10) || 1);
    }
    if (Array.isArray(req.body.attachments)) {
      task.attachments = req.body.attachments;
    } else if (attachmentLabel !== undefined || attachmentUrl !== undefined || attachmentsText !== undefined) {
      task.attachments = parseAttachmentsInput(attachmentLabel, attachmentUrl, attachmentsText);
    }

    await task.save();
    if (wantsJson(req)) {
      return res.json({ success: true, task });
    }
    req.flash('success', `Task "${task.title}" updated.`);
    return safeRedirect(req, res, `/admin/practical-examinations/${id}/tasks`);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/practical-examinations/:id/tasks/:taskId/delete
 */
exports.deleteTask = async (req, res, next) => {
  try {
    const { id, taskId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(taskId)) {
      return res.status(400).json({ success: false, message: 'Invalid ID.' });
    }

    await PracticalTask.deleteOne({ _id: taskId, examinationId: id });
    if (wantsJson(req)) {
      return res.json({ success: true });
    }
    req.flash('success', 'Task deleted.');
    return safeRedirect(req, res, `/admin/practical-examinations/${id}/tasks`);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/practical-examinations/:id/tasks/reorder
 */
exports.reorderTasks = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid examination ID.' });
    }

    const tasks = await PracticalTask.find({ examinationId: id }).sort({ displayOrder: 1, createdAt: 1 });
    if (Array.isArray(req.body.orderedTaskIds)) {
      const orderMap = new Map(req.body.orderedTaskIds.map((tid, idx) => [String(tid), idx + 1]));
      await Promise.all(
        tasks.map((t) => {
          const newOrder = orderMap.get(String(t._id));
          if (newOrder) {
            t.displayOrder = newOrder;
            return t.save();
          }
          return null;
        })
      );
    } else if (req.body.taskId && ['up', 'down'].includes(req.body.direction)) {
      const idx = tasks.findIndex((t) => String(t._id) === String(req.body.taskId));
      const swapIdx = req.body.direction === 'up' ? idx - 1 : idx + 1;
      if (idx >= 0 && swapIdx >= 0 && swapIdx < tasks.length) {
        const tmp = tasks[idx];
        tasks[idx] = tasks[swapIdx];
        tasks[swapIdx] = tmp;
        await Promise.all(
          tasks.map((t, i) => {
            t.displayOrder = i + 1;
            return t.save();
          })
        );
      }
    }

    const updated = await PracticalTask.find({ examinationId: id }).sort({ displayOrder: 1, createdAt: 1 }).lean();
    if (wantsJson(req)) {
      return res.json({ success: true, tasks: updated });
    }
    return safeRedirect(req, res, `/admin/practical-examinations/${id}/tasks`);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/practical-submissions/:attemptId/retry-correction-email
 */
exports.retryCorrectionEmail = async (req, res, next) => {
  try {
    const { attemptId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(attemptId)) {
      return res.status(400).json({ success: false, message: 'Invalid attempt ID.' });
    }

    const examResult = await ExamResult.findOne({ attemptId });
    if (!examResult || examResult.isPassed) {
      return res.status(400).json({ success: false, message: 'Correction email is only applicable for failed practical results.' });
    }

    if (examResult.practicalCorrectionEmail?.status === 'sent') {
      return res.status(200).json({ success: true, alreadySent: true, emailStatus: 'sent' });
    }

    const attempt = await ExamAttempt.findById(attemptId).populate('studentId', 'fullName email').populate('examinationId', 'title passingMarks totalMarks').lean();
    if (!attempt || !attempt.studentId || !attempt.examinationId) {
      return res.status(404).json({ success: false, message: 'Attempt or student not found.' });
    }

    const emailService = require('../../services/email.service');
    const recipient = attempt.studentId.email || '';
    examResult.practicalCorrectionEmail = {
      status: 'pending',
      sentAt: null,
      recipient,
      failureReason: '',
      lastAttemptAt: new Date(),
    };
    await examResult.save();

    try {
      await emailService.sendPracticalCorrectionEmail({
        to: recipient,
        studentName: attempt.studentId.fullName || 'Student',
        courseName: attempt.examinationId.title,
        obtainedMarks: examResult.obtainedMarks,
        totalMarks: examResult.totalAvailableMarks || attempt.examinationId.totalMarks || 30,
        passingMarks: attempt.examinationId.passingMarks || 15,
      });
      examResult.practicalCorrectionEmail.status = 'sent';
      examResult.practicalCorrectionEmail.sentAt = new Date();
      examResult.practicalCorrectionEmail.failureReason = '';
      await examResult.save();
      return res.status(200).json({ success: true, emailStatus: 'sent' });
    } catch (err) {
      examResult.practicalCorrectionEmail.status = 'failed';
      examResult.practicalCorrectionEmail.failureReason = err.message || 'SMTP error';
      await examResult.save();
      return res.status(200).json({ success: false, emailStatus: 'failed', failureReason: err.message });
    }
  } catch (err) {
    return next(err);
  }
};
