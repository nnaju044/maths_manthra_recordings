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

function wantsJson(req) {
  return (
    req.xhr ||
    (req.headers.accept && req.headers.accept.includes('application/json'))
  );
}

/**
 * GET /admin/exam-results
 */
exports.index = async (req, res, next) => {
  try {
    const {
      tab = 'all',
      search = '',
      examinationId = '',
      courseId = '',
      stage = '',
      result = '',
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
        rows: [],
        eligibleRows: pagedEligible,
        examinationsList,
        coursesList,
        filters: { search, examinationId, courseId, stage, result },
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
      rows: pagedRows,
      eligibleRows: [],
      examinationsList,
      coursesList,
      filters: { search, examinationId, courseId, stage, result },
      pagination: { currentPage, totalPages, totalRows },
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
