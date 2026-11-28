import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { IncomingMessage, ServerResponse } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  EventTypes,
  InMemoryBroker,
  verifyWebhookSignature,
} from '@skillpass/shared';
import * as batchSchema from '../services/batch-approval-service/src/db/schema.js';
import { runMigrations as runBatchMigrations } from '../services/batch-approval-service/src/db/index.js';
import { seedDemoData } from '../services/batch-approval-service/src/db/seed.js';
import { createBatchApp } from '../services/batch-approval-service/src/app.js';
import { flushOutboxOnce as flushBatchOutbox } from '../services/batch-approval-service/src/services/outbox.js';
import { runSlaCheck } from '../services/batch-approval-service/src/services/slaWorker.js';

import * as issuanceSchema from '../services/issuance-service/src/db/schema.js';
import { runMigrations as runIssuanceMigrations } from '../services/issuance-service/src/db/index.js';
import { createIssuanceApp } from '../services/issuance-service/src/app.js';
import { processIssuanceEvent } from '../services/issuance-service/src/services/issuanceProcessor.js';
import { flushOutboxOnce as flushIssuanceOutbox } from '../services/issuance-service/src/services/outbox.js';
import {
  MessagingProviderClient,
  processDeliveryBatch,
} from '../services/issuance-service/src/services/deliveryWorker.js';

import * as verifySchema from '../services/verification-service/src/db/schema.js';
import {
  runMigrations as runVerifyMigrations,
  seedPartnerPortals,
} from '../services/verification-service/src/db/index.js';
import { createVerificationApp } from '../services/verification-service/src/app.js';
import { InMemoryCacheStore } from '../services/verification-service/src/services/cache.js';
import {
  applyVerificationEvent,
  rebuildVerificationProjection,
} from '../services/verification-service/src/services/projection.js';
import {
  processWebhookBatch,
  WebhookHttpClient,
} from '../services/verification-service/src/services/webhookWorker.js';
import { eq } from 'drizzle-orm';

interface MockResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  json: () => Promise<any>;
}

async function invokeApp(
  app: any,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {}
): Promise<MockResponse> {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough() as any;
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = urlPath;
    req.headers = {};
    for (const [k, v] of Object.entries(opts.headers || {})) {
      req.headers[k.toLowerCase()] = v;
    }

    let rawBody = '';
    if (opts.body !== undefined) {
      rawBody = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      req.headers['content-type'] = req.headers['content-type'] || 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(rawBody));
    }

    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...args: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return origWrite(chunk, ...args);
    }) as any;

    res.end = ((chunk: any, ...args: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        json: async () => (text ? JSON.parse(text) : {}),
      });
      return origEnd(chunk, ...args);
    }) as any;

    app(req, res, (err: any) => {
      if (err) reject(err);
    });

    if (rawBody) req.push(rawBody);
    req.push(null);
  });
}

async function login(app: any, email: string): Promise<string> {
  const res = await invokeApp(app, 'POST', '/api/v1/auth/login', {
    body: { email, password: 'password123' },
  });
  const data = await res.json();
  return data.token;
}

describe('SkillPass Core Invariants & 11 Moments', () => {
  let batchPg: PGlite;
  let issuancePg: PGlite;
  let verifyPg: PGlite;
  let batchDb: any;
  let issuanceDb: any;
  let verifyDb: any;
  let cache: InMemoryCacheStore;
  let broker: InMemoryBroker;
  let pdfDir: string;

  let batchApp: any;
  let issuanceApp: any;
  let verifyApp: any;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    pdfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillpass-pdfs-'));

    batchPg = new PGlite();
    issuancePg = new PGlite();
    verifyPg = new PGlite();

    await runBatchMigrations(batchPg);
    await runIssuanceMigrations(issuancePg);
    await runVerifyMigrations(verifyPg);

    batchDb = drizzlePglite(batchPg, { schema: batchSchema });
    issuanceDb = drizzlePglite(issuancePg, { schema: issuanceSchema });
    verifyDb = drizzlePglite(verifyPg, { schema: verifySchema });

    await seedDemoData(batchDb);
    await seedPartnerPortals(verifyDb);

    cache = new InMemoryCacheStore();
    broker = new InMemoryBroker();

    await broker.subscribe(
      'issuance',
      [
        EventTypes.BATCH_APPROVED,
        EventTypes.CERTIFICATE_CANCEL_REQUESTED,
        EventTypes.CERTIFICATE_CORRECTION_APPROVED,
      ],
      async (event) => {
        await processIssuanceEvent(issuanceDb, event, {
          pdfDir,
          verifyBaseUrl: 'http://localhost:5173/verify',
        });
      }
    );

    await broker.subscribe(
      'verification',
      [
        EventTypes.CERTIFICATE_ISSUED,
        EventTypes.CERTIFICATE_CANCELLED,
        EventTypes.CERTIFICATE_REPLACED,
      ],
      async (event) => {
        await applyVerificationEvent(verifyDb, cache, event);
      }
    );

    batchApp = createBatchApp(batchDb);
    issuanceApp = createIssuanceApp(issuanceDb);
    verifyApp = createVerificationApp(verifyDb, cache);
  });

  afterAll(async () => {
    await batchPg.close();
    await issuancePg.close();
    await verifyPg.close();
    fs.rmSync(pdfDir, { recursive: true, force: true });
  });

  async function syncEvents() {
    await flushBatchOutbox(batchDb, broker);
    await flushIssuanceOutbox(issuanceDb, broker);
  }

  it('Moment 1: Atomic CSV upload rejects bad rows with 422 and saves nothing', async () => {
    const centreToken = await login(batchApp, 'centre@skillpass.gov.in');
    const createRes = await invokeApp(batchApp, 'POST', '/api/v1/batches', {
      headers: { Authorization: `Bearer ${centreToken}` },
      body: { batchCode: 'M1-BAD-CSV', courseId: 'course-web' },
    });
    const { batch } = await createRes.json();

    const badCsv = `roll_number,name,phone,attendance,marks\nR1,Alice,+919876543210,85,80\nR2,B,badphone,150,80`;
    const uploadRes = await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/candidates/upload`, {
      headers: { Authorization: `Bearer ${centreToken}` },
      body: { csv: badCsv },
    });
    expect(uploadRes.status).toBe(422);
    const body = await uploadRes.json();
    expect(body.errors.length).toBeGreaterThanOrEqual(2);

    const detailRes = await invokeApp(batchApp, 'GET', `/api/v1/batches/${batch.id}`, {
      headers: { Authorization: `Bearer ${centreToken}` },
    });
    const detail = await detailRes.json();
    expect(detail.candidates.length).toBe(0);
  });

  it('Moment 2 & 3 & Never-1: Rule versioning, concurrent district approval once-only, and role/handover enforcement', async () => {
    const centreToken = await login(batchApp, 'centre@skillpass.gov.in');
    const dist1Token = await login(batchApp, 'district1@skillpass.gov.in');
    const dist2Token = await login(batchApp, 'district2@skillpass.gov.in');
    const stateToken = await login(batchApp, 'state@skillpass.gov.in');

    // Create batch under Rule v1 (minMarks=50)
    const { batch: b1 } = await (
      await invokeApp(batchApp, 'POST', '/api/v1/batches', {
        headers: { Authorization: `Bearer ${centreToken}` },
        body: { batchCode: 'M2-RULE-V1', courseId: 'course-web' },
      })
    ).json();

    const csv1 = `roll_number,name,phone,attendance,marks\nR10,Kiran,+919811111110,80,55`;
    await invokeApp(batchApp, 'POST', `/api/v1/batches/${b1.id}/candidates/upload`, {
      headers: { Authorization: `Bearer ${centreToken}` },
      body: { csv: csv1 },
    });
    await invokeApp(batchApp, 'POST', `/api/v1/batches/${b1.id}/submit`, {
      headers: { Authorization: `Bearer ${centreToken}` },
    });

    // State officer raises pass mark to 70 (Rule v2) AFTER b1 was submitted
    const ruleRes = await invokeApp(batchApp, 'POST', '/api/v1/courses/course-web/rules', {
      headers: { Authorization: `Bearer ${stateToken}` },
      body: { minAttendance: 75, minMarks: 70 },
    });
    expect(ruleRes.status).toBe(201);

    // Never-1: State officer cannot act at DISTRICT_REVIEW stage
    const wrongStageRes = await invokeApp(batchApp, 'POST', `/api/v1/batches/${b1.id}/decide`, {
      headers: { Authorization: `Bearer ${stateToken}` },
      body: { decision: 'APPROVE' },
    });
    expect(wrongStageRes.status).toBe(403);

    // Moment 3: Two district officers approve at the EXACT same moment
    const [r1, r2] = await Promise.all([
      invokeApp(batchApp, 'POST', `/api/v1/batches/${b1.id}/decide`, {
        headers: { Authorization: `Bearer ${dist1Token}` },
        body: { decision: 'APPROVE' },
      }),
      invokeApp(batchApp, 'POST', `/api/v1/batches/${b1.id}/decide`, {
        headers: { Authorization: `Bearer ${dist2Token}` },
        body: { decision: 'APPROVE' },
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    // Batch should move forward ONCE to STATE_REVIEW (since < 50 candidates)
    const b1Detail = await (
      await invokeApp(batchApp, 'GET', `/api/v1/batches/${b1.id}`, {
        headers: { Authorization: `Bearer ${stateToken}` },
      })
    ).json();
    expect(b1Detail.batch.status).toBe('STATE_REVIEW');
    expect(b1Detail.batch.ruleVersion).toBe(1);
    expect(b1Detail.candidates[0].qualified).toBe(true); // 55 passed under v1

    // New batch uses Rule v2 (minMarks=70) -> same 55 marks fails!
    const { batch: b2 } = await (
      await invokeApp(batchApp, 'POST', '/api/v1/batches', {
        headers: { Authorization: `Bearer ${centreToken}` },
        body: { batchCode: 'M2-RULE-V2', courseId: 'course-web' },
      })
    ).json();
    await invokeApp(batchApp, 'POST', `/api/v1/batches/${b2.id}/candidates/upload`, {
      headers: { Authorization: `Bearer ${centreToken}` },
      body: { csv: csv1 },
    });
    const b2Detail = await (
      await invokeApp(batchApp, 'GET', `/api/v1/batches/${b2.id}`, {
        headers: { Authorization: `Bearer ${centreToken}` },
      })
    ).json();
    expect(b2Detail.batch.ruleVersion).toBe(2);
    expect(b2Detail.candidates[0].qualified).toBe(false);

    // Never-1: Expired handover is rejected with 403
    const pastIso = new Date(Date.now() - 60000).toISOString();
    const hRes = await invokeApp(batchApp, 'POST', '/api/v1/handovers', {
      headers: { Authorization: `Bearer ${dist1Token}` },
      body: { toOfficerId: 'user-dist-2', startsAt: pastIso, endsAt: pastIso },
    });
    expect(hRes.status).toBe(201);
    const expiredUse = await invokeApp(batchApp, 'POST', `/api/v1/batches/${b1.id}/decide`, {
      headers: { Authorization: `Bearer ${dist2Token}` },
      body: { decision: 'APPROVE', onBehalfOfOfficerId: 'user-dist-1' },
    });
    expect(expiredUse.status).toBe(403);
  });

  it('Moment 4 & 5: 75-candidate batch crash recovery + WhatsApp->SMS fallback with zero duplicates', async () => {
    const candidates = [];
    for (let i = 1; i <= 75; i++) {
      const phone = `+91990000${String(i).padStart(4, '0')}`;
      candidates.push({
        candidateId: `cand-75-${i}`,
        name: `Student ${i}`,
        phone,
        rollNumber: `B75-${i}`,
        attendance: 90,
        marks: 85,
        practicalMarks: null,
        overridden: false,
        overrideReason: null,
      });
    }

    const event = {
      eventId: 'evt-batch-75',
      eventType: EventTypes.BATCH_APPROVED,
      version: 1,
      occurredAt: new Date().toISOString(),
      correlationId: 'corr-75',
      producer: 'batch-approval-service',
      payload: {
        batchId: 'batch-75-id',
        batchCode: 'BATCH75',
        courseId: 'course-web',
        courseCode: 'FSWD101',
        courseName: 'Full-Stack Web Development',
        centreId: 'centre-1',
        centreName: 'Bengaluru Skill Academy',
        district: 'Bengaluru',
        ruleVersionId: 'rv-1',
        ruleVersion: 1,
        approvedBy: 'user-state-1',
        approvedAt: new Date().toISOString(),
        candidates,
      },
    };

    // Simulate worker crash halfway at 37/75
    await expect(
      processIssuanceEvent(issuanceDb, event, {
        pdfDir,
        verifyBaseUrl: 'http://localhost:5173/verify',
        crashAfterCount: 37,
      })
    ).rejects.toThrow('Simulated worker crash');

    const partial = await issuanceDb
      .select()
      .from(issuanceSchema.certificates)
      .where(eq(issuanceSchema.certificates.batchId, 'batch-75-id'));
    expect(partial.length).toBe(37);

    // Worker restarts and processes the redelivered event -> finishes all 75 with 0 duplicates!
    await processIssuanceEvent(issuanceDb, event, {
      pdfDir,
      verifyBaseUrl: 'http://localhost:5173/verify',
    });

    const complete = await issuanceDb
      .select()
      .from(issuanceSchema.certificates)
      .where(eq(issuanceSchema.certificates.batchId, 'batch-75-id'));
    expect(complete.length).toBe(75);

    // Duplicate redelivery is idempotent
    await processIssuanceEvent(issuanceDb, event, {
      pdfDir,
      verifyBaseUrl: 'http://localhost:5173/verify',
    });
    const afterDup = await issuanceDb
      .select()
      .from(issuanceSchema.certificates)
      .where(eq(issuanceSchema.certificates.batchId, 'batch-75-id'));
    expect(afterDup.length).toBe(75);

    // Moment 4: WhatsApp keeps failing, SMS succeeds -> all 75 delivered via SMS with no duplicates
    const deliveredSmsKeys = new Set<string>();
    const flakyProvider: MessagingProviderClient = {
      async sendWhatsApp() {
        return { ok: false, error: 'WhatsApp 503 outage' };
      },
      async sendSms({ idempotencyKey }) {
        deliveredSmsKeys.add(idempotencyKey);
        return { ok: true, providerMessageId: `sms-${idempotencyKey}` };
      },
    };

    for (let tick = 0; tick < 25; tick++) {
      await processDeliveryBatch(issuanceDb, flakyProvider, new Date(Date.now() + tick * 60000), 100);
    }

    expect(deliveredSmsKeys.size).toBe(75);
    await syncEvents();
  });

  it('Moment 6, 7, 8, 10, 11 & Security: Cancellation, Signed Webhooks, Correction Chain, Bulk Rate Limit, Rebuild, and PII Guard', async () => {
    const stateToken = await login(batchApp, 'state@skillpass.gov.in');
    const candToken = await login(batchApp, 'candidate@skillpass.gov.in');

    await syncEvents();
    const cert1 = 'NSM-FSWD101-BATCH75-B751';
    const cert2 = 'NSM-FSWD101-BATCH75-B752';

    // Moment 6: Public verify works without login & without batch-approval-service
    const v1 = await invokeApp(verifyApp, 'GET', `/api/v1/verify/${cert1}`);
    expect(v1.status).toBe(200);
    const v1Json = await v1.json();
    expect(v1Json.valid).toBe(true);
    expect(v1Json.phone).toBeUndefined(); // Never leak phone PII

    // Never: Stranger cannot download someone else's PDF
    const strangerPdf = await invokeApp(issuanceApp, 'GET', `/api/v1/certificates/${cert1}/pdf`, {
      headers: { Authorization: `Bearer ${candToken}` },
    });
    expect(strangerPdf.status).toBe(403);

    // Moment 10: Partner bulk verify (1,000 items) & isolated rate limit
    const bulkList = [cert1, cert2, ...Array.from({ length: 998 }, (_, i) => `UNKNOWN-${i}`)];
    const bulkRes = await invokeApp(verifyApp, 'POST', '/api/v1/partner/verify/bulk', {
      headers: { 'X-API-Key': 'partner_key_naukri_demo' },
      body: { certificateNumbers: bulkList },
    });
    expect(bulkRes.status).toBe(200);
    const bulkJson = await bulkRes.json();
    expect(bulkJson.results.length).toBe(1000);
    expect(bulkJson.results[0].valid).toBe(true);

    // Moment 7: Cancel cert1 -> verification says CANCELLED + offline partner gets signed webhook on recovery
    await invokeApp(batchApp, 'POST', `/api/v1/certificates/${cert1}/cancel`, {
      headers: { Authorization: `Bearer ${stateToken}` },
      body: { reason: 'Fake marksheet' },
    });
    await syncEvents();

    const v1AfterCancel = await (await invokeApp(verifyApp, 'GET', `/api/v1/verify/${cert1}`)).json();
    expect(v1AfterCancel.valid).toBe(false);
    expect(v1AfterCancel.status).toBe('CANCELLED');

    // Simulate partner portal offline first, then online
    let partnerOnline = false;
    const receivedPayloads: Array<{ body: string; sig: string }> = [];
    const mockWebhookClient: WebhookHttpClient = {
      async post(_url, body, headers) {
        if (!partnerOnline) return { ok: false, status: 503, error: 'Portal offline' };
        receivedPayloads.push({ body, sig: headers['X-SkillPass-Signature'] });
        return { ok: true, status: 200 };
      },
    };

    await processWebhookBatch(verifyDb, mockWebhookClient, new Date(), 100);
    expect(receivedPayloads.length).toBe(0);

    partnerOnline = true;
    await processWebhookBatch(verifyDb, mockWebhookClient, new Date(Date.now() + 60000), 100);
    expect(receivedPayloads.length).toBe(1);
    expect(
      verifyWebhookSignature('whsec_naukri_demo_secret', receivedPayloads[0].sig, receivedPayloads[0].body)
    ).toBe(true);

    // Moment 8: Correction approved -> old cert REPLACED pointing to new, new cert VALID
    const corrRes = await invokeApp(batchApp, 'POST', '/api/v1/corrections', {
      headers: { Authorization: `Bearer ${stateToken}` },
      body: {
        certificateNumber: cert2,
        candidateId: 'cand-75-2',
        currentName: 'Student 2',
        requestedName: 'Student Two Corrected',
        reason: 'Typo',
      },
    });
    const { correctionRequest } = await corrRes.json();
    await invokeApp(batchApp, 'POST', `/api/v1/corrections/${correctionRequest.id}/decide`, {
      headers: { Authorization: `Bearer ${stateToken}` },
      body: { decision: 'APPROVE' },
    });
    await syncEvents();

    const v2Old = await (await invokeApp(verifyApp, 'GET', `/api/v1/verify/${cert2}`)).json();
    expect(v2Old.valid).toBe(false);
    expect(v2Old.status).toBe('REPLACED');
    expect(v2Old.replacedByCertNumber).toBe(`${cert2}-R1`);

    const v2New = await (await invokeApp(verifyApp, 'GET', `/api/v1/verify/${cert2}-R1`)).json();
    expect(v2New.valid).toBe(true);
    expect(v2New.candidateName).toBe('Student Two Corrected');

    // Moment 11: Wipe verification read-model & cache and rebuild from event log -> identical answers
    await verifyDb.delete(verifySchema.verifiedCertificates);
    await cache.delPrefix('verify:cert:');
    const missingRes = await invokeApp(verifyApp, 'GET', `/api/v1/verify/${cert2}-R1`);
    expect(missingRes.status).toBe(404);

    const rebuildSummary = await rebuildVerificationProjection(verifyDb, cache);
    expect(rebuildSummary.replayedEvents).toBeGreaterThan(0);

    const rebuiltNew = await (await invokeApp(verifyApp, 'GET', `/api/v1/verify/${cert2}-R1`)).json();
    expect(rebuiltNew.valid).toBe(true);
    expect(rebuiltNew.candidateName).toBe('Student Two Corrected');
    const rebuiltCancelled = await (await invokeApp(verifyApp, 'GET', `/api/v1/verify/${cert1}`)).json();
    expect(rebuiltCancelled.status).toBe('CANCELLED');
  });

  it('Moment 9: SLA worker reassigns or escalates when officer goes on leave or deadline passes', async () => {
    const centreToken = await login(batchApp, 'centre@skillpass.gov.in');
    const dist1Token = await login(batchApp, 'district1@skillpass.gov.in');

    const { batch } = await (
      await invokeApp(batchApp, 'POST', '/api/v1/batches', {
        headers: { Authorization: `Bearer ${centreToken}` },
        body: { batchCode: 'M9-SLA-BATCH', courseId: 'course-web' },
      })
    ).json();

    await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/candidates/upload`, {
      headers: { Authorization: `Bearer ${centreToken}` },
      body: { csv: `roll_number,name,phone,attendance,marks\nS1,Sla User,+919822222220,90,90` },
    });
    await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/submit`, {
      headers: { Authorization: `Bearer ${centreToken}` },
    });

    // District Officer 1 goes on leave
    await invokeApp(batchApp, 'POST', '/api/v1/officers/leave', {
      headers: { Authorization: `Bearer ${dist1Token}` },
      body: { onLeave: true },
    });

    const slaRes = await runSlaCheck(batchDb);
    expect(slaRes.processed).toBeGreaterThanOrEqual(1);
    expect(slaRes.reassigned).toBeGreaterThanOrEqual(1);

    // Restore officer leave status for subsequent tests
    await invokeApp(batchApp, 'POST', '/api/v1/officers/leave', {
      headers: { Authorization: `Bearer ${dist1Token}` },
      body: { onLeave: false },
    });
  });

  it('Out-of-order events: certificate.cancelled arriving before certificate.issued stays CANCELLED', async () => {
    const certNum = 'NSM-OOO-TEST-001';
    const cancelledFirst = {
      eventId: 'evt-ooo-cancel-1',
      eventType: EventTypes.CERTIFICATE_CANCELLED,
      version: 1,
      occurredAt: new Date().toISOString(),
      correlationId: 'corr-ooo',
      producer: 'issuance-service',
      payload: {
        certificateId: 'cert-ooo-1',
        certificateNumber: certNum,
        candidateId: 'cand-ooo-1',
        courseId: 'course-web',
        reason: 'Cancelled before issued arrived',
        cancelledBy: 'user-state-1',
        cancelledAt: new Date().toISOString(),
      },
    };

    const issuedLate = {
      eventId: 'evt-ooo-issued-1',
      eventType: EventTypes.CERTIFICATE_ISSUED,
      version: 1,
      occurredAt: new Date(Date.now() - 5000).toISOString(),
      correlationId: 'corr-ooo',
      producer: 'issuance-service',
      payload: {
        certificateId: 'cert-ooo-1',
        certificateNumber: certNum,
        candidateId: 'cand-ooo-1',
        candidateName: 'Late Arrival',
        courseId: 'course-web',
        courseCode: 'FSWD-101',
        courseName: 'Full-Stack Web Development',
        batchId: 'batch-ooo',
        ruleVersion: 1,
        status: 'VALID',
        issuedAt: new Date(Date.now() - 5000).toISOString(),
      },
    };

    await applyVerificationEvent(verifyDb, cache, cancelledFirst, { enqueueWebhooks: false });
    await applyVerificationEvent(verifyDb, cache, issuedLate, { enqueueWebhooks: false });

    const res = await invokeApp(verifyApp, 'GET', `/api/v1/verify/${certNum}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.valid).toBe(false);
    expect(body.status).toBe('CANCELLED');
    expect(body.candidateName).toBe('Late Arrival');
  });

  it('Moment 10 Isolation & DB Invariants: Partner rate limit 429 does not affect other portals, and DB rejects 2nd VALID cert', async () => {
    // Exhaust partner-skillconnect (rateLimitPerMinute = 60)
    let hit429 = false;
    for (let i = 0; i < 65; i++) {
      const r = await invokeApp(verifyApp, 'POST', '/api/v1/partner/verify/bulk', {
        headers: { 'X-API-Key': 'partner_key_skillconnect_demo' },
        body: { certificateNumbers: ['NSM-FSWD101-BATCH75-B752-R1'] },
      });
      if (r.status === 429) {
        hit429 = true;
        expect(r.headers['retry-after']).toBeDefined();
        break;
      }
    }
    expect(hit429).toBe(true);

    // Another portal (partner-naukri) and public verify are completely unaffected
    const otherPortal = await invokeApp(verifyApp, 'POST', '/api/v1/partner/verify/bulk', {
      headers: { 'X-API-Key': 'partner_key_naukri_demo' },
      body: { certificateNumbers: ['NSM-FSWD101-BATCH75-B752-R1'] },
    });
    expect(otherPortal.status).toBe(200);

    const publicVerify = await invokeApp(verifyApp, 'GET', '/api/v1/verify/NSM-FSWD101-BATCH75-B752-R1');
    expect(publicVerify.status).toBe(200);

    // Never: DB partial unique index blocks inserting a second VALID cert for same (course_id, candidate_id)
    await expect(
      issuanceDb.insert(issuanceSchema.certificates).values({
        id: 'dup-cert-id',
        certificateNumber: 'NSM-DUP-0001',
        candidateId: 'cand-75-2', // already holds VALID cert NSM-FSWD101-BATCH75-B752-R1 for course-web
        candidateName: 'Dup Attempt',
        phone: '+919900000002',
        batchId: 'batch-75-id',
        courseId: 'course-web',
        courseCode: 'FSWD101',
        courseName: 'Full-Stack Web Development',
        ruleVersion: 1,
        status: 'VALID',
        pdfPath: '/tmp/dup.pdf',
      })
    ).rejects.toThrow();
  });

  it('Large batch Quality Team gate + Override requires reason', async () => {
    const centreToken = await login(batchApp, 'centre@skillpass.gov.in');
    const dist1Token = await login(batchApp, 'district1@skillpass.gov.in');
    const dist2Token = await login(batchApp, 'district2@skillpass.gov.in');
    const qualityToken = await login(batchApp, 'quality@skillpass.gov.in');
    const stateToken = await login(batchApp, 'state@skillpass.gov.in');

    // Set largeBatchThreshold=2 on course-solar
    await invokeApp(batchApp, 'POST', '/api/v1/courses/course-solar/rules', {
      headers: { Authorization: `Bearer ${stateToken}` },
      body: {
        minAttendance: 80,
        minMarks: 55,
        requiresPractical: true,
        minPracticalMarks: 60,
        largeBatchThreshold: 2,
      },
    });

    const { batch } = await (
      await invokeApp(batchApp, 'POST', '/api/v1/batches', {
        headers: { Authorization: `Bearer ${centreToken}` },
        body: { batchCode: 'LARGE-SOLAR-1', courseId: 'course-solar' },
      })
    ).json();

    const csv = `roll_number,name,phone,attendance,marks,practical_marks\nL1,Solar One,+919833333301,85,70,75\nL2,Solar Two,+919833333302,85,40,75`;
    await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/candidates/upload`, {
      headers: { Authorization: `Bearer ${centreToken}` },
      body: { csv },
    });
    const detail = await (
      await invokeApp(batchApp, 'GET', `/api/v1/batches/${batch.id}`, {
        headers: { Authorization: `Bearer ${centreToken}` },
      })
    ).json();
    const failCand = detail.candidates.find((c: any) => c.rollNumber === 'L2');
    expect(failCand.qualified).toBe(false);

    // Override without reason fails with 400
    const badOverride = await invokeApp(
      batchApp,
      'POST',
      `/api/v1/batches/${batch.id}/candidates/${failCand.id}/override`,
      {
        headers: { Authorization: `Bearer ${stateToken}` },
        body: { qualified: true, reason: '' },
      }
    );
    expect(badOverride.status).toBe(400);

    await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/submit`, {
      headers: { Authorization: `Bearer ${centreToken}` },
    });
    await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/decide`, {
      headers: { Authorization: `Bearer ${dist1Token}` },
      body: { decision: 'APPROVE' },
    });
    await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/decide`, {
      headers: { Authorization: `Bearer ${dist2Token}` },
      body: { decision: 'APPROVE' },
    });

    // Large batch must enter QUALITY_REVIEW, and STATE_OFFICER cannot bypass it
    const skipQuality = await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/decide`, {
      headers: { Authorization: `Bearer ${stateToken}` },
      body: { decision: 'APPROVE' },
    });
    expect(skipQuality.status).toBe(403);

    const qRes = await invokeApp(batchApp, 'POST', `/api/v1/batches/${batch.id}/decide`, {
      headers: { Authorization: `Bearer ${qualityToken}` },
      body: { decision: 'APPROVE' },
    });
    expect((await qRes.json()).batch.status).toBe('STATE_REVIEW');
  });
});
