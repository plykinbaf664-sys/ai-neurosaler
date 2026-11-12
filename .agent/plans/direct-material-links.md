# Direct material links

## Goal and evidence
Every material button in Telegram and Mini App must contain the current Telegraph URL from
`library_materials.url`. The user specifically reported the sales-audit material opening the
application domain. All six live catalogue URLs match the seed and their Telegraph articles
were read on 2026-11-12 via Agent Reach (direct DNS requests are unavailable here).

## Scope and invariants
Change link generation in library Telegram cards, journey data and completion receipts.
Preserve legacy signed routes for existing messages, explicit completion, dynamic totals,
idempotent rewards and Mini App authentication. No schema, provider or production data changes.
New direct clicks no longer produce `material_link_clicked` events; presenting a Telegram
card already records opened state. Reading alone must never complete a material.

## Steps and verification
- [x] Inspect live catalogue, article contents and all link generation sites.
- [x] Use catalogue URLs directly, including the next-material link on completion receipts.
- [x] Cover every active material in Telegram/Mini App regression tests; preserve legacy redirects.
- [x] Strengthen the read-only link checker to reject unrelated titles and empty article pages.
- [x] Run relevant regressions, lint and production build; record deployment requirements.

## Rollout
Application deployment required. Existing messages retain their embedded old URLs; their signed
open endpoint already resolves the current catalogue destination. New material cards must be
opened after deployment to receive direct Telegraph URLs. No test messages or progress writes
will be issued against production.

## Results (2026-11-12)
63 focused tests passed: Telegram/Mini App URLs for the full active catalogue; signed legacy
open/next routes; direct-page redirects; completion receipt article/next URLs; existing AI-map,
completion/rewards, prediction ball and authentication behavior; semantic checker failures.
TypeScript checking and the final ESLint run passed.
Production build was attempted twice, including outside the sandbox: both failed downloading
Google Geist/Geist Mono fonts from fonts.gstatic.com. No unrelated font changes were made.
The new checker reports network failures as unverified and never treats them as successes.

Read-only live inspection: six active Supabase URLs match the local seed. All six Telegraph
articles were read through Agent Reach's web/Jina channel and match the expected topic.
Calendar resolves to Alexander Plykin's AI-diagnostics booking page; gift resolves to a Yandex
video named «Как экономить время на контенте.webm» (video content not watched).
App journey/library, Telegram SDK, bot deep link and share page returned 200; unsigned legacy
library endpoints returned 401 in the initial live run; a later parallel check timed out even
on those hosts. Checker concurrency is now limited to three to avoid exhausting DNS workers.
Two image-host links inside the design article resolve to
Postimages pages IMG 1996 / IMG 1995; only page metadata was checked, not visual content.
No production messages, CRM/progress/reward writes, migrations or deployment were performed.
