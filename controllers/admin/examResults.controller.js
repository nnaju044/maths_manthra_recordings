/**
 * controllers/admin/examResults.controller.js
 * Admin Exam Results & Passed Students Management (/admin/exam-results).
 */
const mongoose = require('mongoose');
const ExamAttempt = require('../../models/ExamAttempt');
const ExamResult = require('../../models/ExamResult');
const ExamResponse = require('../../models/ExamResponse');
const Examination = require('../../models/Examination');
const Course = require('../../models/Course');
const CertificateStudent = require('../../models/CertificateStudent');
const CourseAssessmentProgress = require('../../models/CourseAssessmentProgress');
const LiveExaminationSession = require('../../models/LiveExaminationSession');
const assessmentProgressService = require('../../services/assessmentProgress.service');
const practicalNotificationService = require('../../services/practicalNotification.service');
const markSheetService = require('../../services/markSheet.service');

function wantsJson(req) {
  return (
    req.xhr ||
    (req.headers.accept && req.headers.accept.includes('application/json'))
  );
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

/**
 * GET /admin/exam-results
 */
exports.index = async (req, res, next) => {
  try {
    const {
      tab = 'mark-sheet',
      search = '',
      examinationId = '',
      courseId = '',
      stage = '',
      result = '',
      theoryStatus = '',
      practicalStatus = '',
      liveStatus = '',
      overallStatus = '',
      sortBy = 'name_asc',
      page = '1',
    } = req.query;

    const currentPage = Math.max(1, parseInt(page, 10) || 1);
    const limit = 20;

    // Summary stats (distinct students vs total attempts)
    const [
      totalExamAttempts,
      totalLiveSessions,
      passedExamStudentIds,
      passedLiveStudentIds,
      failedExamStudentIds,
      failedLiveStudentIds,
      certificationEligibleCount,
      examinationsList,
      coursesList,
    ] = await Promise.all([
      ExamAttempt.countDocuments({}),
      LiveExaminationSession.countDocuments({}),
      ExamResult.distinct('studentId', { resultStatus: 'finalized', isPassed: true }),
      LiveExaminationSession.distinct('studentId', { resultStatus: 'passed' }),
      ExamResult.distinct('studentId', { resultStatus: 'finalized', isPassed: false }),
      LiveExaminationSession.distinct('studentId', { resultStatus: 'failed' }),
      CourseAssessmentProgress.countDocuments({
        theoryStatus: 'passed',
        practicalStatus: 'passed',
        liveStatus: 'passed',
      }),
      Examination.find({}).select('title stage').sort({ title: 1 }).lean(),
      Course.find({}).select('title').sort({ title: 1 }).lean(),
    ]);

    const uniquePassedStudents = new Set([
      ...passedExamStudentIds.map(String),
      ...passedLiveStudentIds.map(String),
    ]);
    const uniqueFailedStudents = new Set([
      ...failedExamStudentIds.map(String),
      ...failedLiveStudentIds.map(String),
    ]);

    const summary = {
      totalAttempts: totalExamAttempts + totalLiveSessions,
      passedStudents: uniquePassedStudents.size,
      failedStudents: uniqueFailedStudents.size,
      certificationEligible: certificationEligibleCount,
    };

    // Fetch all progress records for enrichment
    const allProgress = await CourseAssessmentProgress.find({})
      .populate('studentId', 'fullName email studentId')
      .populate('courseId', 'title slug')
      .lean();

    const progressMap = new Map();
    for (const p of allProgress) {
      const sId = String(p.studentId?._id || p.studentId);
      const cId = String(p.courseId?._id || p.courseId);
      progressMap.set(`${sId}:${cId}`, p);
    }

    const searchLower = String(search || '').trim().toLowerCase();

    if (tab === 'mark-sheet') {
      const markSheetData = await markSheetService.getMarkSheet({
        search,
        courseId,
        theoryStatus,
        practicalStatus,
        liveStatus,
        overallStatus,
        sortBy,
        page: currentPage,
        limit,
      });

      if (wantsJson(req)) {
        return res.json({
          success: true,
          summary,
          tab,
          markSheetRows: markSheetData.rows,
          pagination: markSheetData.pagination,
        });
      }

      return res.render('admin/examinations/results', {
        title: 'Student Examination Mark Sheet — Admin',
        layout: 'layouts/admin',
        currentPage: 'exam-results',
        summary,
        tab,
        markSheetRows: markSheetData.rows,
        rows: [],
        eligibleRows: [],
        examinationsList,
        coursesList,
        filters: {
          search,
          examinationId,
          courseId,
          stage,
          result,
          theoryStatus,
          practicalStatus,
          liveStatus,
          overallStatus,
          sortBy,
        },
        pagination: markSheetData.pagination,
      });
    }

    if (tab === 'eligible') {
      let eligibleRows = allProgress.filter(
        (p) =>
          p.theoryStatus === 'passed' &&
          p.practicalStatus === 'passed' &&
          p.liveStatus === 'passed'
      );

      if (courseId && mongoose.Types.ObjectId.isValid(courseId)) {
        eligibleRows = eligibleRows.filter((p) => String(p.courseId?._id || p.courseId) === courseId);
      }
      if (searchLower) {
        eligibleRows = eligibleRows.filter((p) => {
          const name = String(p.studentId?.fullName || '').toLowerCase();
          const email = String(p.studentId?.email || '').toLowerCase();
          return name.includes(searchLower) || email.includes(searchLower);
        });
      }

      const totalRows = eligibleRows.length;
      const totalPages = Math.max(1, Math.ceil(totalRows / limit));
      const pagedEligible = eligibleRows.slice((currentPage - 1) * limit, currentPage * limit);

      if (wantsJson(req)) {
        return res.json({
          success: true,
          summary,
          tab,
          eligibleRows: pagedEligible,
          pagination: { currentPage, totalPages, totalRows },
        });
      }

      return res.render('admin/examinations/results', {
        title: 'Exam Results & Passed Students — Admin',
        layout: 'layouts/admin',
        currentPage: 'exam-results',
        summary,
        tab,
        markSheetRows: [],
        rows: [],
        eligibleRows: pagedEligible,
        examinationsList,
        coursesList,
        filters: {
          search,
          examinationId,
          courseId,
          stage,
          result,
          theoryStatus,
          practicalStatus,
          liveStatus,
          overallStatus,
          sortBy,
        },
        pagination: { currentPage, totalPages, totalRows },
      });
    }

    // Unified ExamResult (Theory & Practical) + LiveExaminationSession (Live)
    const [examResults, liveSessions] = await Promise.all([
      ExamResult.find({})
        .populate('studentId', 'fullName email studentId')
        .populate({ path: 'examinationId', select: 'title stage courseId totalMarks passingMarks', populate: { path: 'courseId', select: 'title' } })
        .populate('attemptId', 'submittedAt createdAt status')
        .sort({ createdAt: -1 })
        .lean(),
      LiveExaminationSession.find({})
        .populate('studentId', 'fullName email studentId')
        .populate('courseId', 'title')
        .sort({ updatedAt: -1 })
        .lean(),
    ]);

    let rows = [];

    for (const r of examResults) {
      const examStage = r.examinationId?.stage || 'theory';
      const cId = String(r.examinationId?.courseId?._id || r.examinationId?.courseId || '');
      const sId = String(r.studentId?._id || r.studentId || '');
      const prog = progressMap.get(`${sId}:${cId}`) || null;
      const isPending = r.resultStatus === 'pending_evaluation';

      rows.push({
        type: 'exam',
        id: String(r._id),
        studentId: sId,
        studentName: r.studentId?.fullName || 'Student',
        studentEmail: r.studentId?.email || '',
        courseId: cId,
        courseTitle: r.examinationId?.courseId?.title || '-',
        examinationId: String(r.examinationId?._id || ''),
        examinationTitle: r.examinationId?.title || 'Examination',
        stage: examStage,
        attemptNumber: r.attemptNumber || 1,
        marksObtained: r.obtainedMarks ?? 0,
        maxMarks: r.totalAvailableMarks || r.examinationId?.totalMarks || 100,
        percentage: r.percentage ?? 0,
        status: isPending ? 'pending' : (r.isPassed ? 'passed' : 'failed'),
        submittedAt: r.attemptId?.submittedAt || r.createdAt,
        certificationEligible: Boolean(
          prog &&
          prog.theoryStatus === 'passed' &&
          prog.practicalStatus === 'passed' &&
          prog.liveStatus === 'passed'
        ),
        certificateApproved: Boolean(prog?.certificateApproved),
        progressCardApproved: Boolean(prog?.progressCardApproved),
      });
    }

    for (const l of liveSessions) {
      const cId = String(l.courseId?._id || l.courseId || '');
      const sId = String(l.studentId?._id || l.studentId || '');
      const prog = progressMap.get(`${sId}:${cId}`) || null;
      const status =
        l.resultStatus === 'passed'
          ? 'passed'
          : l.resultStatus === 'failed'
          ? 'failed'
          : 'pending';

      rows.push({
        type: 'live',
        id: String(l._id),
        studentId: sId,
        studentName: l.studentId?.fullName || 'Student',
        studentEmail: l.studentId?.email || '',
        courseId: cId,
        courseTitle: l.courseId?.title || '-',
        examinationId: '',
        examinationTitle: 'Live Examination',
        stage: 'live',
        attemptNumber: 1,
        marksObtained: l.marks ?? 0,
        maxMarks: 50,
        percentage: l.marks !== null && l.marks !== undefined ? Math.round((l.marks / 50) * 100) : 0,
        status,
        submittedAt: l.actualEndedAt || l.scheduledAt || l.updatedAt,
        certificationEligible: Boolean(
          prog &&
          prog.theoryStatus === 'passed' &&
          prog.practicalStatus === 'passed' &&
          prog.liveStatus === 'passed'
        ),
        certificateApproved: Boolean(prog?.certificateApproved),
        progressCardApproved: Boolean(prog?.progressCardApproved),
      });
    }

    // Apply tab filter
    if (tab === 'passed') rows = rows.filter((r) => r.status === 'passed');
    else if (tab === 'failed') rows = rows.filter((r) => r.status === 'failed');
    else if (['theory', 'practical', 'live'].includes(tab)) rows = rows.filter((r) => r.stage === tab);

    // Apply query filters
    if (searchLower) {
      rows = rows.filter(
        (r) =>
          r.studentName.toLowerCase().includes(searchLower) ||
          r.studentEmail.toLowerCase().includes(searchLower)
      );
    }
    if (examinationId) rows = rows.filter((r) => r.examinationId === examinationId);
    if (courseId) rows = rows.filter((r) => r.courseId === courseId);
    if (stage) rows = rows.filter((r) => r.stage === stage);
    if (result) rows = rows.filter((r) => r.status === result);

    rows.sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));

    const totalRows = rows.length;
    const totalPages = Math.max(1, Math.ceil(totalRows / limit));
    const pagedRows = rows.slice((currentPage - 1) * limit, currentPage * limit);

    if (wantsJson(req)) {
      return res.json({
        success: true,
        summary,
        tab,
        rows: pagedRows,
        pagination: { currentPage, totalPages, totalRows },
      });
    }

    return res.render('admin/examinations/results', {
      title: 'Exam Results & Passed Students — Admin',
      layout: 'layouts/admin',
      currentPage: 'exam-results',
      summary,
      tab,
      markSheetRows: [],
      rows: pagedRows,
      eligibleRows: [],
      examinationsList,
      coursesList,
      filters: {
        search,
        examinationId,
        courseId,
        stage,
        result,
        theoryStatus,
        practicalStatus,
        liveStatus,
        overallStatus,
        sortBy,
      },
      pagination: { currentPage, totalPages, totalRows },
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /admin/exam-results/student/:studentId/course/:courseId
 * Student-course comprehensive Mark Sheet detail page.
 */
exports.showStudentMarkSheetDetail = async (req, res, next) => {
  try {
    const { studentId, courseId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId) || !mongoose.Types.ObjectId.isValid(courseId)) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Invalid student or course ID.' });
      req.flash('error', 'Invalid student or course identifier.');
      return safeRedirect(req, res, '/admin/exam-results?tab=mark-sheet');
    }

    const detail = await markSheetService.getStudentCourseMarkSheetDetail(studentId, courseId);
    if (!detail) {
      if (wantsJson(req)) return res.status(404).json({ success: false, message: 'Student mark sheet record not found.' });
      req.flash('error', 'Student mark sheet record not found.');
      return safeRedirect(req, res, '/admin/exam-results?tab=mark-sheet');
    }

    if (wantsJson(req)) {
      return res.json({ success: true, detail });
    }

    return res.render('admin/examinations/student-marksheet-detail', {
      title: `${detail.studentName} — Mark Sheet Details`,
      layout: 'layouts/admin',
      currentPage: 'exam-results',
      detail,
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /admin/exam-results/:type/:id
 */
exports.show = async (req, res, next) => {
  try {
    const { type, id } = req.params;
    if (!['exam', 'live'].includes(type) || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid result identifier.' });
    }

    if (type === 'live') {
      const session = await LiveExaminationSession.findById(id)
        .populate('studentId', 'fullName email studentId')
        .populate('courseId', 'title slug')
        .populate('evaluatedBy', 'name email')
        .lean();

      if (!session) {
        return res.status(404).json({ success: false, message: 'Live result not found.' });
      }

      const progress = await CourseAssessmentProgress.findOne({
        studentId: session.studentId?._id,
        courseId: session.courseId?._id,
      }).lean();

      if (wantsJson(req)) {
        return res.json({ success: true, type: 'live', session, progress });
      }

      return res.render('admin/examinations/result-detail', {
        title: 'Live Result Details — Admin',
        layout: 'layouts/admin',
        currentPage: 'exam-results',
        type: 'live',
        session,
        examResult: null,
        responses: [],
        previousAttempts: [],
        progress,
      });
    }

    // type === 'exam'
    const examResult = await ExamResult.findById(id)
      .populate('studentId', 'fullName email studentId')
      .populate({ path: 'examinationId', populate: { path: 'courseId', select: 'title slug' } })
      .populate('attemptId')
      .lean();

    if (!examResult) {
      return res.status(404).json({ success: false, message: 'Exam result not found.' });
    }

    const [responses, previousAttempts, progress] = await Promise.all([
      examResult.attemptId?._id
        ? ExamResponse.find({ attemptId: examResult.attemptId._id }).populate('originalQuestionId').lean()
        : [],
      ExamAttempt.find({
        examinationId: examResult.examinationId?._id,
        studentId: examResult.studentId?._id,
      })
        .sort({ attemptNumber: -1 })
        .lean(),
      examResult.examinationId?.courseId?._id
        ? CourseAssessmentProgress.findOne({
            studentId: examResult.studentId?._id,
            courseId: examResult.examinationId.courseId._id,
          }).lean()
        : null,
    ]);

    const snapshotList = (examResult.attemptId && examResult.attemptId.questionSnapshot) || [];
    const snapshotById = new Map(snapshotList.map((q) => [String(q._id), q]));
    const orderById = new Map(snapshotList.map((q, idx) => [String(q._id), idx]));

    const sortedResponses = responses.slice().sort((a, b) => {
      const ia = orderById.has(String(a.snapshotQuestionId)) ? orderById.get(String(a.snapshotQuestionId)) : 999999;
      const ib = orderById.has(String(b.snapshotQuestionId)) ? orderById.get(String(b.snapshotQuestionId)) : 999999;
      return ia - ib;
    });

    const detailedResponses = sortedResponses.map((resp) => {
      const snap = snapshotById.get(String(resp.snapshotQuestionId)) || null;
      const orig = resp.originalQuestionId || null;
      const options = (snap?.options && snap.options.length ? snap.options : orig?.options) || [];
      const optionMap = new Map(options.map((o) => [String(o.optionId), o.text]));

      const formatAns = (val) => {
        if (val === null || val === undefined || val === '') return '—';
        if (Array.isArray(val)) {
          return val.length ? val.map((v) => optionMap.get(String(v)) || String(v)).join(', ') : '—';
        }
        return optionMap.get(String(val)) || String(val);
      };

      const rawCorrect =
        (snap?.privateAnswerKeys?.correctAnswers?.length ? snap.privateAnswerKeys.correctAnswers : null) ||
        (snap?.privateAnswerKeys?.acceptedAnswers?.length ? snap.privateAnswerKeys.acceptedAnswers : null) ||
        (orig?.correctAnswers?.length ? orig.correctAnswers : null) ||
        (orig?.acceptedAnswers?.length ? orig.acceptedAnswers : null) ||
        [];

      return {
        ...resp,
        questionText: snap?.questionText || orig?.questionText || '[Question unavailable / deleted]',
        questionType: snap?.questionType || orig?.questionType || 'single_choice',
        markingGuideline: orig?.markingGuideline || '',
        maxMarks: resp.maxMarks ?? snap?.marks ?? orig?.marks ?? 1,
        studentAnswerDisplay: formatAns(resp.studentAnswer),
        correctAnswerDisplay: rawCorrect.length ? formatAns(rawCorrect) : 'Manual / Subjective',
      };
    });

    if (wantsJson(req)) {
      return res.json({
        success: true,
        type: 'exam',
        examResult,
        responses: detailedResponses,
        previousAttempts,
        progress,
      });
    }

    return res.render('admin/examinations/result-detail', {
      title: 'Exam Result Details — Admin',
      layout: 'layouts/admin',
      currentPage: 'exam-results',
      type: 'exam',
      session: null,
      examResult,
      responses: detailedResponses,
      previousAttempts,
      progress,
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * Shared helper: validate submitted marks/feedback and compute ExamResult totals.
 */
function buildEvaluationComputation(examResult, exam, responses, body, { isReevaluation = false } = {}) {
  const safeBody = body || {};
  const bodyResponseMarks = (typeof safeBody.responseMarks === 'object' && safeBody.responseMarks) || {};
  const bodyResponseComments = (typeof safeBody.responseComments === 'object' && safeBody.responseComments) || {};
  const targetStatuses = isReevaluation ? ['pending_manual', 'manual_graded'] : ['pending_manual'];
  const manualResponses = responses.filter((r) => targetStatuses.includes(r.evaluationStatus));

  // Support legacy practical submissions with zero ExamResponse records during re-evaluation
  if (responses.length === 0 && isReevaluation && safeBody.marks !== undefined && safeBody.marks !== '') {
    const totalAvailableMarks = Number(examResult.totalAvailableMarks || (exam && exam.totalMarks) || 30);
    const parsedMarks = Number(safeBody.marks);
    if (!Number.isFinite(parsedMarks) || parsedMarks < 0 || parsedMarks > totalAvailableMarks) {
      return { error: `Awarded marks must be a number between 0 and ${totalAvailableMarks}.` };
    }
    const finalObtainedMarks = Math.max(0, Math.round(parsedMarks * 100) / 100);
    const percentage =
      totalAvailableMarks > 0
        ? Math.max(0, Math.round((finalObtainedMarks / totalAvailableMarks) * 1000) / 10)
        : 0;
    const stage = (exam && exam.stage) || 'theory';
    const passingMarks =
      exam && exam.passingMarks !== undefined && exam.passingMarks !== null
        ? Number(exam.passingMarks)
        : stage === 'practical'
          ? 20
          : 40;
    const isPassed =
      finalObtainedMarks >= passingMarks &&
      (stage !== 'theory' || percentage >= assessmentProgressService.THEORY_PASS_PERCENTAGE);

    return {
      plannedUpdates: [],
      totalAvailableMarks,
      finalObtainedMarks,
      percentage,
      correctCount: examResult.correctCount || 0,
      incorrectCount: examResult.incorrectCount || 0,
      unansweredCount: examResult.unansweredCount || 0,
      isPassed,
      stage,
      feedback: String(safeBody.feedback || '').trim(),
    };
  }

  const plannedUpdates = [];
  for (const resp of responses) {
    const respId = String(resp._id);
    const maxMarks = Number(resp.maxMarks || 1);
    const rawMarkInput =
      bodyResponseMarks[respId] !== undefined
        ? bodyResponseMarks[respId]
        : safeBody[`marks_${respId}`] !== undefined
          ? safeBody[`marks_${respId}`]
          : manualResponses.length === 1 && targetStatuses.includes(resp.evaluationStatus) && safeBody.marks !== undefined
            ? safeBody.marks
            : undefined;

    if (targetStatuses.includes(resp.evaluationStatus) || rawMarkInput !== undefined) {
      if (rawMarkInput === undefined || rawMarkInput === '') {
        return { error: `Marks are required for all evaluated descriptive questions (0 to ${maxMarks}).` };
      }

      const parsedMarks = Number(rawMarkInput);
      if (!Number.isFinite(parsedMarks) || parsedMarks < 0 || parsedMarks > maxMarks) {
        return { error: `Awarded marks must be a number between 0 and ${maxMarks}.` };
      }

      const rawComment =
        bodyResponseComments[respId] !== undefined
          ? bodyResponseComments[respId]
          : safeBody[`comment_${respId}`] !== undefined
            ? safeBody[`comment_${respId}`]
            : resp.evaluatorComment || '';

      plannedUpdates.push({
        resp,
        awardedMarks: parsedMarks,
        isCorrect: parsedMarks > 0,
        evaluatorComment: String(rawComment || '').trim(),
      });
    }
  }

  const updateById = new Map(plannedUpdates.map((u) => [String(u.resp._id), u]));

  let totalAvailableMarks = 0;
  let obtainedMarks = 0;
  let correctCount = 0;
  let incorrectCount = 0;
  let unansweredCount = 0;

  for (const resp of responses) {
    const planned = updateById.get(String(resp._id));
    const maxMarks = Number(resp.maxMarks || 1);
    totalAvailableMarks += maxMarks;

    if (planned) {
      obtainedMarks += planned.awardedMarks;
      if (planned.awardedMarks > 0) {
        correctCount += 1;
      } else {
        incorrectCount += 1;
      }
    } else if (resp.evaluationStatus === 'unanswered') {
      unansweredCount += 1;
    } else {
      obtainedMarks += Number(resp.awardedMarks || 0);
      if (resp.isCorrect) {
        correctCount += 1;
      } else {
        incorrectCount += 1;
      }
    }
  }

  if (totalAvailableMarks <= 0) {
    totalAvailableMarks = Number(examResult.totalAvailableMarks || (exam && exam.totalMarks) || 30);
  }

  const finalObtainedMarks = Math.max(0, Math.round(obtainedMarks * 100) / 100);
  const percentage =
    totalAvailableMarks > 0
      ? Math.max(0, Math.round((finalObtainedMarks / totalAvailableMarks) * 1000) / 10)
      : 0;

  const stage = (exam && exam.stage) || 'theory';
  const passingMarks =
    exam && exam.passingMarks !== undefined && exam.passingMarks !== null
      ? Number(exam.passingMarks)
      : stage === 'practical'
        ? 20
        : 40;
  const isPassed =
    finalObtainedMarks >= passingMarks &&
    (stage !== 'theory' || percentage >= assessmentProgressService.THEORY_PASS_PERCENTAGE);

  return {
    plannedUpdates,
    totalAvailableMarks,
    finalObtainedMarks,
    percentage,
    correctCount,
    incorrectCount,
    unansweredCount,
    isPassed,
    stage,
    feedback: String(safeBody.feedback || '').trim(),
  };
}

/**
 * POST /admin/exam-results/exam/:id/evaluate
 * Admin manual evaluation for pending descriptive / manual responses in an ExamResult.
 */
exports.evaluate = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Invalid result ID.' });
      req.flash('error', 'Invalid result ID.');
      return safeRedirect(req, res, '/admin/exam-results');
    }

    const examResult = await ExamResult.findById(id)
      .populate('studentId', 'fullName email studentId')
      .populate('examinationId');

    if (!examResult) {
      if (wantsJson(req)) return res.status(404).json({ success: false, message: 'Exam result not found.' });
      req.flash('error', 'Exam result not found.');
      return safeRedirect(req, res, '/admin/exam-results');
    }

    if (examResult.resultStatus !== 'pending_evaluation') {
      const conflictMsg = 'This examination result has already been evaluated and finalized.';
      if (wantsJson(req)) return res.status(409).json({ success: false, message: conflictMsg });
      req.flash('error', conflictMsg);
      return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
    }

    const exam = examResult.examinationId;
    const responses = await ExamResponse.find({ attemptId: examResult.attemptId });
    const computed = buildEvaluationComputation(examResult, exam, responses, req.body, { isReevaluation: false });

    if (computed.error) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: computed.error });
      req.flash('error', computed.error);
      return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
    }

    const now = new Date();
    // Atomic concurrency guard: only transition from pending_evaluation -> finalized once
    const finalizedResult = await ExamResult.findOneAndUpdate(
      { _id: examResult._id, resultStatus: 'pending_evaluation' },
      {
        $set: {
          obtainedMarks: computed.finalObtainedMarks,
          totalAvailableMarks: computed.totalAvailableMarks,
          percentage: computed.percentage,
          correctCount: computed.correctCount,
          incorrectCount: computed.incorrectCount,
          unansweredCount: computed.unansweredCount,
          pendingManualCount: 0,
          isPassed: computed.isPassed,
          resultStatus: 'finalized',
          finalizedAt: now,
          feedback: computed.feedback,
          evaluatedBy: req.user ? req.user._id : null,
        },
      },
      { new: true }
    );

    if (!finalizedResult) {
      const conflictMsg = 'This examination result has already been evaluated and finalized.';
      if (wantsJson(req)) return res.status(409).json({ success: false, message: conflictMsg });
      req.flash('error', conflictMsg);
      return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
    }

    // Persist per-response manual grades only after winning the atomic lock
    for (const u of computed.plannedUpdates) {
      u.resp.evaluationStatus = 'manual_graded';
      u.resp.awardedMarks = u.awardedMarks;
      u.resp.isCorrect = u.isCorrect;
      u.resp.evaluatorComment = u.evaluatorComment;
      u.resp.evaluatorId = req.user ? req.user._id : null;
      u.resp.evaluatedAt = now;
      await u.resp.save();
    }

    await assessmentProgressService.syncProgressFromResult(finalizedResult);

    // Send Practical PASS email ONLY when evaluated as PASS (never on FAIL)
    let emailOutcome = { attempted: false, sent: false, status: 'not_applicable' };
    if (computed.stage === 'practical' && computed.isPassed) {
      emailOutcome = await practicalNotificationService.dispatchPracticalPassEmail(finalizedResult._id);
    }

    const latestResult = await ExamResult.findById(finalizedResult._id).lean();

    if (wantsJson(req)) {
      return res.status(200).json({
        success: true,
        message: 'Evaluation finalized successfully.',
        result: latestResult || finalizedResult,
        emailSent: Boolean(emailOutcome.sent),
        emailStatus: emailOutcome,
      });
    }

    let flashMsg = `Evaluation finalized (${computed.finalObtainedMarks}/${computed.totalAvailableMarks} — ${computed.isPassed ? 'PASSED' : 'FAILED'}).`;
    if (computed.stage === 'practical' && computed.isPassed) {
      if (emailOutcome.sent) {
        flashMsg += ' Practical PASS email sent to candidate.';
      } else if (emailOutcome.status === 'failed') {
        flashMsg += ' Practical PASS email delivery failed; use Retry Email below.';
      }
    }
    req.flash('success', flashMsg);
    return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/exam-results/exam/:id/re-evaluate
 * Explicit authorized correction workflow for an already finalized result.
 * If FAIL -> PASS on Practical, unlocks Live and dispatches the Practical PASS email once.
 */
exports.reEvaluate = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Invalid result ID.' });
      req.flash('error', 'Invalid result ID.');
      return safeRedirect(req, res, '/admin/exam-results');
    }

    const examResult = await ExamResult.findById(id)
      .populate('studentId', 'fullName email studentId')
      .populate('examinationId');

    if (!examResult) {
      if (wantsJson(req)) return res.status(404).json({ success: false, message: 'Exam result not found.' });
      req.flash('error', 'Exam result not found.');
      return safeRedirect(req, res, '/admin/exam-results');
    }

    if (examResult.resultStatus !== 'finalized') {
      const msg = 'Re-evaluation applies only to finalized results.';
      if (wantsJson(req)) return res.status(400).json({ success: false, message: msg });
      req.flash('error', msg);
      return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
    }

    const exam = examResult.examinationId;
    const responses = await ExamResponse.find({ attemptId: examResult.attemptId });
    const computed = buildEvaluationComputation(examResult, exam, responses, req.body, { isReevaluation: true });

    if (computed.error) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: computed.error });
      req.flash('error', computed.error);
      return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
    }

    const now = new Date();
    const updatedResult = await ExamResult.findOneAndUpdate(
      { _id: examResult._id, resultStatus: 'finalized' },
      {
        $set: {
          obtainedMarks: computed.finalObtainedMarks,
          totalAvailableMarks: computed.totalAvailableMarks,
          percentage: computed.percentage,
          correctCount: computed.correctCount,
          incorrectCount: computed.incorrectCount,
          unansweredCount: computed.unansweredCount,
          pendingManualCount: 0,
          isPassed: computed.isPassed,
          finalizedAt: now,
          feedback: computed.feedback,
          evaluatedBy: req.user ? req.user._id : null,
        },
      },
      { new: true }
    );

    for (const u of computed.plannedUpdates) {
      u.resp.evaluationStatus = 'manual_graded';
      u.resp.awardedMarks = u.awardedMarks;
      u.resp.isCorrect = u.isCorrect;
      u.resp.evaluatorComment = u.evaluatorComment;
      u.resp.evaluatorId = req.user ? req.user._id : null;
      u.resp.evaluatedAt = now;
      await u.resp.save();
    }

    await assessmentProgressService.syncProgressFromResult(updatedResult);

    let emailOutcome = { attempted: false, sent: false, status: updatedResult.practicalPassEmail?.status || 'not_applicable' };
    if (computed.stage === 'practical' && computed.isPassed) {
      emailOutcome = await practicalNotificationService.dispatchPracticalPassEmail(updatedResult._id);
    }

    const latestResult = await ExamResult.findById(updatedResult._id).lean();

    if (wantsJson(req)) {
      return res.status(200).json({
        success: true,
        message: 'Evaluation corrected successfully.',
        result: latestResult || updatedResult,
        emailSent: Boolean(emailOutcome.sent),
        emailStatus: emailOutcome,
      });
    }

    let flashMsg = `Evaluation updated (${computed.finalObtainedMarks}/${computed.totalAvailableMarks} — ${computed.isPassed ? 'PASSED' : 'FAILED'}).`;
    if (computed.stage === 'practical' && computed.isPassed && emailOutcome.sent) {
      flashMsg += ' Practical PASS email sent to candidate.';
    }
    req.flash('success', flashMsg);
    return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /admin/exam-results/exam/:id/retry-pass-email
 * Retry Practical PASS email notification after a prior SMTP failure.
 */
exports.retryPassEmail = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: 'Invalid result ID.' });
      req.flash('error', 'Invalid result ID.');
      return safeRedirect(req, res, '/admin/exam-results');
    }

    const examResult = await ExamResult.findById(id).populate('examinationId', 'stage title');
    if (!examResult) {
      if (wantsJson(req)) return res.status(404).json({ success: false, message: 'Exam result not found.' });
      req.flash('error', 'Exam result not found.');
      return safeRedirect(req, res, '/admin/exam-results');
    }

    const stage = examResult.examinationId?.stage || 'theory';
    if (stage !== 'practical' || examResult.resultStatus !== 'finalized' || !examResult.isPassed) {
      const msg = 'PASS email retry is only allowed for finalized passed Practical results.';
      if (wantsJson(req)) return res.status(400).json({ success: false, message: msg });
      req.flash('error', msg);
      return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
    }

    const emailOutcome = await practicalNotificationService.dispatchPracticalPassEmail(examResult._id, {
      allowRetry: true,
    });
    const latestResult = await ExamResult.findById(examResult._id).lean();

    if (wantsJson(req)) {
      const ok = Boolean(emailOutcome.sent || emailOutcome.alreadySent);
      return res.status(ok ? 200 : 502).json({
        success: ok,
        message: emailOutcome.sent
          ? 'Practical PASS email sent successfully.'
          : emailOutcome.alreadySent
            ? 'Practical PASS email was already sent.'
            : emailOutcome.failureReason || 'Failed to send Practical PASS email.',
        notification: latestResult?.practicalPassEmail || emailOutcome,
      });
    }

    if (emailOutcome.sent) {
      req.flash('success', `Practical PASS email sent to ${emailOutcome.recipient}.`);
    } else if (emailOutcome.alreadySent) {
      req.flash('info', 'Practical PASS email was already sent to this candidate.');
    } else {
      req.flash('error', `Email retry failed: ${emailOutcome.failureReason || 'SMTP error'}`);
    }
    return safeRedirect(req, res, `/admin/exam-results/exam/${id}`);
  } catch (err) {
    return next(err);
  }
};
