import crypto from 'node:crypto';
import { asc, eq, isNull } from 'drizzle-orm';
import { createEventEnvelope, createLogger, EventBroker } from '@skillpass/shared';
import { IssuanceDb } from '../db/index.js';
import { outboxEvents } from '../db/schema.js';

const logger = createLogger('issuance-outbox-relay');

export async function enqueueOutboxEvent(
  tx: Pick<IssuanceDb, 'insert'>,
  params: { eventType: string; correlationId: string; payload: unknown }
): Promise<string> {
  const eventId = crypto.randomUUID();
  await tx.insert(outboxEvents).values({
    id: crypto.randomUUID(),
    eventId,
    eventType: params.eventType,
    correlationId: params.correlationId,
    payload: params.payload as Record<string, unknown>,
  });
  return eventId;
}

export async function flushOutboxOnce(db: IssuanceDb, broker: EventBroker): Promise<number> {
  const pending = await db
    .select()
    .from(outboxEvents)
    .where(isNull(outboxEvents.publishedAt))
    .orderBy(asc(outboxEvents.createdAt))
    .limit(100);

  let published = 0;
  for (const row of pending) {
    try {
      const envelope = createEventEnvelope({
        eventType: row.eventType,
        producer: 'issuance-service',
        payload: row.payload,
        correlationId: row.correlationId,
      });
      envelope.eventId = row.eventId;
      await broker.publish(envelope);
      await db.update(outboxEvents).set({ publishedAt: new Date() }).where(eq(outboxEvents.id, row.id));
      published++;
    } catch (err) {
      logger.error('Failed to publish issuance outbox event', {
        eventId: row.eventId,
        error: (err as Error).message,
      });
      break;
    }
  }
  return published;
}

export function startOutboxRelay(db: IssuanceDb, broker: EventBroker, intervalMs = 500): NodeJS.Timeout {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await flushOutboxOnce(db, broker);
    } finally {
      running = false;
    }
  }, intervalMs);
}
