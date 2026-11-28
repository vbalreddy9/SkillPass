import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  district: text('district'),
  centreId: text('centre_id'),
  candidateId: text('candidate_id'),
  onLeave: boolean('on_leave').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const centres = pgTable('centres', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  district: text('district').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const courses = pgTable('courses', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const courseRuleVersions = pgTable(
  'course_rule_versions',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id),
    version: integer('version').notNull(),
    minAttendance: integer('min_attendance').notNull(),
    minMarks: integer('min_marks').notNull(),
    requiresPractical: boolean('requires_practical').notNull().default(false),
    minPracticalMarks: integer('min_practical_marks'),
    largeBatchThreshold: integer('large_batch_threshold').notNull().default(50),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('course_rule_version_idx').on(t.courseId, t.version)]
);

export const batches = pgTable('batches', {
  id: text('id').primaryKey(),
  batchCode: text('batch_code').notNull().unique(),
  courseId: text('course_id')
    .notNull()
    .references(() => courses.id),
  centreId: text('centre_id')
    .notNull()
    .references(() => centres.id),
  district: text('district').notNull(),
  ruleVersionId: text('rule_version_id').references(() => courseRuleVersions.id),
  ruleVersion: integer('rule_version'),
  status: text('status').notNull().default('DRAFT'),
  version: integer('version').notNull().default(1),
  assignedOfficerId: text('assigned_officer_id'),
  slaDeadline: timestamp('sla_deadline', { withTimezone: true }),
  escalatedAt: timestamp('escalated_at', { withTimezone: true }),
  returnReason: text('return_reason'),
  submittedAt: timestamp('submitted_at', { withTimezone: true }),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const batchCandidates = pgTable(
  'batch_candidates',
  {
    id: text('id').primaryKey(),
    batchId: text('batch_id')
      .notNull()
      .references(() => batches.id, { onDelete: 'cascade' }),
    candidateId: text('candidate_id').notNull(),
    rollNumber: text('roll_number').notNull(),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    attendance: integer('attendance').notNull(),
    marks: integer('marks').notNull(),
    practicalMarks: integer('practical_marks'),
    qualified: boolean('qualified').notNull().default(false),
    evaluationReason: text('evaluation_reason').notNull().default('Pending evaluation'),
    ruleVersion: integer('rule_version'),
    overridden: boolean('overridden').notNull().default(false),
    overrideReason: text('override_reason'),
    overriddenBy: text('overridden_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('batch_candidate_roll_idx').on(t.batchId, t.rollNumber)]
);

export const batchApprovals = pgTable(
  'batch_approvals',
  {
    id: text('id').primaryKey(),
    batchId: text('batch_id')
      .notNull()
      .references(() => batches.id, { onDelete: 'cascade' }),
    stage: text('stage').notNull(),
    officerId: text('officer_id').notNull(),
    actedOnBehalfOf: text('acted_on_behalf_of'),
    decision: text('decision').notNull(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('batch_stage_officer_idx').on(t.batchId, t.stage, t.officerId)]
);

export const officerHandovers = pgTable('officer_handovers', {
  id: text('id').primaryKey(),
  fromOfficerId: text('from_officer_id').notNull(),
  toOfficerId: text('to_officer_id').notNull(),
  district: text('district').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const correctionRequests = pgTable('correction_requests', {
  id: text('id').primaryKey(),
  certificateNumber: text('certificate_number').notNull(),
  candidateId: text('candidate_id').notNull(),
  batchId: text('batch_id'),
  currentName: text('current_name').notNull(),
  requestedName: text('requested_name').notNull(),
  reason: text('reason').notNull(),
  status: text('status').notNull().default('PENDING'),
  reviewedBy: text('reviewed_by'),
  reviewReason: text('review_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
});

export const auditLogs = pgTable('audit_logs', {
  id: text('id').primaryKey(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  actorId: text('actor_id').notNull(),
  actorRole: text('actor_role').notNull(),
  action: text('action').notNull(),
  details: jsonb('details').notNull(),
  correlationId: text('correlation_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const outboxEvents = pgTable('outbox_events', {
  id: text('id').primaryKey(),
  eventId: text('event_id').notNull().unique(),
  eventType: text('event_type').notNull(),
  correlationId: text('correlation_id').notNull(),
  payload: jsonb('payload').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
});
