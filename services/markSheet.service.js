/**
 * services/markSheet.service.js
 * Aggregates student-wise examination mark sheets across Theory, Practical, and Live stages.
 * Enforces latest-attempt selection (never highest score), deferred total calculation (/100),
 * stage progression statuses, and efficient bulk MongoDB queries (no N+1 queries).
 */
const mongoose = require('mongoose');
const CertificateStudent = require('../models/CertificateStudent');
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const LiveExaminationSession = require('../models/LiveExaminationSession');

function toTimestamp(val) {
  if (!val) return 0;
  const t = new Date(val).getTime();
  return Number.isFinite(t) ? t : 0;
}

/**
 * Deterministic comparator sorting attempts newest-first by submission/finalization timestamp,
 * breaking equal-timestamp ties by attemptNumber, finalization timestamp, and _id.
 */
function compareAttemptsLatestFirst(a, b) {
  const tsA = toTimestamp(a.submittedAt || a.result?.finalizedAt || a.result?.createdAt || a.createdAt);
  const tsB = toTimestamp(b.submittedAt || b.result?.finalizedAt || b.result?.createdAt || b.createdAt);
  if (tsB !== tsA) return tsB - tsA;

  const numA = Number(a.attemptNumber || 0);
  const numB = Number(b.attemptNumber || 0);
  if (numB !== numA) return numB - numA;

  const finA = toTimestamp(a.result?.finalizedAt || a.result?.createdAt);
  const finB = toTimestamp(b.result?.finalizedAt || b.result?.createdAt);
  if (finB !== finA) return finB - finA;

  return String(b._id || '').localeCompare(String(a._id || ''));
}

function summarizeStage(attempts, stage, maxMarksDefault, progress) {
  const sorted = attempts.slice().sort(compareAttemptsLatestFirst);
  const submittedAttempts = sorted.filter(
    (a) => (a.status !== 'in_progress' && a.status !== 'abandoned') || Boolean(a.result)
  );
  const inProgressAttempt = sorted.find((a) => a.status === 'in_progress') || null;

  if (submittedAttempts.length > 0) {
    const latest = submittedAttempts[0];
    const res = latest.result || null;
    const hasActiveInProgress = Boolean(
      inProgressAttempt &&
      (
        Number(inProgressAttempt.attemptNumber || 0) > Number(latest.attemptNumber || 0) ||
        toTimestamp(inProgressAttempt.startedAt || inProgressAttempt.createdAt) >= toTimestamp(latest.submittedAt || latest.createdAt)
      )
    );

    if (!res || res.resultStatus === 'pending_evaluation') {
      return {
        state: 'pending',
        marks: null,
        maxMarks: Number(res?.totalAvailableMarks || maxMarksDefault),
        percentage: null,
        marksDisplay: 'Pending Evaluation',
        statusLabel: 'Pending',
        latestAttempt: latest,
        latestResult: res,
        submittedAt: latest.submittedAt || res?.createdAt || latest.createdAt || null,
        feedback: res?.feedback || '',
        attempts: sorted,
        submittedAttemptCount: submittedAttempts.length,
        hasActiveInProgress,
        inProgressAttempt: hasActiveInProgress ? inProgressAttempt : null,
        isLocked: false,
      };
    }

    const maxMarks = Number(res.totalAvailableMarks || maxMarksDefault);
    const marks = Number(res.obtainedMarks ?? 0);
    const passed = Boolean(res.isPassed);
    return {
      state: passed ? 'passed' : 'failed',
      marks,
      maxMarks,
      percentage: Number(res.percentage ?? 0),
      marksDisplay: `${marks} / ${maxMarks}`,
      statusLabel: passed ? 'Passed' : 'Failed',
      latestAttempt: latest,
      latestResult: res,
      submittedAt: latest.submittedAt || res.finalizedAt || res.createdAt || null,
      feedback: res.feedback || '',
      attempts: sorted,
      submittedAttemptCount: submittedAttempts.length,
      hasActiveInProgress,
      inProgressAttempt: hasActiveInProgress ? inProgressAttempt : null,
      isLocked: false,
    };
  }

  if (inProgressAttempt) {
    return {
      state: 'in_progress',
      marks: null,
      maxMarks: maxMarksDefault,
      percentage: null,
      marksDisplay: 'In Progress',
      statusLabel: 'In Progress',
      latestAttempt: inProgressAttempt,
      latestResult: null,
      submittedAt: null,
      feedback: '',
      attempts: sorted,
      submittedAttemptCount: 0,
      hasActiveInProgress: true,
      inProgressAttempt,
      isLocked: false,
    };
  }

  // Fallback for legacy/test progress records created directly without ExamAttempt rows
  if (progress) {
    if (stage === 'theory' && ['passed', 'failed'].includes(progress.theoryStatus) && progress.theoryMarks !== null && progress.theoryMarks !== undefined) {
      const passed = progress.theoryStatus === 'passed';
      return {
        state: passed ? 'passed' : 'failed',
        marks: Number(progress.theoryMarks),
        maxMarks: 20,
        percentage: Number(progress.theoryPercentage ?? 0),
        marksDisplay: `${progress.theoryMarks} / 20`,
        statusLabel: passed ? 'Passed' : 'Failed',
        latestAttempt: null,
        latestResult: null,
        submittedAt: progress.theorySubmittedAt || null,
        feedback: '',
        attempts: [],
        isLocked: false,
      };
    }
    if (stage === 'practical' && ['passed', 'failed'].includes(progress.practicalStatus) && progress.practicalMarks !== null && progress.practicalMarks !== undefined) {
      const passed = progress.practicalStatus === 'passed';
      return {
        state: passed ? 'passed' : 'failed',
        marks: Number(progress.practicalMarks),
        maxMarks: 30,
        percentage: Math.round((Number(progress.practicalMarks) / 30) * 1000) / 10,
        marksDisplay: `${progress.practicalMarks} / 30`,
        statusLabel: passed ? 'Passed' : 'Failed',
        latestAttempt: null,
        latestResult: null,
        submittedAt: progress.practicalSubmittedAt || null,
        feedback: '',
        attempts: [],
        isLocked: false,
      };
    }
  }

  return {
    state: 'not_attempted',
    marks: null,
    maxMarks: maxMarksDefault,
    percentage: null,
    marksDisplay: 'Not Attempted',
    statusLabel: 'Not Attempted',
    latestAttempt: null,
    latestResult: null,
    submittedAt: null,
    feedback: '',
    attempts: sorted,
    isLocked: false,
  };
}

function summarizeLive(sessions, canEvaluateLive, theoryPassed, practicalSummary, progress) {
  const activeSessions = (sessions || [])
    .filter((s) => s.resultStatus !== 'cancelled')
    .sort((a, b) => {
      const evalA = ['passed', 'failed'].includes(a.resultStatus) ? 1 : 0;
      const evalB = ['passed', 'failed'].includes(b.resultStatus) ? 1 : 0;
      if (evalB !== evalA) return evalB - evalA;
      const tsA = toTimestamp(a.evaluatedAt || a.actualEndedAt || a.scheduledAt || a.createdAt);
      const tsB = toTimestamp(b.evaluatedAt || b.actualEndedAt || b.scheduledAt || b.createdAt);
      if (tsB !== tsA) return tsB - tsA;
      return String(b._id || '').localeCompare(String(a._id || ''));
    });

  const latestSession = activeSessions[0] || null;

  if (latestSession) {
    if (latestSession.resultStatus === 'passed') {
      const m = Number(latestSession.marks ?? 0);
      return {
        state: 'passed',
        statusLabel: 'Passed',
        marks: m,
        maxMarks: 50,
        marksDisplay: `${m} / 50`,
        attendanceStatus: latestSession.attendanceStatus,
        scheduledAt: latestSession.scheduledAt,
        evaluatedAt: latestSession.evaluatedAt || latestSession.actualEndedAt || latestSession.updatedAt,
        evaluatedBy: latestSession.evaluatedBy || null,
        feedback: latestSession.feedback || '',
        passingMarks: latestSession.passingMarks ?? 25,
        session: latestSession,
        canEvaluate: canEvaluateLive,
        canCorrect: true,
      };
    }

    if (latestSession.resultStatus === 'failed') {
      const hasMarks = latestSession.marks !== null && latestSession.marks !== undefined;
      const m = hasMarks ? Number(latestSession.marks) : null;
      return {
        state: 'failed',
        statusLabel: 'Failed',
        marks: m,
        maxMarks: 50,
        marksDisplay: latestSession.attendanceStatus === 'absent'
          ? (hasMarks ? `${m} / 50 (Absent)` : 'Absent')
          : `${m ?? 0} / 50`,
        attendanceStatus: latestSession.attendanceStatus,
        scheduledAt: latestSession.scheduledAt,
        evaluatedAt: latestSession.evaluatedAt || latestSession.actualEndedAt || latestSession.updatedAt,
        evaluatedBy: latestSession.evaluatedBy || null,
        feedback: latestSession.feedback || '',
        passingMarks: latestSession.passingMarks ?? 25,
        session: latestSession,
        canEvaluate: canEvaluateLive,
        canCorrect: true,
      };
    }

    if (latestSession.attendanceStatus === 'absent') {
      return {
        state: 'failed',
        statusLabel: 'Failed',
        marks: null,
        maxMarks: 50,
        marksDisplay: 'Absent',
        attendanceStatus: 'absent',
        scheduledAt: latestSession.scheduledAt,
        evaluatedAt: null,
        evaluatedBy: null,
        feedback: latestSession.feedback || '',
        passingMarks: latestSession.passingMarks ?? 25,
        session: latestSession,
        canEvaluate: canEvaluateLive,
        canCorrect: false,
      };
    }

    if (latestSession.attendanceStatus === 'present') {
      return {
        state: 'attended',
        statusLabel: 'Attended',
        marks: null,
        maxMarks: 50,
        marksDisplay: 'Pending Evaluation',
        attendanceStatus: 'present',
        scheduledAt: latestSession.scheduledAt,
        evaluatedAt: null,
        evaluatedBy: null,
        feedback: latestSession.feedback || '',
        passingMarks: latestSession.passingMarks ?? 25,
        session: latestSession,
        canEvaluate: canEvaluateLive,
        canCorrect: false,
      };
    }

    return {
      state: 'scheduled',
      statusLabel: 'Scheduled',
      marks: null,
      maxMarks: 50,
      marksDisplay: 'Scheduled',
      attendanceStatus: latestSession.attendanceStatus || 'pending',
      scheduledAt: latestSession.scheduledAt,
      evaluatedAt: null,
      evaluatedBy: null,
      feedback: '',
      passingMarks: latestSession.passingMarks ?? 25,
      session: latestSession,
      canEvaluate: canEvaluateLive,
      canCorrect: false,
    };
  }

  // Fallback for progress records updated directly without LiveExaminationSession
  if (progress && ['passed', 'failed'].includes(progress.liveStatus) && progress.liveMarks !== null && progress.liveMarks !== undefined) {
    const passed = progress.liveStatus === 'passed';
    const m = Number(progress.liveMarks);
    return {
      state: passed ? 'passed' : 'failed',
      statusLabel: passed ? 'Passed' : 'Failed',
      marks: m,
      maxMarks: 50,
      marksDisplay: `${m} / 50`,
      attendanceStatus: 'present',
      scheduledAt: progress.liveScheduledAt || null,
      evaluatedAt: progress.liveEndedAt || null,
      evaluatedBy: null,
      feedback: '',
      passingMarks: 25,
      session: null,
      canEvaluate: canEvaluateLive,
      canCorrect: false,
    };
  }

  if (canEvaluateLive && theoryPassed && practicalSummary.state === 'passed') {
    return {
      state: 'pending',
      statusLabel: 'Pending',
      marks: null,
      maxMarks: 50,
      marksDisplay: 'Not Evaluated',
      attendanceStatus: 'pending',
      scheduledAt: null,
      evaluatedAt: null,
      evaluatedBy: null,
      feedback: '',
      passingMarks: 25,
      session: null,
      canEvaluate: true,
      canCorrect: false,
    };
  }

  return {
    state: 'locked',
    statusLabel: 'Locked',
    marks: null,
    maxMarks: 50,
    marksDisplay: 'Locked',
    attendanceStatus: 'pending',
    scheduledAt: null,
    evaluatedAt: null,
    evaluatedBy: null,
    feedback: '',
    passingMarks: 25,
    session: null,
    canEvaluate: false,
    canCorrect: false,
  };
}

function deriveOverallStatus(theory, practical, live) {
  const allPassed = theory.state === 'passed' && practical.state === 'passed' && live.state === 'passed';
  if (allPassed) {
    return { label: 'Completed', group: 'completed', badgeClass: 'bg-success' };
  }
  if (live.state === 'failed') {
    return { label: 'Failed', group: 'failed', badgeClass: 'bg-danger' };
  }
  if (live.state === 'attended') {
    return { label: 'Live Pending Evaluation', group: 'in_progress', badgeClass: 'bg-warning text-dark' };
  }
  if (live.state === 'scheduled') {
    return { label: 'Live Scheduled', group: 'in_progress', badgeClass: 'bg-info text-dark' };
  }
  if (practical.state === 'passed' && live.state === 'pending') {
    return { label: 'Live Eligible', group: 'in_progress', badgeClass: 'bg-primary' };
  }
  if (practical.state === 'failed') {
    return { label: 'Practical Failed', group: 'failed', badgeClass: 'bg-danger' };
  }
  if (practical.state === 'pending') {
    return { label: 'Practical Pending Evaluation', group: 'in_progress', badgeClass: 'bg-warning text-dark' };
  }
  if (practical.state === 'in_progress') {
    return { label: 'Practical In Progress', group: 'in_progress', badgeClass: 'bg-info text-dark' };
  }
  if (theory.state === 'failed') {
    return { label: 'Theory Failed', group: 'failed', badgeClass: 'bg-danger' };
  }
  if (theory.state === 'in_progress' || theory.state === 'pending') {
    return { label: 'Theory In Progress', group: 'in_progress', badgeClass: 'bg-info text-dark' };
  }
  if (theory.state === 'passed') {
    return { label: 'Practical Locked', group: 'in_progress', badgeClass: 'bg-secondary' };
  }
  return { label: 'Not Started', group: 'in_progress', badgeClass: 'bg-secondary' };
}

function buildRowForStudentCourse(pair, { progressMap, attemptsByCourseStage, liveByPair }) {
  const { studentId, courseId, student, course } = pair;
  const pairKey = `${studentId}:${courseId}`;
  const progress = progressMap.get(pairKey) || null;

  const theoryAttempts = attemptsByCourseStage.get(`${pairKey}:theory`) || [];
  const practicalAttempts = attemptsByCourseStage.get(`${pairKey}:practical`) || [];
  const liveSessions = liveByPair.get(pairKey) || [];

  const theory = summarizeStage(theoryAttempts, 'theory', 20, progress);
  const practical = summarizeStage(practicalAttempts, 'practical', 30, progress);

  // Enforce Theory >= 75% and progress practicalStatus !== 'locked' for Practical access
  const theoryEligibleForPractical =
    theory.state === 'passed' &&
    (theory.percentage === null || theory.percentage >= 75);

  if (practical.state === 'not_attempted') {
    const explicitlyLocked =
      !theoryEligibleForPractical ||
      !progress ||
      progress.practicalStatus === 'locked';
    if (explicitlyLocked) {
      practical.isLocked = true;
      practical.statusLabel = 'Locked';
    } else {
      practical.isLocked = false;
      practical.statusLabel = 'Not Attempted';
    }
  }

  const canEvaluateLive =
    theory.state !== 'failed' &&
    (practical.state === 'passed' || progress?.practicalStatus === 'passed') &&
    progress?.liveStatus !== 'locked';

  const live = summarizeLive(
    liveSessions,
    Boolean(canEvaluateLive),
    theory.state === 'passed',
    practical,
    progress
  );

  // Overall status: note if theory passed + practical unlocked (not locked) vs practical locked
  let overall = deriveOverallStatus(theory, practical, live);
  if (
    overall.label === 'Practical Locked' &&
    practical.state === 'not_attempted' &&
    !practical.isLocked
  ) {
    overall = { label: 'Practical In Progress', group: 'in_progress', badgeClass: 'bg-info text-dark' };
  }

  // Total calculation out of 100 ONLY when all 3 stages have finalized numeric marks
  const hasTheoryNum = ['passed', 'failed'].includes(theory.state) && typeof theory.marks === 'number';
  const hasPracticalNum = ['passed', 'failed'].includes(practical.state) && typeof practical.marks === 'number';
  const hasLiveNum = ['passed', 'failed'].includes(live.state) && typeof live.marks === 'number';

  let totalMarks = null;
  let totalDisplay = 'Total unavailable';
  if (hasTheoryNum && hasPracticalNum && hasLiveNum) {
    totalMarks = Math.round((theory.marks + practical.marks + live.marks) * 100) / 100;
    totalDisplay = `${totalMarks} / 100`;
  } else if (
    theory.state === 'passed' &&
    (practical.state === 'passed' || practical.state === 'pending' || practical.state === 'in_progress') &&
    live.state !== 'locked'
  ) {
    totalDisplay = 'Total pending';
  }

  const certificationEligible = Boolean(
    progress &&
    progress.theoryStatus === 'passed' &&
    progress.practicalStatus === 'passed' &&
    progress.liveStatus === 'passed'
  );

  return {
    studentId,
    studentCode: student?.studentId || '',
    studentName: student?.fullName || 'Student',
    studentEmail: student?.email || '',
    courseId,
    courseTitle: course?.title || student?.courseName || '-',
    theory,
    practical,
    live,
    totalMarks,
    totalDisplay,
    overallStatus: overall.label,
    overallGroup: overall.group,
    overallBadgeClass: overall.badgeClass,
    certificationEligible,
    certificateApproved: Boolean(progress?.certificateApproved),
    progressCardApproved: Boolean(progress?.progressCardApproved),
    progress,
  };
}

/**
 * Load all enrolled student-course rows, attempts, results, Live sessions, and progress in 5 bulk queries.
 */
async function loadMarkSheetDataset({ studentIdFilter = '', courseIdFilter = '' } = {}) {
  const studentQuery = {};
  if (studentIdFilter && mongoose.Types.ObjectId.isValid(studentIdFilter)) {
    studentQuery._id = studentIdFilter;
  }
  if (courseIdFilter && mongoose.Types.ObjectId.isValid(courseIdFilter)) {
    studentQuery.courseId = courseIdFilter;
  }

  const progressQuery = {};
  if (studentQuery._id) progressQuery.studentId = studentQuery._id;
  if (studentQuery.courseId) progressQuery.courseId = studentQuery.courseId;

  const attemptQuery = {};
  if (studentQuery._id) attemptQuery.studentId = studentQuery._id;

  const resultQuery = {};
  if (studentQuery._id) resultQuery.studentId = studentQuery._id;

  const liveQuery = {};
  if (studentQuery._id) liveQuery.studentId = studentQuery._id;
  if (studentQuery.courseId) liveQuery.courseId = studentQuery.courseId;

  const [students, progresses, exams, attempts, results, liveSessions] = await Promise.all([
    CertificateStudent.find(studentQuery)
      .select('fullName email studentId courseId courseName isActive')
      .populate('courseId', 'title slug')
      .lean(),
    CourseAssessmentProgress.find(progressQuery)
      .populate('studentId', 'fullName email studentId courseName')
      .populate('courseId', 'title slug')
      .lean(),
    Examination.find({ stage: { $in: ['theory', 'practical'] } })
      .select('_id title stage courseId totalMarks passingMarks')
      .lean(),
    ExamAttempt.find(attemptQuery)
      .select('_id examinationId studentId attemptNumber status startedAt submittedAt createdAt updatedAt')
      .lean(),
    ExamResult.find(resultQuery)
      .select('_id attemptId examinationId studentId attemptNumber obtainedMarks totalAvailableMarks percentage isPassed resultStatus finalizedAt feedback createdAt')
      .lean(),
    LiveExaminationSession.find(liveQuery)
      .populate('evaluatedBy', 'name email')
      .lean(),
  ]);

  const examMap = new Map(exams.map((e) => [String(e._id), e]));
  const resultByAttemptId = new Map(results.map((r) => [String(r.attemptId), r]));
  const matchedResultIds = new Set();

  const progressMap = new Map();
  const pairsMap = new Map();

  for (const s of students) {
    const sId = String(s._id);
    const cId = String(s.courseId?._id || s.courseId || '');
    if (!cId) continue;
    pairsMap.set(`${sId}:${cId}`, {
      studentId: sId,
      courseId: cId,
      student: s,
      course: s.courseId && typeof s.courseId === 'object' ? s.courseId : null,
    });
  }

  for (const p of progresses) {
    const sId = String(p.studentId?._id || p.studentId || '');
    const cId = String(p.courseId?._id || p.courseId || '');
    if (!sId || !cId) continue;
    const key = `${sId}:${cId}`;
    progressMap.set(key, p);
    if (!pairsMap.has(key)) {
      pairsMap.set(key, {
        studentId: sId,
        courseId: cId,
        student: p.studentId && typeof p.studentId === 'object' ? p.studentId : null,
        course: p.courseId && typeof p.courseId === 'object' ? p.courseId : null,
      });
    }
  }

  const attemptsByCourseStage = new Map();
  for (const att of attempts) {
    const ex = examMap.get(String(att.examinationId));
    if (!ex) continue;
    const sId = String(att.studentId);
    const cId = String(ex.courseId || '');
    const stage = ex.stage || 'theory';
    if (!cId) continue;

    const res = resultByAttemptId.get(String(att._id)) || null;
    if (res) matchedResultIds.add(String(res._id));

    const k = `${sId}:${cId}:${stage}`;
    if (!attemptsByCourseStage.has(k)) attemptsByCourseStage.set(k, []);
    attemptsByCourseStage.get(k).push({
      ...att,
      examinationTitle: ex.title,
      result: res,
    });
  }

  // Defensive fallback for any orphan ExamResult without matching ExamAttempt
  for (const res of results) {
    if (matchedResultIds.has(String(res._id))) continue;
    const ex = examMap.get(String(res.examinationId));
    if (!ex || !ex.courseId) continue;
    const sId = String(res.studentId);
    const cId = String(ex.courseId);
    const stage = ex.stage || 'theory';
    const k = `${sId}:${cId}:${stage}`;
    if (!attemptsByCourseStage.has(k)) attemptsByCourseStage.set(k, []);
    attemptsByCourseStage.get(k).push({
      _id: res.attemptId || res._id,
      examinationId: res.examinationId,
      studentId: res.studentId,
      attemptNumber: res.attemptNumber || 1,
      status: 'submitted',
      submittedAt: res.finalizedAt || res.createdAt,
      createdAt: res.createdAt,
      examinationTitle: ex.title,
      result: res,
    });
  }

  const liveByPair = new Map();
  for (const sess of liveSessions) {
    const key = `${String(sess.studentId)}:${String(sess.courseId)}`;
    if (!liveByPair.has(key)) liveByPair.set(key, []);
    liveByPair.get(key).push(sess);
  }

  return Array.from(pairsMap.values()).map((pair) =>
    buildRowForStudentCourse(pair, { progressMap, attemptsByCourseStage, liveByPair })
  );
}

/**
 * Get paginated, filtered, sorted Student Mark Sheet rows.
 */
exports.getMarkSheet = async ({
  search = '',
  courseId = '',
  theoryStatus = '',
  practicalStatus = '',
  liveStatus = '',
  overallStatus = '',
  sortBy = 'name_asc',
  page = 1,
  limit = 20,
} = {}) => {
  let rows = await loadMarkSheetDataset({ courseIdFilter: courseId });

  const searchLower = String(search || '').trim().toLowerCase();
  if (searchLower) {
    rows = rows.filter(
      (r) =>
        r.studentName.toLowerCase().includes(searchLower) ||
        r.studentEmail.toLowerCase().includes(searchLower) ||
        r.studentCode.toLowerCase().includes(searchLower)
    );
  }

  if (theoryStatus) {
    rows = rows.filter((r) => r.theory.state === theoryStatus);
  }

  if (practicalStatus) {
    rows = rows.filter((r) => {
      if (practicalStatus === 'locked') return r.practical.isLocked;
      if (practicalStatus === 'not_attempted') return r.practical.state === 'not_attempted' && !r.practical.isLocked;
      return r.practical.state === practicalStatus;
    });
  }

  if (liveStatus) {
    rows = rows.filter((r) => r.live.state === liveStatus);
  }

  if (overallStatus) {
    const normalizedOverall = String(overallStatus).trim();
    if (['in_progress', 'completed', 'failed'].includes(normalizedOverall)) {
      rows = rows.filter((r) => r.overallGroup === normalizedOverall);
    } else {
      rows = rows.filter((r) => r.overallStatus === normalizedOverall);
    }
  }

  rows.sort((a, b) => {
    if (sortBy === 'name_desc') {
      return b.studentName.localeCompare(a.studentName) || a.courseTitle.localeCompare(b.courseTitle);
    }
    if (sortBy === 'total_desc') {
      if (a.totalMarks !== null && b.totalMarks === null) return -1;
      if (a.totalMarks === null && b.totalMarks !== null) return 1;
      if (a.totalMarks !== null && b.totalMarks !== null && b.totalMarks !== a.totalMarks) {
        return b.totalMarks - a.totalMarks;
      }
      return a.studentName.localeCompare(b.studentName);
    }
    if (sortBy === 'total_asc') {
      if (a.totalMarks !== null && b.totalMarks === null) return -1;
      if (a.totalMarks === null && b.totalMarks !== null) return 1;
      if (a.totalMarks !== null && b.totalMarks !== null && b.totalMarks !== a.totalMarks) {
        return a.totalMarks - b.totalMarks;
      }
      return a.studentName.localeCompare(b.studentName);
    }
    return a.studentName.localeCompare(b.studentName) || a.courseTitle.localeCompare(b.courseTitle);
  });

  const currentPage = Math.max(1, parseInt(page, 10) || 1);
  const perPage = Math.max(1, parseInt(limit, 10) || 20);
  const totalRows = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalRows / perPage));
  const pagedRows = rows.slice((currentPage - 1) * perPage, currentPage * perPage);

  return {
    rows: pagedRows,
    allMatchingCount: totalRows,
    pagination: { currentPage, totalPages, totalRows, limit: perPage },
  };
};

/**
 * Get complete single student-course Mark Sheet detail (latest + full previous attempt history + Live audit trail).
 */
exports.getStudentCourseMarkSheetDetail = async (studentId, courseId) => {
  if (!mongoose.Types.ObjectId.isValid(studentId) || !mongoose.Types.ObjectId.isValid(courseId)) {
    return null;
  }
  const rows = await loadMarkSheetDataset({
    studentIdFilter: studentId,
    courseIdFilter: courseId,
  });
  return rows[0] || null;
};

exports._helpers = {
  compareAttemptsLatestFirst,
};
