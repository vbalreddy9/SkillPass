import path from 'node:path';
import { createLogger, EventTypes, RabbitMQBroker } from '@skillpass/shared';
import { createIssuanceApp } from './app.js';
import { createDb, createPool, runMigrations } from './db/index.js';
import { HttpMessagingProviderClient, startDeliveryWorker } from './services/deliveryWorker.js';
import { processIssuanceEvent } from './services/issuanceProcessor.js';
import { startOutboxRelay } from './services/outbox.js';

const logger = createLogger('issuance-service');

async function main() {
  const pool = createPool();
  await runMigrations(pool);
  const db = createDb(pool);

  const pdfDir = process.env.CERT_PDF_DIR || path.resolve(process.cwd(), 'data/certificates');
  const verifyBaseUrl = process.env.PUBLIC_VERIFY_BASE_URL || 'http://localhost:5173/verify';

  const broker = new RabbitMQBroker(process.env.RABBITMQ_URL || 'amqp://skillpass:skillpass_secret@rabbitmq:5672');
  await broker.connect();

  await broker.subscribe(
    'issuance-service.events',
    [
      EventTypes.BATCH_APPROVED,
      EventTypes.CERTIFICATE_CANCEL_REQUESTED,
      EventTypes.CERTIFICATE_CORRECTION_APPROVED,
    ],
    async (event) => {
      await processIssuanceEvent(db, event, { pdfDir, verifyBaseUrl });
    }
  );

  const providerClient = new HttpMessagingProviderClient(
    process.env.MOCK_PROVIDERS_URL || 'http://mock-providers-service:4005'
  );
  const outboxTimer = startOutboxRelay(db, broker, 500);
  const deliveryTimer = startDeliveryWorker(db, providerClient, 1000);

  const app = createIssuanceApp(db);
  const port = Number(process.env.ISSUANCE_SERVICE_PORT || 4002);
  const server = app.listen(port, () => {
    logger.info(`issuance-service listening on port ${port}`);
  });

  const shutdown = async () => {
    clearInterval(outboxTimer);
    clearInterval(deliveryTimer);
    server.close();
    await broker.close();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.error('Fatal startup error', { error: String(err) });
  process.exit(1);
});
