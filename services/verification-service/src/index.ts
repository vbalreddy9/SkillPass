import { createLogger, EventTypes, RabbitMQBroker } from '@skillpass/shared';
import { createVerificationApp } from './app.js';
import { createDb, createPool, runMigrations, seedPartnerPortals } from './db/index.js';
import { RedisCacheStore } from './services/cache.js';
import { applyVerificationEvent } from './services/projection.js';
import { FetchWebhookHttpClient, startWebhookWorker } from './services/webhookWorker.js';

const logger = createLogger('verification-service');

async function main() {
  const pool = createPool();
  await runMigrations(pool);
  const db = createDb(pool);
  await seedPartnerPortals(db);

  const cache = new RedisCacheStore(process.env.REDIS_URL || 'redis://redis:6379');
  await cache.connect();

  const broker = new RabbitMQBroker(process.env.RABBITMQ_URL || 'amqp://skillpass:skillpass_secret@rabbitmq:5672');
  await broker.connect();

  await broker.subscribe(
    'verification-service.events',
    [
      EventTypes.CERTIFICATE_ISSUED,
      EventTypes.CERTIFICATE_CANCELLED,
      EventTypes.CERTIFICATE_REPLACED,
    ],
    async (event) => {
      await applyVerificationEvent(db, cache, event);
    }
  );

  const webhookTimer = startWebhookWorker(db, new FetchWebhookHttpClient(), 1500);

  const app = createVerificationApp(db, cache);
  const port = Number(process.env.VERIFICATION_SERVICE_PORT || 4003);
  const server = app.listen(port, () => {
    logger.info(`verification-service listening on port ${port}`);
  });

  const shutdown = async () => {
    clearInterval(webhookTimer);
    server.close();
    await broker.close();
    await cache.close();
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
