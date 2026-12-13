/**
 * controllers/admin/live.controller.js
 * Admin management for Stage 3: Live Examination scheduling, attendance, and evaluation.
 */
const mongoose = require('mongoose');
const CourseAssessmentProgress = require('../../models/CourseAssessmentProgress');
const LiveExaminationSession = require('../../models/LiveExaminationSession');
const emailService = require('../../services/email.service');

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
          evaluatedBy: req.session?.userId || null,
          resultStatus: isPassed ? 'passed' : 'failed',
          actualEndedAt: existing.actualEndedAt || now,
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

    if (updated.studentId?.email) {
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
