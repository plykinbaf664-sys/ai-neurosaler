# Admin broadcast

Historical implementation record: minute-cron delivery was superseded by `.agent/plans/broadcast-push-queue.md` (migration 018 / native Vercel Queues). Use `docs/BROADCASTS.md` for current rollout.

## Goal
Private admin menu accepts a post, prepares a visual preview, and queues delivery only after an explicit callback confirmation.

## Current behavior / system map
Webhook → telegram-admin → storage adapters / Telegram. Visuals already use the OpenAI image capability and the project's editorial style. Existing authenticated cron routes process reminders; there is no shared broadcast queue. Admin lead export is capped at 500 and must not be used as the recipient source.

## Scope and invariants
Add a small durable queue with CAS draft revisions, globally serialized batches, Telegram retry_after handling, permanent delivery exclusions and admin totals. Preserve all lead stages, learning state, AI-map state, rewards and identity checks. No production sends during verification.

## Approach / data
Migration 017 adds broadcast jobs, recipient receipts and blocked-recipient records, protected by RLS and service-role-only RPCs. Extend both existing storage adapters. New module owns preparation/admin actions and worker. Reuse visuals and Telegram transports. A dedicated authenticated cron invokes one bounded batch; scheduler must be enabled on deployment.

## AI / external effects
Formatting is deterministic and preserves wording. Image generation uses the existing provider with broadcast text and visual style. Preview uploads once and stores Telegram file_id. Image failures permit text-only confirmation. A revision-bound callback prevents stale previews and duplicate confirmations. A job lease reserves a batch; only a recipient immediately about to be sent becomes processing. In-flight deliveries are not automatically retried after uncertain network errors or an expired worker: count as failed to avoid duplicate posts. Untouched recipients remain pending and resume. Only explicit 429 responses are retried.

## Verification matrix
Tests: authorization, normal admin text routing, edit/regenerate/cancel, image failure, stale buttons, duplicate webhooks/confirmations, all-user snapshot beyond 500, exclusions, concurrent worker claims, crash recovery, rate limits, isolated recipient errors, counters/events, Supabase/local parity. Run existing tests, lint and build. Exercise migrations in isolated PostgreSQL if available.

## Rollout / limitations
Apply 017 after existing migrations; configure CRON_SECRET and a scheduler invoking /api/cron/broadcasts every minute. Existing image settings apply. Local adapter remains single-process development storage. No live deployment/provider/sends performed by tests.

## Progress
- [x] Inspect current behavior and scope
- [x] Implement
- [x] Verify
- [x] Record results

## Result
Implemented the admin composition/preview/confirmation flow, existing-provider image generation,
text fallback, persistent queue and bounded worker in both storage adapters. Added migration 017,
private-admin authorization, revision-based CAS, a per-recipient in-flight phase, partial-photo cursor,
429 cooldown, blocked-recipient persistence, totals, optional existing-admin events and 30-day job cleanup.

Final verification: all 90 repository tests passed (14 broadcast tests), ESLint passed, Next.js production
build including TypeScript passed, and git diff --check passed. The new verification script exercised the
actual Supabase adapter against isolated PGlite PostgreSQL with 503 recipients and repeatable migration 017;
the existing journey/migration verification also passed with all migrations applied. The image provider and
Telegram were mocked; no live image requests, user sends, production migrations or deployment were performed.

Rollout remains explicit: apply 017 before deploying; production must use Supabase and an authenticated
minute scheduler for /api/cron/broadcasts. The existing daily Vercel configuration is unchanged. Network
ambiguity may count a delivered message as failed; uncertain in-flight delivery is never automatically retried.
Untouched recipients survive worker termination. Events use the existing admin lead when present and do not
create one; the job itself always stores totals. Operator and test instructions are in docs/BROADCASTS.md.
