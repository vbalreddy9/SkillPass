process.env.SKIP_AUTO_START = 'true';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';

import {
  EventTypes,
  InMemoryBroker,
  createLogger,
} from '../packages/shared/dist/index.js';

import * as batchSchema from '../services/batch-approval-service/dist/db/schema.js';
import { runMigrations as runBatchMigrations } from '../services/batch-approval-service/dist/db/index.js';
import { seedDemoData } from '../services/batch-approval-service/dist/db/seed.js';
import { createBatchApp } from '../services/batch-approval-service/dist/app.js';
import { startOutboxRelay as startBatchOutbox } from '../services/batch-approval-service/dist/services/outbox.js';
import { startSlaWorker } from '../services/batch-approval-service/dist/services/slaWorker.js';

import * as issuanceSchema from '../services/issuance-service/dist/db/schema.js';
import { runMigrations as runIssuanceMigrations } from '../services/issuance-service/dist/db/index.js';
import { createIssuanceApp } from '../services/issuance-service/dist/app.js';
import { processIssuanceEvent } from '../services/issuance-service/dist/services/issuanceProcessor.js';
import { startOutboxRelay as startIssuanceOutbox } from '../services/issuance-service/dist/services/outbox.js';
import {
  HttpMessagingProviderClient,
  startDeliveryWorker,
} from '../services/issuance-service/dist/services/deliveryWorker.js';

import * as verifySchema from '../services/verification-service/dist/db/schema.js';
import {
  runMigrations as runVerifyMigrations,
  seedPartnerPortals,
} from '../services/verification-service/dist/db/index.js';
import { createVerificationApp } from '../services/verification-service/dist/app.js';
import { InMemoryCacheStore } from '../services/verification-service/dist/services/cache.js';
import { applyVerificationEvent } from '../services/verification-service/dist/services/projection.js';
import {
  FetchWebhookHttpClient,
  startWebhookWorker,
} from '../services/verification-service/dist/services/webhookWorker.js';

import { createRealtimeApp } from '../services/realtime-service/dist/index.js';
import { createMockProvidersApp } from '../services/mock-providers-service/dist/index.js';

const logger = createLogger('dev-local');

async function main() {
  const dataRoot = path.resolve(process.cwd(), 'data/local');
  const pdfDir = path.join(dataRoot, 'pdfs');
  fs.mkdirSync(pdfDir, { recursive: true });

  process.env.MOCK_PROVIDERS_URL = 'http://localhost:4005';
  process.env.PUBLIC_VERIFY_BASE_URL = 'http://localhost:5173/verify';

  // 1. Start embedded PGlite databases (persisted under data/local/)
  const batchPg = new PGlite(path.join(dataRoot, 'pg-core'));
  const issuancePg = new PGlite(path.join(dataRoot, 'pg-issuance'));
  const verifyPg = new PGlite(path.join(dataRoot, 'pg-verify'));

  await runBatchMigrations(batchPg);
  await runIssuanceMigrations(issuancePg);
  await runVerifyMigrations(verifyPg);

  const batchDb = drizzlePglite(batchPg, { schema: batchSchema });
  const issuanceDb = drizzlePglite(issuancePg, { schema: issuanceSchema });
  const verifyDb = drizzlePglite(verifyPg, { schema: verifySchema });

  await seedDemoData(batchDb);
  await seedPartnerPortals(verifyDb);

  // Seed one real issued demo certificate for Aarav Patel if issuance DB is empty
  const existingCerts = await issuanceDb.select().from(issuanceSchema.certificates).limit(1);
  if (existingCerts.length === 0) {
    const aaravId = `cand_${crypto.createHash('sha1').update('+919876543210:R101').digest('hex').slice(0, 12)}`;
    const demoApprovedEvent = {
      eventId: 'seed-demo-batch-approved-1',
      eventType: EventTypes.BATCH_APPROVED,
      version: 1,
      occurredAt: new Date().toISOString(),
      correlationId: 'seed-demo-corr-1',
      producer: 'batch-approval-service',
      payload: {
        batchId: 'seed-batch-demo-2026',
        batchCode: 'DEMO-2026',
        courseId: 'course-web',
        courseCode: 'FSWD101',
        courseName: 'Full-Stack Web Development',
        centreId: 'centre-1',
        centreName: 'Bengaluru Skill Academy',
        district: 'Bengaluru',
        ruleVersionId: 'seed-rule-v1',
        ruleVersion: 1,
        approvedBy: 'user-state-1',
        approvedAt: new Date().toISOString(),
        candidates: [
          {
            candidateId: aaravId,
            name: 'Aarav Patel',
            phone: '+919876543210',
            rollNumber: 'R101',
            attendance: 92,
            marks: 86,
            practicalMarks: null,
            overridden: false,
            overrideReason: null,
          },
        ],
      },
    };
    await processIssuanceEvent(issuanceDb, demoApprovedEvent, {
      pdfDir,
      verifyBaseUrl: 'http://localhost:5173/verify',
    });
  }

  const cache = new InMemoryCacheStore();
  const broker = new InMemoryBroker();

  // 2. Wire Realtime SSE
  const { app: realtimeApp, pushEvent } = createRealtimeApp();
  await broker.subscribe('realtime', ['#'], async (event) => {
    pushEvent(event);
  });

  // 3. Wire Issuance Consumer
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

  // 4. Wire Verification Consumer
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

  // 5. Start Background Workers
  startBatchOutbox(batchDb, broker, 400);
  startSlaWorker(batchDb, 15000);
  startIssuanceOutbox(issuanceDb, broker, 400);
  startDeliveryWorker(issuanceDb, new HttpMessagingProviderClient('http://localhost:4005'), 1000);
  startWebhookWorker(verifyDb, new FetchWebhookHttpClient(), 1500);

  // 6. Start HTTP Services
  createBatchApp(batchDb).listen(4001, () => logger.info('batch-approval-service on http://localhost:4001'));
  createIssuanceApp(issuanceDb).listen(4002, () => logger.info('issuance-service on http://localhost:4002'));
  createVerificationApp(verifyDb, cache).listen(4003, () => logger.info('verification-service on http://localhost:4003'));
  realtimeApp.listen(4004, () => logger.info('realtime-service on http://localhost:4004'));
  createMockProvidersApp().listen(4005, () => logger.info('mock-providers-service on http://localhost:4005'));

  // 7. Start Vite Web UI
  const webProc = spawn('npm', ['run', 'dev', '--workspace=apps/web'], {
    stdio: 'inherit',
    shell: true,
  });

  const shutdown = async () => {
    webProc.kill();
    await batchPg.close();
    await issuancePg.close();
    await verifyPg.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
