import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { createLogger, verifyWebhookSignature } from '@skillpass/shared';

const logger = createLogger('mock-providers-service');

export interface ChaosConfig {
  whatsappMode: 'OK' | 'FAIL' | 'TIMEOUT';
  smsMode: 'OK' | 'FAIL';
  partnerWebhookMode: 'OK' | 'OFFLINE';
}

export function createMockProvidersApp() {
  const app = express();
  app.use(cors());
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    })
  );

  const chaos: ChaosConfig = {
    whatsappMode: 'OK',
    smsMode: 'OK',
    partnerWebhookMode: 'OK',
  };

  const sentMessages: Array<{
    id: string;
    channel: 'WHATSAPP' | 'SMS';
    phone: string;
    certificateNumber: string;
    idempotencyKey: string;
    receivedAt: string;
  }> = [];
  const seenIdempotencyKeys = new Set<string>();

  const receivedWebhooks: Array<{
    id: string;
    partner: string;
    signatureValid: boolean;
    eventType: string;
    payload: unknown;
    receivedAt: string;
  }> = [];

  const partnerSecrets: Record<string, string> = {
    naukri: 'whsec_naukri_demo_secret',
    skillconnect: 'whsec_skillconnect_demo_secret',
  };

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'mock-providers-service', chaos });
  });

  app.get('/chaos/config', (_req, res) => {
    res.json(chaos);
  });

  app.post('/chaos/config', (req, res) => {
    if (req.body.whatsappMode) chaos.whatsappMode = req.body.whatsappMode;
    if (req.body.smsMode) chaos.smsMode = req.body.smsMode;
    if (req.body.partnerWebhookMode) chaos.partnerWebhookMode = req.body.partnerWebhookMode;
    res.json(chaos);
  });

  app.post('/providers/whatsapp/send', async (req, res) => {
    if (chaos.whatsappMode === 'TIMEOUT') {
      await new Promise((r) => setTimeout(r, 4000));
      res.status(504).json({ error: 'WhatsApp provider timeout' });
      return;
    }
    if (chaos.whatsappMode === 'FAIL') {
      res.status(503).json({ error: 'WhatsApp provider unavailable (simulated outage)' });
      return;
    }
    const { phone, certificateNumber, idempotencyKey } = req.body;
    if (!seenIdempotencyKeys.has(idempotencyKey)) {
      seenIdempotencyKeys.add(idempotencyKey);
      sentMessages.unshift({
        id: `wa_${crypto.randomUUID().slice(0, 8)}`,
        channel: 'WHATSAPP',
        phone,
        certificateNumber,
        idempotencyKey,
        receivedAt: new Date().toISOString(),
      });
    }
    res.json({ messageId: `wa_${crypto.randomUUID().slice(0, 8)}`, status: 'DELIVERED' });
  });

  app.post('/providers/sms/send', (req, res) => {
    if (chaos.smsMode === 'FAIL') {
      res.status(503).json({ error: 'SMS gateway unavailable (simulated outage)' });
      return;
    }
    const { phone, certificateNumber, idempotencyKey } = req.body;
    if (!seenIdempotencyKeys.has(idempotencyKey)) {
      seenIdempotencyKeys.add(idempotencyKey);
      sentMessages.unshift({
        id: `sms_${crypto.randomUUID().slice(0, 8)}`,
        channel: 'SMS',
        phone,
        certificateNumber,
        idempotencyKey,
        receivedAt: new Date().toISOString(),
      });
    }
    res.json({ messageId: `sms_${crypto.randomUUID().slice(0, 8)}`, status: 'DELIVERED' });
  });

  app.post('/partners/:partner/webhook', (req: any, res) => {
    if (chaos.partnerWebhookMode === 'OFFLINE') {
      res.status(503).json({ error: 'Partner portal offline (simulated outage)' });
      return;
    }
    const partner = String(req.params.partner);
    const secret = partnerSecrets[partner] || 'unknown';
    const sigHeader = req.headers['x-skillpass-signature'] as string | undefined;
    const rawBody = req.rawBody || JSON.stringify(req.body);
    const signatureValid = verifyWebhookSignature(secret, sigHeader, rawBody);

    receivedWebhooks.unshift({
      id: crypto.randomUUID(),
      partner,
      signatureValid,
      eventType: (req.headers['x-skillpass-event'] as string) || req.body?.eventType || 'unknown',
      payload: req.body,
      receivedAt: new Date().toISOString(),
    });

    if (!signatureValid) {
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }
    res.json({ received: true, signatureValid: true });
  });

  app.get('/providers/messages', (_req, res) => {
    res.json({ messages: sentMessages.slice(0, 100) });
  });

  app.get('/partners/webhooks', (_req, res) => {
    res.json({ webhooks: receivedWebhooks.slice(0, 100) });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.MOCK_PROVIDERS_PORT || 4005);
  const app = createMockProvidersApp();
  app.listen(port, () => {
    logger.info(`mock-providers-service listening on port ${port}`);
  });
}
