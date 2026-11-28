import { pgTable, text, integer, timestamp, jsonb } from 'drizzle-orm/pg-core';

export const certificates = pgTable('certificates', {
  id: text('id').primaryKey(),
  certificateNumber: text('certificate_number').notNull().unique(),
  candidateId: text('candidate_id').notNull(),
  candidateName: text('candidate_name').notNull(),
  phone: text('phone').notNull(),
  batchId: text('batch_id').notNull(),
  courseId: text('course_id').notNull(),
  courseCode: text('course_code').notNull(),
  courseName: text('course_name').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  status: text('status').notNull().default('VALID'),
  replacesCertNumber: text('replaces_cert_number'),
  replacedByCertNumber: text('replaced_by_cert_number'),
  cancelReason: text('cancel_reason'),
  pdfPath: text('pdf_path').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const deliveryJobs = pgTable('delivery_jobs', {
  id: text('id').primaryKey(),
  certificateId: text('certificate_id')
    .notNull()
    .references(() => certificates.id),
  certificateNumber: text('certificate_number').notNull(),
  candidateId: text('candidate_id').notNull(),
  phone: text('phone').notNull(),
  channel: text('channel').notNull().default('WHATSAPP'),
  status: text('status').notNull().default('PENDING'),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(3),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  providerMessageId: text('provider_message_id'),
  lastError: text('last_error'),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const processedEvents = pgTable('processed_events', {
  eventId: text('event_id').primaryKey(),
  eventType: text('event_type').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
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
