# Traffic Hub v1

Traffic Hub runs in the existing Next.js server. It uses the native PostgreSQL Traffic Hub connection and migration 021. This contract covers synthetic and authorized sources. Credential issuance, deployment, external CRM writes, notifications, and outreach require separate operational approval.

## Credentials

Provision each source with its own `ingest` credential. A source is fixed by the credential. The request supplies the observation channel separately. The migrator provisions credentials in `public.traffic_credentials` with a stable non-secret actor label, one scope, and SHA-256 of the complete opaque token. Generate 32 random bytes and encode them as unpadded base64url after the `th1_` prefix. Give the raw token to the source via its secret store. Audit and backup contain only the digest, actor and credential ID. Treat encrypted snapshots and credential digests as sensitive.

For a source, grant `verified_platforms` only for platforms on which it can establish control of the exact stable provider account identifier. Grant `may_assert_permission` only to sources that can capture express contact permission for the specific verified channel. Keep names, display handles, similarity, and unverified account references out of `verified`. Use separate `read` and `operate` credentials for operators. An operator may have both credentials with the same actor label. Rotation creates a new key for that actor. Revocation sets `revoked_at` on the old key and takes effect on subsequent requests, including replays. The server never accepts an actor or credential scope from the request body.

All requests use `Authorization: Bearer th1_…`. POST requests use `Content-Type: application/json`. Responses are private and use `Cache-Control: no-store`.

## Ingest

POST `/api/traffic/v1/observations` accepts one observation or `{"events":[...]}`. A request may contain 1–25 observations and at most 128 KiB (UTF-8). Every observation uses the following fields. An adapter should assign a stable event ID before attempting delivery.

```json
{
  "schemaVersion": 1,
  "eventId": "form-observation-781",
  "channel": "telegram",
  "subjectId": "connector-account-28",
  "observedAt": "2026-12-20T10:20:30.000Z",
  "evidenceUrl": "https://example.test/evidence/781",
  "signals": [
    { "code": "consulting_need", "quote": "We need help reviewing our sales handoff." },
    { "code": "contact_permission", "quote": "Please contact me on this Telegram account." }
  ],
  "verified": [
    { "platform": "telegram", "id": "example-provider-account-id", "verificationRef": "synthetic-proof-781" }
  ]
}
```

Use a lowercase slug for channel and platform, a canonical UTC timestamp with milliseconds, and an HTTPS evidence reference without a query or fragment. `subjectId` is a stable source-local account identifier. Supply the customer or partner's exact relevant excerpts where possible and minimize personal information. The allowed signal codes are `consulting_need`, `education_need`, `partnership_offer`, `request_contact`, `contact_permission` and `do_not_contact`. Quotes up to 500 characters support those claims. Use empty arrays for missing signals or verified identifiers. Up to 12 signals and four explicit verified identifiers are accepted per observation. The server stores the evidence exactly as submitted and does not fetch the URL or send data to an AI provider.

Malformed observations reject the entire batch with 400. Results are listed in input order. An accepted observation starts background work, `suppressed` keeps evidence without scheduling outbound work, and `exception` preserves the evidence for review. Exact replays on the same source and event ID return the original receipt with `replayed: true`. A changed replay returns 409 with all item results. Valid siblings still commit and the changed observation is audited alongside the original. 401 indicates missing, unknown or revoked credentials. 403 indicates the wrong scope. 413 indicates an oversized request and 415 indicates the wrong content type. Retry 503 on delivery failure with the original event IDs and contents.

Platform claims with a valid verification grant can link independent sources and platforms. A claim that conflicts with another established identity is quarantined and holds the affected candidates for review. Migration 020 IDs have no verification provenance. A trusted claim overlapping one of those IDs creates a quarantined case rather than adopting the old mapping. First attribution means the source and observed timestamp attached to the first accepted candidate record. An older timestamp on a later event stays visible in its evidence.

## Background work and operator use

Set `TRAFFIC_POSTGRES_URL` on the server. The cron endpoint, GET `/api/cron/traffic-hub`, uses the existing `CRON_SECRET` and requires `TRAFFIC_WORKER_ENABLED=1`. The checked-in Vercel schedule is daily at 12:30 UTC. An authorized host scheduler may invoke the same endpoint more frequently to meet a shorter qualification target. Each invocation handles up to 50 jobs within a 20-second processing budget. The database atomically processes one observation per statement. A broken connection rolls back unfinished work. A handled database error retries with backoff and records a critical exception after five failed attempts. Observe queue age and failed counts when setting cadence and capacity.

The worker derives Consulting, Education, Both or Unknown from explicit need signals. It routes leads and partners separately, records reason codes, and ranks an explicit contact request higher for leads. Missing evidence and contradictory lead/partner evidence create exceptions. The candidate detail connects the classification to the original evidence. A clean qualified lead can automatically receive a route proposal with evidence references for internal CRM and outreach preparation. CRM readiness requires a verified/authorized subject. Outreach readiness additionally requires explicit permission from an authorized source for that verified channel. Every proposal records that external actions are disabled. New evidence cancels active preparations and blocks readiness while qualification is pending, including retry delays. A clean completed qualification restores proposal visibility automatically when the candidate has no other hold. Pause, suppression, and open or identity-contested exceptions also gate preparation.

GET `/api/traffic/v1/operations` requires a read credential. It returns queue health, a bounded digest of candidates with qualification summaries ordered by the last qualification or operator state update, and open exceptions with critical items first. GET with `?candidateId=<uuid>` returns first attribution, classification, proposal, observation excerpts, exception details, the current preparation gate, recent operator actions and existing preparations. Evidence and exception records can contain sensitive content. Read credentials should be restricted to operators authorized to inspect it.

POST to the same path requires an operate credential and accepts `commandId`, `candidateId` and `action`. Both IDs are UUIDs. Retry a command with its original ID and payload. A changed request with the same actor and command ID returns a conflict.

| Action | Additional fields | Behavior |
| --- | --- | --- |
| `claim` | | Assigns an unowned case to the credential's actor. |
| `pause`, `resume` | | The owner pauses or resumes internal preparation. Pausing cancels active preparation. |
| `suppress` | | Records durable opt-out and blocks pending work and preparation. An explicit `do_not_contact` observation also suppresses the candidate. |
| `acknowledge_exception` | `exceptionId`, `reason` | Records operator acknowledgment. It cannot resolve or merge a contested identity. |
| `prepare_crm`, `prepare_outreach` | `source`, `eventId` | The owner confirms a specific qualifying observation and records internal preparation when evidence, ownership, qualification, pause, suppression and exception guards allow it. |

Apply SQL 021 and reapply the native ACL before running the feature. Recovery includes all seven additional tables, including revocations, jobs' associated observation metadata, exceptions, and preparation audit. The snapshot loader recognizes inventories through 019, 020, and 021. A newer snapshot requires an equally new target schema. Applying a post-restore migration remains a separate change.
