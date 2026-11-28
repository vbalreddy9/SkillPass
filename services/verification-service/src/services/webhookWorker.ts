import { and, asc, eq, inArray, lte } from 'drizzle-orm';
import { signWebhookPayload } from '@skillpass/shared';
import { VerificationDb } from '../db/index.js';
import { webhookDeliveries } from '../db/schema.js';

export interface WebhookHttpClient {
  post(url: string, body: string, headers: Record<string, string>): Promise<{ ok: boolean; status?: number; error?: string }>;
}

export class FetchWebhookHttpClient implements WebhookHttpClient {
  async post(url: string, body: string, headers: Record<string, string>) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) {
        return { ok: false, status: resp.status, error: `HTTP ${resp.status}` };
      }
      return { ok: true, status: resp.status };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}

export async function processWebhookBatch(
  db: VerificationDb,
  client: WebhookHttpClient,
  now = new Date(),
  baseBackoffMs = 5000
): Promise<number> {
  const due = await db
    .select()
    .from(webhookDeliveries)
    .where(and(inArray(webhookDeliveries.status, ['PENDING', 'FAILED']), lte(webhookDeliveries.nextRetryAt, now)))
    .orderBy(asc(webhookDeliveries.nextRetryAt))
    .limit(25);

  let processed = 0;

  for (const job of due) {
    processed++;
    const rawBody = JSON.stringify({
      deliveryId: job.id,
      certificateNumber: job.certificateNumber,
      eventType: job.eventType,
      data: job.payload,
      sentAt: now.toISOString(),
    });
    const ts = Math.floor(now.getTime() / 1000);
    const sig = signWebhookPayload(job.webhookSecret, ts, rawBody);

    const res = await client.post(job.webhookUrl, rawBody, {
      'X-SkillPass-Signature': sig,
      'X-SkillPass-Event': job.eventType,
    });

    const attempt = job.attempts + 1;
    if (res.ok) {
      await db
        .update(webhookDeliveries)
        .set({
          status: 'DELIVERED',
          attempts: attempt,
          lastError: null,
          updatedAt: now,
        })
        .where(eq(webhookDeliveries.id, job.id));
    } else {
      // Exponential backoff capped at 15 minutes so an offline portal for an hour still receives it
      const delayMs = Math.min(15 * 60 * 1000, baseBackoffMs * Math.pow(2, Math.min(attempt - 1, 8)));
      const exhausted = attempt >= job.maxAttempts;
      await db
        .update(webhookDeliveries)
        .set({
          status: exhausted ? 'DEAD' : 'FAILED',
          attempts: attempt,
          lastError: res.error ?? 'Webhook delivery failed',
          nextRetryAt: new Date(now.getTime() + delayMs),
          updatedAt: now,
        })
        .where(eq(webhookDeliveries.id, job.id));
    }
  }

  return processed;
}

export function startWebhookWorker(
  db: VerificationDb,
  client: WebhookHttpClient,
  intervalMs = 1500
): NodeJS.Timeout {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await processWebhookBatch(db, client);
    } catch {
      // retry next tick
    } finally {
      running = false;
    }
  }, intervalMs);
}
