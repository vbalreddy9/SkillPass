import crypto from 'node:crypto';
import express, { Response } from 'express';
import cors from 'cors';
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AuthenticatedRequest,
  BatchApprovedPayload,
  BatchStageEventPayload,
  CertificateCancelRequestedPayload,
  CertificateCorrectionApprovedPayload,
  correlationMiddleware,
  EventTypes,
  getJwtSecret,
  hashApiKey,
  requireAuth,
  requireRole,
  signJwt,
} from '@skillpass/shared';
import { BatchDb } from './db/index.js';
import {
  auditLogs,
  batchApprovals,
  batchCandidates,
  batches,
  centres,
  correctionRequests,
  courseRuleVersions,
  courses,
  officerHandovers,
  users,
} from './db/schema.js';
import { parseCandidatesCsv } from './domain/csv.js';
import { evaluateCandidate } from './domain/rules.js';
import { enqueueOutboxEvent } from './services/outbox.js';
import { runSlaCheck } from './services/slaWorker.js';

export function createBatchApp(db: BatchDb): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '5mb' }));
  app.use(correlationMiddleware);

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'batch-approval-service' });
  });

  // --- Auth ---
  app.post('/api/v1/auth/login', async (req, res) => {
    const schema = z.object({
      email: z.string().email(),
      password: z.string().min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid credentials payload' });
      return;
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, parsed.data.email.toLowerCase()))
      .limit(1);

    if (!user || user.passwordHash !== hashApiKey(parsed.data.password)) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    const token = signJwt(
      {
        userId: user.id,
        email: user.email,
        name: user.name,
        role: user.role as any,
        district: user.district,
        centreId: user.centreId,
        candidateId: user.candidateId,
      },
      getJwtSecret()
    );

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        district: user.district,
        centreId: user.centreId,
        candidateId: user.candidateId,
        onLeave: user.onLeave,
      },
    });
  });

  app.get('/api/v1/auth/me', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.json({ user: req.user });
  });

  app.get('/api/v1/users/officers', requireAuth, async (_req, res) => {
    const rows = await db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        district: users.district,
        onLeave: users.onLeave,
      })
      .from(users);
    res.json({ officers: rows.filter((u) => u.role.includes('OFFICER')) });
  });

  // --- Courses & Versioned Rules ---
  app.get('/api/v1/courses', requireAuth, async (_req, res) => {
    const allCourses = await db.select().from(courses);
    const allRules = await db
      .select()
      .from(courseRuleVersions)
      .orderBy(desc(courseRuleVersions.version));

    const result = allCourses.map((c) => ({
      ...c,
      rules: allRules.filter((r) => r.courseId === c.id),
      latestRule: allRules.find((r) => r.courseId === c.id) ?? null,
    }));
    res.json({ courses: result });
  });

  app.post(
    '/api/v1/courses/:courseId/rules',
    requireAuth,
    requireRole('STATE_OFFICER'),
    async (req: AuthenticatedRequest, res: Response) => {
      const schema = z.object({
        minAttendance: z.number().int().min(0).max(100),
        minMarks: z.number().int().min(0).max(100),
        requiresPractical: z.boolean().default(false),
        minPracticalMarks: z.number().int().min(0).max(100).nullable().optional(),
        largeBatchThreshold: z.number().int().min(1).default(50),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid rule definition', details: parsed.error.flatten() });
        return;
      }

      const courseId = String(req.params.courseId);
      const [course] = await db.select().from(courses).where(eq(courses.id, courseId)).limit(1);
      if (!course) {
        res.status(404).json({ error: 'Course not found' });
        return;
      }

      const created = await db.transaction(async (tx) => {
        const [latest] = await tx
          .select()
          .from(courseRuleVersions)
          .where(eq(courseRuleVersions.courseId, courseId))
          .orderBy(desc(courseRuleVersions.version))
          .limit(1);

        const nextVersion = (latest?.version ?? 0) + 1;
        const ruleId = crypto.randomUUID();
        const [rule] = await tx
          .insert(courseRuleVersions)
          .values({
            id: ruleId,
            courseId,
            version: nextVersion,
            minAttendance: parsed.data.minAttendance,
            minMarks: parsed.data.minMarks,
            requiresPractical: parsed.data.requiresPractical,
            minPracticalMarks: parsed.data.minPracticalMarks ?? null,
            largeBatchThreshold: parsed.data.largeBatchThreshold,
            createdBy: req.user!.userId,
          })
          .returning();

        await tx.insert(auditLogs).values({
          id: crypto.randomUUID(),
          entityType: 'COURSE_RULE',
          entityId: ruleId,
          actorId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'RULE_VERSION_CREATED',
          details: { courseId, version: nextVersion, ...parsed.data },
          correlationId: req.correlationId!,
        });

        await enqueueOutboxEvent(tx, {
          eventType: EventTypes.RULE_VERSION_CREATED,
          correlationId: req.correlationId!,
          payload: { courseId, ruleId, version: nextVersion, ...parsed.data },
        });

        return rule;
      });

      res.status(201).json({ rule: created });
    }
  );

  // --- Centres ---
  app.get('/api/v1/centres', requireAuth, async (_req, res) => {
    const allCentres = await db.select().from(centres);
    res.json({ centres: allCentres });
  });

  // --- Batches ---
  app.get('/api/v1/batches', requireAuth, async (req: AuthenticatedRequest, res) => {
    const user = req.user!;
    let rows = await db.select().from(batches).orderBy(desc(batches.createdAt));

    if (user.role === 'CENTRE' && user.centreId) {
      rows = rows.filter((b) => b.centreId === user.centreId);
    } else if (user.role === 'DISTRICT_OFFICER' && user.district) {
      // Also include districts where user has an active handover
      const now = new Date();
      const handovers = await db
        .select()
        .from(officerHandovers)
        .where(
          and(
            eq(officerHandovers.toOfficerId, user.userId),
            eq(officerHandovers.active, true),
            lte(officerHandovers.startsAt, now),
            gte(officerHandovers.endsAt, now)
          )
        );
      const allowedDistricts = new Set([user.district, ...handovers.map((h) => h.district)]);
      rows = rows.filter((b) => allowedDistricts.has(b.district));
    } else if (user.role === 'CANDIDATE') {
      res.status(403).json({ error: 'Candidates cannot list all batches' });
      return;
    }

    res.json({ batches: rows });
  });

  app.post(
    '/api/v1/batches',
    requireAuth,
    requireRole('CENTRE'),
    async (req: AuthenticatedRequest, res) => {
      const schema = z.object({
        batchCode: z.string().min(3),
        courseId: z.string().min(1),
        centreId: z.string().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid batch payload', details: parsed.error.flatten() });
        return;
      }

      const centreId = req.user!.centreId || parsed.data.centreId;
      if (!centreId) {
        res.status(400).json({ error: 'centreId is required' });
        return;
      }

      const [centre] = await db.select().from(centres).where(eq(centres.id, centreId)).limit(1);
      if (!centre) {
        res.status(404).json({ error: 'Centre not found' });
        return;
      }

      const [course] = await db.select().from(courses).where(eq(courses.id, parsed.data.courseId)).limit(1);
      if (!course) {
        res.status(404).json({ error: 'Course not found' });
        return;
      }

      try {
        const [batch] = await db
          .insert(batches)
          .values({
            id: crypto.randomUUID(),
            batchCode: parsed.data.batchCode,
            courseId: course.id,
            centreId: centre.id,
            district: centre.district,
            status: 'DRAFT',
            createdBy: req.user!.userId,
          })
          .returning();

        res.status(201).json({ batch });
      } catch (err: any) {
        if (err?.code === '23505') {
          res.status(409).json({ error: `Batch code '${parsed.data.batchCode}' already exists` });
          return;
        }
        res.status(500).json({ error: err?.message || 'Failed to create batch' });
      }
    }
  );

  app.get('/api/v1/batches/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
    const batchId = String(req.params.id);
    const [batch] = await db.select().from(batches).where(eq(batches.id, batchId)).limit(1);
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }
    if (req.user!.role === 'CENTRE' && req.user!.centreId && batch.centreId !== req.user!.centreId) {
      res.status(403).json({ error: 'Forbidden: batch belongs to another centre' });
      return;
    }
    if (req.user!.role === 'CANDIDATE') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const candidates = await db.select().from(batchCandidates).where(eq(batchCandidates.batchId, batchId));
    const approvals = await db.select().from(batchApprovals).where(eq(batchApprovals.batchId, batchId));
    const [course] = await db.select().from(courses).where(eq(courses.id, batch.courseId)).limit(1);
    const [centre] = await db.select().from(centres).where(eq(centres.id, batch.centreId)).limit(1);

    res.json({ batch, course, centre, candidates, approvals });
  });

  // --- All-or-nothing Spreadsheet Upload (Moment 1) ---
  app.post(
    '/api/v1/batches/:id/candidates/upload',
    requireAuth,
    requireRole('CENTRE'),
    async (req: AuthenticatedRequest, res) => {
      const batchId = String(req.params.id);
      const schema = z.object({ csv: z.string().min(1) });
      const parsedBody = schema.safeParse(req.body);
      if (!parsedBody.success) {
        res.status(400).json({ error: 'csv string is required' });
        return;
      }

      const [batch] = await db.select().from(batches).where(eq(batches.id, batchId)).limit(1);
      if (!batch) {
        res.status(404).json({ error: 'Batch not found' });
        return;
      }
      if (req.user!.centreId && batch.centreId !== req.user!.centreId) {
        res.status(403).json({ error: 'Forbidden: batch belongs to another centre' });
        return;
      }
      if (batch.status !== 'DRAFT' && batch.status !== 'RETURNED') {
        res.status(409).json({ error: `Cannot upload candidates when batch is in ${batch.status}` });
        return;
      }

      const csvResult = parseCandidatesCsv(parsedBody.data.csv);
      if (!csvResult.valid) {
        res.status(422).json({
          error: 'Spreadsheet validation failed. Nothing was saved.',
          errors: csvResult.errors,
        });
        return;
      }

      // Evaluate against latest course rule version
      const [latestRule] = await db
        .select()
        .from(courseRuleVersions)
        .where(eq(courseRuleVersions.courseId, batch.courseId))
        .orderBy(desc(courseRuleVersions.version))
        .limit(1);

      if (!latestRule) {
        res.status(400).json({ error: 'No qualifying rule configured for this course' });
        return;
      }

      const saved = await db.transaction(async (tx) => {
        await tx.delete(batchCandidates).where(eq(batchCandidates.batchId, batchId));

        const toInsert = csvResult.rows.map((r) => {
          const evalRes = evaluateCandidate(
            { attendance: r.attendance, marks: r.marks, practicalMarks: r.practicalMarks },
            latestRule
          );
          return {
            id: crypto.randomUUID(),
            batchId,
            candidateId: `cand_${crypto.createHash('sha1').update(`${r.phone}:${r.rollNumber}`).digest('hex').slice(0, 12)}`,
            rollNumber: r.rollNumber,
            name: r.name,
            phone: r.phone,
            attendance: r.attendance,
            marks: r.marks,
            practicalMarks: r.practicalMarks,
            qualified: evalRes.qualified,
            evaluationReason: evalRes.reason,
            ruleVersion: latestRule.version,
          };
        });

        const inserted = await tx.insert(batchCandidates).values(toInsert).returning();

        await tx
          .update(batches)
          .set({
            ruleVersionId: latestRule.id,
            ruleVersion: latestRule.version,
            updatedAt: new Date(),
          })
          .where(eq(batches.id, batchId));

        return inserted;
      });

      res.status(200).json({
        message: `Uploaded and evaluated ${saved.length} candidates under Rule v${latestRule.version}`,
        ruleVersion: latestRule.version,
        candidates: saved,
      });
    }
  );

  // --- Submit Batch for Approval ---
  app.post(
    '/api/v1/batches/:id/submit',
    requireAuth,
    requireRole('CENTRE'),
    async (req: AuthenticatedRequest, res) => {
      const batchId = String(req.params.id);

      const updated = await db.transaction(async (tx) => {
        const [batch] = await tx
          .select()
          .from(batches)
          .where(eq(batches.id, batchId))
          .for('update');

        if (!batch) return { error: 'Batch not found', code: 404 as const };
        if (req.user!.centreId && batch.centreId !== req.user!.centreId) {
          return { error: 'Forbidden', code: 403 as const };
        }
        if (batch.status !== 'DRAFT' && batch.status !== 'RETURNED') {
          return { error: `Batch cannot be submitted from status ${batch.status}`, code: 409 as const };
        }

        const cands = await tx.select().from(batchCandidates).where(eq(batchCandidates.batchId, batchId));
        if (cands.length === 0) {
          return { error: 'Cannot submit an empty batch', code: 400 as const };
        }

        // Snapshot latest rule version at submission time
        const [latestRule] = await tx
          .select()
          .from(courseRuleVersions)
          .where(eq(courseRuleVersions.courseId, batch.courseId))
          .orderBy(desc(courseRuleVersions.version))
          .limit(1);

        if (!latestRule) {
          return { error: 'Course rule missing', code: 400 as const };
        }

        // Re-evaluate non-overridden candidates against snapshotted rule
        for (const c of cands) {
          if (!c.overridden) {
            const evalRes = evaluateCandidate(
              { attendance: c.attendance, marks: c.marks, practicalMarks: c.practicalMarks },
              latestRule
            );
            await tx
              .update(batchCandidates)
              .set({
                qualified: evalRes.qualified,
                evaluationReason: evalRes.reason,
                ruleVersion: latestRule.version,
              })
              .where(eq(batchCandidates.id, c.id));
          }
        }

        // Assign an active district officer
        const [officer] = await tx
          .select()
          .from(users)
          .where(
            and(
              eq(users.role, 'DISTRICT_OFFICER'),
              eq(users.district, batch.district),
              eq(users.onLeave, false)
            )
          )
          .limit(1);

        // Clear prior approvals if resubmitted after RETURNED
        await tx.delete(batchApprovals).where(eq(batchApprovals.batchId, batchId));

        const slaDeadline = new Date(Date.now() + 48 * 60 * 60 * 1000);
        const [upd] = await tx
          .update(batches)
          .set({
            status: 'DISTRICT_REVIEW',
            ruleVersionId: latestRule.id,
            ruleVersion: latestRule.version,
            assignedOfficerId: officer?.id ?? null,
            slaDeadline,
            escalatedAt: null,
            returnReason: null,
            submittedAt: new Date(),
            version: batch.version + 1,
            updatedAt: new Date(),
          })
          .where(eq(batches.id, batchId))
          .returning();

        const payload: BatchStageEventPayload = {
          batchId: upd.id,
          batchCode: upd.batchCode,
          fromStage: batch.status,
          toStage: 'DISTRICT_REVIEW',
          actorId: req.user!.userId,
          actorRole: req.user!.role,
        };

        await enqueueOutboxEvent(tx, {
          eventType: EventTypes.BATCH_SUBMITTED,
          correlationId: req.correlationId!,
          payload,
        });

        await tx.insert(auditLogs).values({
          id: crypto.randomUUID(),
          entityType: 'BATCH',
          entityId: upd.id,
          actorId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'BATCH_SUBMITTED',
          details: { ruleVersion: latestRule.version, candidateCount: cands.length },
          correlationId: req.correlationId!,
        });

        return { batch: upd };
      });

      if ('error' in updated) {
        res.status(updated.code!).json({ error: updated.error });
        return;
      }
      res.json({ batch: updated.batch });
    }
  );

  // --- Override Non-Qualifying Candidate (with mandatory reason) ---
  app.post(
    '/api/v1/batches/:id/candidates/:candidateId/override',
    requireAuth,
    requireRole('DISTRICT_OFFICER', 'QUALITY_OFFICER', 'STATE_OFFICER'),
    async (req: AuthenticatedRequest, res) => {
      const schema = z.object({
        qualified: z.boolean(),
        reason: z.string().min(5, 'Override reason must be at least 5 characters'),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Override reason is required', details: parsed.error.flatten() });
        return;
      }

      const batchId = String(req.params.id);
      const candidateId = String(req.params.candidateId);

      const result = await db.transaction(async (tx) => {
        const [cand] = await tx
          .select()
          .from(batchCandidates)
          .where(and(eq(batchCandidates.batchId, batchId), eq(batchCandidates.id, candidateId)))
          .limit(1);
        if (!cand) return { error: 'Candidate not found in batch', code: 404 as const };

        const [updated] = await tx
          .update(batchCandidates)
          .set({
            qualified: parsed.data.qualified,
            overridden: true,
            overrideReason: parsed.data.reason,
            overriddenBy: req.user!.userId,
            evaluationReason: `Overridden by ${req.user!.role} (${req.user!.name}): ${parsed.data.reason}`,
          })
          .where(eq(batchCandidates.id, cand.id))
          .returning();

        await tx.insert(auditLogs).values({
          id: crypto.randomUUID(),
          entityType: 'CANDIDATE',
          entityId: cand.id,
          actorId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'CANDIDATE_QUALIFICATION_OVERRIDDEN',
          details: {
            batchId,
            previousQualified: cand.qualified,
            newQualified: parsed.data.qualified,
            reason: parsed.data.reason,
          },
          correlationId: req.correlationId!,
        });

        return { candidate: updated };
      });

      if ('error' in result) {
        res.status(result.code!).json({ error: result.error });
        return;
      }
      res.json({ candidate: result.candidate });
    }
  );

  // --- Batch Approval Decision (Concurrency-Safe, Quorum, Role & Handover Enforced) ---
  app.post(
    '/api/v1/batches/:id/decide',
    requireAuth,
    requireRole('DISTRICT_OFFICER', 'QUALITY_OFFICER', 'STATE_OFFICER'),
    async (req: AuthenticatedRequest, res) => {
      const schema = z.object({
        decision: z.enum(['APPROVE', 'REJECT', 'RETURN']),
        reason: z.string().optional(),
        onBehalfOfOfficerId: z.string().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid decision payload', details: parsed.error.flatten() });
        return;
      }

      if ((parsed.data.decision === 'REJECT' || parsed.data.decision === 'RETURN') && !parsed.data.reason?.trim()) {
        res.status(400).json({ error: 'Reason is required when rejecting or returning a batch' });
        return;
      }

      const batchId = String(req.params.id);
      const actor = req.user!;

      const result = await db.transaction(async (tx) => {
        // Row-level lock ensures concurrent approvals serialize cleanly (Moment 3)
        const [batch] = await tx
          .select()
          .from(batches)
          .where(eq(batches.id, batchId))
          .for('update');

        if (!batch) return { error: 'Batch not found', code: 404 as const };

        const stageRoleMap: Record<string, string> = {
          DISTRICT_REVIEW: 'DISTRICT_OFFICER',
          QUALITY_REVIEW: 'QUALITY_OFFICER',
          STATE_REVIEW: 'STATE_OFFICER',
        };
        const expectedRole = stageRoleMap[batch.status];
        if (!expectedRole) {
          return { error: `Batch is in ${batch.status} and cannot be decided`, code: 409 as const };
        }
        if (actor.role !== expectedRole && actor.role !== 'ADMIN') {
          return {
            error: `Forbidden: stage ${batch.status} requires ${expectedRole}, not ${actor.role}`,
            code: 403 as const,
          };
        }

        // District & handover authorization check
        let actedOnBehalfOf: string | null = null;
        if (actor.role === 'DISTRICT_OFFICER') {
          if (parsed.data.onBehalfOfOfficerId) {
            const now = new Date();
            const [handover] = await tx
              .select()
              .from(officerHandovers)
              .where(
                and(
                  eq(officerHandovers.fromOfficerId, parsed.data.onBehalfOfOfficerId),
                  eq(officerHandovers.toOfficerId, actor.userId),
                  eq(officerHandovers.district, batch.district),
                  eq(officerHandovers.active, true),
                  lte(officerHandovers.startsAt, now),
                  gte(officerHandovers.endsAt, now)
                )
              )
              .limit(1);

            if (!handover) {
              return {
                error: 'Forbidden: handover is missing, inactive, or has expired',
                code: 403 as const,
              };
            }
            actedOnBehalfOf = parsed.data.onBehalfOfOfficerId;
          } else if (actor.district !== batch.district) {
            return {
              error: `Forbidden: officer belongs to ${actor.district}, batch is in ${batch.district}`,
              code: 403 as const,
            };
          }
        }

        // Prevent duplicate vote by same officer in same stage
        const [existingVote] = await tx
          .select()
          .from(batchApprovals)
          .where(
            and(
              eq(batchApprovals.batchId, batchId),
              eq(batchApprovals.stage, batch.status),
              eq(batchApprovals.officerId, actor.userId)
            )
          )
          .limit(1);

        if (existingVote) {
          return { error: 'You have already recorded a decision for this batch at this stage', code: 409 as const };
        }

        await tx.insert(batchApprovals).values({
          id: crypto.randomUUID(),
          batchId,
          stage: batch.status,
          officerId: actor.userId,
          actedOnBehalfOf,
          decision: parsed.data.decision,
          reason: parsed.data.reason ?? null,
        });

        let nextStatus = batch.status;
        const now = new Date();

        if (parsed.data.decision === 'REJECT') {
          nextStatus = 'REJECTED';
        } else if (parsed.data.decision === 'RETURN') {
          nextStatus = 'RETURNED';
        } else {
          // APPROVE
          if (batch.status === 'DISTRICT_REVIEW') {
            const votes = await tx
              .select()
              .from(batchApprovals)
              .where(
                and(
                  eq(batchApprovals.batchId, batchId),
                  eq(batchApprovals.stage, 'DISTRICT_REVIEW'),
                  eq(batchApprovals.decision, 'APPROVE')
                )
              );

            if (votes.length >= 2) {
              const cands = await tx
                .select()
                .from(batchCandidates)
                .where(eq(batchCandidates.batchId, batchId));
              const [rule] = batch.ruleVersionId
                ? await tx
                    .select()
                    .from(courseRuleVersions)
                    .where(eq(courseRuleVersions.id, batch.ruleVersionId))
                    .limit(1)
                : [];
              const threshold = rule?.largeBatchThreshold ?? 50;
              nextStatus = cands.length >= threshold ? 'QUALITY_REVIEW' : 'STATE_REVIEW';
            }
          } else if (batch.status === 'QUALITY_REVIEW') {
            nextStatus = 'STATE_REVIEW';
          } else if (batch.status === 'STATE_REVIEW') {
            nextStatus = 'APPROVED';
          }
        }

        const [updatedBatch] = await tx
          .update(batches)
          .set({
            status: nextStatus,
            version: batch.version + 1,
            returnReason: parsed.data.decision === 'RETURN' ? parsed.data.reason ?? null : batch.returnReason,
            slaDeadline: nextStatus !== batch.status ? new Date(now.getTime() + 48 * 60 * 60 * 1000) : batch.slaDeadline,
            escalatedAt: nextStatus !== batch.status ? null : batch.escalatedAt,
            approvedAt: nextStatus === 'APPROVED' ? now : batch.approvedAt,
            updatedAt: now,
          })
          .where(and(eq(batches.id, batchId), eq(batches.version, batch.version)))
          .returning();

        if (!updatedBatch) {
          return { error: 'Concurrent modification detected', code: 409 as const };
        }

        await tx.insert(auditLogs).values({
          id: crypto.randomUUID(),
          entityType: 'BATCH',
          entityId: batchId,
          actorId: actor.userId,
          actorRole: actor.role,
          action: `BATCH_${parsed.data.decision}`,
          details: {
            fromStage: batch.status,
            toStage: nextStatus,
            actedOnBehalfOf,
            reason: parsed.data.reason,
            ruleVersion: batch.ruleVersion,
          },
          correlationId: req.correlationId!,
        });

        if (nextStatus === 'APPROVED') {
          const [course] = await tx.select().from(courses).where(eq(courses.id, batch.courseId)).limit(1);
          const [centre] = await tx.select().from(centres).where(eq(centres.id, batch.centreId)).limit(1);
          const allCands = await tx
            .select()
            .from(batchCandidates)
            .where(eq(batchCandidates.batchId, batchId));

          const qualifying = allCands.filter((c) => c.qualified);
          const approvedPayload: BatchApprovedPayload = {
            batchId: batch.id,
            batchCode: batch.batchCode,
            courseId: batch.courseId,
            courseCode: course?.code ?? 'UNKNOWN',
            courseName: course?.name ?? 'Unknown Course',
            centreId: batch.centreId,
            centreName: centre?.name ?? 'Unknown Centre',
            district: batch.district,
            ruleVersionId: batch.ruleVersionId ?? '',
            ruleVersion: batch.ruleVersion ?? 1,
            approvedBy: actor.userId,
            approvedAt: now.toISOString(),
            candidates: qualifying.map((c) => ({
              candidateId: c.candidateId,
              name: c.name,
              phone: c.phone,
              rollNumber: c.rollNumber,
              attendance: c.attendance,
              marks: c.marks,
              practicalMarks: c.practicalMarks,
              overridden: c.overridden,
              overrideReason: c.overrideReason,
            })),
          };

          await enqueueOutboxEvent(tx, {
            eventType: EventTypes.BATCH_APPROVED,
            correlationId: req.correlationId!,
            payload: approvedPayload,
          });
        } else if (nextStatus !== batch.status) {
          const eventType =
            nextStatus === 'RETURNED'
              ? EventTypes.BATCH_RETURNED
              : nextStatus === 'REJECTED'
                ? EventTypes.BATCH_REJECTED
                : EventTypes.BATCH_STAGE_ADVANCED;

          const stagePayload: BatchStageEventPayload = {
            batchId: batch.id,
            batchCode: batch.batchCode,
            fromStage: batch.status,
            toStage: nextStatus,
            actorId: actor.userId,
            actorRole: actor.role,
            reason: parsed.data.reason,
          };
          await enqueueOutboxEvent(tx, {
            eventType,
            correlationId: req.correlationId!,
            payload: stagePayload,
          });
        }

        return { batch: updatedBatch, stageChanged: nextStatus !== batch.status };
      });

      if ('error' in result) {
        res.status(result.code!).json({ error: result.error });
        return;
      }
      res.json(result);
    }
  );

  // --- Handovers & Leave ---
  app.post(
    '/api/v1/handovers',
    requireAuth,
    requireRole('DISTRICT_OFFICER', 'STATE_OFFICER'),
    async (req: AuthenticatedRequest, res) => {
      const schema = z.object({
        toOfficerId: z.string().min(1),
        startsAt: z.string().datetime().optional(),
        endsAt: z.string().datetime(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid handover payload', details: parsed.error.flatten() });
        return;
      }

      const [target] = await db
        .select()
        .from(users)
        .where(eq(users.id, parsed.data.toOfficerId))
        .limit(1);
      if (!target || target.role !== 'DISTRICT_OFFICER') {
        res.status(404).json({ error: 'Target district officer not found' });
        return;
      }

      const [handover] = await db
        .insert(officerHandovers)
        .values({
          id: crypto.randomUUID(),
          fromOfficerId: req.user!.userId,
          toOfficerId: target.id,
          district: req.user!.district || target.district || 'Unknown',
          startsAt: parsed.data.startsAt ? new Date(parsed.data.startsAt) : new Date(),
          endsAt: new Date(parsed.data.endsAt),
          active: true,
        })
        .returning();

      res.status(201).json({ handover });
    }
  );

  app.post(
    '/api/v1/handovers/:id/end',
    requireAuth,
    requireRole('DISTRICT_OFFICER', 'STATE_OFFICER'),
    async (req: AuthenticatedRequest, res) => {
      const handoverId = String(req.params.id);
      const [updated] = await db
        .update(officerHandovers)
        .set({ active: false, endsAt: new Date() })
        .where(eq(officerHandovers.id, handoverId))
        .returning();

      if (!updated) {
        res.status(404).json({ error: 'Handover not found' });
        return;
      }
      res.json({ handover: updated });
    }
  );

  app.post(
    '/api/v1/officers/leave',
    requireAuth,
    requireRole('DISTRICT_OFFICER', 'QUALITY_OFFICER', 'STATE_OFFICER'),
    async (req: AuthenticatedRequest, res) => {
      const schema = z.object({ onLeave: z.boolean(), officerId: z.string().optional() });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid leave payload' });
        return;
      }
      const targetId =
        req.user!.role === 'STATE_OFFICER' && parsed.data.officerId
          ? parsed.data.officerId
          : req.user!.userId;

      const [updated] = await db
        .update(users)
        .set({ onLeave: parsed.data.onLeave })
        .where(eq(users.id, targetId))
        .returning({ id: users.id, name: users.name, onLeave: users.onLeave });

      res.json({ officer: updated });
    }
  );

  app.post('/api/v1/sla/check', requireAuth, requireRole('STATE_OFFICER', 'ADMIN'), async (_req, res) => {
    const result = await runSlaCheck(db);
    res.json(result);
  });

  // --- Certificate Cancellation (State Officer) ---
  app.post(
    '/api/v1/certificates/:certificateNumber/cancel',
    requireAuth,
    requireRole('STATE_OFFICER'),
    async (req: AuthenticatedRequest, res) => {
      const schema = z.object({ reason: z.string().min(5) });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Cancellation reason (min 5 chars) is required' });
        return;
      }

      const certNumber = String(req.params.certificateNumber);
      const now = new Date();

      await db.transaction(async (tx) => {
        const payload: CertificateCancelRequestedPayload = {
          certificateNumber: certNumber,
          reason: parsed.data.reason,
          requestedBy: req.user!.userId,
          requestedAt: now.toISOString(),
        };

        await enqueueOutboxEvent(tx, {
          eventType: EventTypes.CERTIFICATE_CANCEL_REQUESTED,
          correlationId: req.correlationId!,
          payload,
        });

        await tx.insert(auditLogs).values({
          id: crypto.randomUUID(),
          entityType: 'CERTIFICATE',
          entityId: certNumber,
          actorId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'CERTIFICATE_CANCEL_REQUESTED',
          details: { reason: parsed.data.reason },
          correlationId: req.correlationId!,
        });
      });

      res.status(202).json({
        message: 'Certificate cancellation requested and queued for issuance & verification propagation',
        certificateNumber: certNumber,
        correlationId: req.correlationId,
      });
    }
  );

  // --- Candidate Correction Requests ---
  app.post(
    '/api/v1/corrections',
    requireAuth,
    requireRole('CANDIDATE', 'CENTRE', 'STATE_OFFICER'),
    async (req: AuthenticatedRequest, res) => {
      const schema = z.object({
        certificateNumber: z.string().min(3),
        candidateId: z.string().optional(),
        currentName: z.string().min(1),
        requestedName: z.string().min(2),
        reason: z.string().min(3),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid correction request', details: parsed.error.flatten() });
        return;
      }

      const candidateId = req.user!.candidateId || parsed.data.candidateId || req.user!.userId;
      const [created] = await db
        .insert(correctionRequests)
        .values({
          id: crypto.randomUUID(),
          certificateNumber: parsed.data.certificateNumber,
          candidateId,
          currentName: parsed.data.currentName,
          requestedName: parsed.data.requestedName,
          reason: parsed.data.reason,
          status: 'PENDING',
        })
        .returning();

      res.status(201).json({ correctionRequest: created });
    }
  );

  app.get('/api/v1/corrections', requireAuth, async (req: AuthenticatedRequest, res) => {
    const rows = await db.select().from(correctionRequests).orderBy(desc(correctionRequests.createdAt));
    if (req.user!.role === 'CANDIDATE') {
      const cid = req.user!.candidateId || req.user!.userId;
      res.json({ corrections: rows.filter((r) => r.candidateId === cid) });
      return;
    }
    res.json({ corrections: rows });
  });

  app.post(
    '/api/v1/corrections/:id/decide',
    requireAuth,
    requireRole('STATE_OFFICER'),
    async (req: AuthenticatedRequest, res) => {
      const schema = z.object({
        decision: z.enum(['APPROVE', 'REJECT']),
        reason: z.string().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid correction decision' });
        return;
      }

      const id = String(req.params.id);
      const result = await db.transaction(async (tx) => {
        const [reqRow] = await tx
          .select()
          .from(correctionRequests)
          .where(eq(correctionRequests.id, id))
          .for('update');

        if (!reqRow) return { error: 'Correction request not found', code: 404 as const };
        if (reqRow.status !== 'PENDING') {
          return { error: `Correction request already ${reqRow.status}`, code: 409 as const };
        }

        const now = new Date();
        const newStatus = parsed.data.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
        const [updated] = await tx
          .update(correctionRequests)
          .set({
            status: newStatus,
            reviewedBy: req.user!.userId,
            reviewReason: parsed.data.reason ?? null,
            reviewedAt: now,
          })
          .where(eq(correctionRequests.id, id))
          .returning();

        if (newStatus === 'APPROVED') {
          const payload: CertificateCorrectionApprovedPayload = {
            correctionRequestId: updated.id,
            oldCertificateNumber: updated.certificateNumber,
            candidateId: updated.candidateId,
            correctedName: updated.requestedName,
            reason: updated.reason,
            approvedBy: req.user!.userId,
            approvedAt: now.toISOString(),
          };

          await enqueueOutboxEvent(tx, {
            eventType: EventTypes.CERTIFICATE_CORRECTION_APPROVED,
            correlationId: req.correlationId!,
            payload,
          });
        }

        await tx.insert(auditLogs).values({
          id: crypto.randomUUID(),
          entityType: 'CORRECTION',
          entityId: updated.id,
          actorId: req.user!.userId,
          actorRole: req.user!.role,
          action: `CORRECTION_${newStatus}`,
          details: { certificateNumber: updated.certificateNumber, requestedName: updated.requestedName },
          correlationId: req.correlationId!,
        });

        return { correctionRequest: updated };
      });

      if ('error' in result) {
        res.status(result.code!).json({ error: result.error });
        return;
      }
      res.json(result);
    }
  );

  app.get('/api/v1/audit', requireAuth, requireRole('STATE_OFFICER', 'ADMIN'), async (_req, res) => {
    const logs = await db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(200);
    res.json({ auditLogs: logs });
  });

  return app;
}
