/**
 * models/PracticalTask.js
 * Structured task / question definition for Stage 2 Practical Examinations.
 * Total marks across published practical tasks for an examination must equal 30.
 */
const mongoose = require('mongoose');

const practicalTaskAttachmentSchema = new mongoose.Schema(
  {
    label: {
      type: String,
      required: true,
      trim: true,
    },
    url: {
      type: String,
      required: true,
      trim: true,
    },
  },
  { _id: false }
);

const practicalTaskSchema = new mongoose.Schema(
  {
    examinationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Examination',
      required: true,
      index: true,
    },
    title: {
      type: String,
      required: [true, 'Task title is required'],
      trim: true,
      maxlength: [200, 'Task title cannot exceed 200 characters'],
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    instructions: {
      type: String,
      trim: true,
      default: '',
    },
    maxMarks: {
      type: Number,
      required: [true, 'Maximum marks are required'],
      min: [1, 'Task marks must be at least 1'],
      max: [30, 'Task marks cannot exceed 30'],
    },
    attachments: {
      type: [practicalTaskAttachmentSchema],
      default: [],
    },
    displayOrder: {
      type: Number,
      default: 1,
      min: 1,
    },
  },
  {
    timestamps: true,
  }
);

practicalTaskSchema.index({ examinationId: 1, displayOrder: 1, createdAt: 1 });

module.exports = mongoose.model('PracticalTask', practicalTaskSchema);
