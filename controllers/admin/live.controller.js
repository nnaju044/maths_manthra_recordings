/**
 * controllers/admin/live.controller.js
 * Admin management for Stage 3: Live Examination scheduling, attendance, and evaluation.
 */
const mongoose = require('mongoose');
const CourseAssessmentProgress = require('../../models/CourseAssessmentProgress');
const LiveExaminationSession = require('../../models/LiveExaminationSession');
const Examination = require('../../models/Examination');
const ExamResult = require('../../models/ExamResult');
const assessmentProgressService = require('../../services/assessmentProgress.service');
const emailService = require('../../services/email.service');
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

/**
 * GET /admin/live-examinations
 */
exports.index = async (req, res, next) => {
  try {
    const eligibleProgress = await CourseAssessmentProgress.find({
      practicalStatus: 'passed',
    })
      .populate('studentId', 'fullName email studentId')
      .populate('courseId', 'title slug')
      .sort({ updatedAt: -1 })
      .lean();

    const sessions = await LiveExaminationSession.find({})
      .populate('studentId', 'fullName email studentId')
      .populate('courseId', 'title slug')
      .populate('evaluatedBy', 'name email')
      .sort({ scheduledAt: -1 })
      .lean();

    if (wantsJson(req)) {
      return res.json({ success: true, eligibleProgress, sessions });
    }

    return res.render('admin/examinations/live-list', {
      title: 'Live Examinations — Admin',
      layout: 'layouts/admin',
      currentPage: 'live-examinations',
      eligibleProgress,
      sessions,
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/live-examinations/schedule
 */
exports.schedule = async (req, res, next) => {
  try {
    const { studentId, courseId, scheduledAt } = req.body;
    const rawPassing = req.body.passingMarks;
    const passingMarks = rawPassing !== undefined && rawPassing !== '' ? Number(rawPassing) : 25;

    if (
      !mongoose.Types.ObjectId.isValid(studentId) ||
      !mongoose.Types.ObjectId.isValid(courseId)
    ) {
      return res.status(400).json({ success: false, message: 'Invalid studentId or courseId.' });
    }

    const scheduledDate = new Date(scheduledAt);
    if (!scheduledAt || Number.isNaN(scheduledDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Valid scheduledAt date/time is required.' });
    }

    if (Number.isNaN(passingMarks) || passingMarks < 1 || passingMarks > 50) {
      return res.status(400).json({ success: false, message: 'Passing marks must be between 1 and 50.' });
    }

    // Server-side eligibility enforcement: must have passed Practical for this exact course
    const progress = await CourseAssessmentProgress.findOne({ studentId, courseId })
      .populate('studentId', 'fullName email')
      .populate('courseId', 'title');

    if (!progress || progress.practicalStatus !== 'passed' || progress.liveStatus === 'locked') {
      return res.status(403).json({
        success: false,
        message: 'Student is not eligible for Live Examination (Practical stage not passed for this course).',
      });
    }

    const existingActive = await LiveExaminationSession.findOne({
      studentId,
      courseId,
      resultStatus: { $in: ['scheduled', 'passed'] },
    }).lean();
    if (existingActive) {
      return res.status(409).json({
        success: false,
        message: 'An active or passed Live Examination session already exists for this student and course.',
      });
    }

    const session = await LiveExaminationSession.create({
      studentId,
      courseId,
      scheduledAt: scheduledDate,
      passingMarks,
      attendanceStatus: 'pending',
      resultStatus: 'scheduled',
    });

    await CourseAssessmentProgress.updateOne(
      { _id: progress._id },
      {
        $set: {
          liveStatus: 'scheduled',
          liveScheduledAt: scheduledDate,
        },
      }
    );

    if (progress.studentId?.email) {
      try {
        await emailService.sendLiveScheduleEmail(progress.studentId.email, {
          studentName: progress.studentId.fullName,
          courseTitle: progress.courseId?.title || 'Course',
          scheduledAt: scheduledDate,
          passingMarks,
        });
      } catch (emailErr) {
        console.warn('[Live Exam] Schedule email failed (record saved):', emailErr.message);
      }
    }

    if (wantsJson(req)) {
      return res.status(201).json({ success: true, session });
    }
    return res.redirect('/admin/live-examinations');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/live-examinations/:sessionId/update
 */
exports.updateSchedule = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(sessionId)) {
      return res.status(400).json({ success: false, message: 'Invalid sessionId.' });
    }

    const existing = await LiveExaminationSession.findById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Live session not found.' });
    }
    if (existing.resultStatus === 'passed' || existing.resultStatus === 'failed') {
      return res.status(409).json({ success: false, message: 'Cannot modify an already evaluated session.' });
    }

    if (req.body.action === 'cancel') {
      existing.resultStatus = 'cancelled';
      await existing.save();

      await CourseAssessmentProgress.updateOne(
        { studentId: existing.studentId, courseId: existing.courseId, liveStatus: 'scheduled' },
        { $set: { liveStatus: 'eligible', liveScheduledAt: null } }
      );

      if (wantsJson(req)) {
        return res.json({ success: true, session: existing });
      }
      return res.redirect('/admin/live-examinations');
    }

    if (req.body.scheduledAt) {
      const d = new Date(req.body.scheduledAt);
      if (Number.isNaN(d.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid scheduledAt date.' });
      }
      existing.scheduledAt = d;
      await CourseAssessmentProgress.updateOne(
        { studentId: existing.studentId, courseId: existing.courseId },
        { $set: { liveScheduledAt: d } }
      );
    }

    if (req.body.passingMarks !== undefined && req.body.passingMarks !== '') {
      const pm = Number(req.body.passingMarks);
      if (Number.isNaN(pm) || pm < 1 || pm > 50) {
        return res.status(400).json({ success: false, message: 'Passing marks must be between 1 and 50.' });
      }
      existing.passingMarks = pm;
    }

    await existing.save();
    if (wantsJson(req)) {
      return res.json({ success: true, session: existing });
    }
    return res.redirect('/admin/live-examinations');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/live-examinations/:sessionId/attendance
 */
exports.markAttendance = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const { attendanceStatus } = req.body;

    if (!mongoose.Types.ObjectId.isValid(sessionId)) {
      return res.status(400).json({ success: false, message: 'Invalid sessionId.' });
    }
    if (!['present', 'absent'].includes(attendanceStatus)) {
      return res.status(400).json({ success: false, message: 'Attendance must be present or absent.' });
    }

    const session = await LiveExaminationSession.findById(sessionId);
    if (!session) {
      return res.status(404).json({ success: false, message: 'Live session not found.' });
    }
    if (session.resultStatus !== 'scheduled') {
      return res.status(409).json({ success: false, message: 'Attendance cannot be changed for this session.' });
    }

    session.attendanceStatus = attendanceStatus;
    if (attendanceStatus === 'present' && !session.actualStartedAt) {
      session.actualStartedAt = new Date();
    }
    await session.save();

    if (wantsJson(req)) {
      return res.json({ success: true, session });
    }
    return res.redirect('/admin/live-examinations');
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/live-examinations/:sessionId/evaluate
 */
exports.evaluate = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(sessionId)) {
      return res.status(400).json({ success: false, message: 'Invalid sessionId.' });
    }

    const marks = Number(req.body.marks);
    const feedback = String(req.body.feedback || '').trim();
    if (Number.isNaN(marks) || marks < 0 || marks > 50) {
      return res.status(400).json({ success: false, message: 'Marks must be between 0 and 50.' });
    }

    const existing = await LiveExaminationSession.findById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Live session not found.' });
    }

    if (existing.resultStatus === 'passed' || existing.resultStatus === 'failed') {
      return res.status(409).json({ success: false, message: 'This live session has already been evaluated.' });
    }

    if (existing.resultStatus === 'cancelled') {
      return res.status(409).json({ success: false, message: 'Cannot evaluate a cancelled live session.' });
    }

    if (existing.attendanceStatus !== 'present') {
      return res.status(400).json({
        success: false,
        message: 'Only students marked present can be evaluated.',
      });
    }

    const passingMarks =
      req.body.passingMarks !== undefined && req.body.passingMarks !== ''
        ? Number(req.body.passingMarks)
        : existing.passingMarks;

    if (Number.isNaN(passingMarks) || passingMarks < 1 || passingMarks > 50) {
      return res.status(400).json({ success: false, message: 'Passing marks must be between 1 and 50.' });
    }

    const isPassed = marks >= passingMarks;
    const now = new Date();
    const actorId = req.user?._id || req.session?.userId || null;
    const actorName = req.user?.name || 'Admin';

    // Atomic guard against duplicate/concurrent evaluations
    const updated = await LiveExaminationSession.findOneAndUpdate(
      {
        _id: sessionId,
        attendanceStatus: 'present',
        resultStatus: 'scheduled',
      },
      {
        $set: {
          marks,
          passingMarks,
          feedback,
          evaluatedBy: actorId,
          evaluatedAt: now,
          resultStatus: isPassed ? 'passed' : 'failed',
          actualEndedAt: existing.actualEndedAt || now,
        },
        $push: {
          auditTrail: {
            action: 'evaluated',
            previousMarks: existing.marks ?? null,
            newMarks: marks,
            previousAttendance: existing.attendanceStatus,
            newAttendance: 'present',
            previousResultStatus: existing.resultStatus,
            newResultStatus: isPassed ? 'passed' : 'failed',
            reason: feedback || 'Initial Live evaluation',
            actorId,
            actorName,
            timestamp: now,
          },
        },
      },
      { new: true }
    )
      .populate('studentId', 'fullName email')
      .populate('courseId', 'title');

    if (!updated) {
      return res.status(409).json({
        success: false,
        message: 'Evaluation conflict: session was already evaluated or is no longer eligible.',
      });
    }

    await CourseAssessmentProgress.updateOne(
      { studentId: updated.studentId._id || updated.studentId, courseId: updated.courseId._id || updated.courseId },
      {
        $set: {
          liveStatus: isPassed ? 'passed' : 'failed',
          liveMarks: marks,
          liveStartedAt: updated.actualStartedAt,
          liveEndedAt: updated.actualEndedAt,
        },
      }
    );

    if (process.env.NODE_ENV !== 'test' || process.env.ENABLE_TEST_EMAIL === 'true') {
      await liveNotificationService.dispatchFinalLiveResultEmail(updated._id, {
        baseUrl: liveNotificationService.resolveBaseUrl(req),
      });
    } else if (updated.studentId?.email) {
      try {
        await emailService.sendLiveResultEmail(updated.studentId.email, {
          studentName: updated.studentId.fullName,
          courseTitle: updated.courseId?.title || 'Course',
          marks,
          totalMarks: 50,
          passingMarks,
          isPassed,
          feedback,
        });
      } catch (emailErr) {
        console.warn('[Live Exam] Result email failed (evaluation saved):', emailErr.message);
      }
    }

    if (wantsJson(req)) {
      return res.json({ success: true, session: updated, isPassed });
    }
    return res.redirect('/admin/live-examinations');
  } catch (err) {
    return next(err);
  }
};

function validateLiveInputs(body, defaultPassing = 25, existingAttendance = 'present') {
  const attendanceStatus = ['present', 'absent'].includes(body?.attendanceStatus)
    ? body.attendanceStatus
    : existingAttendance;

  if (!['present', 'absent'].includes(attendanceStatus)) {
    return { error: 'Attendance must be present or absent.' };
  }

  const rawPassing = body?.passingMarks;
  const passingMarks = rawPassing !== undefined && rawPassing !== '' ? Number(rawPassing) : Number(defaultPassing || 25);
  if (!Number.isFinite(passingMarks) || passingMarks < 1 || passingMarks > 50) {
    return { error: 'Passing marks must be between 1 and 50.' };
  }

  let parsedMarks = 0;
  if (attendanceStatus === 'absent') {
    const hasNonZero = body?.marks !== undefined && body?.marks !== '' && Number(body.marks) !== 0;
    if (hasNonZero) {
      return { error: 'Cannot award positive marks or mark an absent student as passed.' };
    }
    parsedMarks = 0;
  } else {
    if (body?.marks === undefined || body?.marks === '') {
      return { error: 'Marks between 0 and 50 are required.' };
    }
    parsedMarks = Number(body.marks);
    if (!Number.isFinite(parsedMarks) || parsedMarks < 0 || parsedMarks > 50) {
      return { error: 'Marks must be between 0 and 50.' };
    }
  }

  const isPassed = attendanceStatus === 'present' && parsedMarks >= passingMarks;
  return {
    attendanceStatus,
    passingMarks,
    parsedMarks,
    isPassed,
    resultStatus: isPassed ? 'passed' : 'failed',
    feedback: String(body?.feedback || '').trim(),
  };
}

async function ensureLiveEligibilityProgress(studentId, courseId) {
  let progress = await CourseAssessmentProgress.findOne({ studentId, courseId });
  if (progress && progress.practicalStatus === 'passed' && progress.liveStatus !== 'locked') {
    return progress;
  }
  const pracExamIds = await Examination.find({ courseId, stage: 'practical' }).distinct('_id');
  const passedPracResult = pracExamIds.length
    ? await ExamResult.findOne({
        studentId,
        examinationId: { $in: pracExamIds },
        resultStatus: 'finalized',
        isPassed: true,
      }).sort({ finalizedAt: -1, createdAt: -1 })
    : null;
  if (passedPracResult) {
    await assessmentProgressService.syncProgressFromResult(passedPracResult);
    progress = await CourseAssessmentProgress.findOne({ studentId, courseId });
  }
  return progress;
}

/**
 * POST /admin/live-examinations/evaluate
 * Live evaluation / marks entry from Student Mark Sheet (or Live page).
 * Enforces eligibility, 0-50 range, absent-cannot-pass rule, and atomic conflict locking.
 */
exports.evaluateMarkSheet = async (req, res, next) => {
  const redirectBack = req.body?.redirectTo || '/admin/exam-results?tab=mark-sheet';
  const sendErr = (statusCode, msg) => {
    if (wantsJson(req)) return res.status(statusCode).json({ success: false, message: msg });
    req.flash('error', msg);
    return safeRedirect(req, res, redirectBack);
  };

  try {
    const { studentId, courseId, sessionId = '', scheduledAt = '' } = req.body;
    if (!mongoose.Types.ObjectId.isValid(studentId) || !mongoose.Types.ObjectId.isValid(courseId)) {
      return sendErr(400, 'Invalid studentId or courseId.');
    }

    const scheduledDate = scheduledAt ? new Date(scheduledAt) : new Date();
    if (Number.isNaN(scheduledDate.getTime())) {
      return sendErr(400, 'Valid examination date is required.');
    }

    const progress = await ensureLiveEligibilityProgress(studentId, courseId);
    if (!progress || progress.practicalStatus !== 'passed' || progress.liveStatus === 'locked') {
      return sendErr(403, 'Student is not eligible for Live Examination (Practical stage must be passed).');
    }

    const existingEvaluated = await LiveExaminationSession.findOne({
      studentId,
      courseId,
      resultStatus: { $in: ['passed', 'failed'] },
    }).lean();
    if (existingEvaluated) {
      return sendErr(409, 'Live examination has already been evaluated. Use Authorized Correction to update marks.');
    }

    const existingScheduled = sessionId && mongoose.Types.ObjectId.isValid(sessionId)
      ? await LiveExaminationSession.findOne({ _id: sessionId, studentId, courseId, resultStatus: 'scheduled' })
      : await LiveExaminationSession.findOne({ studentId, courseId, resultStatus: 'scheduled' }).sort({ scheduledAt: -1 });

    // Preserve configured session passingMarks; never silently override an existing session threshold
    const configuredPassing = existingScheduled
      ? existingScheduled.passingMarks
      : req.body.passingMarks;
    const validated = validateLiveInputs(
      { ...req.body, passingMarks: configuredPassing },
      existingScheduled?.passingMarks || 25,
      'present'
    );
    if (validated.error) {
      return sendErr(400, validated.error);
    }

    const now = new Date();
    const actorId = req.user?._id || req.session?.userId || null;
    const actorName = req.user?.name || 'Admin';

    // Atomic stage-status lock on unique CourseAssessmentProgress (studentId + courseId)
    const lockedProgress = await CourseAssessmentProgress.findOneAndUpdate(
      {
        _id: progress._id,
        practicalStatus: 'passed',
        liveStatus: { $in: ['eligible', 'scheduled'] },
      },
      {
        $set: {
          liveStatus: validated.resultStatus,
          liveMarks: validated.parsedMarks,
          liveScheduledAt: existingScheduled?.scheduledAt || scheduledDate,
          liveStartedAt: existingScheduled?.actualStartedAt || (validated.attendanceStatus === 'present' ? scheduledDate : null),
          liveEndedAt: now,
        },
      },
      { new: true }
    );

    if (!lockedProgress) {
      return sendErr(409, 'Live evaluation conflict: student progression was already evaluated or updated.');
    }

    const auditEntry = {
      action: 'evaluated',
      previousMarks: existingScheduled?.marks ?? null,
      newMarks: validated.parsedMarks,
      previousAttendance: existingScheduled?.attendanceStatus || 'pending',
      newAttendance: validated.attendanceStatus,
      previousResultStatus: existingScheduled?.resultStatus || 'scheduled',
      newResultStatus: validated.resultStatus,
      reason: validated.feedback || 'Live evaluation saved',
      actorId,
      actorName,
      timestamp: now,
    };

    let savedSession = null;
    try {
      if (existingScheduled) {
        savedSession = await LiveExaminationSession.findOneAndUpdate(
          { _id: existingScheduled._id, resultStatus: 'scheduled' },
          {
            $set: {
              scheduledAt: scheduledAt ? scheduledDate : existingScheduled.scheduledAt,
              attendanceStatus: validated.attendanceStatus,
              marks: validated.parsedMarks,
              passingMarks: validated.passingMarks,
              feedback: validated.feedback,
              evaluatedBy: actorId,
              evaluatedAt: now,
              actualStartedAt: existingScheduled.actualStartedAt || (validated.attendanceStatus === 'present' ? scheduledDate : null),
              actualEndedAt: now,
              resultStatus: validated.resultStatus,
            },
            $push: { auditTrail: auditEntry },
          },
          { new: true }
        )
          .populate('studentId', 'fullName email')
          .populate('courseId', 'title')
          .populate('evaluatedBy', 'name email');
        if (!savedSession) {
          throw new Error('Live session lock conflict while saving evaluation.');
        }
      } else {
        const created = await LiveExaminationSession.create({
          studentId,
          courseId,
          scheduledAt: scheduledDate,
          attendanceStatus: validated.attendanceStatus,
          actualStartedAt: validated.attendanceStatus === 'present' ? scheduledDate : null,
          actualEndedAt: now,
          marks: validated.parsedMarks,
          passingMarks: validated.passingMarks,
          feedback: validated.feedback,
          evaluatedBy: actorId,
          evaluatedAt: now,
          resultStatus: validated.resultStatus,
          auditTrail: [auditEntry],
        });
        savedSession = await LiveExaminationSession.findById(created._id)
          .populate('studentId', 'fullName email')
          .populate('courseId', 'title')
          .populate('evaluatedBy', 'name email');
      }
    } catch (sessionSaveErr) {
      // Compensate CourseAssessmentProgress rollback so partial state never triggers email or locks retries
      await CourseAssessmentProgress.updateOne(
        { _id: progress._id },
        {
          $set: {
            liveStatus: progress.liveStatus,
            liveMarks: progress.liveMarks ?? null,
            liveScheduledAt: progress.liveScheduledAt ?? null,
            liveStartedAt: progress.liveStartedAt ?? null,
            liveEndedAt: progress.liveEndedAt ?? null,
          },
        }
      ).catch(() => {});
      if (wantsJson(req)) {
        return res.status(500).json({ success: false, message: 'Failed to save Live evaluation; changes rolled back.' });
      }
      return next(sessionSaveErr);
    }

    const emailOutcome = await liveNotificationService.dispatchFinalLiveResultEmail(savedSession._id, {
      baseUrl: liveNotificationService.resolveBaseUrl(req),
    });

    const latestSession = await LiveExaminationSession.findById(savedSession._id)
      .populate('studentId', 'fullName email')
      .populate('courseId', 'title')
      .populate('evaluatedBy', 'name email')
      .lean();

    if (wantsJson(req)) {
      return res.status(200).json({
        success: true,
        session: latestSession || savedSession,
        isPassed: validated.isPassed,
        emailSent: Boolean(emailOutcome.sent),
        emailStatus: emailOutcome,
      });
    }
    let flashMsg = `Live evaluation saved (${validated.parsedMarks}/50 — ${validated.isPassed ? 'PASSED' : 'FAILED'}).`;
    if (emailOutcome.sent) {
      flashMsg += ' Final assessment result email sent.';
    } else if (emailOutcome.status === 'failed') {
      flashMsg += ' Final result email failed; retry from Student Mark Sheet details.';
    }
    req.flash('success', flashMsg);
    return safeRedirect(req, res, redirectBack);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/live-examinations/:sessionId/re-evaluate
 * Authorized correction for an evaluated LiveExaminationSession with immutable audit trail.
 */
exports.reEvaluate = async (req, res, next) => {
  const { sessionId } = req.params;
  const redirectBack = req.body?.redirectTo || '/admin/exam-results?tab=mark-sheet';
  const sendErr = (statusCode, msg) => {
    if (wantsJson(req)) return res.status(statusCode).json({ success: false, message: msg });
    req.flash('error', msg);
    return safeRedirect(req, res, redirectBack);
  };

  try {
    if (!mongoose.Types.ObjectId.isValid(sessionId)) {
      return sendErr(400, 'Invalid sessionId.');
    }

    const existing = await LiveExaminationSession.findById(sessionId);
    if (!existing) {
      return sendErr(404, 'Live session not found.');
    }
    if (!['passed', 'failed'].includes(existing.resultStatus)) {
      return sendErr(400, 'Correction applies only to already evaluated Live sessions.');
    }

    const scheduledAt = req.body.scheduledAt ? new Date(req.body.scheduledAt) : existing.scheduledAt;
    if (Number.isNaN(scheduledAt.getTime())) {
      return sendErr(400, 'Invalid examination date.');
    }

    // Preserve configured session passingMarks during authorized marks correction
    const validated = validateLiveInputs(
      {
        ...req.body,
        passingMarks: existing.passingMarks,
        marks: req.body.marks !== undefined ? req.body.marks : existing.marks,
        feedback: req.body.feedback !== undefined ? req.body.feedback : existing.feedback,
      },
      existing.passingMarks,
      existing.attendanceStatus
    );
    if (validated.error) {
      return sendErr(400, validated.error);
    }

    const now = new Date();
    const actorId = req.user?._id || req.session?.userId || null;
    const actorName = req.user?.name || 'Admin';
    const reason = String(req.body.correctionReason || validated.feedback || 'Authorized Live marks correction').trim();

    const hasSubstantiveChange =
      Number(existing.marks ?? -1) !== Number(validated.parsedMarks) ||
      existing.attendanceStatus !== validated.attendanceStatus ||
      existing.resultStatus !== validated.resultStatus;

    const updated = await LiveExaminationSession.findByIdAndUpdate(
      existing._id,
      {
        $set: {
          scheduledAt,
          attendanceStatus: validated.attendanceStatus,
          marks: validated.parsedMarks,
          passingMarks: validated.passingMarks,
          feedback: validated.feedback,
          evaluatedBy: actorId,
          evaluatedAt: now,
          resultStatus: validated.resultStatus,
          actualEndedAt: existing.actualEndedAt || now,
          ...(hasSubstantiveChange ? { 'finalResultEmail.status': 'not_applicable', 'finalResultEmail.failureReason': '' } : {}),
        },
        $push: {
          auditTrail: {
            action: 'corrected',
            previousMarks: existing.marks ?? null,
            newMarks: validated.parsedMarks,
            previousAttendance: existing.attendanceStatus,
            newAttendance: validated.attendanceStatus,
            previousResultStatus: existing.resultStatus,
            newResultStatus: validated.resultStatus,
            reason,
            actorId,
            actorName,
            timestamp: now,
          },
        },
      },
      { new: true }
    )
      .populate('studentId', 'fullName email')
      .populate('courseId', 'title')
      .populate('evaluatedBy', 'name email');

    try {
      await CourseAssessmentProgress.updateOne(
        { studentId: existing.studentId, courseId: existing.courseId },
        {
          $set: {
            liveStatus: validated.resultStatus,
            liveMarks: validated.parsedMarks,
            liveScheduledAt: scheduledAt,
            liveEndedAt: now,
          },
        }
      );
    } catch (progressErr) {
      await LiveExaminationSession.updateOne(
        { _id: existing._id },
        {
          $set: {
            scheduledAt: existing.scheduledAt,
            attendanceStatus: existing.attendanceStatus,
            marks: existing.marks,
            passingMarks: existing.passingMarks,
            feedback: existing.feedback,
            evaluatedBy: existing.evaluatedBy,
            evaluatedAt: existing.evaluatedAt,
            resultStatus: existing.resultStatus,
            actualEndedAt: existing.actualEndedAt,
            ...(hasSubstantiveChange
              ? {
                  'finalResultEmail.status': existing.finalResultEmail?.status || 'not_applicable',
                  'finalResultEmail.failureReason': existing.finalResultEmail?.failureReason || '',
                }
              : {}),
          },
          $pop: { auditTrail: 1 },
        }
      ).catch(() => {});
      if (wantsJson(req)) {
        return res.status(500).json({ success: false, message: 'Failed to update assessment progress; correction rolled back.' });
      }
      return next(progressErr);
    }

    let emailOutcome = {
      attempted: false,
      sent: false,
      status: updated?.finalResultEmail?.status || 'not_applicable',
    };
    if (hasSubstantiveChange) {
      emailOutcome = await liveNotificationService.dispatchFinalLiveResultEmail(updated._id, {
        isCorrection: true,
        baseUrl: liveNotificationService.resolveBaseUrl(req),
      });
    }

    const latestUpdated = await LiveExaminationSession.findById(updated._id)
      .populate('studentId', 'fullName email')
      .populate('courseId', 'title')
      .populate('evaluatedBy', 'name email')
      .lean();

    if (wantsJson(req)) {
      return res.status(200).json({
        success: true,
        session: latestUpdated || updated,
        isPassed: validated.isPassed,
        emailSent: Boolean(emailOutcome.sent),
        emailStatus: emailOutcome,
      });
    }
    let flashMsg = `Live evaluation corrected (${validated.parsedMarks}/50 — ${validated.isPassed ? 'PASSED' : 'FAILED'}).`;
    if (emailOutcome.sent) {
      flashMsg += ' Updated final assessment result email sent.';
    } else if (emailOutcome.status === 'failed') {
      flashMsg += ' Notification email failed; retry from Student Mark Sheet details.';
    }
    req.flash('success', flashMsg);
    return safeRedirect(req, res, redirectBack);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/live-examinations/:sessionId/retry-result-email
 * Retry sending failed Final Assessment Result email without mutating Live marks.
 */
exports.retryResultEmail = async (req, res, next) => {
  const { sessionId } = req.params;
  const redirectBack = req.body?.redirectTo || '/admin/exam-results?tab=mark-sheet';
  const sendErr = (statusCode, msg) => {
    if (wantsJson(req)) return res.status(statusCode).json({ success: false, message: msg });
    req.flash('error', msg);
    return safeRedirect(req, res, redirectBack);
  };

  try {
    if (!mongoose.Types.ObjectId.isValid(sessionId)) {
      return sendErr(400, 'Invalid sessionId.');
    }

    const session = await LiveExaminationSession.findById(sessionId);
    if (!session || !['passed', 'failed'].includes(session.resultStatus)) {
      return sendErr(404, 'Finalized Live examination session not found.');
    }

    const emailOutcome = await liveNotificationService.dispatchFinalLiveResultEmail(session._id, {
      allowRetry: true,
      baseUrl: liveNotificationService.resolveBaseUrl(req),
    });
    const latest = await LiveExaminationSession.findById(session._id).select('finalResultEmail').lean();

    if (wantsJson(req)) {
      const ok = Boolean(emailOutcome.sent || emailOutcome.alreadySent);
      return res.status(ok ? 200 : 502).json({
        success: ok,
        message: emailOutcome.sent
          ? 'Final assessment result email sent successfully.'
          : emailOutcome.alreadySent
            ? 'Final assessment result email was already sent.'
            : emailOutcome.failureReason || 'Failed to send final result email.',
        notification: latest?.finalResultEmail || emailOutcome,
      });
    }

    if (emailOutcome.sent) {
      req.flash('success', `Final assessment result email sent to ${emailOutcome.recipient}.`);
    } else if (emailOutcome.alreadySent) {
      req.flash('info', 'Final assessment result email was already sent.');
    } else {
      req.flash('error', `Email retry failed: ${emailOutcome.failureReason || 'SMTP error'}`);
    }
    return safeRedirect(req, res, redirectBack);
  } catch (err) {
    return next(err);
  }
};
