import crypto from 'node:crypto';
import { and, asc, eq, inArray, lte } from 'drizzle-orm';
import { DeliveryUpdatedPayload, EventTypes } from '@skillpass/shared';
import { IssuanceDb } from '../db/index.js';
import { deliveryJobs } from '../db/schema.js';
import { enqueueOutboxEvent } from './outbox.js';

export interface MessagingProviderClient {
  sendWhatsApp(params: {
    phone: string;
    certificateNumber: string;
    idempotencyKey: string;
  }): Promise<{ ok: boolean; providerMessageId?: string; error?: string }>;
  sendSms(params: {
    phone: string;
    certificateNumber: string;
    idempotencyKey: string;
  }): Promise<{ ok: boolean; providerMessageId?: string; error?: string }>;
}

export class HttpMessagingProviderClient implements MessagingProviderClient {
  constructor(private readonly baseUrl: string) {}

  async sendWhatsApp(params: { phone: string; certificateNumber: string; idempotencyKey: string }) {
    try {
      const resp = await fetch(`${this.baseUrl}/providers/whatsapp/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(3000),
      });
      const data = (await resp.json()) as { messageId?: string; error?: string };
      if (!resp.ok) return { ok: false, error: data.error || `HTTP ${resp.status}` };
      return { ok: true, providerMessageId: data.messageId };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async sendSms(params: { phone: string; certificateNumber: string; idempotencyKey: string }) {
    try {
      const resp = await fetch(`${this.baseUrl}/providers/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(3000),
      });
      const data = (await resp.json()) as { messageId?: string; error?: string };
      if (!resp.ok) return { ok: false, error: data.error || `HTTP ${resp.status}` };
      return { ok: true, providerMessageId: data.messageId };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}

export async function processDeliveryBatch(
  db: IssuanceDb,
  client: MessagingProviderClient,
  now = new Date(),
  retryDelayMs = 2000
): Promise<number> {
  const dueJobs = await db
    .select()
    .from(deliveryJobs)
    .where(and(inArray(deliveryJobs.status, ['PENDING', 'FAILED']), lte(deliveryJobs.nextRetryAt, now)))
    .orderBy(asc(deliveryJobs.nextRetryAt))
    .limit(25);

  let processed = 0;

  for (const job of dueJobs) {
    processed++;
    const attempt = job.attempts + 1;
    const correlationId = crypto.randomUUID();

    const res =
      job.channel === 'WHATSAPP'
        ? await client.sendWhatsApp({
            phone: job.phone,
            certificateNumber: job.certificateNumber,
            idempotencyKey: job.idempotencyKey,
          })
        : await client.sendSms({
            phone: job.phone,
            certificateNumber: job.certificateNumber,
            idempotencyKey: job.idempotencyKey,
          });

    await db.transaction(async (tx) => {
      if (res.ok) {
        await tx
          .update(deliveryJobs)
          .set({
            status: 'DELIVERED',
            attempts: attempt,
            providerMessageId: res.providerMessageId ?? null,
            lastError: null,
            updatedAt: now,
          })
          .where(eq(deliveryJobs.id, job.id));

        const payload: DeliveryUpdatedPayload = {
          certificateNumber: job.certificateNumber,
          candidateId: job.candidateId,
          channel: job.channel as 'WHATSAPP' | 'SMS',
          status: 'DELIVERED',
          attempt,
          providerMessageId: res.providerMessageId,
          updatedAt: now.toISOString(),
        };
        await enqueueOutboxEvent(tx, {
          eventType: EventTypes.DELIVERY_UPDATED,
          correlationId,
          payload,
        });
      } else if (job.channel === 'WHATSAPP' && attempt >= job.maxAttempts) {
        // WhatsApp exhausted retries -> mark WA job FALLBACK_SMS and enqueue SMS job idempotently (Moment 4)
        await tx
          .update(deliveryJobs)
          .set({
            status: 'FALLBACK_SMS',
            attempts: attempt,
            lastError: res.error ?? 'WhatsApp failed',
            updatedAt: now,
          })
          .where(eq(deliveryJobs.id, job.id));

        await tx
          .insert(deliveryJobs)
          .values({
            id: crypto.randomUUID(),
            certificateId: job.certificateId,
            certificateNumber: job.certificateNumber,
            candidateId: job.candidateId,
            phone: job.phone,
            channel: 'SMS',
            status: 'PENDING',
            attempts: 0,
            maxAttempts: 5,
            idempotencyKey: `${job.certificateNumber}:SMS`,
            nextRetryAt: now,
          })
          .onConflictDoNothing();

        const payload: DeliveryUpdatedPayload = {
          certificateNumber: job.certificateNumber,
          candidateId: job.candidateId,
          channel: 'WHATSAPP',
          status: 'FALLBACK_SMS',
          attempt,
          error: res.error,
          updatedAt: now.toISOString(),
        };
        await enqueueOutboxEvent(tx, {
          eventType: EventTypes.DELIVERY_UPDATED,
          correlationId,
          payload,
        });
      } else {
        const nextRetry = new Date(now.getTime() + retryDelayMs * attempt);
        await tx
          .update(deliveryJobs)
          .set({
            status: 'FAILED',
            attempts: attempt,
            lastError: res.error ?? 'Delivery failed',
            nextRetryAt: nextRetry,
            updatedAt: now,
          })
          .where(eq(deliveryJobs.id, job.id));
      }
    });
  }

  return processed;
}

export function startDeliveryWorker(
  db: IssuanceDb,
  client: MessagingProviderClient,
  intervalMs = 1000
): NodeJS.Timeout {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await processDeliveryBatch(db, client);
    } catch {
      // retry next tick
    } finally {
      running = false;
    }
  }, intervalMs);
}
