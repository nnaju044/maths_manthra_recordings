/**
 * tests/exam_instructions_start_regression.test.js
 * Regression tests for the Examination Instructions & Start flow:
 * Renders views/exams/instructions.ejs through Express + express-ejs-layouts
 * (matching production app.js) and verifies in a real Playwright browser that:
 * 1. Rendered HTML includes the acknowledgeRules / beginExamBtn script.
 * 2. Initial state: checkbox unchecked, button disabled.
 * 3. Checking checkbox enables button immediately.
 * 4. Unchecking checkbox disables button immediately.
 * 5. Reloading resets button to disabled.
 */
const assert = require('assert');
const express = require('express');
const ejsLayouts = require('express-ejs-layouts');
const path = require('path');
const { chromium } = require('playwright');

async function runBrowserChecks() {
  console.log('--- PART 1: Express + express-ejs-layouts + Playwright Browser Checks ---');

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(process.cwd(), 'views'));
  app.use(ejsLayouts);
  app.set('layout', 'layouts/main');
  app.set('layout extractScripts', true);

  app.get('/test-instructions', (req, res) => {
    res.render('exams/instructions', {
      title: 'Instructions',
      user: null,
      success_msg: '',
      error_msg: '',
      error: '',
      currentPath: '/exams/test-exam',
      exam: {
        _id: '507f1f77bcf86cd799439011',
        title: 'Regression Test Exam',
        description: 'Test Description',
        durationMinutes: 60,
        totalMarks: 100,
        maxAttempts: 3,
        passPercentage: 40,
        negativeMarking: false,
      },
      questionsCount: 10,
      eligibility: { eligible: true, attemptsUsed: 0, attemptsRemaining: 3 },
      student: { fullName: 'Test Student', email: 'test@example.com' },
    });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/test-instructions`;

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });

    const html = await page.content();
    assert.ok(html.includes('acknowledgeRules'), 'Rendered HTML must contain acknowledgeRules handler');
    assert.ok(html.includes('beginExamBtn'), 'Rendered HTML must contain beginExamBtn handler');

    assert.strictEqual(await page.isDisabled('#beginExamBtn'), true, 'Initial button must be disabled');
    assert.strictEqual(await page.isChecked('#acknowledgeRules'), false, 'Initial checkbox must be unchecked');

    await page.click('#acknowledgeRules');
    assert.strictEqual(await page.isChecked('#acknowledgeRules'), true, 'Checkbox must be checked');
    assert.strictEqual(await page.isDisabled('#beginExamBtn'), false, 'Button must be enabled after checking');

    await page.click('#acknowledgeRules');
    assert.strictEqual(await page.isChecked('#acknowledgeRules'), false, 'Checkbox must be unchecked');
    assert.strictEqual(await page.isDisabled('#beginExamBtn'), true, 'Button must be disabled after unchecking');

    await page.reload({ waitUntil: 'domcontentloaded' });
    assert.strictEqual(await page.isDisabled('#beginExamBtn'), true, 'Button must be disabled after reload');

    console.log('  ✔ Browser checks passed: script present in rendered HTML, initial disabled, check enables, uncheck disables, reload resets.');
  } finally {
    await browser.close();
    server.close();
  }
}

runBrowserChecks()
  .then(() => {
    console.log('\n🎉 ALL EXAM INSTRUCTIONS & START REGRESSION TESTS PASSED!');
    process.exit(0);
  })
  .catch((err) => {
    console.error('❌ Regression test failed:', err);
    process.exit(1);
  });
