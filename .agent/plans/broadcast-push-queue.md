# Broadcast push queue

## Goal
Preserve admin creation, images and confirmation while delivering independently of minute cron, with persistent progress and automatic continuation/recovery.

## Evidence / choice
Current code has Supabase/local job receipts and an authenticated cron worker, no background service. Vercel Queues SDK 0.11.0 provides native private push consumers, delayed messages, publish idempotency and redelivery across function/deployment failures. Official docs list Beta availability on all plans. The app already runs Next 16 on Node; no permanent server or workflow compiler is needed. Account-specific availability has not been verified.

## Scope / invariants
Keep the image layer and creation UI unchanged. Separate draft phase from delivery status. Delivery statuses: pending, processing, completed, failed, cancelled. Add created/started/finished timestamps and progress cursor. Extend both existing adapters. Migration 018 upgrades 017 without rewriting history or touching user flow state.

## Execution / durability
Confirmation snapshots recipients then awaits only durable publish (never sends recipients in webhook). Each private queue invocation runs one bounded, globally serialized batch, persists per-recipient outcomes and cursor, publishes revision-keyed continuation, then acknowledges. A crash before continuation publication leaves the current message unacknowledged; redelivery republishes the current revision. Old/duplicate messages cannot resend settled recipients. Telegram 429 uses delayed push continuation; no polling. Only in-flight uncertain sends fail closed; unattempted recipients resume.

Queue publication failure is visible and retryable in the admin status UI. Repeated confirmation recovers the DB/publish gap using idempotency keys. No unprotected self-fetch, in-memory timer worker or fire-and-forget promise substitutes for a durable queue.

## Verification
Preserve existing tests. Test producer failure, duplicate publish, continuation, durable redelivery after restart/lease expiry, crash after commit before publish, delayed 429, bounded concurrency, progress/timestamps/statuses and final notification. Use actual SDK callback route with mocked transport and isolated PostgreSQL adapter integration. Lint/build and full suite. Do not make production sends or migrations for tests.

## Rollout
Apply 018 after 017, deploy with the queue trigger, use Supabase in production and supported Node >=22. No broadcast cron required. Verify Queues availability and one isolated smoke job on the actual deployment before calling production verified. Queue retention is finite (configure seven days); document outage limits.

## Progress
- [x] Inspect and research official deployment support
- [x] Explain replacement and affected files
- [x] Implement
- [x] Verify
- [x] Record result and rollout

## Result
Replaced the broadcast cron endpoint with a private native Vercel Queues consumer and revision-keyed
continuations. Confirmation waits only for durable publish and the launch acknowledgment. Batches remain
bounded and globally leased; recipient receipts, partial-photo cursor, blocked recipients and exclusions
remain authoritative. Added required five delivery statuses, separate draft phase, cursor, lifecycle dates,
failure/resume and an independently retryable completion notification. Images and user learning flows are
unchanged. Production uses Node 24, Supabase and the queue trigger; no broadcast polling cron exists.

Verification passed: all 98 repository tests (22 broadcast tests), ESLint, production Next build including
TypeScript, git diff --check. Tests exercise the actual @vercel/queue send/callback SDK with intercepted HTTP,
duplicate delivery, failed continuation publication, module restart, expired leases, delayed Telegram 429,
notification retry and webhook confirmation before any recipient sends. The migration integration passed
against isolated PostgreSQL/PGlite through the actual Supabase adapter: legacy 017 rows upgraded, 018
repeatable, 503 recipients, cursor/timestamps, failures/resume, RPC permissions/RLS and counters. Existing
journey/migration verification passed with 018 included.

No production database migration, deployment, queue publication or live Telegram/image send was performed.
Rollout: apply 018 after 017 and deploy the configured trigger; verify account-specific Queues access and
an isolated smoke task. Existing cron-era confirmed jobs need one initial resume from /admin. Native Queues
is Beta on all plans per official docs; deletion of the pinned deployment or outages past seven-day retention
require manual resume. Uncertain recipient delivery fails closed to avoid automatic duplicates. A rare crash
after sending the final admin summary but before saving notified_at may repeat only that summary.
