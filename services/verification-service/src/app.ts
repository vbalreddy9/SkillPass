import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  correlationMiddleware,
  hashApiKey,
  requireAuth,
  requireRole,
} from '@skillpass/shared';
import { VerificationDb } from './db/index.js';
import {
  partnerPortals,
  partnerVerifications,
  verifiedCertificates,
  webhookDeliveries,
} from './db/schema.js';
import { CacheStore } from './services/cache.js';
import { rebuildVerificationProjection, VERIFY_CACHE_PREFIX } from './services/projection.js';

function formatPublicCert(cert: typeof verifiedCertificates.$inferSelect) {
  return {
    certificateNumber: cert.certificateNumber,
    valid: cert.status === 'VALID',
    status: cert.status,
    candidateName: cert.candidateName,
    courseCode: cert.courseCode,
    courseName: cert.courseName,
    ruleVersion: cert.ruleVersion,
    issuedAt: cert.issuedAt,
    replacesCertNumber: cert.replacesCertNumber,
    replacedByCertNumber: cert.replacedByCertNumber,
    cancelReason: cert.status === 'CANCELLED' ? cert.cancelReason : null,
  };
}

export function createVerificationApp(db: VerificationDb, cache: CacheStore): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '2mb' }));
  app.use(correlationMiddleware);

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'verification-service' });
  });

  // --- Public Single Verification (No Login Required, Zero PII Leaked) ---
  app.get('/api/v1/verify/:certificateNumber', async (req, res) => {
    const certNumber = String(req.params.certificateNumber).trim();
    const cacheKey = `${VERIFY_CACHE_PREFIX}${certNumber}`;

    const cached = await cache.get(cacheKey);
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      res.json(JSON.parse(cached));
      return;
    }

    const [cert] = await db
      .select()
      .from(verifiedCertificates)
      .where(eq(verifiedCertificates.certificateNumber, certNumber))
      .limit(1);

    if (!cert) {
      res.status(404).json({ valid: false, status: 'NOT_FOUND', error: 'Certificate not found' });
      return;
    }

    const body = formatPublicCert(cert);
    await cache.set(cacheKey, JSON.stringify(body), 300);
    res.setHeader('X-Cache', 'MISS');
    res.json(body);
  });

  // --- Partner Bulk Verification (Up to 1,000 certs, API Key Auth, Per-Key Redis Rate Limit) ---
  app.post('/api/v1/partner/verify/bulk', async (req, res) => {
    const rawKey = req.headers['x-api-key'];
    if (!rawKey || typeof rawKey !== 'string') {
      res.status(401).json({ error: 'Missing X-API-Key header' });
      return;
    }

    const [partner] = await db
      .select()
      .from(partnerPortals)
      .where(eq(partnerPortals.apiKeyHash, hashApiKey(rawKey)))
      .limit(1);

    if (!partner || !partner.active) {
      res.status(401).json({ error: 'Invalid or inactive API key' });
      return;
    }

    // Isolated per-partner sliding window rate limiter (Moment 10)
    const rateKey = `ratelimit:partner:${partner.id}`;
    const { count, ttlSeconds } = await cache.incrWindow(rateKey, 60);
    res.setHeader('X-RateLimit-Limit', String(partner.rateLimitPerMinute));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, partner.rateLimitPerMinute - count)));

    if (count > partner.rateLimitPerMinute) {
      res.setHeader('Retry-After', String(ttlSeconds));
      res.status(429).json({
        error: 'Rate limit exceeded for this partner portal',
        retryAfterSeconds: ttlSeconds,
      });
      return;
    }

    const schema = z.object({
      certificateNumbers: z.array(z.string().min(1)).min(1).max(1000),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Provide between 1 and 1,000 certificateNumbers',
        details: parsed.error.flatten(),
      });
      return;
    }

    const uniqueNumbers = Array.from(new Set(parsed.data.certificateNumbers.map((s) => s.trim())));
    const foundRows = await db
      .select()
      .from(verifiedCertificates)
      .where(inArray(verifiedCertificates.certificateNumber, uniqueNumbers));

    const byNum = new Map(foundRows.map((r) => [r.certificateNumber, r]));

    // Record partner checks so we can notify them if any checked certificate is later cancelled/replaced
    for (const num of uniqueNumbers) {
      if (byNum.has(num)) {
        await db
          .insert(partnerVerifications)
          .values({
            id: crypto.randomUUID(),
            partnerId: partner.id,
            certificateNumber: num,
            lastCheckedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [partnerVerifications.partnerId, partnerVerifications.certificateNumber],
            set: { lastCheckedAt: new Date() },
          });
      }
    }

    const results = parsed.data.certificateNumbers.map((num) => {
      const cert = byNum.get(num.trim());
      if (!cert) {
        return { certificateNumber: num, valid: false, status: 'NOT_FOUND' };
      }
      return formatPublicCert(cert);
    });

    res.json({
      partner: partner.name,
      totalRequested: parsed.data.certificateNumbers.length,
      results,
    });
  });

  // --- Admin: Rebuild Projection from Append-Only Event Log (Moment 11) ---
  app.post('/api/v1/admin/rebuild', requireAuth, requireRole('STATE_OFFICER', 'ADMIN'), async (_req, res) => {
    const summary = await rebuildVerificationProjection(db, cache);
    res.json({ message: 'Verification projection rebuilt from event log', ...summary });
  });

  // --- Admin: Partner Management & Webhook Delivery Status ---
  app.get('/api/v1/partners', requireAuth, requireRole('STATE_OFFICER', 'ADMIN'), async (_req, res) => {
    const rows = await db
      .select({
        id: partnerPortals.id,
        name: partnerPortals.name,
        webhookUrl: partnerPortals.webhookUrl,
        rateLimitPerMinute: partnerPortals.rateLimitPerMinute,
        active: partnerPortals.active,
        createdAt: partnerPortals.createdAt,
      })
      .from(partnerPortals);
    res.json({ partners: rows });
  });

  app.get('/api/v1/webhooks/deliveries', requireAuth, requireRole('STATE_OFFICER', 'ADMIN'), async (_req, res) => {
    const rows = await db.select().from(webhookDeliveries).orderBy(desc(webhookDeliveries.updatedAt)).limit(200);
    res.json({ deliveries: rows });
  });

  return app;
}
