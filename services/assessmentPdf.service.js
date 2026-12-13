/**
 * services/assessmentPdf.service.js
 * Generates Stage 4 Certificate of Completion and Progress Card PDFs using PDFKit.
 * Neither document contains a QR code.
 */
const PDFDocument = require('pdfkit');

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

function generateAssessmentCertificatePdf({ studentName, courseTitle, certificateTitle, completionDate }) {
  return buildPdfBuffer((doc) => {
    doc.rect(30, 30, doc.page.width - 60, doc.page.height - 60).lineWidth(2).stroke('#1e3a8a');

    doc.moveDown(2);
    doc.fontSize(14).fillColor('#475569').text('MATHS MANTHRA ACADEMY', { align: 'center' });
    doc.moveDown(1);
    doc.fontSize(26).fillColor('#1e3a8a').text(certificateTitle || 'CERTIFICATE OF COMPLETION', { align: 'center' });
    doc.moveDown(1.5);
    doc.fontSize(13).fillColor('#334155').text('This is to certify that', { align: 'center' });
    doc.moveDown(0.8);
    doc.fontSize(22).fillColor('#0f172a').text(studentName || 'Student', { align: 'center' });
    doc.moveDown(0.8);
    doc.fontSize(13).fillColor('#334155').text('has successfully completed all three assessment stages (Theory, Practical, and Live) for', { align: 'center' });
    doc.moveDown(0.8);
    doc.fontSize(18).fillColor('#1e3a8a').text(courseTitle || 'Course', { align: 'center' });
    doc.moveDown(1.5);
    doc.fontSize(12).fillColor('#475569').text(`Completion Date: ${completionDate ? new Date(completionDate).toDateString() : new Date().toDateString()}`, { align: 'center' });
    doc.moveDown(3);
    doc.fontSize(11).fillColor('#64748b').text('Authorized Signatory — Maths Manthra Academy', { align: 'center' });
  });
}

function generateProgressCardPdf({ studentName, studentIdCode, courseTitle, theory, practical, live }) {
  return buildPdfBuffer((doc) => {
    doc.fontSize(18).fillColor('#1e3a8a').text('MATHS MANTHRA ACADEMY', { align: 'center' });
    doc.fontSize(14).fillColor('#0f172a').text('ASSESSMENT PROGRESS CARD', { align: 'center' });
    doc.moveDown(1.2);

    doc.fontSize(11).fillColor('#334155');
    doc.text(`Student Name: ${studentName || 'Student'}`);
    if (studentIdCode) doc.text(`Student ID: ${studentIdCode}`);
    doc.text(`Course: ${courseTitle || 'Course'}`);
    doc.moveDown(1);

    // Stage 1: Theory
    doc.fontSize(13).fillColor('#1e3a8a').text('Stage 1: Theory Examination');
    doc.fontSize(11).fillColor('#0f172a');
    doc.text(`Marks: ${theory.marks ?? '-'} / ${theory.maxMarks ?? 20} (${theory.percentage ?? '-'}%)`);
    doc.text(`Status: ${String(theory.status || '-').toUpperCase()}`);
    doc.moveDown(0.8);

    // Stage 2: Practical
    doc.fontSize(13).fillColor('#1e3a8a').text('Stage 2: Practical Examination');
    doc.fontSize(11).fillColor('#0f172a');
    doc.text(`Marks: ${practical.marks ?? '-'} / ${practical.maxMarks ?? 30}`);
    doc.text(`Status: ${String(practical.status || '-').toUpperCase()}`);
    if (practical.feedback) doc.text(`Admin Feedback: ${practical.feedback}`);
    doc.moveDown(0.8);

    // Stage 3: Live
    doc.fontSize(13).fillColor('#1e3a8a').text('Stage 3: Live Examination');
    doc.fontSize(11).fillColor('#0f172a');
    doc.text(`Marks: ${live.marks ?? '-'} / ${live.maxMarks ?? 50}`);
    doc.text(`Status: ${String(live.status || '-').toUpperCase()}`);
    if (live.feedback) doc.text(`Admin Feedback: ${live.feedback}`);
  });
}

module.exports = {
  generateAssessmentCertificatePdf,
  generateProgressCardPdf,
};
