/**
 * models/ExamResult.js
 * Finalized examination result and scores calculation model.
 */
const mongoose = require('mongoose');

const examResultSchema = new mongoose.Schema(
  {
    examinationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Examination',
      required: true,
      index: true,
    },
    attemptId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ExamAttempt',
      required: true,
      unique: true,
      index: true,
    },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CertificateStudent',
      required: true,
      index: true,
    },
    attemptNumber: {
      type: Number,
      required: true,
    },
    totalAvailableMarks: {
      type: Number,
      required: true,
      default: 0,
    },
    obtainedMarks: {
      type: Number,
      required: true,
      default: 0,
    },
    percentage: {
      type: Number,
      required: true,
      default: 0,
    },
    correctCount: {
      type: Number,
      default: 0,
    },
    incorrectCount: {
      type: Number,
      default: 0,
    },
    unansweredCount: {
      type: Number,
      default: 0,
    },
    pendingManualCount: {
      type: Number,
      default: 0,
    },
    isPassed: {
      type: Boolean,
      default: false,
      index: true,
    },
    resultStatus: {
      type: String,
      enum: ['pending_evaluation', 'finalized', 'published'],
      default: 'pending_evaluation',
      index: true,
    },
    finalizedAt: {
      type: Date,
      default: null,
    },
    feedback: {
      type: String,
      default: '',
    },
    evaluatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    evaluationHistory: [
      {
        previousMarks: { type: Number, required: true },
        previousFeedback: { type: String, default: '' },
        evaluatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        evaluatedAt: { type: Date, default: null },
        revisedMarks: { type: Number, required: true },
        revisedFeedback: { type: String, default: '' },
        revisedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        revisedAt: { type: Date, default: Date.now },
      },
    ],
    practicalCorrectionEmail: {
      status: {
        type: String,
        enum: ['not_applicable', 'pending', 'sent', 'failed'],
        default: 'not_applicable',
      },
      sentAt: { type: Date, default: null },
      recipient: { type: String, default: '' },
      failureReason: { type: String, default: '' },
      lastAttemptAt: { type: Date, default: null },
    },
    publishedAt: {
      type: Date,
      default: null,
    },
    practicalPassEmail: {
      status: {
        type: String,
        enum: ['not_applicable', 'pending', 'sent', 'failed'],
        default: 'not_applicable',
        index: true,
      },
      recipient: {
        type: String,
        default: '',
        trim: true,
      },
      sentAt: {
        type: Date,
        default: null,
      },
      lastAttemptAt: {
        type: Date,
        default: null,
      },
      failureReason: {
        type: String,
        default: '',
      },
      attemptsCount: {
        type: Number,
        default: 0,
      },
      messageId: {
        type: String,
        default: '',
      },
    },
  },
  {
    timestamps: true,
    optimisticConcurrency: true,
  }
);

examResultSchema.index({ examinationId: 1, studentId: 1 });
examResultSchema.index({ studentId: 1, isPassed: 1 });

module.exports = mongoose.model('ExamResult', examResultSchema);

