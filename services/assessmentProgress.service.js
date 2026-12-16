/**
 * services/assessmentProgress.service.js
 * Idempotent synchronization and server-side stage eligibility checks
 * for the three-stage certification workflow (Theory -> Practical -> Live).
 */
const CourseAssessmentProgress = require('../models/CourseAssessmentProgress');
const Examination = require('../models/Examination');
const ExamAttempt = require('../models/ExamAttempt');
const ExamResult = require('../models/ExamResult');
const CertificateStudent = require('../models/CertificateStudent');

const THEORY_PASS_PERCENTAGE = 75;

function isTheoryResultPassed(result) {
  return Boolean(
    result &&
    result.resultStatus === 'finalized' &&
    result.isPassed === true &&
    Number(result.percentage) >= THEORY_PASS_PERCENTAGE
  );
}

/**
 * Synchronize CourseAssessmentProgress from a finalized (or pending) ExamResult.
 * Idempotent: repeated calls for the same student/course never create duplicates.
 */
async function syncProgressFromResult(resultOrId) {
  const result = typeof resultOrId === 'object' && resultOrId !== null && resultOrId.examinationId
    ? resultOrId
    : await ExamResult.findById(resultOrId);

  if (!result) return null;

  const [exam, attempt, student] = await Promise.all([
    Examination.findById(result.examinationId),
    ExamAttempt.findById(result.attemptId),
    CertificateStudent.findById(result.studentId).select('courseId'),
  ]);

  if (!exam) return null;
  const courseId = exam.courseId || (student && student.courseId);
  if (!courseId) return null;

  const stage = exam.stage || 'theory';
  const existing = await CourseAssessmentProgress.findOne({
    studentId: result.studentId,
    courseId,
  });

  const update = {};

  if (stage === 'theory') {
    if (result.resultStatus === 'finalized') {
      const passed = isTheoryResultPassed(result);
      if (passed) {
        update.theoryStatus = 'passed';
        update.theoryAttemptId = result.attemptId;
        update.theoryMarks = result.obtainedMarks;
        update.theoryPercentage = result.percentage;
        update.theoryStartedAt = attempt ? attempt.startedAt : null;
        update.theorySubmittedAt = attempt ? (attempt.submittedAt || attempt.updatedAt) : null;
        if (!existing || existing.practicalStatus === 'locked') {
          update.practicalStatus = 'eligible';
        }
      } else if (!existing || existing.theoryStatus !== 'passed') {
        update.theoryStatus = 'failed';
        update.theoryAttemptId = result.attemptId;
        update.theoryMarks = result.obtainedMarks;
        update.theoryPercentage = result.percentage;
        update.theoryStartedAt = attempt ? attempt.startedAt : null;
        update.theorySubmittedAt = attempt ? (attempt.submittedAt || attempt.updatedAt) : null;
      }
    }
  } else if (stage === 'practical') {
    if (result.resultStatus === 'pending_evaluation') {
      if (!existing || existing.practicalStatus !== 'passed') {
        update.practicalStatus = 'submitted';
        update.practicalAttemptId = result.attemptId;
        update.practicalStartedAt = attempt ? attempt.startedAt : null;
        update.practicalDeadlineAt = attempt ? attempt.expiresAt : null;
        update.practicalSubmittedAt = attempt ? (attempt.submittedAt || attempt.updatedAt) : null;
      }
    } else if (result.resultStatus === 'finalized') {
      if (result.isPassed) {
        update.practicalStatus = 'passed';
        update.practicalAttemptId = result.attemptId;
        update.practicalMarks = result.obtainedMarks;
        update.practicalStartedAt = attempt ? attempt.startedAt : null;
        update.practicalDeadlineAt = attempt ? attempt.expiresAt : null;
        update.practicalSubmittedAt = attempt ? (attempt.submittedAt || attempt.updatedAt) : null;
        if (!existing || existing.liveStatus === 'locked') {
          update.liveStatus = 'eligible';
        }
      } else if (!existing || existing.practicalStatus !== 'passed') {
        update.practicalStatus = 'failed';
        update.practicalAttemptId = result.attemptId;
        update.practicalMarks = result.obtainedMarks;
      }
    }
  }

  if (Object.keys(update).length === 0) {
    return existing || CourseAssessmentProgress.findOneAndUpdate(
      { studentId: result.studentId, courseId },
      { $setOnInsert: { studentId: result.studentId, courseId } },
      { upsert: true, new: true }
    );
  }

  return CourseAssessmentProgress.findOneAndUpdate(
    { studentId: result.studentId, courseId },
    {
      $set: update,
      $setOnInsert: { studentId: result.studentId, courseId },
    },
    { upsert: true, new: true }
  );
}

/**
 * Server-side stage prerequisite check.
 * - theory: always eligible (preserves existing theory access).
 * - practical: requires finalized passed theory result (>= 75%).
 * - live: requires finalized passed practical result.
 */
async function checkStageEligibility(studentId, exam) {
  const stage = (exam && exam.stage) || 'theory';
  if (stage === 'theory') {
    return { eligible: true };
  }

  const student = await CertificateStudent.findById(studentId).select('courseId');
  const courseId = (exam && exam.courseId) || (student && student.courseId);

  if (stage === 'practical') {
    if (courseId) {
      const progress = await CourseAssessmentProgress.findOne({ studentId, courseId }).lean();
      if (progress && progress.theoryStatus === 'passed') {
        return { eligible: true };
      }
    }
    const theoryExamIds = await Examination.find({
      ...(courseId ? { courseId } : {}),
      $or: [{ stage: 'theory' }, { stage: { $exists: false } }],
    }).distinct('_id');

    const passedTheory = await ExamResult.findOne({
      studentId,
      examinationId: { $in: theoryExamIds },
      resultStatus: 'finalized',
      isPassed: true,
      percentage: { $gte: THEORY_PASS_PERCENTAGE },
    }).lean();

    if (passedTheory) {
      return { eligible: true };
    }
    return {
      eligible: false,
      reason: 'You must pass the Theory examination before attending the Practical examination. Please complete the Theory examination first.',
    };
  }

  if (stage === 'live') {
    if (courseId) {
      const progress = await CourseAssessmentProgress.findOne({ studentId, courseId }).lean();
      if (progress && progress.practicalStatus === 'passed') {
        return { eligible: true };
      }
    }
    const practicalExamIds = await Examination.find({
      ...(courseId ? { courseId } : {}),
      stage: 'practical',
    }).distinct('_id');

    const passedPractical = await ExamResult.findOne({
      studentId,
      examinationId: { $in: practicalExamIds },
      resultStatus: 'finalized',
      isPassed: true,
    }).lean();

    if (passedPractical) {
      return { eligible: true };
    }
    return {
      eligible: false,
      reason: 'You must pass the Practical Examination before accessing the Live Examination.',
    };
  }

  return { eligible: true };
}

module.exports = {
  THEORY_PASS_PERCENTAGE,
  isTheoryResultPassed,
  syncProgressFromResult,
  checkStageEligibility,
};
