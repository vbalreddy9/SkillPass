import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  BatchApprovedPayload,
  CertificateCancelledPayload,
  CertificateCancelRequestedPayload,
  CertificateCorrectionApprovedPayload,
  CertificateIssuedPayload,
  CertificateReplacedPayload,
  EventTypes,
  SkillPassEvent,
} from '@skillpass/shared';
import { IssuanceDb } from '../db/index.js';
import { certificates, deliveryJobs, processedEvents } from '../db/schema.js';
import { enqueueOutboxEvent } from './outbox.js';
import { generateCertificatePdf } from './pdf.js';

export interface IssuanceOptions {
  pdfDir: string;
  verifyBaseUrl: string;
  /** Optional test hook to simulate a crash after N certificates in a batch */
  crashAfterCount?: number;
}

export function buildCertificateNumber(courseCode: string, batchCode: string, rollNumber: string): string {
  const c = courseCode.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const b = batchCode.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(-8);
  const r = rollNumber.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  return `NSM-${c}-${b}-${r}`;
}

export async function processIssuanceEvent(
  db: IssuanceDb,
  event: SkillPassEvent<any>,
  opts: IssuanceOptions
): Promise<void> {
  // Check idempotency first
  const [already] = await db
    .select()
    .from(processedEvents)
    .where(eq(processedEvents.eventId, event.eventId))
    .limit(1);

  if (already) return;

  if (event.eventType === EventTypes.BATCH_APPROVED) {
    await handleBatchApproved(db, event as SkillPassEvent<BatchApprovedPayload>, opts);
  } else if (event.eventType === EventTypes.CERTIFICATE_CANCEL_REQUESTED) {
    await handleCancelRequested(db, event as SkillPassEvent<CertificateCancelRequestedPayload>);
  } else if (event.eventType === EventTypes.CERTIFICATE_CORRECTION_APPROVED) {
    await handleCorrectionApproved(
      db,
      event as SkillPassEvent<CertificateCorrectionApprovedPayload>,
      opts
    );
  }
}

async function handleBatchApproved(
  db: IssuanceDb,
  event: SkillPassEvent<BatchApprovedPayload>,
  opts: IssuanceOptions
): Promise<void> {
  const payload = event.payload;
  let count = 0;

  // Process each candidate idempotently so a mid-batch crash leaves zero duplicates and resumes cleanly (Moment 5)
  for (const cand of payload.candidates) {
    if (opts.crashAfterCount !== undefined && count >= opts.crashAfterCount) {
      throw new Error(`Simulated worker crash after ${count} certificates`);
    }

    const certNumber = buildCertificateNumber(payload.courseCode, payload.batchCode, cand.rollNumber);

    await db.transaction(async (tx) => {
      // Check if valid certificate already exists for this candidate+course OR this certNumber
      const [existingByNum] = await tx
        .select()
        .from(certificates)
        .where(eq(certificates.certificateNumber, certNumber))
        .limit(1);

      if (existingByNum) {
        // Already created before crash; ensure delivery job exists idempotently
        await tx
          .insert(deliveryJobs)
          .values({
            id: crypto.randomUUID(),
            certificateId: existingByNum.id,
            certificateNumber: existingByNum.certificateNumber,
            candidateId: existingByNum.candidateId,
            phone: existingByNum.phone,
            channel: 'WHATSAPP',
            status: 'PENDING',
            attempts: 0,
            maxAttempts: 3,
            idempotencyKey: `${existingByNum.certificateNumber}:WHATSAPP`,
          })
          .onConflictDoNothing();
        return;
      }

      const [existingValid] = await tx
        .select()
        .from(certificates)
        .where(
          and(
            eq(certificates.courseId, payload.courseId),
            eq(certificates.candidateId, cand.candidateId),
            eq(certificates.status, 'VALID')
          )
        )
        .limit(1);

      if (existingValid) return;

      const issuedAt = new Date().toISOString();
      const pdfPath = await generateCertificatePdf(
        {
          certificateNumber: certNumber,
          candidateName: cand.name,
          courseName: payload.courseName,
          courseCode: payload.courseCode,
          ruleVersion: payload.ruleVersion,
          issuedAt,
          verifyBaseUrl: opts.verifyBaseUrl,
        },
        opts.pdfDir
      );

      const certId = crypto.randomUUID();
      await tx.insert(certificates).values({
        id: certId,
        certificateNumber: certNumber,
        candidateId: cand.candidateId,
        candidateName: cand.name,
        phone: cand.phone,
        batchId: payload.batchId,
        courseId: payload.courseId,
        courseCode: payload.courseCode,
        courseName: payload.courseName,
        ruleVersion: payload.ruleVersion,
        status: 'VALID',
        pdfPath,
        issuedAt: new Date(issuedAt),
      });

      await tx
        .insert(deliveryJobs)
        .values({
          id: crypto.randomUUID(),
          certificateId: certId,
          certificateNumber: certNumber,
          candidateId: cand.candidateId,
          phone: cand.phone,
          channel: 'WHATSAPP',
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          idempotencyKey: `${certNumber}:WHATSAPP`,
        })
        .onConflictDoNothing();

      const issuedPayload: CertificateIssuedPayload = {
        certificateId: certId,
        certificateNumber: certNumber,
        candidateId: cand.candidateId,
        candidateName: cand.name,
        courseId: payload.courseId,
        courseCode: payload.courseCode,
        courseName: payload.courseName,
        batchId: payload.batchId,
        ruleVersion: payload.ruleVersion,
        status: 'VALID',
        issuedAt,
      };

      await enqueueOutboxEvent(tx, {
        eventType: EventTypes.CERTIFICATE_ISSUED,
        correlationId: event.correlationId,
        payload: issuedPayload,
      });
    });

    count++;
  }

  // Only mark event processed once ALL candidates in the batch succeed
  await db
    .insert(processedEvents)
    .values({
      eventId: event.eventId,
      eventType: event.eventType,
    })
    .onConflictDoNothing();
}

async function handleCancelRequested(
  db: IssuanceDb,
  event: SkillPassEvent<CertificateCancelRequestedPayload>
): Promise<void> {
  const { certificateNumber, reason, requestedBy, requestedAt } = event.payload;

  await db.transaction(async (tx) => {
    const [cert] = await tx
      .select()
      .from(certificates)
      .where(eq(certificates.certificateNumber, certificateNumber))
      .for('update');

    if (cert && cert.status !== 'CANCELLED') {
      await tx
        .update(certificates)
        .set({
          status: 'CANCELLED',
          cancelReason: reason,
          cancelledAt: new Date(requestedAt),
          updatedAt: new Date(),
        })
        .where(eq(certificates.id, cert.id));

      const cancelledPayload: CertificateCancelledPayload = {
        certificateId: cert.id,
        certificateNumber: cert.certificateNumber,
        candidateId: cert.candidateId,
        courseId: cert.courseId,
        reason,
        cancelledBy: requestedBy,
        cancelledAt: requestedAt,
      };

      await enqueueOutboxEvent(tx, {
        eventType: EventTypes.CERTIFICATE_CANCELLED,
        correlationId: event.correlationId,
        payload: cancelledPayload,
      });
    }

    await tx
      .insert(processedEvents)
      .values({ eventId: event.eventId, eventType: event.eventType })
      .onConflictDoNothing();
  });
}

async function handleCorrectionApproved(
  db: IssuanceDb,
  event: SkillPassEvent<CertificateCorrectionApprovedPayload>,
  opts: IssuanceOptions
): Promise<void> {
  const { oldCertificateNumber, correctedName, reason, approvedAt } = event.payload;

  await db.transaction(async (tx) => {
    const [oldCert] = await tx
      .select()
      .from(certificates)
      .where(eq(certificates.certificateNumber, oldCertificateNumber))
      .for('update');

    if (oldCert && oldCert.status === 'VALID') {
      const revMatch = /-R(\d+)$/.exec(oldCert.certificateNumber);
      const nextRev = revMatch ? Number(revMatch[1]) + 1 : 1;
      const baseNum = oldCert.certificateNumber.replace(/-R\d+$/, '');
      const newCertNumber = `${baseNum}-R${nextRev}`;

      // Mark old certificate REPLACED first so partial unique index on VALID allows the new one
      await tx
        .update(certificates)
        .set({
          status: 'REPLACED',
          replacedByCertNumber: newCertNumber,
          updatedAt: new Date(),
        })
        .where(eq(certificates.id, oldCert.id));

      const pdfPath = await generateCertificatePdf(
        {
          certificateNumber: newCertNumber,
          candidateName: correctedName,
          courseName: oldCert.courseName,
          courseCode: oldCert.courseCode,
          ruleVersion: oldCert.ruleVersion,
          issuedAt: approvedAt,
          verifyBaseUrl: opts.verifyBaseUrl,
        },
        opts.pdfDir
      );

      const newCertId = crypto.randomUUID();
      await tx.insert(certificates).values({
        id: newCertId,
        certificateNumber: newCertNumber,
        candidateId: oldCert.candidateId,
        candidateName: correctedName,
        phone: oldCert.phone,
        batchId: oldCert.batchId,
        courseId: oldCert.courseId,
        courseCode: oldCert.courseCode,
        courseName: oldCert.courseName,
        ruleVersion: oldCert.ruleVersion,
        status: 'VALID',
        replacesCertNumber: oldCert.certificateNumber,
        pdfPath,
        issuedAt: new Date(approvedAt),
      });

      await tx
        .insert(deliveryJobs)
        .values({
          id: crypto.randomUUID(),
          certificateId: newCertId,
          certificateNumber: newCertNumber,
          candidateId: oldCert.candidateId,
          phone: oldCert.phone,
          channel: 'WHATSAPP',
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          idempotencyKey: `${newCertNumber}:WHATSAPP`,
        })
        .onConflictDoNothing();

      const replacedPayload: CertificateReplacedPayload = {
        oldCertificateNumber: oldCert.certificateNumber,
        newCertificateNumber: newCertNumber,
        newCertificateId: newCertId,
        candidateId: oldCert.candidateId,
        candidateName: correctedName,
        courseId: oldCert.courseId,
        courseCode: oldCert.courseCode,
        courseName: oldCert.courseName,
        batchId: oldCert.batchId,
        ruleVersion: oldCert.ruleVersion,
        reason,
        replacedAt: approvedAt,
      };

      await enqueueOutboxEvent(tx, {
        eventType: EventTypes.CERTIFICATE_REPLACED,
        correlationId: event.correlationId,
        payload: replacedPayload,
      });
    }

    await tx
      .insert(processedEvents)
      .values({ eventId: event.eventId, eventType: event.eventType })
      .onConflictDoNothing();
  });
}
