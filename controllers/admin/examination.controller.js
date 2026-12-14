/**
 * controllers/admin/examination.controller.js
 * Admin controller for Examination Management:
 * - List examinations with status filtering and stats
 * - Create new examinations with guided wizard options
 * - Support both Scheduled (date window) and Anytime modes
 * - Support Manual and Random Category Question Selection
 * - Edit draft or locked examinations (with versioning)
 * - Toggle status (Published, Closed, Archived)
 * - Duplicate / Clone examination configurations
 */
const Examination = require('../../models/Examination');
const QuestionBank = require('../../models/QuestionBank');
const Course = require('../../models/Course');
const ExamAttempt = require('../../models/ExamAttempt');

/**
 * Validate that selected QuestionBank items match the examination stage ('theory' -> Theory, 'practical' -> Practical).
 * Allows preserving pre-existing legacy IDs when editing historical exams.
 */
async function validateStageQuestionCategories(stage, questionIds, preservedLegacyIds = []) {
  const normalizedStage = stage === 'practical' ? 'practical' : (stage === 'live' ? 'live' : 'theory');
  if (!Array.isArray(questionIds) || questionIds.length === 0 || normalizedStage === 'live') {
    return { valid: true, questions: [] };
  }
  const preservedSet = new Set((preservedLegacyIds || []).map((id) => String(id._id || id)));
  const docs = await QuestionBank.find({ _id: { $in: questionIds }, status: { $ne: 'archived' } })
    .select('_id category marks')
    .lean();

  const expectedRegex = normalizedStage === 'practical' ? /^practical$/i : /^theory$/i;
  const expectedLabel = normalizedStage === 'practical' ? 'Practical' : 'Theory';
  const mismatched = docs.filter((q) => !preservedSet.has(String(q._id)) && !expectedRegex.test(String(q.category || '').trim()));

  if (mismatched.length > 0) {
    return {
      valid: false,
      message: `${expectedLabel} examinations can only include ${expectedLabel} category questions.`,
      questions: docs,
    };
  }
  return { valid: true, questions: docs };
}

/**
 * Safe redirect helper for serverless / Vercel environments.
 * Awaits session persistence before responding with HTTP 303 See Other
 * to force the client to make a GET request and prevent redirect loops.
 * Propagates session persistence errors to express error handler.
 */
function safeRedirect(req, res, targetUrl, next) {
  if (res.headersSent) {
    return;
  }
  const errorHandler = typeof next === 'function' ? next : (typeof req.next === 'function' ? req.next : null);
  if (req.session && typeof req.session.save === 'function') {
    return req.session.save((err) => {
      if (err) {
        console.error('Session save error during safeRedirect:', err.message);
        if (errorHandler) {
          return errorHandler(err);
        }
        if (!res.headersSent) {
          return res.status(500).send('Session persistence failure');
        }
        return;
      }
      if (!res.headersSent) {
        return res.redirect(303, targetUrl);
      }
    });
  }
  return res.redirect(303, targetUrl);
}

/**
 * GET /admin/examinations
 * List all examinations with statistics.
 */
exports.index = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, parseInt(req.query.limit) || 15);
    const skip = (page - 1) * limit;

    const { status, category, courseId, search } = req.query;

    const filter = {};
    if (status && status !== 'all') {
      filter.status = status;
    }
    if (category) {
      filter.category = category.trim();
    }
    if (courseId) {
      filter.courseId = courseId;
    }
    if (search) {
      filter.$text = { $search: search.trim() };
    }

    const [examinations, totalCount, courses, categories] = await Promise.all([
      Examination.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('courseId', 'title slug')
        .populate('createdBy', 'name email'),
      Examination.countDocuments(filter),
      Course.find({ isActive: true }).select('title slug').sort({ title: 1 }),
      Examination.distinct('category'),
    ]);

    const totalPages = Math.ceil(totalCount / limit) || 1;

    res.render('admin/examinations/index', {
      title: 'Examinations Management — Maths Manthra',
      layout: 'layouts/admin',
      currentPage: 'examinations-manage',
      examinations,
      courses,
      categories,
      filter: { status, category, courseId, search },
      pagination: {
        page,
        limit,
        totalCount,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /admin/examinations/create
 * Render step-by-step examination creation wizard.
 */
exports.create = async (req, res, next) => {
  try {
    const [courses, rawCategories, availableQuestions] = await Promise.all([
      Course.find({ isActive: true }).select('title slug').sort({ title: 1 }),
      QuestionBank.distinct('category'),
      QuestionBank.find({ status: 'active' }).select('questionText questionType category topic marks difficulty'),
    ]);
    const categories = QuestionBank.mergeQuestionCategories(rawCategories);

    const defaultStage = req.query.stage === 'practical' ? 'practical' : 'theory';
    res.render('admin/examinations/create', {
      title: defaultStage === 'practical' ? 'Create Practical Examination — Maths Manthra' : 'Create Examination — Maths Manthra',
      layout: 'layouts/admin',
      currentPage: defaultStage === 'practical' ? 'practical-examinations' : 'examinations-manage',
      courses,
      categories,
      availableQuestions,
      examination: null,
      defaultStage,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /admin/examinations
 * Store newly configured examination.
 */
exports.store = async (req, res, next) => {
  try {
    const submissionToken = String(req.body.submissionToken || '').trim();

    const {
      title,
      description = '',
      instructions = '',
      category = 'Practical',
      courseId,
      stage = 'theory',
      availabilityMode = 'anytime',
      startAt,
      endAt,
      durationMinutes,
      totalMarks,
      passingMarks,
      maxAttempts = 3,
      negativeMarking,
      randomizeQuestions,
      randomizeOptions,
      displayMode = 'one_at_a_time',
      showResultsImmediately,
      showCorrectAnswersAfterEvaluation,
      questionSelectionMode = 'manual',
      selectedQuestions = [],
      status = 'draft',
      certificateEnabled,
    } = req.body;

    const normalizedStage = ['theory', 'practical', 'live'].includes(stage) ? stage : 'theory';
    const isPracticalStage = normalizedStage === 'practical';
    const createRedirectUrl = isPracticalStage ? '/admin/practical-examinations/create' : '/admin/examinations/create';

    if (!title || !category) {
      req.flash('error', 'Please provide Examination Title and Category.');
      return safeRedirect(req, res, createRedirectUrl, next);
    }

    let parsedStartAt = null;
    let parsedEndAt = null;
    if (availabilityMode === 'scheduled') {
      if (!startAt || !endAt) {
        req.flash('error', 'Scheduled examinations require both Start Date/Time and End Date/Time.');
        return safeRedirect(req, res, createRedirectUrl, next);
      }
      parsedStartAt = new Date(startAt);
      parsedEndAt = new Date(endAt);
      if (parsedEndAt <= parsedStartAt) {
        req.flash('error', 'Scheduled End Date must be after Start Date.');
        return safeRedirect(req, res, createRedirectUrl, next);
      }
    }

    const questionsList = Array.isArray(selectedQuestions)
      ? selectedQuestions
      : [selectedQuestions].filter(Boolean);

    if (questionsList.length > 0) {
      const catCheck = await validateStageQuestionCategories(normalizedStage, questionsList);
      if (!catCheck.valid) {
        if (req.xhr || req.headers.accept?.includes('application/json')) {
          return res.status(400).json({ success: false, message: catCheck.message });
        }
        req.flash('error', catCheck.message);
        return safeRedirect(req, res, createRedirectUrl, next);
      }
    }

    const parsedDuration = Math.max(1, parseInt(durationMinutes, 10) || (isPracticalStage ? 65 : 60));
    const parsedTotalMarks = Math.max(1, parseFloat(totalMarks) || (isPracticalStage ? 30 : 100));
    const rawPass = passingMarks !== undefined && passingMarks !== '' ? parseFloat(passingMarks) : (isPracticalStage ? 20 : 40);
    const parsedPassingMarks = Math.max(0, Number.isFinite(rawPass) ? rawPass : (isPracticalStage ? 20 : 40));

    if (isPracticalStage && status === 'published') {
      if (questionsList.length === 0) {
        req.flash('error', 'Cannot publish a Practical examination without selecting questions from the Question Bank.');
        return safeRedirect(req, res, createRedirectUrl, next);
      }
      const pickedQuestions = await QuestionBank.find({ _id: { $in: questionsList }, status: { $ne: 'archived' } }).select('marks').lean();
      const questionMarksSum = pickedQuestions.reduce((s, q) => s + Number(q.marks || 0), 0);
      if (questionMarksSum !== parsedTotalMarks) {
        req.flash('error', `Selected question marks (${questionMarksSum}) must equal Total Marks (${parsedTotalMarks}) before publishing.`);
        return safeRedirect(req, res, createRedirectUrl, next);
      }
      if (courseId) {
        const alreadyPublished = await Examination.findOne({
          courseId,
          stage: 'practical',
          status: 'published',
        }).select('title').lean();
        if (alreadyPublished) {
          req.flash('error', `Cannot publish: "${alreadyPublished.title}" is already published for this course. Please unpublish it first.`);
          return safeRedirect(req, res, '/admin/practical-examinations', next);
        }
      }
    }

    let thumbnail = null;
    if (req.file) {
      thumbnail = req.file.path || req.file.secure_url || req.file.url;
    }

    const exam = await Examination.create({
      title: title.trim(),
      description: description.trim(),
      instructions: instructions.trim(),
      category: category.trim(),
      courseId: courseId || null,
      stage: normalizedStage,
      thumbnail,
      status,
      availabilityMode,
      startAt: parsedStartAt,
      endAt: parsedEndAt,
      durationMinutes: parsedDuration,
      totalMarks: parsedTotalMarks,
      passingMarks: parsedPassingMarks,
      maxAttempts: Math.max(1, parseInt(maxAttempts) || 3),
      negativeMarking: negativeMarking === 'true' || negativeMarking === true,
      randomizeQuestions: randomizeQuestions === 'true' || randomizeQuestions === true,
      randomizeOptions: randomizeOptions === 'true' || randomizeOptions === true,
      displayMode,
      showResultsImmediately: showResultsImmediately === 'true' || showResultsImmediately === true,
      showCorrectAnswersAfterEvaluation: showCorrectAnswersAfterEvaluation === 'true' || showCorrectAnswersAfterEvaluation === true,
      questionSelectionMode,
      selectedQuestions: questionsList,
      certificateEnabled: certificateEnabled === 'true' || certificateEnabled === true,
      submissionToken: submissionToken || undefined,
      createdBy: req.user?._id || null,
    });

    req.flash('success', `Examination "${exam.title}" created successfully.`);
    return safeRedirect(req, res, isPracticalStage ? '/admin/practical-examinations' : '/admin/examinations', next);
  } catch (err) {
    if (err && err.code === 11000 && err.keyPattern && err.keyPattern.submissionToken) {
      req.flash('success', 'Examination already created.');
      return safeRedirect(req, res, '/admin/examinations', next);
    }
    next(err);
  }
};

/**
 * GET /admin/examinations/:id/edit
 * Render editor form with versioning guard.
 */
exports.edit = async (req, res, next) => {
  try {
    const exam = await Examination.findById(req.params.id)
      .populate('courseId', 'title slug')
      .populate('selectedQuestions');

    if (!exam) {
      req.flash('error', 'Examination not found.');
      return safeRedirect(req, res, '/admin/examinations', next);
    }

    // Check if any student attempts have started
    const hasAttempts = await ExamAttempt.exists({ examinationId: exam._id });
    if (hasAttempts && !exam.isLocked) {
      exam.isLocked = true;
      await exam.save();
    }

    const examStage = (exam.stage || 'theory') === 'practical' ? 'practical' : 'theory';
    const stageRegex = examStage === 'practical' ? /^practical$/i : /^theory$/i;
    const [courses, categories, stageQuestions] = await Promise.all([
      Course.find({ isActive: true }).select('title slug').sort({ title: 1 }),
      QuestionBank.distinct('category'),
      QuestionBank.find({ status: 'active', category: stageRegex }).select('questionText questionType category topic marks difficulty'),
    ]);

    // Preserve any already-attached legacy questions on this exam without migrating/deleting them
    const seenQ = new Set(stageQuestions.map((q) => String(q._id)));
    const availableQuestions = [...stageQuestions];
    for (const sq of exam.selectedQuestions || []) {
      if (sq && sq._id && !seenQ.has(String(sq._id))) {
        seenQ.add(String(sq._id));
        availableQuestions.push(sq);
      }
    }

    res.render('admin/examinations/edit', {
      title: `Edit Exam: ${exam.title}`,
      layout: 'layouts/admin',
      currentPage: 'examinations-manage',
      examination: exam,
      hasAttempts: Boolean(hasAttempts),
      courses,
      categories,
      availableQuestions,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /admin/examinations/:id
 * Update examination with controlled lock & versioning protection.
 */
exports.update = async (req, res, next) => {
  try {
    const exam = await Examination.findById(req.params.id);
    if (!exam) {
      req.flash('error', 'Examination not found.');
      return res.redirect('/admin/examinations');
    }

    const hasAttempts = await ExamAttempt.exists({ examinationId: exam._id });

    const {
      title,
      description,
      instructions,
      category,
      courseId,
      availabilityMode,
      startAt,
      endAt,
      durationMinutes,
      totalMarks,
      passingMarks,
      maxAttempts,
      negativeMarking,
      randomizeQuestions,
      randomizeOptions,
      displayMode,
      showResultsImmediately,
      showCorrectAnswersAfterEvaluation,
      questionSelectionMode,
      selectedQuestions = [],
      status,
      certificateEnabled,
    } = req.body;

    // Basic metadata can always be edited
    exam.title = (title || exam.title).trim();
    exam.description = (description !== undefined ? description : exam.description).trim();
    exam.instructions = (instructions !== undefined ? instructions : exam.instructions).trim();
    exam.category = (category || exam.category).trim();
    exam.courseId = courseId || null;
    if (status) exam.status = status;
    exam.certificateEnabled = certificateEnabled === 'true' || certificateEnabled === true;
    exam.showResultsImmediately = showResultsImmediately === 'true' || showResultsImmediately === true;
    exam.showCorrectAnswersAfterEvaluation = showCorrectAnswersAfterEvaluation === 'true' || showCorrectAnswersAfterEvaluation === true;

    // If NO attempts have started, allow editing structural questions, marks, and duration
    if (!hasAttempts) {
      exam.availabilityMode = availabilityMode || exam.availabilityMode;
      if (exam.availabilityMode === 'scheduled') {
        if (startAt) exam.startAt = new Date(startAt);
        if (endAt) exam.endAt = new Date(endAt);
      } else {
        exam.startAt = null;
        exam.endAt = null;
      }

      exam.durationMinutes = Math.max(1, parseInt(durationMinutes) || exam.durationMinutes);
      exam.totalMarks = Math.max(1, parseFloat(totalMarks) || exam.totalMarks);
      exam.passingMarks = Math.max(0, parseFloat(passingMarks) || exam.passingMarks);
      exam.maxAttempts = Math.max(1, parseInt(maxAttempts) || exam.maxAttempts);
      exam.negativeMarking = negativeMarking === 'true' || negativeMarking === true;
      exam.randomizeQuestions = randomizeQuestions === 'true' || randomizeQuestions === true;
      exam.randomizeOptions = randomizeOptions === 'true' || randomizeOptions === true;
      exam.displayMode = displayMode || exam.displayMode;
      exam.questionSelectionMode = questionSelectionMode || exam.questionSelectionMode;

      const questionsList = Array.isArray(selectedQuestions)
        ? selectedQuestions
        : [selectedQuestions].filter(Boolean);
      if (questionsList.length > 0) {
        const catCheck = await validateStageQuestionCategories(exam.stage || 'theory', questionsList, exam.selectedQuestions);
        if (!catCheck.valid) {
          if (req.xhr || req.headers.accept?.includes('application/json')) {
            return res.status(400).json({ success: false, message: catCheck.message });
          }
          req.flash('error', catCheck.message);
          return safeRedirect(req, res, `/admin/examinations/${exam._id}/edit`, next);
        }
        exam.selectedQuestions = questionsList;
      }
    } else {
      // Locked: student attempts exist. Increment version if admin forced changes.
      exam.isLocked = true;
      exam.version += 1;
    }

    if (req.file) {
      exam.thumbnail = req.file.path || req.file.secure_url || req.file.url;
    }

    exam.updatedBy = req.user?._id || null;
    await exam.save();

    req.flash('success', `Examination "${exam.title}" updated successfully.`);
    return safeRedirect(req, res, (exam.stage || 'theory') === 'practical' ? '/admin/practical-examinations' : '/admin/examinations', next);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /admin/examinations/:id/status
 * Quick status switcher (Draft, Published, Closed, Archived).
 */
exports.updateStatus = async (req, res, next) => {
  try {
    const { status } = req.body;
    if (!['draft', 'published', 'closed', 'archived'].includes(status)) {
      req.flash('error', 'Invalid examination status.');
      return safeRedirect(req, res, '/admin/examinations', next);
    }

    const exam = await Examination.findById(req.params.id);
    if (!exam) {
      req.flash('error', 'Examination not found.');
      return safeRedirect(req, res, '/admin/examinations', next);
    }

    // Validation before publishing
    if (status === 'published') {
      if ((exam.stage || 'theory') === 'practical') {
        if (!exam.selectedQuestions || exam.selectedQuestions.length === 0) {
          req.flash('error', 'Cannot publish a Practical examination without selected Question Bank questions.');
          return safeRedirect(req, res, '/admin/practical-examinations', next);
        }
        const pickedQuestions = await QuestionBank.find({ _id: { $in: exam.selectedQuestions }, status: { $ne: 'archived' } }).select('marks').lean();
        const marksSum = pickedQuestions.reduce((s, q) => s + Number(q.marks || 0), 0);
        if (marksSum !== Number(exam.totalMarks || 30)) {
          req.flash('error', `Selected question marks (${marksSum}) must equal Total Marks (${exam.totalMarks || 30}) before publishing.`);
          return safeRedirect(req, res, '/admin/practical-examinations', next);
        }
        if (exam.courseId) {
          const alreadyPublished = await Examination.findOne({
            _id: { $ne: exam._id },
            courseId: exam.courseId,
            stage: 'practical',
            status: 'published',
          })
            .select('title')
            .lean();
          if (alreadyPublished) {
            req.flash('error', `Cannot publish: "${alreadyPublished.title}" is already published for this course. Please unpublish it first.`);
            return safeRedirect(req, res, '/admin/practical-examinations', next);
          }
        }
      }
      if ((exam.stage || 'theory') === 'theory' && (!exam.selectedQuestions || exam.selectedQuestions.length === 0)) {
        req.flash('error', 'Cannot publish an examination without any selected questions.');
        return safeRedirect(req, res, '/admin/examinations', next);
      }
      if (exam.availabilityMode === 'scheduled' && (!exam.startAt || !exam.endAt)) {
        req.flash('error', 'Cannot publish scheduled examination without Start and End times.');
        return safeRedirect(req, res, '/admin/examinations', next);
      }
    }

    exam.status = status;
    exam.updatedBy = req.user?._id || null;
    await exam.save();

    req.flash('success', `Examination status updated to "${status}".`);
    return safeRedirect(req, res, '/admin/examinations', next);
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /admin/examinations/:id
 * Permanently deletes an examination if it has no attempts/results;
 * otherwise archives it to preserve historical ExamAttempt and ExamResult records.
 */
exports.destroy = async (req, res) => {
  try {
    const { id } = req.params;
    if (!/^[0-9a-fA-F]{24}$/.test(String(id || ''))) {
      return res.status(400).json({ success: false, message: 'Invalid examination ID.' });
    }

    const exam = await Examination.findById(id);
    if (!exam) {
      return res.status(404).json({ success: false, message: 'Examination not found.' });
    }

    const ExamAttempt = require('../../models/ExamAttempt');

    /**
     * Validate that selected QuestionBank items match the examination stage ('theory' -> Theory, 'practical' -> Practical).
     * Allows preserving pre-existing legacy IDs when editing historical exams.
     */
    async function validateStageQuestionCategories(stage, questionIds, preservedLegacyIds = []) {
      const normalizedStage = stage === 'practical' ? 'practical' : (stage === 'live' ? 'live' : 'theory');
      if (!Array.isArray(questionIds) || questionIds.length === 0 || normalizedStage === 'live') {
        return { valid: true, questions: [] };
      }
      const preservedSet = new Set((preservedLegacyIds || []).map((id) => String(id._id || id)));
      const docs = await QuestionBank.find({ _id: { $in: questionIds }, status: { $ne: 'archived' } })
        .select('_id category marks')
        .lean();

      const expectedRegex = normalizedStage === 'practical' ? /^practical$/i : /^theory$/i;
      const expectedLabel = normalizedStage === 'practical' ? 'Practical' : 'Theory';
      const mismatched = docs.filter((q) => !preservedSet.has(String(q._id)) && !expectedRegex.test(String(q.category || '').trim()));

      if (mismatched.length > 0) {
        return {
          valid: false,
          message: `${expectedLabel} examinations can only include ${expectedLabel} category questions.`,
          questions: docs,
        };
      }
      return { valid: true, questions: docs };
    }
    const ExamResult = require('../../models/ExamResult');

    const [hasAttempt, hasResult] = await Promise.all([
      ExamAttempt.exists({ examinationId: exam._id }),
      ExamResult.exists({ examinationId: exam._id }),
    ]);

    if (hasAttempt || hasResult) {
      exam.status = 'archived';
      exam.updatedBy = req.user?._id || null;
      await exam.save();
      return res.status(200).json({
        success: true,
        archived: true,
        message: 'Examination has existing student attempts/results and was safely archived.',
      });
    }

    await Examination.deleteOne({ _id: exam._id });
    return res.status(200).json({
      success: true,
      archived: false,
      message: 'Examination deleted successfully.',
    });
  } catch (err) {
    console.error('[Examination Delete] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to delete examination.' });
  }
};

