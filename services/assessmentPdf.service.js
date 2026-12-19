/**
 * services/assessmentPdf.service.js
 * Generates Stage 4 Certificate of Completion and Progress Card PDFs using PDFKit.
 * Neither document contains a QR code.
 */
const path = require('path');
const PDFDocument = require('pdfkit');

const CERTIFICATE_BG_PATH = path.join(__dirname, '..', 'public', 'images', 'ETCP_Certificate.png');
const FOUNDER_SIGNATURE_PATH = path.join(__dirname, '..', 'public', 'images', 'Signature_smija.png');

function buildPdfBuffer(drawFn) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      drawFn(doc);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function generateAssessmentCertificatePdf({ studentName, certificateId, completionDate }) {
  return new Promise((resolve, reject) => {
    try {
      const W = 768;
      const H = 512;
      const doc = new PDFDocument({ size: [W, H], margin: 0 });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.image(CERTIFICATE_BG_PATH, 0, 0, { width: W, height: H });

      const displayName = String(studentName || 'Student').trim();
      const formattedDate = completionDate
        ? new Date(completionDate).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
        : new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
      const displayCertId = String(certificateId || '').trim();

      // 1. Student name centered above gold divider
      let nameFontSize = 28;
      doc.font('Times-Bold');
      while (nameFontSize > 16 && doc.fontSize(nameFontSize).widthOfString(displayName) > W * 0.68) {
        nameFontSize -= 1;
      }
      doc.fontSize(nameFontSize).fillColor('#0f2347').text(displayName, W * 0.12, H * 0.455, {
        width: W * 0.76,
        align: 'center',
        lineBreak: false,
      });

      // 2. Date above the left Date line
      doc.font('Times-Roman').fontSize(11).fillColor('#0f2347').text(formattedDate, W * 0.214, H * 0.692, {
        width: W * 0.204,
        align: 'center',
        lineBreak: false,
      });

      // 3. Founder signature above the right signature line (preserving aspect ratio)
      doc.image(FOUNDER_SIGNATURE_PATH, W * 0.678 - 55, H * 0.724 - 60, {
        fit: [110, 62],
        align: 'center',
        valign: 'bottom',
      });

      // 4. Certificate ID & Date of Completion at bottom left
      if (displayCertId) {
        doc.font('Times-Bold').fontSize(10).fillColor('#0f2347').text(displayCertId, W * 0.146, H * 0.820, {
          lineBreak: false,
        });
      }
      doc.font('Times-Bold').fontSize(10).fillColor('#0f2347').text(formattedDate, W * 0.180, H * 0.854, {
        lineBreak: false,
      });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function ensureSpace(doc, neededHeight) {
  if (doc.y + neededHeight > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
  }
}

function drawSectionHeader(doc, title) {
  ensureSpace(doc, 40);
  const x = doc.page.margins.left;
  const w = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const y = doc.y;
  doc.rect(x, y, w, 22).fillAndStroke('#f1f5f9', '#cbd5e1');
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#1e3a8a').text(title, x + 8, y + 6, { width: w - 16 });
  doc.y = y + 28;
}

function drawKeyValueList(doc, items) {
  const x = doc.page.margins.left + 6;
  const w = doc.page.width - doc.page.margins.left - doc.page.margins.right - 12;
  for (const [label, value] of items) {
    const val = String(value || '').trim();
    if (!val) continue;
    ensureSpace(doc, 28);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#334155').text(`${label}: `, x, doc.y, { continued: true, width: w });
    doc.font('Helvetica').fontSize(9.5).fillColor('#1f2937').text(val, { width: w });
    doc.moveDown(0.25);
  }
  doc.moveDown(0.35);
}

function generateProgressCardPdf({
  studentName,
  studentIdCode,
  courseTitle,
  batchName,
  examDate,
  theory = {},
  practical = {},
  live = {},
  reportCard = null,
  certificateEligible = null,
  examinerName = '',
  generatedAt = null,
}) {
  return buildPdfBuffer((doc) => {
    const left = doc.page.margins.left;
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // Header
    doc.font('Helvetica-Bold').fontSize(16).fillColor('#1e3a8a').text('MATHS MANTHRA ACADEMY', { align: 'center' });
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#0f172a').text('ASSESSMENT PROGRESS CARD', { align: 'center' });
    doc.moveTo(left, doc.y + 4).lineTo(left + width, doc.y + 4).lineWidth(1.5).stroke('#1e3a8a');
    doc.moveDown(1);

    // Student & Exam Info Box
    const infoY = doc.y;
    doc.rect(left, infoY, width, batchName || studentIdCode ? 58 : 44).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#1e3a8a').text('Student: ', left + 10, infoY + 8, { continued: true });
    doc.font('Helvetica').fillColor('#1f2937').text(studentName || 'Student');
    doc.font('Helvetica-Bold').fillColor('#1e3a8a').text('Course: ', left + 10, doc.y + 2, { continued: true });
    doc.font('Helvetica').fillColor('#1f2937').text(courseTitle || 'Course');
    if (studentIdCode) {
      doc.font('Helvetica-Bold').fillColor('#1e3a8a').text('Registration / ID: ', left + 10, doc.y + 2, { continued: true });
      doc.font('Helvetica').fillColor('#1f2937').text(studentIdCode);
    }
    if (batchName) {
      doc.font('Helvetica-Bold').fillColor('#1e3a8a').text('Batch: ', left + 10, doc.y + 2, { continued: true });
      doc.font('Helvetica').fillColor('#1f2937').text(batchName);
    }
    const dateStr = examDate ? new Date(examDate).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
    if (dateStr) {
      doc.font('Helvetica-Bold').fillColor('#1e3a8a').text('Examination Date: ', left + width - 190, infoY + 8, { continued: true });
      doc.font('Helvetica').fillColor('#1f2937').text(dateStr);
    }
    doc.y = infoY + (batchName || studentIdCode ? 66 : 52);

    // Overall Score Summary
    const tMarks = Number(theory.marks ?? 0);
    const pMarks = Number(practical.marks ?? 0);
    const lMarks = Number(live.marks ?? 0);
    const tMax = Number(theory.maxMarks ?? 20);
    const pMax = Number(practical.maxMarks ?? 30);
    const lMax = Number(live.maxMarks ?? 50);
    const totalMarks = tMarks + pMarks + lMarks;
    const totalMax = tMax + pMax + lMax;
    const overallPct = totalMax > 0 ? Math.round((totalMarks / totalMax) * 10000) / 100 : 0;
    const allPassed =
      String(theory.status).toLowerCase() === 'passed' &&
      String(practical.status).toLowerCase() === 'passed' &&
      String(live.status).toLowerCase() === 'passed';

    drawSectionHeader(doc, 'OVERALL PERFORMANCE SUMMARY');
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0f172a').text(
      `Total Score: ${totalMarks} / ${totalMax} (${overallPct}%)   |   Overall Result: ${allPassed ? 'PASSED' : 'INCOMPLETE / NOT PASSED'}`,
      left + 6
    );
    doc.moveDown(0.6);

    // Assessment Breakdown Table
    const rows = [
      ['Stage 1: Theory Examination', `${theory.marks ?? '-'}`, `${tMax}`, String(theory.status || '-').toUpperCase()],
      ['Stage 2: Practical Examination', `${practical.marks ?? '-'}`, `${pMax}`, String(practical.status || '-').toUpperCase()],
      ['Stage 3: Live Examination', `${live.marks ?? '-'}`, `${lMax}`, String(live.status || '-').toUpperCase()],
    ];
    const colW = [width * 0.46, width * 0.16, width * 0.16, width * 0.22];
    const tblY = doc.y;
    doc.rect(left, tblY, width, 20).fillAndStroke('#e2e8f0', '#cbd5e1');
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#1e3a8a');
    doc.text('Assessment Stage', left + 6, tblY + 6, { width: colW[0] });
    doc.text('Obtained', left + colW[0], tblY + 6, { width: colW[1], align: 'center' });
    doc.text('Maximum', left + colW[0] + colW[1], tblY + 6, { width: colW[2], align: 'center' });
    doc.text('Status', left + colW[0] + colW[1] + colW[2], tblY + 6, { width: colW[3], align: 'center' });

    let rowY = tblY + 20;
    for (const r of rows) {
      doc.rect(left, rowY, width, 20).stroke('#cbd5e1');
      doc.font('Helvetica').fontSize(9).fillColor('#1f2937');
      doc.text(r[0], left + 6, rowY + 6, { width: colW[0] });
      doc.text(r[1], left + colW[0], rowY + 6, { width: colW[1], align: 'center' });
      doc.text(r[2], left + colW[0] + colW[1], rowY + 6, { width: colW[2], align: 'center' });
      doc.font('Helvetica-Bold').text(r[3], left + colW[0] + colW[1] + colW[2], rowY + 6, { width: colW[3], align: 'center' });
      rowY += 20;
    }
    doc.y = rowY + 10;

    // Stage Feedback Sections
    const rc = reportCard || {};
    const tFb = [
      ['Performance Feedback', rc.theory?.performanceFeedback || theory.feedback],
      ['Key Strengths', rc.theory?.keyStrengths],
      ['Areas for Improvement', rc.theory?.areasForImprovement],
    ];
    if (tFb.some(([, v]) => String(v || '').trim())) {
      drawSectionHeader(doc, 'THEORY EXAMINATION FEEDBACK');
      drawKeyValueList(doc, tFb);
    }

    const pFb = [
      ['Performance Feedback', rc.practical?.performanceFeedback || practical.feedback],
      ['Teaching & Practical Skills', rc.practical?.skillsDemonstrated],
      ['Key Strengths', rc.practical?.keyStrengths],
      ['Areas for Improvement', rc.practical?.areasForImprovement],
    ];
    if (pFb.some(([, v]) => String(v || '').trim())) {
      drawSectionHeader(doc, 'PRACTICAL EXAMINATION FEEDBACK');
      drawKeyValueList(doc, pFb);
    }

    const lFb = [
      ['Performance Feedback', rc.live?.performanceFeedback || live.feedback],
      ['Communication & Presentation', rc.live?.communicationPresentation],
      ['Subject Knowledge & Confidence', rc.live?.subjectKnowledgeConfidence],
      ['Classroom Delivery', rc.live?.classroomDelivery],
      ['Areas for Improvement', rc.live?.areasForImprovement],
    ];
    if (lFb.some(([, v]) => String(v || '').trim())) {
      drawSectionHeader(doc, 'LIVE EXAMINATION FEEDBACK');
      drawKeyValueList(doc, lFb);
    }

    const oFb = [
      ['Overall Performance Summary', rc.overall?.performanceSummary],
      ['Key Strengths', rc.overall?.keyStrengths],
      ['Recommended Improvements', rc.overall?.recommendedImprovements],
      ['Final Examiner Remarks', rc.overall?.finalRemarks],
    ];
    if (oFb.some(([, v]) => String(v || '').trim())) {
      drawSectionHeader(doc, 'OVERALL EXAMINER REVIEW');
      drawKeyValueList(doc, oFb);
    }

    // Next Steps & Eligibility
    const placementMap = {
      eligible: 'Eligible',
      not_eligible: 'Not Eligible',
      not_assessed: 'Not Assessed',
    };
    const certStatusText = certificateEligible === null ? (allPassed ? 'Eligible' : 'Not Eligible') : (certificateEligible ? 'Eligible' : 'Not Eligible');
    drawSectionHeader(doc, 'NEXT STEPS & ELIGIBILITY');
    drawKeyValueList(doc, [
      ['Certificate Eligibility', certStatusText],
      ['Placement Eligibility', placementMap[rc.nextSteps?.placementEligibility] || 'Not Assessed'],
      ['Recommended Next Steps', rc.nextSteps?.recommendedNextSteps],
      ['Further Learning', rc.nextSteps?.furtherLearning],
    ]);

    // Footer
    ensureSpace(doc, 30);
    const genStr = (generatedAt ? new Date(generatedAt) : new Date()).toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
    doc.font('Helvetica').fontSize(8.5).fillColor('#475569').text(
      `Generated on ${genStr}${examinerName ? `  |  Reviewed by: ${examinerName}` : ''}  |  Maths Manthra Academy`,
      left,
      doc.y + 4,
      { width, align: 'center' }
    );
  });
}

module.exports = {
  generateAssessmentCertificatePdf,
  generateProgressCardPdf,
};
