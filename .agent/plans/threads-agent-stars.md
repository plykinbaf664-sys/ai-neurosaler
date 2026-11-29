# Threads Agent in Telegram Stars

## Goal and scope

Buyers can open the Threads Agent offer from the existing Telegram welcome, accept versioned terms and buy the private HTML manual using Telegram Stars. A confirmed buyer can recover access after a delivery failure. The configured administrator can receive sale notifications and issue refunds. Preserve AI-map, video, library, conversation state, handoff and broadcasts. This implementation excludes deployment, live purchases and remote schema or storage writes.

The same buyer can optionally pay through the approved Tribute Mini App product. Browser card checkout uses the provider's separate external link. The signed provider webhook writes the Tribute purchase and refund to the same entitlement ledger with its own payment identifiers.

The two internal chooser buttons open one payment path per buyer. Selecting a payment method and issuing a quote run under the same buyer lock. Valid external or already approved payments remain recordable for reconciliation.

## Current behavior and system map

The authenticated Telegram webhook routes commands and callbacks to admin, AI map, audit, library and dialogue. The library owns the main menu. There is no payment ledger. Payment service updates enter before text parsing, then use a service-role-only Supabase transaction for owner, invoice and charge state. The existing user events record the commercial funnel. Existing visuals cache a product-specific cover.

## Sequence and data

1. Add the next migration with immutable invoice quotes, exclusive buyer approval, a charge ledger and durable delivery, notice and refund claims. Retain Telegram charge identity and versioned terms acceptance.
2. Install the SHA-pinned asset locally and use private Supabase Storage for redeployable delivery. Require a functioning database, asset, webhook secret and configured merchant terms, price, support and admin before invoicing and approval.
3. Route Telegram commerce without changing conversation state. The authenticated successful payment is authoritative for the snapshotted invoice and can settle after release settings change.
4. Verify migration permissions/invariants, webhook behavior, file integrity and existing suites. Record operational setup and recovery in the rollout doc.

## Verification and rollout

| Outcome | Evidence |
| --- | --- |
| One buyer approval across invoice retries and concurrent checkouts | PostgreSQL migration check and webhook fixtures |
| Durable settlement and recovery after failures | Migration and webhook fixtures |
| Private asset, isolated refunds and existing routes | Webhook tests, lint, type checking and build |

AI text providers are unchanged. The existing image capability uses a stable visual cache key. Telegram document and admin notice delivery use independent claims because Telegram sends and database writes do not share a transaction. Further delivery after an ambiguous pre-checkout remains blocked until the transaction is reconciled. See [rollout](../../docs/THREADS_AGENT_STARS.md) for deployment gates and recovery.

## Result

The isolated PostgreSQL check exercised both webhook routes, migration repeatability and role permissions, pre-checkout exclusivity, signed Tribute receipts, provider-specific refunds, browser buyer re-entry and automatic recovery after an interrupted delivery claim. The AI-map and library regressions passed. Deployment, live provider configuration and client payments await a separately authorized rollout.
