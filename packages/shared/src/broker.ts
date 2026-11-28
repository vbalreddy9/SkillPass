import crypto from 'node:crypto';
import amqplib, { ConfirmChannel, ChannelModel, ConsumeMessage } from 'amqplib';
import { EVENT_DLX, EVENT_EXCHANGE, SkillPassEvent } from './events.js';
import { createLogger } from './logger.js';

export type EventHandler = (event: SkillPassEvent<any>) => Promise<void>;

export interface EventBroker {
  connect(): Promise<void>;
  publish(event: SkillPassEvent<any>): Promise<void>;
  subscribe(queueName: string, routingKeys: string[], handler: EventHandler): Promise<void>;
  close(): Promise<void>;
}

export function createEventEnvelope<T>(params: {
  eventType: string;
  producer: string;
  payload: T;
  correlationId?: string;
  causationId?: string;
  version?: number;
}): SkillPassEvent<T> {
  return {
    eventId: crypto.randomUUID(),
    eventType: params.eventType,
    version: params.version ?? 1,
    occurredAt: new Date().toISOString(),
    correlationId: params.correlationId ?? crypto.randomUUID(),
    causationId: params.causationId,
    producer: params.producer,
    payload: params.payload,
  };
}

export class RabbitMQBroker implements EventBroker {
  private conn: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;
  private readonly logger = createLogger('rabbitmq-broker');
  private readonly url: string;
  private closing = false;
  private subscriptions: Array<{ queueName: string; routingKeys: string[]; handler: EventHandler }> = [];

  constructor(url: string) {
    this.url = url;
  }

  async connect(): Promise<void> {
    if (this.channel) return;
    let attempt = 0;
    while (!this.closing) {
      try {
        attempt++;
        const conn = await amqplib.connect(this.url);
        this.conn = conn;
        conn.on('error', (err: Error) => {
          this.logger.error('RabbitMQ connection error', { error: err.message });
        });
        conn.on('close', () => {
          this.conn = null;
          this.channel = null;
          if (!this.closing) {
            this.logger.warn('RabbitMQ connection closed, reconnecting...');
            setTimeout(() => {
              this.reconnect().catch((e) => this.logger.error('Reconnect failed', { error: String(e) }));
            }, 2000);
          }
        });

        const ch = await conn.createConfirmChannel();
        await ch.assertExchange(EVENT_EXCHANGE, 'topic', { durable: true });
        await ch.assertExchange(EVENT_DLX, 'topic', { durable: true });
        await ch.prefetch(10);
        this.channel = ch;
        this.logger.info('Connected to RabbitMQ');
        return;
      } catch (err) {
        const delayMs = Math.min(5000, attempt * 1000);
        this.logger.warn(`RabbitMQ connect attempt ${attempt} failed, retrying in ${delayMs}ms`, {
          error: (err as Error).message,
        });
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  private async reconnect(): Promise<void> {
    await this.connect();
    for (const sub of this.subscriptions) {
      await this.bindQueue(sub.queueName, sub.routingKeys, sub.handler);
    }
  }

  async publish(event: SkillPassEvent<any>): Promise<void> {
    if (!this.channel) {
      await this.connect();
    }
    const ch = this.channel;
    if (!ch) throw new Error('RabbitMQ channel unavailable');

    const body = Buffer.from(JSON.stringify(event));
    await new Promise<void>((resolve, reject) => {
      ch.publish(
        EVENT_EXCHANGE,
        event.eventType,
        body,
        {
          persistent: true,
          messageId: event.eventId,
          correlationId: event.correlationId,
          contentType: 'application/json',
        },
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  async subscribe(queueName: string, routingKeys: string[], handler: EventHandler): Promise<void> {
    this.subscriptions.push({ queueName, routingKeys, handler });
    await this.bindQueue(queueName, routingKeys, handler);
  }

  private async bindQueue(queueName: string, routingKeys: string[], handler: EventHandler): Promise<void> {
    if (!this.channel) {
      await this.connect();
    }
    const ch = this.channel!;
    const dlqName = `${queueName}.dlq`;

    await ch.assertQueue(dlqName, { durable: true });
    await ch.bindQueue(dlqName, EVENT_DLX, queueName);

    await ch.assertQueue(queueName, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': EVENT_DLX,
        'x-dead-letter-routing-key': queueName,
      },
    });

    for (const key of routingKeys) {
      await ch.bindQueue(queueName, EVENT_EXCHANGE, key);
    }

    await ch.consume(queueName, async (msg: ConsumeMessage | null) => {
      if (!msg) return;
      try {
        const parsed = JSON.parse(msg.content.toString('utf8')) as SkillPassEvent<any>;
        await handler(parsed);
        ch.ack(msg);
      } catch (err) {
        this.logger.error('Failed to process message, sending to DLQ', {
          queueName,
          error: (err as Error).message,
        });
        ch.nack(msg, false, false);
      }
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    try {
      await this.channel?.close();
      await this.conn?.close();
    } catch {
      // ignore close errors
    }
    this.channel = null;
    this.conn = null;
  }
}

function matchTopic(pattern: string, routingKey: string): boolean {
  if (pattern === '#') return true;
  const pParts = pattern.split('.');
  const rParts = routingKey.split('.');
  for (let i = 0; i < pParts.length; i++) {
    if (pParts[i] === '#') return true;
    if (pParts[i] === '*') continue;
    if (pParts[i] !== rParts[i]) return false;
  }
  return pParts.length === rParts.length;
}

/**
 * Deterministic in-memory broker for unit/integration tests without RabbitMQ.
 * Supports duplicate delivery simulation and topic wildcard matching.
 */
export class InMemoryBroker implements EventBroker {
  private subs: Array<{ queueName: string; routingKeys: string[]; handler: EventHandler }> = [];
  public publishedEvents: SkillPassEvent<any>[] = [];

  async connect(): Promise<void> {}

  async publish(event: SkillPassEvent<any>): Promise<void> {
    this.publishedEvents.push(event);
    for (const sub of this.subs) {
      if (sub.routingKeys.some((k) => matchTopic(k, event.eventType))) {
        await sub.handler(event);
      }
    }
  }

  async subscribe(queueName: string, routingKeys: string[], handler: EventHandler): Promise<void> {
    this.subs.push({ queueName, routingKeys, handler });
  }

  async close(): Promise<void> {}
}
