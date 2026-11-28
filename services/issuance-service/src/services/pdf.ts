import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface CertificatePdfInput {
  certificateNumber: string;
  candidateName: string;
  courseName: string;
  courseCode: string;
  ruleVersion: number;
  issuedAt: string;
  verifyBaseUrl: string;
}

export async function generateCertificatePdf(
  input: CertificatePdfInput,
  outputDir: string
): Promise<string> {
  fs.mkdirSync(outputDir, { recursive: true });
  const filePath = path.join(outputDir, `${input.certificateNumber}.pdf`);

  const verifyUrl = `${input.verifyBaseUrl.replace(/\/$/, '')}/${input.certificateNumber}`;
  const qrBuffer = await QRCode.toBuffer(verifyUrl, { width: 140, margin: 1 });

  await new Promise<void>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 50 });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    // Border
    doc.rect(25, 25, doc.page.width - 50, doc.page.height - 50).lineWidth(3).stroke('#1e3a8a');
    doc.rect(35, 35, doc.page.width - 70, doc.page.height - 70).lineWidth(1).stroke('#93c5fd');

    doc.fontSize(14).fillColor('#1e3a8a').text('NAVODAYA SKILLS MISSION', { align: 'center' });
    doc.moveDown(0.4);
    doc.fontSize(30).fillColor('#0f172a').text('CERTIFICATE OF COMPLETION', { align: 'center' });
    doc.moveDown(1);

    doc.fontSize(14).fillColor('#475569').text('This is to certify that', { align: 'center' });
    doc.moveDown(0.5);
    doc.fontSize(26).fillColor('#1e293b').text(input.candidateName, { align: 'center' });
    doc.moveDown(0.5);

    doc.fontSize(14).fillColor('#475569').text('has successfully qualified in', { align: 'center' });
    doc.moveDown(0.4);
    doc.fontSize(20).fillColor('#1e3a8a').text(`${input.courseName} (${input.courseCode})`, { align: 'center' });
    doc.moveDown(1.2);

    doc.fontSize(11).fillColor('#334155').text(`Certificate No: ${input.certificateNumber}`, 60, 420);
    doc.text(`Rule Version: v${input.ruleVersion}`, 60, 440);
    doc.text(`Issued At: ${input.issuedAt.slice(0, 10)}`, 60, 460);
    doc.text(`Verify online: ${verifyUrl}`, 60, 480);

    doc.image(qrBuffer, doc.page.width - 200, 380, { width: 120 });

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  return filePath;
}
