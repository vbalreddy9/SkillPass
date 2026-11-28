# SkillPass — Certificate Issuance & Verification Platform

> **Depth over breadth:** This implementation prioritizes the **core distributed systems invariants**—atomic validation, versioned rule snapshots, concurrency-safe multi-stage approvals, transactional outbox, crash-safe idempotent issuance, WhatsApp-to-SMS fallback, isolated high-availability verification, durable signed webhooks, and event-log projection rebuilds—over visual polish.

---

## 1. Requirements Note & Clarifications

The programme office brief left several operational details open. Below are the concrete engineering requirements we derived:

| Ambiguity in Brief | Decision Made | Rationale |
|---|---|---|
| *"Big batches need extra scrutiny"* | Configurable per-course rule field `largeBatchThreshold` (default `50` candidates). | Avoids hardcoding; State Office can tune it per course without code changes. |
| *"A district decision needs more than one officer to agree"* | `DISTRICT_REVIEW` requires **2 distinct active district officers** to `APPROVE` before advancing. A single `REJECT` or `RETURN` halts/returns immediately. | Prevents unilateral approval while keeping rejection fast. |
| *"Files sitting with an officer for days"* | Each review stage sets a `48h` `slaDeadline`. A background SLA worker checks overdue batches or officers marked `onLeave`, reassigns to an active district colleague if available, or escalates to `STATE_OFFICER`. | Ensures no batch sits silently in a queue. |
| *"Every partner portal that checked it is notified"* | `verification-service` records `(partnerId, certificateNumber)` on every bulk check and dispatches signed webhooks **only to portals that previously checked** the cancelled/replaced certificate. | Avoids broadcasting irrelevant cancellations to all 50 portals. |
| *"A stranger getting hold of someone else's certificate or personal details"* | Public verification (`GET /api/v1/verify/:certificateNumber`) returns only verification status, candidate name, course, and issue date—**never** phone, roll number, marks, or PDF download. PDF downloads require `CANDIDATE` (owner) or `STATE_OFFICER` JWT. | Balances employer verification with candidate PII protection. |

---

## 2. Architecture & Service Boundaries

SkillPass is split into **5 independently deployable services**, each owning its own PostgreSQL database (no shared DB tables across services):

```mermaid
flowchart LR
  Web["React + Vite UI (5173)"] --> Batch["batch-approval-service (4001)"]
  Web --> Issuance["issuance-service (4002)"]
  Web --> Verify["verification-service (4003)"]
  Web --> Realtime["realtime-service (4004)"]

  Batch --> DB1[("Postgres: skillpass_core")]
  Issuance --> DB2[("Postgres: skillpass_issuance")]
  Verify --> DB3[("Postgres: skillpass_verify")]
  Verify --> Redis[("Redis Cache & Rate Limiter")]

  Batch -- "Outbox -> AMQP" --> RMQ[["RabbitMQ (skillpass.events)"]]
  Issuance -- "Outbox -> AMQP" --> RMQ
  RMQ --> Issuance
  RMQ --> Verify
  RMQ --> Realtime

  Issuance --> Mock["mock-providers-service (4005)"]
  Verify -- "Signed Webhooks" --> Mock
```

### Why These Boundaries?
1. **`batch-approval-service` (`skillpass_core`)**: Owns courses, versioned rules, batches, candidates, multi-stage approvals, handovers, SLA escalation, and correction requests. Writes domain events to a **Transactional Outbox** in the same DB transaction as state mutations.
2. **`issuance-service` (`skillpass_issuance`)**: Owns certificates, PDF/QR generation, and WhatsApp/SMS delivery jobs. Isolated so slow PDF rendering or flaky messaging providers never block officer approvals.
3. **`verification-service` (`skillpass_verify` + Redis)**: Owns the public & partner verification read-model, append-only `verification_event_log`, Redis cache + per-partner rate limiter, and durable webhook outbox. **Completely decoupled from approvals and issuance**—if both crash or RabbitMQ is down, verification continues serving from Postgres + Redis.
4. **`realtime-service`**: Subscribes to `#` on RabbitMQ, maintains an in-memory trace buffer by `correlationId`, and streams live updates to the UI over Server-Sent Events (SSE).
5. **`mock-providers-service`**: Stand-in for WhatsApp Business API, SMS Gateway, and Partner Webhook receivers with runtime chaos toggles (`OK`, `FAIL`, `TIMEOUT`, `OFFLINE`).

---

## 3. Event Catalogue

All events share a versioned envelope (`eventId`, `eventType`, `version`, `occurredAt`, `correlationId`, `producer`, `payload`) routed via RabbitMQ topic exchange `skillpass.events` (with DLX `skillpass.dlx`):

- `course.rule_version_created` — State Office publishes a new immutable rule version.
- `batch.submitted` — Training centre submits a batch; rule version is snapshotted.
- `batch.stage_advanced` / `batch.returned` / `batch.rejected` — Approval state transitions.
- `batch.approved` — State Office grants final approval; triggers certificate issuance.
- `sla.escalated` — SLA worker reassigns or escalates a stalled batch.
- `certificate.issued` — Issuance service minted a certificate + PDF; updates verification store.
- `certificate.cancel_requested` — State Office cancels a certificate; triggers issuance & verification updates.
- `certificate.cancelled` — Issuance marked certificate `CANCELLED`; verification invalidates cache & queues partner webhooks.
- `certificate.correction_approved` — State Office approved a name fix.
- `certificate.replaced` — Issuance atomically replaced old cert with new cert (`REPLACED` -> `VALID`); verification updates chain & queues partner webhooks.
- `delivery.updated` — WhatsApp delivery / SMS fallback status update.

---

## 4. Key Technical Decisions

- **Message Broker: RabbitMQ (`amqplib`)** — Chosen over Redis Pub/Sub (no durability/acks) and Kafka (heavy operational footprint for local Compose). RabbitMQ provides durable topic exchanges, manual `ack`/`nack`, publisher confirms, and dead-letter queues (`*.dlq`) out of the box.
- **Transactional Outbox + Idempotent Consumers** — Both `batch-approval-service` and `issuance-service` persist events in `outbox_events` inside the same ACID transaction as domain state changes. Consumers record `event_id` in `processed_events` (or `verification_event_log`), ensuring zero lost events and safe at-least-once delivery.
- **Concurrency & Uniqueness at the Database Layer** —
  - Batch decisions lock the batch row with `SELECT ... FOR UPDATE`, enforce `UNIQUE(batch_id, stage, officer_id)`, and increment `version`. Concurrent district approvals serialize cleanly and advance the stage **once**.
  - Certificates enforce `UNIQUE(course_id, candidate_id) WHERE status = 'VALID'` (partial unique index) so a candidate can never hold two valid certificates for the same course.
- **Rebuildable Verification Store** — `verification-service` stores every incoming certificate event in `verification_event_log`. Calling `POST /api/v1/admin/rebuild` truncates `verified_certificates`, flushes Redis, and replays the log to reconstruct identical state.

---

## 5. Local Setup & Running Tests

### Run the Full System (Single Command)
Prerequisites: Docker & Docker Compose.
```bash
git clone <repo-url>
cd skillpass
docker compose up --build
```
Services start with automatic migrations and demo seed data:
- **Web UI**: http://localhost:5173
- **RabbitMQ Management**: http://localhost:15672 (`skillpass` / `skillpass_secret`)
- **Demo Accounts** (password: `password123`):
  - `centre@skillpass.gov.in` (Training Centre)
  - `district1@skillpass.gov.in`, `district2@skillpass.gov.in` (District Officers)
  - `quality@skillpass.gov.in` (Quality Officer)
  - `state@skillpass.gov.in` (State Officer)
  - `candidate@skillpass.gov.in` (Candidate)
- **Demo Partner API Keys**: `partner_key_naukri_demo`, `partner_key_skillconnect_demo`

### Stop One Service to Test Resilience
```bash
docker compose stop batch-approval-service
# Public verification (http://localhost:4003/api/v1/verify/<certNo>) and Partner Bulk API continue working!
docker compose start batch-approval-service
```

### Run Automated Tests (No Docker Required)
Tests run against real PostgreSQL semantics via `@electric-sql/pglite` (in-process WASM Postgres) and prove all 11 Moments + all "Things that must never happen":
```bash
npm install
npm test
```

---

## 6. AI Usage & Self-Awareness

- **AI Usage**: Used an AI coding assistant to scaffold the monorepo, Drizzle schemas, Express route boilerplate, Vitest suite, and documentation. Every state transition, SQL constraint, outbox/idempotency flow, and test assertion was reviewed and verified against the brief's 11 moments and failure invariants.
- **Known Limitations & Next Steps**:
  1. `realtime-service` keeps event traces in an in-memory ring buffer (last 1,000 events); in production this should be backed by Redis Streams or ClickHouse/Postgres.
  2. Certificate PDFs are stored on a local Docker volume; production requires S3-compatible object storage with pre-signed URLs (see [DEPLOYMENT.md](./DEPLOYMENT.md)).
  3. Authentication uses seeded demo accounts with SHA-256 password hashing for simplicity; production should use Argon2id + OIDC/SSO for government officers.
