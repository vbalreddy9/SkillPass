export const EVENT_EXCHANGE = 'skillpass.events';
export const EVENT_DLX = 'skillpass.dlx';

export const EventTypes = {
  BATCH_SUBMITTED: 'batch.submitted',
  BATCH_STAGE_ADVANCED: 'batch.stage_advanced',
  BATCH_RETURNED: 'batch.returned',
  BATCH_REJECTED: 'batch.rejected',
  BATCH_APPROVED: 'batch.approved',
  SLA_ESCALATED: 'sla.escalated',
  RULE_VERSION_CREATED: 'course.rule_version_created',
  CERTIFICATE_ISSUED: 'certificate.issued',
  CERTIFICATE_CANCEL_REQUESTED: 'certificate.cancel_requested',
  CERTIFICATE_CANCELLED: 'certificate.cancelled',
  CERTIFICATE_CORRECTION_APPROVED: 'certificate.correction_approved',
  CERTIFICATE_REPLACED: 'certificate.replaced',
  DELIVERY_UPDATED: 'delivery.updated',
} as const;

export type EventType = (typeof EventTypes)[keyof typeof EventTypes];

export interface SkillPassEvent<T = unknown> {
  eventId: string;
  eventType: EventType | string;
  version: number;
  occurredAt: string;
  correlationId: string;
  causationId?: string;
  producer: string;
  payload: T;
}

export interface QualifyingCandidateEventItem {
  candidateId: string;
  name: string;
  phone: string;
  rollNumber: string;
  attendance: number;
  marks: number;
  practicalMarks: number | null;
  overridden: boolean;
  overrideReason: string | null;
}

export interface BatchApprovedPayload {
  batchId: string;
  batchCode: string;
  courseId: string;
  courseCode: string;
  courseName: string;
  centreId: string;
  centreName: string;
  district: string;
  ruleVersionId: string;
  ruleVersion: number;
  approvedBy: string;
  approvedAt: string;
  candidates: QualifyingCandidateEventItem[];
}

export interface CertificateIssuedPayload {
  certificateId: string;
  certificateNumber: string;
  candidateId: string;
  candidateName: string;
  courseId: string;
  courseCode: string;
  courseName: string;
  batchId: string;
  ruleVersion: number;
  status: 'VALID';
  issuedAt: string;
  replacesCertificateNumber?: string | null;
}

export interface CertificateCancelRequestedPayload {
  certificateNumber: string;
  reason: string;
  requestedBy: string;
  requestedAt: string;
}

export interface CertificateCancelledPayload {
  certificateId: string;
  certificateNumber: string;
  candidateId: string;
  courseId: string;
  reason: string;
  cancelledBy: string;
  cancelledAt: string;
}

export interface CertificateCorrectionApprovedPayload {
  correctionRequestId: string;
  oldCertificateNumber: string;
  candidateId: string;
  correctedName: string;
  reason: string;
  approvedBy: string;
  approvedAt: string;
}

export interface CertificateReplacedPayload {
  oldCertificateNumber: string;
  newCertificateNumber: string;
  newCertificateId: string;
  candidateId: string;
  candidateName: string;
  courseId: string;
  courseCode: string;
  courseName: string;
  batchId: string;
  ruleVersion: number;
  reason: string;
  replacedAt: string;
}

export interface DeliveryUpdatedPayload {
  certificateNumber: string;
  candidateId: string;
  channel: 'WHATSAPP' | 'SMS';
  status: 'PENDING' | 'SENT' | 'DELIVERED' | 'FAILED' | 'FALLBACK_SMS';
  attempt: number;
  providerMessageId?: string;
  error?: string;
  updatedAt: string;
}

export interface BatchStageEventPayload {
  batchId: string;
  batchCode: string;
  fromStage: string;
  toStage: string;
  actorId: string;
  actorRole: string;
  reason?: string;
}

export interface SlaEscalatedPayload {
  batchId: string;
  batchCode: string;
  stage: string;
  district: string;
  previousOfficerId?: string | null;
  reassignedToOfficerId?: string | null;
  escalatedToState: boolean;
  reason: string;
}
