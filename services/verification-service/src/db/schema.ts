import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  serial,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const verifiedCertificates = pgTable('verified_certificates', {
  certificateNumber: text('certificate_number').primaryKey(),
  candidateName: text('candidate_name').notNull(),
  courseCode: text('course_code').notNull(),
  courseName: text('course_name').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  status: text('status').notNull(), // VALID | CANCELLED | REPLACED
  replacesCertNumber: text('replaces_cert_number'),
  replacedByCertNumber: text('replaced_by_cert_number'),
  cancelReason: text('cancel_reason'),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const verificationEventLog = pgTable('verification_event_log', {
  seq: serial('seq').primaryKey(),
  eventId: text('event_id').notNull().unique(),
  eventType: text('event_type').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  payload: jsonb('payload').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
});

export const partnerPortals = pgTable('partner_portals', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  apiKeyHash: text('api_key_hash').notNull().unique(),
  webhookUrl: text('webhook_url').notNull(),
  webhookSecret: text('webhook_secret').notNull(),
  rateLimitPerMinute: integer('rate_limit_per_minute').notNull().default(60),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const partnerVerifications = pgTable(
  'partner_verifications',
  {
    id: text('id').primaryKey(),
    partnerId: text('partner_id')
      .notNull()
      .references(() => partnerPortals.id),
    certificateNumber: text('certificate_number').notNull(),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('partner_cert_idx').on(t.partnerId, t.certificateNumber)]
);

export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: text('id').primaryKey(),
  partnerId: text('partner_id')
    .notNull()
    .references(() => partnerPortals.id),
  certificateNumber: text('certificate_number').notNull(),
  eventType: text('event_type').notNull(),
  webhookUrl: text('webhook_url').notNull(),
  webhookSecret: text('webhook_secret').notNull(),
  payload: jsonb('payload').notNull(),
  status: text('status').notNull().default('PENDING'),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(20),
  lastError: text('last_error'),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
