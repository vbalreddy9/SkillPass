import fs from 'node:fs';
import express from 'express';
import cors from 'cors';
import { desc, eq } from 'drizzle-orm';
import {
  AuthenticatedRequest,
  correlationMiddleware,
  requireAuth,
  requireRole,
} from '@skillpass/shared';
import { IssuanceDb } from './db/index.js';
import { certificates, deliveryJobs } from './db/schema.js';

export function createIssuanceApp(db: IssuanceDb): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use(correlationMiddleware);

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'issuance-service' });
  });

  // Candidate: list only their own certificates
  app.get(
    '/api/v1/certificates/mine',
    requireAuth,
    requireRole('CANDIDATE'),
    async (req: AuthenticatedRequest, res) => {
      const candidateId = req.user!.candidateId || req.user!.userId;
      const rows = await db
        .select()
        .from(certificates)
        .where(eq(certificates.candidateId, candidateId))
        .orderBy(desc(certificates.issuedAt));
      res.json({ certificates: rows });
    }
  );

  // State Officer / Admin: list recent certificates
  app.get(
    '/api/v1/certificates',
    requireAuth,
    requireRole('STATE_OFFICER', 'ADMIN'),
    async (_req, res) => {
      const rows = await db.select().from(certificates).orderBy(desc(certificates.issuedAt)).limit(200);
      res.json({ certificates: rows });
    }
  );

  // Authorized certificate metadata
  app.get('/api/v1/certificates/:certificateNumber', requireAuth, async (req: AuthenticatedRequest, res) => {
    const certNum = String(req.params.certificateNumber);
    const [cert] = await db
      .select()
      .from(certificates)
      .where(eq(certificates.certificateNumber, certNum))
      .limit(1);

    if (!cert) {
      res.status(404).json({ error: 'Certificate not found' });
      return;
    }

    const user = req.user!;
    const isOwner = user.role === 'CANDIDATE' && (user.candidateId || user.userId) === cert.candidateId;
    const isPrivileged = user.role === 'STATE_OFFICER' || user.role === 'ADMIN';

    if (!isOwner && !isPrivileged) {
      res.status(403).json({ error: 'Forbidden: you do not have access to this certificate' });
      return;
    }

    res.json({ certificate: cert });
  });

  // Authorized PDF download (never exposed to strangers)
  app.get(
    '/api/v1/certificates/:certificateNumber/pdf',
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const certNum = String(req.params.certificateNumber);
      const [cert] = await db
        .select()
        .from(certificates)
        .where(eq(certificates.certificateNumber, certNum))
        .limit(1);

      if (!cert) {
        res.status(404).json({ error: 'Certificate not found' });
        return;
      }

      const user = req.user!;
      const isOwner = user.role === 'CANDIDATE' && (user.candidateId || user.userId) === cert.candidateId;
      const isPrivileged = user.role === 'STATE_OFFICER' || user.role === 'ADMIN';

      if (!isOwner && !isPrivileged) {
        res.status(403).json({ error: 'Forbidden: cannot download another candidate PDF' });
        return;
      }

      if (!fs.existsSync(cert.pdfPath)) {
        res.status(404).json({ error: 'PDF file not found on storage' });
        return;
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${cert.certificateNumber}.pdf"`);
      fs.createReadStream(cert.pdfPath).pipe(res);
    }
  );

  // Delivery jobs status (State Office / Admin)
  app.get(
    '/api/v1/deliveries',
    requireAuth,
    requireRole('STATE_OFFICER', 'ADMIN', 'CENTRE'),
    async (_req, res) => {
      const jobs = await db.select().from(deliveryJobs).orderBy(desc(deliveryJobs.updatedAt)).limit(200);
      res.json({ deliveries: jobs });
    }
  );

  return app;
}
