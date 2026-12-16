/**
 * models/LiveExaminationSession.js
 * Stores Stage 3 (Live Examination) scheduling, attendance, and manual evaluation
 * per student and course.
 */
const mongoose = require('mongoose');

const liveExaminationSessionSchema = new mongoose.Schema(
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
    scheduledAt: {
      type: Date,
      required: true,
    },
    attendanceStatus: {
      type: String,
      enum: ['pending', 'present', 'absent'],
      default: 'pending',
    },
    actualStartedAt: {
      type: Date,
      default: null,
    },
    actualEndedAt: {
      type: Date,
      default: null,
    },
    marks: {
      type: Number,
      min: 0,
      max: 50,
      default: null,
    },
    passingMarks: {
      type: Number,
      min: 1,
      max: 50,
      default: 25,
      required: true,
    },
    feedback: {
      type: String,
      trim: true,
      default: '',
    },
    evaluatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    evaluatedAt: {
      type: Date,
      default: null,
    },
    resultStatus: {
      type: String,
      enum: ['scheduled', 'cancelled', 'passed', 'failed'],
      default: 'scheduled',
    },
    finalResultEmail: {
      status: {
        type: String,
        enum: ['not_applicable', 'pending', 'sent', 'failed'],
        default: 'not_applicable',
        index: true,
      },
      outcomeSnapshot: {
        type: String,
        enum: ['', 'passed', 'failed', 'absent'],
        default: '',
      },
      includedCertificateLink: { type: Boolean, default: false },
      includedProgressCardLink: { type: Boolean, default: false },
      recipient: { type: String, default: '', trim: true },
      sentAt: { type: Date, default: null },
      lastAttemptAt: { type: Date, default: null },
      attemptsCount: { type: Number, default: 0 },
      failureReason: { type: String, default: '' },
      messageId: { type: String, default: '' },
    },
    documentLinksEmail: {
      status: {
        type: String,
        enum: ['not_applicable', 'pending', 'sent', 'failed'],
        default: 'not_applicable',
      },
      certificateLinkSent: { type: Boolean, default: false },
      progressCardLinkSent: { type: Boolean, default: false },
      recipient: { type: String, default: '', trim: true },
      sentAt: { type: Date, default: null },
      lastAttemptAt: { type: Date, default: null },
      attemptsCount: { type: Number, default: 0 },
      failureReason: { type: String, default: '' },
      messageId: { type: String, default: '' },
    },
    auditTrail: [
      {
        action: {
          type: String,
          enum: ['evaluated', 'corrected', 'attendance_updated'],
          required: true,
        },
        previousMarks: { type: Number, default: null },
        newMarks: { type: Number, default: null },
        previousAttendance: { type: String, default: '' },
        newAttendance: { type: String, default: '' },
        previousResultStatus: { type: String, default: '' },
        newResultStatus: { type: String, default: '' },
        reason: { type: String, default: '', trim: true },
        actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        actorName: { type: String, default: '', trim: true },
        timestamp: { type: Date, default: Date.now },
      },
    ],
  },
  {
    timestamps: true,
  }
);

liveExaminationSessionSchema.index({ studentId: 1, courseId: 1, scheduledAt: -1 });

module.exports = mongoose.model('LiveExaminationSession', liveExaminationSessionSchema);
