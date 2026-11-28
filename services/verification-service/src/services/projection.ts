import crypto from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import {
  CertificateCancelledPayload,
  CertificateIssuedPayload,
  CertificateReplacedPayload,
  EventTypes,
  SkillPassEvent,
} from '@skillpass/shared';
import { VerificationDb } from '../db/index.js';
import {
  partnerPortals,
  partnerVerifications,
  verificationEventLog,
  verifiedCertificates,
  webhookDeliveries,
} from '../db/schema.js';
import { CacheStore } from './cache.js';

export const VERIFY_CACHE_PREFIX = 'verify:cert:';

export async function applyVerificationEvent(
  db: VerificationDb,
  cache: CacheStore,
  event: SkillPassEvent<any>,
  options: { enqueueWebhooks?: boolean } = { enqueueWebhooks: true }
): Promise<void> {
  // Check idempotency via append-only event log
  const [existing] = await db
    .select()
    .from(verificationEventLog)
    .where(eq(verificationEventLog.eventId, event.eventId))
    .limit(1);

  if (existing) return;

  await db.transaction(async (tx) => {
    await tx.insert(verificationEventLog).values({
      eventId: event.eventId,
      eventType: event.eventType,
      occurredAt: new Date(event.occurredAt),
      payload: event.payload as Record<string, unknown>,
    });

    await projectSingleEvent(tx, cache, event, options.enqueueWebhooks ?? true);
  });
}

async function projectSingleEvent(
  tx: Pick<VerificationDb, 'insert' | 'update' | 'select'>,
  cache: CacheStore,
  event: SkillPassEvent<any>,
  enqueueWebhooks: boolean
): Promise<void> {
  if (event.eventType === EventTypes.CERTIFICATE_ISSUED) {
    const p = event.payload as CertificateIssuedPayload;
    // Out-of-order safe: if CANCELLED/REPLACED arrived first, enrich metadata without reverting status to VALID
    await tx
      .insert(verifiedCertificates)
      .values({
        certificateNumber: p.certificateNumber,
        candidateName: p.candidateName,
        courseCode: p.courseCode,
        courseName: p.courseName,
        ruleVersion: p.ruleVersion,
        status: 'VALID',
        replacesCertNumber: p.replacesCertificateNumber ?? null,
        issuedAt: new Date(p.issuedAt),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: verifiedCertificates.certificateNumber,
        set: {
          candidateName: p.candidateName,
          courseCode: p.courseCode,
          courseName: p.courseName,
          ruleVersion: p.ruleVersion,
          issuedAt: new Date(p.issuedAt),
          updatedAt: new Date(),
        },
      });

    await cache.del(`${VERIFY_CACHE_PREFIX}${p.certificateNumber}`);
  } else if (event.eventType === EventTypes.CERTIFICATE_CANCELLED) {
    const p = event.payload as CertificateCancelledPayload;
    // Out-of-order safe: upsert CANCELLED tombstone even if CERTIFICATE_ISSUED hasn't arrived yet
    await tx
      .insert(verifiedCertificates)
      .values({
        certificateNumber: p.certificateNumber,
        candidateName: 'Pending Metadata',
        courseCode: 'UNKNOWN',
        courseName: 'Pending Course Metadata',
        ruleVersion: 1,
        status: 'CANCELLED',
        cancelReason: p.reason,
        issuedAt: new Date(p.cancelledAt),
        updatedAt: new Date(p.cancelledAt),
      })
      .onConflictDoUpdate({
        target: verifiedCertificates.certificateNumber,
        set: {
          status: 'CANCELLED',
          cancelReason: p.reason,
          updatedAt: new Date(p.cancelledAt),
        },
      });

    await cache.del(`${VERIFY_CACHE_PREFIX}${p.certificateNumber}`);

    if (enqueueWebhooks) {
      await enqueuePartnerWebhooks(tx, p.certificateNumber, EventTypes.CERTIFICATE_CANCELLED, {
        eventType: EventTypes.CERTIFICATE_CANCELLED,
        certificateNumber: p.certificateNumber,
        status: 'CANCELLED',
        reason: p.reason,
        cancelledAt: p.cancelledAt,
      });
    }
  } else if (event.eventType === EventTypes.CERTIFICATE_REPLACED) {
    const p = event.payload as CertificateReplacedPayload;
    // Out-of-order safe: upsert REPLACED tombstone on old cert even if CERTIFICATE_ISSUED hasn't arrived yet
    await tx
      .insert(verifiedCertificates)
      .values({
        certificateNumber: p.oldCertificateNumber,
        candidateName: p.candidateName,
        courseCode: p.courseCode,
        courseName: p.courseName,
        ruleVersion: p.ruleVersion,
        status: 'REPLACED',
        replacedByCertNumber: p.newCertificateNumber,
        issuedAt: new Date(p.replacedAt),
        updatedAt: new Date(p.replacedAt),
      })
      .onConflictDoUpdate({
        target: verifiedCertificates.certificateNumber,
        set: {
          status: 'REPLACED',
          replacedByCertNumber: p.newCertificateNumber,
          updatedAt: new Date(p.replacedAt),
        },
      });

    await tx
      .insert(verifiedCertificates)
      .values({
        certificateNumber: p.newCertificateNumber,
        candidateName: p.candidateName,
        courseCode: p.courseCode,
        courseName: p.courseName,
        ruleVersion: p.ruleVersion,
        status: 'VALID',
        replacesCertNumber: p.oldCertificateNumber,
        issuedAt: new Date(p.replacedAt),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: verifiedCertificates.certificateNumber,
        set: {
          candidateName: p.candidateName,
          courseCode: p.courseCode,
          courseName: p.courseName,
          ruleVersion: p.ruleVersion,
          replacesCertNumber: p.oldCertificateNumber,
          updatedAt: new Date(),
        },
      });

    await cache.del(`${VERIFY_CACHE_PREFIX}${p.oldCertificateNumber}`);
    await cache.del(`${VERIFY_CACHE_PREFIX}${p.newCertificateNumber}`);

    if (enqueueWebhooks) {
      await enqueuePartnerWebhooks(tx, p.oldCertificateNumber, EventTypes.CERTIFICATE_REPLACED, {
        eventType: EventTypes.CERTIFICATE_REPLACED,
        oldCertificateNumber: p.oldCertificateNumber,
        newCertificateNumber: p.newCertificateNumber,
        status: 'REPLACED',
        reason: p.reason,
        replacedAt: p.replacedAt,
      });
    }
  }
}

async function enqueuePartnerWebhooks(
  tx: Pick<VerificationDb, 'select' | 'insert'>,
  certificateNumber: string,
  eventType: string,
  payload: Record<string, unknown>
): Promise<void> {
  const checks = await tx
    .select()
    .from(partnerVerifications)
    .where(eq(partnerVerifications.certificateNumber, certificateNumber));

  for (const check of checks) {
    const [partner] = await tx
      .select()
      .from(partnerPortals)
      .where(eq(partnerPortals.id, check.partnerId))
      .limit(1);

    if (!partner || !partner.active) continue;

    await tx.insert(webhookDeliveries).values({
      id: crypto.randomUUID(),
      partnerId: partner.id,
      certificateNumber,
      eventType,
      webhookUrl: partner.webhookUrl,
      webhookSecret: partner.webhookSecret,
      payload,
      status: 'PENDING',
      attempts: 0,
      maxAttempts: 20,
      nextRetryAt: new Date(),
    });
  }
}

/**
 * Moment 11: Rebuilds the entire verification read-model from the append-only event log.
 */
export async function rebuildVerificationProjection(
  db: VerificationDb,
  cache: CacheStore
): Promise<{ replayedEvents: number; certificateCount: number }> {
  await cache.delPrefix(VERIFY_CACHE_PREFIX);

  const events = await db
    .select()
    .from(verificationEventLog)
    .orderBy(asc(verificationEventLog.seq));

  await db.transaction(async (tx) => {
    await tx.delete(verifiedCertificates);

    for (const row of events) {
      const envelope: SkillPassEvent<any> = {
        eventId: row.eventId,
        eventType: row.eventType,
        version: 1,
        occurredAt: row.occurredAt.toISOString(),
        correlationId: row.eventId,
        producer: 'rebuild',
        payload: row.payload,
      };
      // Do not re-fire historical webhooks during projection rebuild
      await projectSingleEvent(tx, cache, envelope, false);
    }
  });

  const rebuilt = await db.select().from(verifiedCertificates);
  return { replayedEvents: events.length, certificateCount: rebuilt.length };
}
