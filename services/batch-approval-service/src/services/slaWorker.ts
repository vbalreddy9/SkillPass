import crypto from 'node:crypto';
import { and, eq, inArray, lt, ne, or } from 'drizzle-orm';
import { EventTypes, SlaEscalatedPayload } from '@skillpass/shared';
import { BatchDb } from '../db/index.js';
import { auditLogs, batches, users } from '../db/schema.js';
import { enqueueOutboxEvent } from './outbox.js';

export interface SlaCheckResult {
  processed: number;
  reassigned: number;
  escalated: number;
}

/**
 * Checks review-stage batches whose SLA deadline has passed OR whose assigned officer is on leave.
 * Reassigns to an active colleague in the same district when available, or escalates to STATE_OFFICER.
 */
export async function runSlaCheck(db: BatchDb, now = new Date()): Promise<SlaCheckResult> {
  const activeReviewStages = ['DISTRICT_REVIEW', 'QUALITY_REVIEW', 'STATE_REVIEW'];

  const candidateBatches = await db
    .select()
    .from(batches)
    .where(inArray(batches.status, activeReviewStages));

  let processed = 0;
  let reassigned = 0;
  let escalated = 0;

  for (const batch of candidateBatches) {
    let officerOnLeave = false;
    if (batch.assignedOfficerId) {
      const [assigned] = await db
        .select()
        .from(users)
        .where(eq(users.id, batch.assignedOfficerId))
        .limit(1);
      if (assigned?.onLeave) {
        officerOnLeave = true;
      }
    }

    const deadlinePassed = batch.slaDeadline !== null && batch.slaDeadline < now;
    if (!deadlinePassed && !officerOnLeave) continue;

    // Avoid repeatedly escalating already-escalated batches unless officer just went on leave
    if (batch.escalatedAt && !officerOnLeave) continue;

    processed++;
    const correlationId = crypto.randomUUID();

    await db.transaction(async (tx) => {
      let reassignedToOfficerId: string | null = null;
      let escalatedToState = false;
      let reason = officerOnLeave
        ? `Assigned officer ${batch.assignedOfficerId} is on leave`
        : `SLA deadline ${batch.slaDeadline?.toISOString()} exceeded`;

      if (batch.status === 'DISTRICT_REVIEW') {
        const colleagues = await tx
          .select()
          .from(users)
          .where(
            and(
              eq(users.role, 'DISTRICT_OFFICER'),
              eq(users.district, batch.district),
              eq(users.onLeave, false),
              batch.assignedOfficerId ? ne(users.id, batch.assignedOfficerId) : undefined
            )
          );

        if (colleagues.length > 0) {
          reassignedToOfficerId = colleagues[0].id;
          reassigned++;
          reason += `; reassigned to colleague ${colleagues[0].name}`;
        } else {
          escalatedToState = true;
          escalated++;
          reason += '; no active district colleague available, escalated to State Office';
        }
      } else {
        escalatedToState = true;
        escalated++;
        reason += '; escalated to State Office';
      }

      const newSla = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      await tx
        .update(batches)
        .set({
          assignedOfficerId: reassignedToOfficerId ?? batch.assignedOfficerId,
          escalatedAt: now,
          slaDeadline: newSla,
          updatedAt: now,
        })
        .where(eq(batches.id, batch.id));

      await tx.insert(auditLogs).values({
        id: crypto.randomUUID(),
        entityType: 'BATCH',
        entityId: batch.id,
        actorId: 'system-sla-worker',
        actorRole: 'SYSTEM',
        action: 'SLA_ESCALATED',
        details: {
          batchCode: batch.batchCode,
          stage: batch.status,
          reassignedToOfficerId,
          escalatedToState,
          reason,
        },
        correlationId,
      });

      const payload: SlaEscalatedPayload = {
        batchId: batch.id,
        batchCode: batch.batchCode,
        stage: batch.status,
        district: batch.district,
        previousOfficerId: batch.assignedOfficerId,
        reassignedToOfficerId,
        escalatedToState,
        reason,
      };

      await enqueueOutboxEvent(tx, {
        eventType: EventTypes.SLA_ESCALATED,
        correlationId,
        payload,
      });
    });
  }

  return { processed, reassigned, escalated };
}

export function startSlaWorker(db: BatchDb, intervalMs = 15000): NodeJS.Timeout {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runSlaCheck(db);
    } catch {
      // logged in runSlaCheck if needed
    } finally {
      running = false;
    }
  }, intervalMs);
}
