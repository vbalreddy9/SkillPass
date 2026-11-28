import { createLogger, RabbitMQBroker } from '@skillpass/shared';
import { createBatchApp } from './app.js';
import { createDb, createPool, runMigrations } from './db/index.js';
import { seedDemoData } from './db/seed.js';
import { startOutboxRelay } from './services/outbox.js';
import { startSlaWorker } from './services/slaWorker.js';

const logger = createLogger('batch-approval-service');

async function main() {
  const pool = createPool();
  await runMigrations(pool);
  const db = createDb(pool);
  await seedDemoData(db);

  const broker = new RabbitMQBroker(process.env.RABBITMQ_URL || 'amqp://skillpass:skillpass_secret@rabbitmq:5672');
  await broker.connect();

  const outboxTimer = startOutboxRelay(db, broker, 500);
  const slaTimer = startSlaWorker(db, 15000);

  const app = createBatchApp(db);
  const port = Number(process.env.BATCH_SERVICE_PORT || 4001);
  const server = app.listen(port, () => {
    logger.info(`batch-approval-service listening on port ${port}`);
  });

  const shutdown = async () => {
    clearInterval(outboxTimer);
    clearInterval(slaTimer);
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
