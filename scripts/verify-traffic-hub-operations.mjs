import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";

const token = () => "th1_" + randomBytes(32).toString("base64url");
const digest = (key) => createHash("sha256").update(key).digest();
const evidence = (code, quote) => ({ code, quote });
const verified = (platform, id) => ({ platform, id, verificationRef: "synthetic-provider-proof" });
const observation = (eventId, subjectId, patch = {}) => ({
  schemaVersion: 1, eventId, subjectId, channel: "web",
  observedAt: "2026-12-20T10:20:30.000Z", evidenceUrl: "https://example.test/observations/" + eventId,
  signals: [evidence("consulting_need", "Can you help us redesign sales handoff?")], verified: [], ...patch,
});

export async function checkTrafficOperations(owner, traffic, connectionString) {
  const ingest = await import("../app/api/traffic/v1/observations/route.ts");
  const operations = await import("../app/api/traffic/v1/operations/route.ts");
  const cron = await import("../app/api/cron/traffic-hub/route.ts");
  const prior = Object.fromEntries(["TRAFFIC_POSTGRES_URL", "TRAFFIC_WORKER_ENABLED", "CRON_SECRET"]
    .map(name => [name, process.env[name]]));
  process.env.TRAFFIC_POSTGRES_URL = connectionString;
  process.env.TRAFFIC_WORKER_ENABLED = "0";
  process.env.CRON_SECRET = randomBytes(32).toString("hex");

  const alpha = token();
  const beta = token();
  const reader = token();
  const operator = token();
  const secondOperator = token();
  const credentials = [
    [alpha, "alpha-worker", "ingest", "alpha", ["telegram", "vk"], true],
    [beta, "beta-worker", "ingest", "beta", ["telegram", "vk"], false],
    [reader, "ops-reader", "read", null, [], false],
    [operator, "ops-owner", "operate", null, [], false],
    [secondOperator, "ops-other", "operate", null, [], false],
  ];
  for (const [key, actor, scope, source, platforms, mayAssertPermission] of credentials) {
    await owner.query(`
      insert into public.traffic_credentials(token_digest,actor,scope,source,verified_platforms,may_assert_permission)
      values($1,$2,$3,$4,$5,$6)
    `, [digest(key), actor, scope, source, platforms, mayAssertPermission]);
  }

  async function request(handler, path, key, status, body, extra = {}) {
    const response = await handler(new Request("https://example.test" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(key ? { authorization: "Bearer " + key } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const content = await response.json();
    assert.equal(response.status, status, JSON.stringify(content));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return content;
  }
  const intake = (key, body, status = 200, headers) => request(
    ingest.POST, "/api/traffic/v1/observations", key, status, body, headers);
  const read = (key = reader, status = 200, params = "") => request(
    operations.GET, "/api/traffic/v1/operations" + params, key, status);
  const work = (status = 200, key = process.env.CRON_SECRET) => request(
    cron.GET, "/api/cron/traffic-hub", key, status);
  const operate = (key, candidateId, action, status = 200, fields = {}) => request(
    operations.POST, "/api/traffic/v1/operations", key, status, { candidateId, action, commandId: randomUUID(), ...fields });
  const row = async (adapter, eventId) => (await owner.query(`
    select e.candidate_id,e.payload,o.actor,j.status,j.attempts
    from public.traffic_events e join public.traffic_observations o using(adapter,event_id)
    left join public.traffic_jobs j using(adapter,event_id) where o.source=$1 and e.event_id=$2
  `, [adapter, eventId])).rows[0];
  const candidate = async (adapter, eventId) => (await row(adapter, eventId)).candidate_id;
  const details = (id) => read(reader, 200, "?candidateId=" + id);
  const claim = (id) => operate(operator, id, "claim");
  const crm = (id, source, eventId, status = 200) => operate(operator, id, "prepare_crm", status, { source, eventId });
  const outreach = (id, source, eventId, status = 200) => operate(operator, id, "prepare_outreach", status, { source, eventId });

  try {
    const crmRowsBefore = (await owner.query("select count(*)::int as count from public.leads")).rows[0].count;
    await assert.rejects(traffic.query("select * from public.traffic_credentials"), { code: "42501" });
    await assert.rejects(traffic.query("select public.traffic_authorize(null,null)"), { code: "42501" });
    await assert.rejects(traffic.query("update public.traffic_events set payload = '{}'"), { code: "42501" });
    await assert.rejects(traffic.query("select * from public.leads"), { code: "42501" });
    await intake(undefined, observation("missing-key", "x"), 401);
    await intake(token(), observation("unknown-key", "x"), 401);
    await intake(reader, observation("wrong-scope", "x"), 403);
    await read(alpha, 403);
    await read(operator, 403);
    await operate(reader, randomUUID(), "claim", 403);
    await work(401, reader);
    await work(503);
    process.env.TRAFFIC_WORKER_ENABLED = "1";
    await intake(alpha, { events: [] }, 400);
    await intake(alpha, { events: Array.from({ length: 26 }, (_, i) => observation("too-many-" + i, "x")) }, 400);
    await intake(alpha, observation("too-large", "x"), 413, { "content-length": "131073" });
    await intake(alpha, { payload: "a".repeat(131072) }, 413);
    await intake(alpha, observation("content-type", "x"), 415, { "content-type": "text/plain" });
    await intake(alpha, { events: [observation("invalid-batch", "x"), observation("invalid-date", "x", {
      observedAt: "2026-02-30T10:20:30.000Z",
    })] }, 400);
    assert.equal(await row("alpha", "invalid-batch"), undefined);

    const anchor = observation("anchor", "local-shared", {
      channel: "telegram", verified: [verified("telegram", "t-001")],
      signals: [
        evidence("consulting_need", "We need to qualify sales requests"),
        evidence("request_contact", "I would like to speak to someone"),
        evidence("contact_permission", "Please contact me on this Telegram account"),
      ],
    });
    const bridge = observation("bridge", "beta-linked", {
      channel: "vk", observedAt: "2026-12-01T10:20:30.000Z",
      verified: [verified("telegram", "t-001"), verified("vk", "v-001")],
      signals: [evidence("education_need", "I want to learn pipeline reporting")],
    });
    const accepted = await intake(alpha, anchor);
    assert.deepEqual(accepted.results, [{ eventId: "anchor", status: "accepted", replayed: false }]);
    assert.deepEqual((await intake(alpha, anchor)).results, [{ eventId: "anchor", status: "accepted", replayed: true }]);
    const mixed = await intake(beta, { events: [bridge, observation("local-only", "local-shared"),
      observation("partner", "partner", { signals: [evidence("partnership_offer", "We want to co-host an event")] }),
      observation("unclear", "unclear", { signals: [] }),
      observation("education", "academy", { signals: [evidence("education_need", "I want a reporting class")] }),
    ] });
    assert.ok(mixed.results.every(item => item.status === "accepted"));
    const linked = await candidate("alpha", "anchor");
    assert.equal((await traffic.query("select id from public.traffic_candidates where id=$1", [linked])).rowCount, 0);
    assert.equal((await traffic.query("select adapter from public.traffic_events where adapter=chr(31) || 'observations:alpha'")).rowCount, 0);
    assert.equal((await traffic.query("select public.traffic_stop_candidate_v1($1) as stopped", [linked])).rows[0].stopped, false);
    assert.equal(await candidate("beta", "bridge"), linked);
    assert.notEqual(await candidate("beta", "local-only"), linked);
    await intake(alpha, observation("vk-return", "alpha-vk", {
      channel: "vk", verified: [verified("vk", "v-001")],
    }));
    assert.equal(await candidate("alpha", "vk-return"), linked);

    // A lost worker connection rolls back the claim and its outcome together.
    const discarded = await traffic.connect();
    try {
      await discarded.query("begin");
      assert.equal((await discarded.query("select public.traffic_process_observation() as status")).rows[0].status, "done");
    } finally {
      discarded.release(true);
    }
    assert.equal((await row("alpha", "anchor")).status, "pending");
    const processing = await Promise.all([work(), work()]);
    assert.equal(processing.reduce((sum, item) => sum + item.done, 0), 7);
    assert.equal((await row("alpha", "anchor")).attempts, 1);
    assert.equal((await owner.query(
      "select count(*)::int as count from public.traffic_jobs where kind='qualify' and attempts=1 and status='done'"
    )).rows[0].count, 7);
    const qualified = await details(linked);
    assert.equal(qualified.firstSource, "alpha");
    assert.equal(new Date(qualified.firstObservedAt).toISOString(), anchor.observedAt);
    assert.equal(qualified.direction, "both");
    assert.equal(qualified.qualification.role, "lead");
    assert.equal(qualified.qualification.priority, "high");
    assert.deepEqual(qualified.qualification.needs, ["consulting_need", "education_need"]);
    assert.equal(qualified.qualification.nextAction, "review_both");
    assert.equal(qualified.preparationGate, "qualified");
    assert.equal(qualified.qualification.proposal.route, "both");
    assert.equal(qualified.qualification.proposal.outreach.eventId, "anchor");
    assert.equal(qualified.qualification.proposal.outreach.source, "alpha");
    assert.equal(qualified.qualification.proposal.externalActionsEnabled, false);
    assert.equal(qualified.owner, null);
    assert.equal(qualified.observations.find(item => item.eventId === "bridge").evidence.channel, "vk");
    assert.equal(qualified.observations.find(item => item.eventId === "bridge").actor, "beta-worker");
    assert.equal(qualified.observations.find(item => item.eventId === "bridge").source, "beta");
    assert.equal((await details(await candidate("beta", "education"))).qualification.direction, "education");
    const localOnly = await candidate("beta", "local-only");
    const local = await details(localOnly);
    assert.equal(local.qualification.direction, "consulting");
    assert.equal(local.qualification.proposal.crm, null);
    assert.equal((await details(await candidate("beta", "partner"))).qualification.role, "partner");
    const unclear = await details(await candidate("beta", "unclear"));
    assert.equal(unclear.direction, "unknown");
    assert.equal(unclear.exceptions[0].code, "insufficient_evidence");
    assert.ok((await read()).recentCandidates.some(item => item.candidateId === linked));

    await claim(localOnly);
    assert.equal((await crm(localOnly, "beta", "local-only", 409)).status, "verified_identity_required");
    assert.equal((await outreach(linked, "alpha", "anchor", 409)).status, "owner_required");
    const reusableId = randomUUID();
    assert.equal((await operate(operator, linked, "claim", 200, { commandId: reusableId })).status, "claimed");
    assert.equal((await operate(operator, linked, "claim", 200, { commandId: reusableId })).replayed, true);
    assert.equal((await operate(operator, linked, "suppress", 409, { commandId: reusableId })).status, "command_conflict");
    assert.equal((await operate(secondOperator, linked, "claim", 409)).status, "owned_by_another_actor");
    await operate(operator, linked, "send_now", 400);
    assert.equal((await outreach(linked, "beta", "bridge", 409)).status, "confirmed_contact_permission_required");
    assert.equal((await crm(linked, "alpha", "anchor")).status, "prepared");
    assert.equal((await outreach(linked, "alpha", "anchor")).status, "prepared");
    assert.equal((await outreach(linked, "alpha", "anchor")).status, "already_recorded");
    assert.equal((await operate(operator, linked, "pause")).status, "paused");
    const paused = await details(linked);
    assert.equal(paused.suppressed, false);
    assert.equal(paused.preparationGate, "paused");
    assert.equal(paused.qualification.proposal, null);
    assert.equal((await read()).recentCandidates.find(item => item.candidateId === linked).nextAction, "paused");
    assert.equal((await outreach(linked, "alpha", "anchor", 409)).status, "candidate_paused");
    assert.equal((await operate(operator, linked, "resume")).status, "resumed");
    assert.equal((await outreach(linked, "alpha", "anchor")).status, "prepared");

    const firstConflict = await intake(alpha, { events: [
      { ...anchor, signals: [evidence("education_need", "Different document")] }, observation("independent", "free"),
    ] }, 409);
    assert.deepEqual(firstConflict.results.map(item => item.status), ["conflict", "accepted"]);
    assert.deepEqual((await row("alpha", "anchor")).payload, anchor);
    assert.equal((await details(linked)).exceptions.find(item => item.code === "event_conflict").details.actor, "alpha-worker");
    assert.equal((await details(linked)).preparations.find(item => item.kind === "outreach").status, "cancelled");

    // Concurrent first reports of one verified account agree on one candidate.
    await Promise.all([
      intake(alpha, observation("race-a", "race-x", { verified: [verified("telegram", "t-race")] })),
      intake(beta, observation("race-b", "race-y", { verified: [verified("telegram", "t-race")] })),
    ]);
    const race = await candidate("alpha", "race-a");
    assert.equal(await candidate("beta", "race-b"), race);
    const contested = await intake(beta, observation("ambiguous", "new-contested", {
      verified: [verified("telegram", "t-race"), verified("telegram", "t-001")],
    }));
    assert.equal(contested.results[0].reason, "identity_conflict");
    const quarantined = await candidate("beta", "ambiguous");
    assert.notEqual(quarantined, linked);
    assert.notEqual(quarantined, race);
    assert.equal((await row("beta", "ambiguous")).status, null);
    assert.equal((await intake(beta, observation("unauthorized", "outside", {
      verified: [verified("untrusted", "same-handle")],
    }))).results[0].reason, "verification_not_authorized");

    const legacy = {
      schemaVersion: 1, adapter: "legacy-fixture", eventId: "overlap",
      identity: { platform: "telegram", externalId: "legacy-nonverified" }, source: "legacy-fixture",
      direction: "education", observedAt: anchor.observedAt, evidenceUrl: anchor.evidenceUrl,
    };
    const legacyId = (await traffic.query("select public.traffic_ingest_v1($1) as result", [legacy])).rows[0].result.candidateId;

    // The legacy and authenticated APIs may share a public source label and event ID.
    const oldPrefix = {
      ...legacy, adapter: "observations:alpha", eventId: "namespace-collision",
      identity: { platform: "telegram", externalId: "legacy-namespace" },
    };
    const legacyPrefixId = (await traffic.query("select public.traffic_ingest_v1($1) as result", [oldPrefix])).rows[0].result.candidateId;
    assert.equal((await traffic.query("select payload from public.traffic_events where adapter=$1 and event_id=$2",
      [oldPrefix.adapter, oldPrefix.eventId])).rows[0].payload.adapter, oldPrefix.adapter);
    const namespaced = observation(oldPrefix.eventId, "new-namespace");
    const sibling = observation("namespace-sibling", "new-sibling");
    const incoming = await intake(alpha, { events: [namespaced, sibling] });
    assert.deepEqual(incoming.results.map(item => item.status), ["accepted", "accepted"]);
    assert.deepEqual((await row("alpha", namespaced.eventId)).payload, namespaced);
    assert.deepEqual((await row("alpha", sibling.eventId)).payload, sibling);
    assert.notEqual(await candidate("alpha", namespaced.eventId), legacyPrefixId);
    await assert.rejects(traffic.query("select public.traffic_ingest_v1($1)", [{
      ...oldPrefix, adapter: String.fromCharCode(31) + oldPrefix.adapter,
    }]), { code: "22023" });

    assert.equal((await intake(alpha, observation("legacy-overlap", "legacy", {
      verified: [verified("telegram", "legacy-nonverified")],
    }))).results[0].reason, "legacy_identity_overlap");
    assert.notEqual(await candidate("alpha", "legacy-overlap"), legacyId);
    await read(reader, 404, "?candidateId=" + legacyId);
    await assert.rejects(traffic.query("select public.traffic_ingest_v1($1)", [{
      ...legacy, eventId: "certified-overlap", identity: { platform: "telegram", externalId: "t-001" },
    }]), { code: "22023" });

    await intake(alpha, observation("optout", "local-shared", {
      channel: "telegram", signals: [evidence("do_not_contact", "Do not contact me on this account")],
    }));
    assert.equal((await details(linked)).suppressed, true);
    const suppressed = await details(linked);
    assert.equal(suppressed.preparationGate, "suppressed");
    assert.ok(suppressed.commands.some(item => item.actor === "ops-owner" && item.action === "prepare_outreach"));
    assert.equal((await operate(operator, linked, "resume", 409)).status, "candidate_suppressed");
    assert.equal((await intake(beta, observation("blocked-later", "beta-linked"))).results[0].status, "suppressed");
    assert.equal((await row("beta", "blocked-later")).status, "blocked");

    const gateAnchor = observation("gate-anchor", "gate-case", {
      verified: [verified("telegram", "t-gate")],
    });
    await intake(alpha, gateAnchor);
    const gated = await candidate("alpha", gateAnchor.eventId);
    await claim(gated);
    assert.equal((await read()).recentCandidates.some(item => item.candidateId === gated), false);
    await work();
    assert.equal((await crm(gated, "alpha", gateAnchor.eventId)).status, "prepared");

    const nextClean = observation("gate-clean", "gate-case");
    await intake(alpha, nextClean);
    let gatedDetail = await details(gated);
    assert.equal(gatedDetail.preparationGate, "qualification_pending");
    assert.equal(gatedDetail.qualification.proposal, null);
    assert.equal(gatedDetail.preparations[0].status, "cancelled");
    assert.equal((await crm(gated, "alpha", gateAnchor.eventId, 409)).status, "qualification_pending");
    assert.equal((await read()).recentCandidates.find(item => item.candidateId === gated).nextAction, "qualification_pending");
    await work();
    gatedDetail = await details(gated);
    assert.equal(gatedDetail.preparationGate, "qualified");
    assert.equal(gatedDetail.qualification.proposal.crm.eventId, gateAnchor.eventId);
    assert.equal((await crm(gated, "alpha", gateAnchor.eventId)).status, "prepared");

    await intake(alpha, observation("gate-contradiction", "gate-case", {
      signals: [evidence("partnership_offer", "This is a partnership proposal")],
    }));
    gatedDetail = await details(gated);
    assert.equal(gatedDetail.qualification.proposal, null);
    assert.equal(gatedDetail.preparations[0].status, "cancelled");
    assert.equal((await crm(gated, "alpha", gateAnchor.eventId, 409)).status, "qualification_pending");
    await work();
    gatedDetail = await details(gated);
    assert.equal(gatedDetail.preparationGate, "exception_hold");
    assert.equal(gatedDetail.qualification.proposal, null);
    assert.equal(gatedDetail.exceptions[0].code, "conflicting_roles");
    assert.equal((await crm(gated, "alpha", gateAnchor.eventId, 409)).status, "exception_hold");

    const racedStop = observation("stop-race", "stop-race", {
      verified: [verified("telegram", "suppression-race")],
    });
    await intake(alpha, racedStop);
    const stopRaceId = await candidate("alpha", racedStop.eventId);
    await Promise.all([
      work(),
      operate(operator, stopRaceId, "suppress"),
      intake(beta, observation("stop-race-b", "stop-race-other", {
        verified: [verified("telegram", "suppression-race")],
      })),
    ]);
    await work();
    assert.equal((await details(stopRaceId)).suppressed, true);
    assert.equal(await candidate("beta", "stop-race-b"), stopRaceId);
    assert.ok(["blocked", "done"].includes((await row("beta", "stop-race-b")).status));

    await intake(alpha, observation("retry-job", "recover"));
    await intake(alpha, observation("terminal-job", "never-recover"));
    await owner.query(`
      create function public.synthetic_traffic_failure() returns trigger language plpgsql as $$
      begin
        if new.event_id in ('retry-job','terminal-job') and new.qualification is not null then
          raise exception 'synthetic worker failure';
        end if;
        return new;
      end $$;
      create trigger synthetic_traffic_failure before update on public.traffic_observations
       for each row execute function public.synthetic_traffic_failure()
    `);
    try {
      assert.equal((await work()).retry, 2);
      assert.equal((await row("alpha", "retry-job")).attempts, 1);
      assert.equal((await work()).retry, 0);
      for (let attempt = 2; attempt <= 5; attempt++) {
        await owner.query("update public.traffic_observations set available_at=now() where event_id='terminal-job'");
        const retry = await work();
        assert.equal(retry.health, attempt === 5 ? "critical" : "degraded");
      }
      assert.equal((await row("alpha", "terminal-job")).status, "failed");
      const terminal = await details(await candidate("alpha", "terminal-job"));
      assert.equal(terminal.exceptions[0].details.attempts, 5);
      assert.equal(terminal.exceptions[0].code, "worker_exhausted");
    } finally {
      await owner.query("drop trigger synthetic_traffic_failure on public.traffic_observations; drop function public.synthetic_traffic_failure()");
    }
    await owner.query("update public.traffic_observations set available_at=now() where event_id='retry-job'");
    assert.equal((await work()).done, 1);
    assert.equal((await row("alpha", "retry-job")).attempts, 2);

    await owner.query("update public.traffic_credentials set revoked_at=now() where token_digest=$1", [digest(alpha)]);
    await intake(alpha, anchor, 401);
    await intake(beta, bridge);
    await owner.query("update public.traffic_credentials set revoked_at=now() where token_digest=$1", [digest(secondOperator)]);
    await operate(secondOperator, linked, "suppress", 401);
    const health = await read();
    assert.equal(health.outboundEnabled, false);
    assert.ok(health.criticalExceptions >= 5);
    assert.equal(health.queue.pending, 0);
    assert.equal(health.queue.failed, 1);
    assert.ok(health.queue.processedLast24h > 0);
    assert.equal((await owner.query("select count(*)::int as count from public.leads")).rows[0].count, crmRowsBefore);
    console.log("PASS Traffic Hub v1 HTTP, scopes, cross-source and cross-platform qualification, replay, conflicts, concurrent workers, retry, suppression and disabled outbound");
  } finally {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
