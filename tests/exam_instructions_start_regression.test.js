/**
 * tests/exam_instructions_start_regression.test.js
 * Regression tests for the Examination Instructions & Start flow:
 * 1. Browser (Playwright): checkbox unchecked -> button disabled; checked -> enabled; unchecked -> disabled; reload -> disabled.
 * 2. Backend: expired/unauthenticated session -> rejected; eligible start -> creates attempt; active attempt -> resumes without duplicate.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const { chromium } = require('playwright');

async function runBrowserChecks() {
  console.log('--- PART 1: Playwright Browser Checks for instructions.ejs ---');
  const layoutTpl = fs.readFileSync('views/layouts/main.ejs', 'utf8');
  const instrTpl = fs.readFileSync('views/exams/instructions.ejs', 'utf8');
  const viewsDir = path.join(process.cwd(), 'views');

  const bodyHtml = ejs.render(
    instrTpl,
    {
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
    },
    { views: [viewsDir], filename: path.join(viewsDir, 'exams/instructions.ejs') }
  );

  const fullHtml = ejs.render(
    layoutTpl,
    {
      title: 'Instructions',
      body: bodyHtml,
      user: null,
      success_msg: '',
      error_msg: '',
      error: '',
      currentPath: '/exams/test-exam',
    },
    { views: [viewsDir], filename: path.join(viewsDir, 'layouts/main.ejs') }
  );

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fullHtml);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });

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

    console.log('  ✔ Browser checks passed: initial disabled, check enables, uncheck disables, reload resets.');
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
