import express, { Response } from 'express';
import cors from 'cors';
import { correlationMiddleware, createLogger, RabbitMQBroker, SkillPassEvent } from '@skillpass/shared';

const logger = createLogger('realtime-service');
const MAX_TRACE_EVENTS = 1000;

export function createRealtimeApp() {
  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use(correlationMiddleware);

  const clients = new Set<Response>();
  const eventHistory: SkillPassEvent<any>[] = [];

  const pushEvent = (event: SkillPassEvent<any>) => {
    eventHistory.unshift(event);
    if (eventHistory.length > MAX_TRACE_EVENTS) {
      eventHistory.length = MAX_TRACE_EVENTS;
    }
    const data = `event: skillpass\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) {
      res.write(data);
    }
  };

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'realtime-service', connectedClients: clients.size });
  });

  app.get('/api/v1/events/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: new Date().toISOString() })}\n\n`);
    clients.add(res);

    const heartbeat = setInterval(() => {
      res.write(`: heartbeat\n\n`);
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      clients.delete(res);
    });
  });

  app.get('/api/v1/traces', (_req, res) => {
    res.json({ events: eventHistory.slice(0, 100) });
  });

  app.get('/api/v1/traces/:correlationId', (req, res) => {
    const cid = String(req.params.correlationId);
    const matching = eventHistory.filter((e) => e.correlationId === cid);
    res.json({ correlationId: cid, events: matching });
  });

  return { app, pushEvent };
}

async function main() {
  const { app, pushEvent } = createRealtimeApp();

  const broker = new RabbitMQBroker(process.env.RABBITMQ_URL || 'amqp://skillpass:skillpass_secret@rabbitmq:5672');
  await broker.connect();
  await broker.subscribe('realtime-service.all', ['#'], async (event) => {
    pushEvent(event);
  });

  const port = Number(process.env.REALTIME_SERVICE_PORT || 4004);
  app.listen(port, () => {
    logger.info(`realtime-service listening on port ${port}`);
  });
}

if (require.main === module) {
  main().catch((err) => {
    logger.error('Fatal startup error', { error: String(err) });
    process.exit(1);
  });
}
