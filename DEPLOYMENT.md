# SkillPass Production Deployment Plan

Target workload:
- **200,000** registered users, **~20,000** daily active users
- **Peak (Results Day):** **~800 batches approved in 1 hour** (~60,000 PDFs generated + ~60,000 WhatsApp/SMS messages delivered in 1 hour = ~17/sec sustained, ~50–100/sec burst)
- **Partner API:** **~50 portals**, up to **2,000,000 verification lookups/day** (~23 avg/sec, bursting to **300–500 req/sec**)

---

## 1. Production Architecture Diagram

```mermaid
flowchart TB
  Users["Users & Public Verifiers"] --> CDN["Cloudflare CDN / WAF"]
  Portals["50 Partner Job Portals"] --> CDN
  CDN --> ALB["Application Load Balancer"]

  ALB --> Web["Static Web (S3 + CloudFront)"]
  ALB --> Batch["batch-approval-service (2-4 ECS Tasks)"]
  ALB --> IssuanceAPI["issuance-api (2 ECS Tasks)"]
  ALB --> Verify["verification-service (4-12 ECS Tasks, Autoscale)"]
  ALB --> Realtime["realtime-service (2 ECS Tasks)"]

  Batch --> PGCore[("RDS PostgreSQL: core (Primary + Read Replica)")]
  IssuanceAPI --> PGIss[("RDS PostgreSQL: issuance")]
  Verify --> PGVer[("RDS PostgreSQL: verify + Read Replica")]
  Verify --> Redis[("ElastiCache Redis Cluster")]

  Batch -- "Outbox" --> RMQ[["Amazon MQ (RabbitMQ Cluster)"]]
  IssuanceAPI -- "Outbox" --> RMQ
  RMQ --> Workers["issuance-workers (4-20 ECS Tasks, Queue-Scaled)"]
  Workers --> PGIss
  Workers --> S3[("S3 Bucket: Certificate PDFs")]
  Workers --> Providers["WhatsApp BSP & SMS Gateway"]
  Verify --> WebhookWorkers["webhook-workers (2-6 Tasks)"]
  WebhookWorkers --> Portals
```

---

## 2. Hosting & Component Placement

| Component | Hosting Choice | Why |
|---|---|---|
| **Web Frontend** | S3 + CloudFront | Zero server cost, global edge caching, instant static scaling. |
| **Core Services (`batch`, `issuance`, `verification`, `realtime`)** | AWS ECS Fargate (or EKS) | Containerized Node.js services with independent autoscaling, zero OS patching, and strict network/IAM isolation. |
| **Databases (3 logical DBs)** | Amazon RDS PostgreSQL (Multi-AZ) | ACID transactions, `FOR UPDATE` row locks, partial unique indexes, automated backups, and Multi-AZ failover. |
| **Cache & Rate Limiter** | Amazon ElastiCache (Redis Cluster) | Sub-millisecond verification caching and atomic sliding-window rate limiting per partner key. |
| **Message Broker** | Amazon MQ for RabbitMQ (Active/Standby) | Managed durable topic exchanges, DLQs, and publisher confirms without managing Erlang clusters. |
| **Certificate PDFs** | Amazon S3 (Private Bucket + SSE-KMS) | Durable, cheap object storage; `issuance-service` issues short-lived (60s) pre-signed URLs after JWT ownership check. |

---

## 3. Scaling & Peak Results-Day Bottlenecks

- **What scales horizontally:**
  - `verification-service` scales on CPU/RPS (4 → 12+ tasks). With >90% Redis cache hit rate on results day, 500 req/sec is trivial.
  - `issuance-workers` scale on **RabbitMQ queue depth** (KEDA / CloudWatch Alarm on `issuance-service.events` queue).
  - **60,000 PDFs + messages in 1 hour (~17/sec):** Each `pdfkit` + `qrcode` render takes ~35ms CPU. A single Node.js worker handles ~25 PDFs/sec; **10 worker tasks** comfortably clear 60,000 PDFs in **<10 minutes** with headroom for retries.
- **Primary bottlenecks & backlog clearing:**
  1. **External WhatsApp/SMS provider rate limits** (typically 50–100 msg/sec): `delivery_jobs` decouples PDF generation from provider delivery. Workers use bounded concurrency + token-bucket throttling so provider 429s never stall PDF generation; backlog drains smoothly via `next_retry_at`.
  2. **RDS Connection Limits:** Use **RDS Proxy** (PgBouncer) in front of PostgreSQL so 20+ autoscaled worker tasks share pooled DB connections.

---

## 4. Failure Handling Matrix

| Failure Scenario | System Behavior & Recovery |
|---|---|
| **Service Crash (`batch` / `issuance`)** | Unacked RabbitMQ messages are redelivered; `issuance-service` skips already-created certificates (`certificate_number` unique check) and finishes the batch with zero duplicates. |
| **RabbitMQ Broker Outage** | `outbox_events` rows accumulate safely in `skillpass_core` and `skillpass_issuance` Postgres DBs. When RabbitMQ recovers, outbox relays drain the backlog in causal order. Verification continues unaffected. |
| **Redis Restart / Eviction** | `RedisCacheStore` catches connection errors and falls back to `skillpass_verify` Postgres (read replica). Rate limiter fails open briefly to avoid blocking legitimate portals. |
| **WhatsApp Outage** | After `maxAttempts=3` with backoff, `delivery_jobs` automatically transitions to `FALLBACK_SMS` and sends via SMS with idempotency key `<certNo>:SMS`. |
| **SMS Outage** | Job stays in `FAILED` with exponential backoff (`next_retry_at`); alerts fire if DLQ/failed count exceeds threshold; drains automatically on recovery. |
| **Partner Webhook Down for 24h** | `webhook_deliveries` retries with capped exponential backoff (up to 15 min intervals) for 20+ attempts. Partner receives signed `X-SkillPass-Signature` webhook once online. |
| **Slow Database** | Statement timeouts (`5s`) prevent worker pileups; `verification-service` serves cached lookups from Redis; read traffic routes to RDS Read Replica. |

---

## 5. Partner API Protection

- **Authentication:** 256-bit random API keys (`X-API-Key`), stored as SHA-256 hashes in `partner_portals`. Keys can be rotated or deactivated instantly.
- **Rate Limiting & Isolation:** Per-partner Redis sliding window (`ratelimit:partner:<id>`). Exceeding the quota returns `429 Too Many Requests` + `Retry-After` and **never** degrades other portals or public verification.
- **Abuse Prevention:** Strict `max(1000)` array limit on bulk verify, WAF IP-rate limits on public `/verify/:id` to prevent scraping, and zero PII in public responses.

---

## 6. Certificate File Storage & Access Control

- PDFs are stored in a **private S3 bucket** (`s3://skillpass-certs-prod/<year>/<course>/<certNumber>.pdf`) with Block Public Access enabled and KMS encryption.
- `issuance-service` never proxies large files at scale; after verifying the caller's JWT (`CANDIDATE` owning `candidateId` or `STATE_OFFICER`), it returns a **60-second pre-signed S3 URL**.

---

## 7. Monitoring & Alerting

- **Structured Logs + Correlation IDs:** Every HTTP request and RabbitMQ event carries `correlationId` (`X-Correlation-Id`), shipped to CloudWatch / OpenSearch.
- **Key Alerts:**
  - `RabbitMQ DLQ Depth > 0` (Page on-call immediately)
  - `Outbox Lag > 60s` (Relay stuck or broker down)
  - `Verification p99 Latency > 250ms` or `5xx Rate > 0.5%`
  - `WhatsApp Fallback Rate > 20%` (Provider degradation)
  - `SLA Escalations > 10/hour` (District bottleneck)

---

## 8. Estimated Monthly Cost (AWS ap-south-1) & Trade-offs

| Resource | Spec | Est. Monthly Cost (USD) |
|---|---|---|
| ECS Fargate (API + Workers) | ~12 vCPU / 24 GB avg across services | ~$320 |
| RDS PostgreSQL (Multi-AZ + Replica) | 2x `db.t4g.medium` + 200 GB gp3 | ~$240 |
| ElastiCache Redis | `cache.t4g.small` (Primary + Replica) | ~$45 |
| Amazon MQ (RabbitMQ) | `mq.m5.large` Active/Standby | ~$180 |
| S3 + CloudFront + ALB + Logs | 500 GB storage, 2M API reqs/day | ~$95 |
| **Total** | | **~$880 / month** |

**Trade-off:** Using 3 logical databases on a single Multi-AZ RDS cluster saves ~$350/month vs. 3 separate RDS instances while preserving strict schema/ownership boundaries. If `verification-service` load grows 10x, its database can be split onto a dedicated RDS instance with zero code changes.
