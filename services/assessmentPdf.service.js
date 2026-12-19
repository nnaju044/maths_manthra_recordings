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
