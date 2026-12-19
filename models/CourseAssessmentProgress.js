/**
 * models/CourseAssessmentProgress.js
 * Tracks three-stage certification progression (Theory -> Practical -> Live)
 * per student and course, without overwriting historical ExamAttempt or ExamResult records.
 */
const mongoose = require('mongoose');

const courseAssessmentProgressSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CertificateStudent',
      required: true,
      index: true,
    },
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      index: true,
    },
    // Stage 1: Theory
    theoryStatus: {
      type: String,
      enum: ['locked', 'eligible', 'in_progress', 'passed', 'failed'],
      default: 'eligible',
    },
    theoryAttemptId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ExamAttempt',
      default: null,
    },
    theoryMarks: {
      type: Number,
      default: null,
    },
    theoryPercentage: {
      type: Number,
      default: null,
    },
    theoryStartedAt: {
      type: Date,
      default: null,
    },
    theorySubmittedAt: {
      type: Date,
      default: null,
    },
    // Stage 2: Practical
    practicalStatus: {
      type: String,
      enum: ['locked', 'eligible', 'in_progress', 'submitted', 'passed', 'failed'],
      default: 'locked',
    },
    practicalAttemptId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ExamAttempt',
      default: null,
    },
    practicalMarks: {
      type: Number,
      default: null,
    },
    practicalStartedAt: {
      type: Date,
      default: null,
    },
    practicalDeadlineAt: {
      type: Date,
      default: null,
    },
    practicalSubmittedAt: {
      type: Date,
      default: null,
    },
    // Stage 3: Live
    liveStatus: {
      type: String,
      enum: ['locked', 'eligible', 'scheduled', 'completed', 'passed', 'failed'],
      default: 'locked',
    },
    liveMarks: {
      type: Number,
      default: null,
    },
    liveScheduledAt: {
      type: Date,
      default: null,
    },
    liveStartedAt: {
      type: Date,
      default: null,
    },
    liveEndedAt: {
      type: Date,
      default: null,
    },
    // Final Approval Flags
    certificateApproved: {
      type: Boolean,
      default: false,
    },
    certificateApprovedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    certificateApprovedAt: {
      type: Date,
      default: null,
    },
    progressCardApproved: {
      type: Boolean,
      default: false,
    },
    progressCardApprovedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    progressCardApprovedAt: {
      type: Date,
      default: null,
    },
    documentAccessTokenHash: {
      type: String,
      default: null,
      index: true,
    },
    documentAccessTokenEncrypted: {
      type: String,
      default: null,
    },
    documentAccessTokenExpiresAt: {
      type: Date,
      default: null,
    },
    documentAccessTokenRevokedAt: {
      type: Date,
      default: null,
    },
    documentReleaseEmail: {
      status: {
        type: String,
        enum: ['not_sent', 'sending', 'sent', 'failed'],
        default: 'not_sent',
      },
      sentAt: { type: Date, default: null },
      recipient: { type: String, default: '' },
      failureReason: { type: String, default: '' },
      lastAttemptAt: { type: Date, default: null },
    },
    reportCard: {
      status: {
        type: String,
        enum: ['not_started', 'draft', 'completed'],
        default: 'not_started',
      },
      theory: {
        performanceFeedback: { type: String, default: '' },
        keyStrengths: { type: String, default: '' },
        areasForImprovement: { type: String, default: '' },
      },
      practical: {
        performanceFeedback: { type: String, default: '' },
        skillsDemonstrated: { type: String, default: '' },
        keyStrengths: { type: String, default: '' },
        areasForImprovement: { type: String, default: '' },
      },
      live: {
        performanceFeedback: { type: String, default: '' },
        communicationPresentation: { type: String, default: '' },
        subjectKnowledgeConfidence: { type: String, default: '' },
        classroomDelivery: { type: String, default: '' },
        areasForImprovement: { type: String, default: '' },
      },
      overall: {
        performanceSummary: { type: String, default: '' },
        keyStrengths: { type: String, default: '' },
        recommendedImprovements: { type: String, default: '' },
        finalRemarks: { type: String, default: '' },
      },
      nextSteps: {
        placementEligibility: {
          type: String,
          enum: ['not_assessed', 'eligible', 'not_eligible'],
          default: 'not_assessed',
        },
        recommendedNextSteps: { type: String, default: '' },
        furtherLearning: { type: String, default: '' },
      },
      updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      updatedAt: { type: Date, default: null },
      completedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      completedAt: { type: Date, default: null },
      releasedSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    },
  },
  {
    timestamps: true,
  }
);

// One progression record per student and course
courseAssessmentProgressSchema.index({ studentId: 1, courseId: 1 }, { unique: true });

module.exports = mongoose.model('CourseAssessmentProgress', courseAssessmentProgressSchema);
