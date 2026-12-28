import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { runEngagement } from "./revenue-engagement.mjs";

export async function checkRevenueEngagement(owner, traffic, connectionString) {
  const engagement = await import("../app/api/traffic/v1/engagement/route.ts");
  const observations = await import("../app/api/traffic/v1/observations/route.ts");
  const operations = await import("../app/api/traffic/v1/operations/route.ts");
  const original = process.env.TRAFFIC_POSTGRES_URL;
  process.env.TRAFFIC_POSTGRES_URL = connectionString;

  async function issue(actor, scope, source = null, platforms = []) {
    const key = "th1_" + randomBytes(32).toString("base64url");
    await owner.query(`
      insert into public.traffic_credentials (token_digest,actor,scope,source,verified_platforms,may_assert_permission)
      values ($1,$2,$3,$4,$5,$6)
    `, [createHash("sha256").update(key).digest(), actor, scope, source, platforms, scope === "ingest"]);
    return key;
  }
  const secretary = await issue("test-secretary", "engagement_secretary");
  const sales = await issue("test-sales", "engagement_sales");
  const otherSales = await issue("test-other-sales", "engagement_sales");
  const operator = await issue("test-owner", "engagement_owner");
  const otherOwner = await issue("test-other-owner", "engagement_owner");
  const tracker = await issue("test-tracker", "engagement_tracker");
  const trafficReader = await issue("test-traffic-reader", "read");
  const trafficOperator = await issue("test-traffic-operator", "operate");
  const observer = await issue("test-engagement-observer", "ingest", "stage-four", ["telegram", "vk"]);
  const unverifiedObserver = await issue("test-engagement-unverified", "ingest", "stage-four-unverified", ["vk"]);

  const main = "996000123456789012";
  const held = "9960002";
  const late = "9960003";
  const blocked = "9960004";
  const other = "9960005";
  const failure = "9960006";
  const linkedOpt = "9960007";
  const startTime = "2026-01-01T13:34:00.000Z";
  const { rows: [profile] } = await owner.query(`
    update public.expert_profile set brand_name = 'Synthetic brand', core_positioning = 'Synthetic positioning'
    where is_active returning id
  `);
  const { rows: [offer, inactive] } = await owner.query(`
    insert into public.expert_offers(expert_profile_id,title,price_text,is_active)
    values ($1,'Synthetic active','10 credits',true),($1,'Synthetic inactive','20 credits',false) returning id
  `, [profile.id]);
  const { rows: [lead] } = await owner.query(`
    insert into public.leads(telegram_user_id,telegram_chat_id) values ($1,$1) returning id
  `, [main]);

  function makeRequest(path, key, body) {
    return new Request("https://example.test" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(key ? { authorization: "Bearer " + key } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function request(handler, path, key, body, status) {
    const response = await handler(makeRequest(path, key, body));
    assert.equal(response.headers.get("cache-control"), "no-store");
    const result = await response.json();
    if (status !== undefined) assert.equal(response.status, status, JSON.stringify(result));
    return { status: response.status, result };
  }
  const endpoint = "/api/traffic/v1/engagement";
  const view = async (key, name, status = 200) => (await request(engagement.GET, endpoint + "?view=" + name, key, undefined, status)).result;
  const caseView = (telegramId, key = secretary, status = 200) => view(key, "case&telegramId=" + telegramId, status);
  const post = (key, body, status) => request(engagement.POST, endpoint, key, body, status);
  const command = (telegramId, action, expectedRevision, fields = {}) => ({
    telegramId, action, commandId: randomUUID(), ...(expectedRevision === undefined ? {} : { expectedRevision }), ...fields,
  });
  const doAction = async (key, telegramId, action, expectedRevision, fields = {}, status = 200) =>
    (await post(key, command(telegramId, action, expectedRevision, fields), status)).result;
  const inbound = (telegramId, occurredAt = startTime, messageId = "81") =>
    doAction(secretary, telegramId, "inbound", undefined, { occurredAt, messageId });
  const qualify = (telegramId, revision, direction = "both", offerId = offer.id, status = 200) =>
    doAction(secretary, telegramId, "qualify", revision, { direction, offerId }, status);
  const permission = (telegramId, revision) => doAction(secretary, telegramId, "permission", revision);
  const wait = (telegramId, revision) => doAction(secretary, telegramId, "wait", revision);
  const ageWaiting = id => owner.query(
    "update public.engagement_cases set waiting_since=clock_timestamp()-interval '25 hours' where telegram_id=$1", [id]);
  const ready = async (telegramId, direction) => {
    await inbound(telegramId);
    await qualify(telegramId, 1, direction);
    await permission(telegramId, 2);
    await wait(telegramId, 3);
    await ageWaiting(telegramId);
  };
  async function observe(eventId, subjectId, identities, key = observer) {
    const { result } = await request(observations.POST, "/api/traffic/v1/observations", key, {
      schemaVersion: 1, eventId, subjectId, channel: "web", observedAt: startTime,
      evidenceUrl: "https://example.test/synthetic",
      signals: [
        { code: "consulting_need", quote: "Request for synthetic consulting" },
        { code: "contact_permission", quote: "Synthetic permission" },
      ],
      verified: identities.map(([platform, id]) => ({ platform, id, verificationRef: "synthetic-proof" })),
    }, 200);
    return result.results[0];
  }
  async function observedState(eventId, source = "stage-four") {
    const { rows: [state] } = await owner.query(`
      select c.id as "candidateId",c.stopped,j.status as "qualificationStatus"
      from public.traffic_events e join public.traffic_candidates c on c.id=e.candidate_id
      left join public.traffic_jobs j on j.adapter=e.adapter and j.event_id=e.event_id and j.kind='qualify'
      where e.adapter=public.traffic_observation_adapter($1) and e.event_id=$2
    `, [source, eventId]);
    return state;
  }
  async function attribute(eventId, subjectId, identities) {
    await observe(eventId, subjectId, identities);
    return (await observedState(eventId)).candidateId;
  }
  const trafficCommand = async (candidateId, action, status, fields = {}) =>
    (await request(operations.POST, "/api/traffic/v1/operations", trafficOperator,
      { candidateId, action, commandId: randomUUID(), ...fields }, status)).result;

  try {
    await assert.rejects(traffic.query("select * from public.engagement_cases"), { code: "42501" });
    await assert.rejects(traffic.query("select * from public.engagement_journal"), { code: "42501" });
    await assert.rejects(traffic.query("select public.engagement_authorize(null)"), { code: "42501" });
    await assert.rejects(traffic.query("delete from public.engagement_cases"), { code: "42501" });
    await view(undefined, "queue", 401);
    await view("th1_" + randomBytes(32).toString("base64url"), "queue", 401);
    await view(trafficReader, "queue", 403);
    await view(secretary, "digest", 403);
    await view(tracker, "queue", 403);
    await view(tracker, "catalogue", 403);
    await caseView(main, tracker, 403);
    await view(sales, "case&telegramId=9223372036854775808", 400);
    await view(sales, "queue&telegramId=" + main, 400);
    await request(operations.GET, "/api/traffic/v1/operations", sales, undefined, 403);
    await doAction(tracker, main, "opt_out", undefined, {}, 403);
    await doAction(sales, main, "inbound", undefined, { occurredAt: startTime }, 403);
    await doAction(operator, main, "claim", 1, {}, 403);
    await doAction(secretary, main, "takeover", 1, {}, 403);
    await doAction(secretary, main, "inbound", undefined, { occurredAt: "2026-01-01T24:00:00.000Z" }, 400);
    await doAction(secretary, main, "inbound", undefined, { occurredAt: "2026-01-01T13:00:60.000Z" }, 400);
    await doAction(secretary, main, "inbound", undefined, { occurredAt: "2999-01-01T13:00:00.000Z" }, 400);
    await doAction(secretary, main, "inbound", undefined, { occurredAt: startTime, username: "never-an-identity" }, 400);
    await doAction(secretary, main, "inbound", undefined, { occurredAt: startTime, messageId: 81 }, 400);
    await caseView(main, secretary, 404);
    assert.equal((await view(sales, "queue")).cases.length, 0);

    const fake = await attribute("stage-four-source-only", main, [["vk", main]]);
    const opening = command(main, "inbound", undefined, { occurredAt: startTime, messageId: "81" });
    // Simulate losing the successful HTTP response after its statement committed.
    assert.equal((await engagement.POST(makeRequest(endpoint, secretary, opening))).status, 200);
    const retries = await Promise.all([post(secretary, opening, 200), post(secretary, opening, 200)]);
    assert.deepEqual(retries.map(item => item.result), [
      { status: "applied", revision: 1 }, { status: "applied", revision: 1 },
    ]);
    assert.equal((await post(secretary, { ...opening, telegramId: other }, 409)).result.status, "command_conflict");
    let current = await caseView(main);
    assert.equal(current.leadId, lead.id);
    assert.equal(current.telegramId, main);
    assert.equal(current.trafficCandidateId, null);
    assert.equal(current.permissionAt, null);
    assert.equal(current.history.length, 1);
    await caseView(main, sales, 404);
    const catalogue = await view(sales, "catalogue");
    const cliResult = await runEngagement(["catalogue"], {
      env: { REVENUE_ENGAGEMENT_ORIGIN: "https://example.test", REVENUE_ENGAGEMENT_TOKEN: sales },
      request: (resource, options) => engagement.GET(new Request(resource, options)),
    });
    assert.deepEqual(cliResult, { ok: true, status: 200, value: catalogue });
    assert.equal(catalogue.experts[0].brandName, "Synthetic brand");
    assert.equal(catalogue.experts[0].corePositioning, "Synthetic positioning");
    assert.ok(catalogue.offers.some(item => item.offerId === offer.id && item.priceText === "10 credits"));
    assert.ok(!catalogue.offers.some(item => item.offerId === inactive.id));

    assert.equal((await qualify(main, 1, "both", inactive.id, 409)).status, "offer_unavailable");
    assert.equal((await qualify(main, 1)).revision, 2);
    assert.equal((await qualify(main, 1, "education", offer.id, 409)).status, "stale_revision");
    assert.equal((await wait(main, 2)).revision, 3);
    await ageWaiting(main);
    assert.equal((await caseView(main)).status, "needs_permission");
    assert.equal((await view(sales, "queue")).cases.length, 0);
    assert.equal((await inbound(main, "2026-01-01T13:35:00.000Z", "82")).revision, 4);
    assert.equal((await permission(main, 4)).revision, 5);
    assert.equal((await wait(main, 5)).revision, 6);
    assert.equal((await caseView(main)).status, "waiting");
    assert.deepEqual(await doAction(sales, main, "claim", 6, {}, 404), { status: "not_found" });
    await ageWaiting(main);
    const trueCandidate = await attribute("stage-four-verified", "unrelated-source-key", [["telegram", main]]);
    assert.notEqual(trueCandidate, fake);
    assert.equal((await caseView(main)).trafficCandidateId, trueCandidate);
    assert.equal((await view(sales, "queue")).cases[0].telegramId, main);

    assert.equal((await doAction(sales, main, "claim", 5, {}, 409)).status, "stale_revision");
    const a = command(main, "claim", 6);
    const b = command(main, "claim", 6);
    const claimResults = await Promise.all([post(sales, a), post(otherSales, b)]);
    assert.deepEqual(claimResults.map(item => item.status).sort(), [200, 404]);
    const [won, lost, winningCommand] = claimResults[0].status === 200 ? [sales, otherSales, a] : [otherSales, sales, b];
    assert.equal((await post(won, winningCommand, 200)).result.revision, 7);
    await caseView(main, lost, 404);
    assert.equal((await view(won, "assigned")).cases[0].telegramId, main);
    assert.equal((await view(lost, "assigned")).cases.length, 0);
    assert.equal((await view(sales, "queue")).cases.length, 0);
    await doAction(won, main, "propose", 7, { nextAction: "share_learning", text: "No freeform copy" }, 400);
    assert.equal((await doAction(won, main, "propose", 7, { nextAction: "share_learning" })).revision, 8);
    assert.equal((await caseView(main, won)).nextAction, "share_learning");
    await owner.query("update public.expert_offers set price_text='11 credits' where id=$1", [offer.id]);
    assert.equal((await caseView(main, won)).offer.priceText, "11 credits");
    await owner.query("update public.expert_offers set is_active=false where id=$1", [offer.id]);
    assert.equal((await caseView(main, won)).nextAction, null);
    assert.equal((await caseView(main, won)).status, "offer_unavailable");
    await owner.query("update public.expert_offers set is_active=true where id=$1", [offer.id]);

    const staleInbound = await inbound(main, "2026-01-01T13:35:00.000Z", "81");
    assert.deepEqual(staleInbound, { status: "out_of_order", revision: 8 });
    assert.equal((await caseView(main, won)).nextAction, "share_learning");
    assert.deepEqual(await inbound(main, "2026-01-01T13:35:00.000Z", "83"), { status: "applied", revision: 9 });
    current = await caseView(main);
    assert.equal(current.status, "open");
    assert.equal(current.lastInboundMessageId, "83");
    assert.equal(current.nextAction, null);
    await caseView(main, won, 404);
    assert.ok(current.history.every((fact, i, history) => !i || fact.occurredAt >= history[i - 1].occurredAt));
    assert.ok(!JSON.stringify(current.history).includes("11 credits"));
    assert.ok(!JSON.stringify(current.history).includes("share_learning"));

    await ready(held, "education");
    assert.equal((await doAction(operator, held, "takeover", 4)).revision, 5);
    assert.equal((await doAction(otherOwner, held, "release", 5, {}, 409)).status, "ownership_hold");
    assert.equal((await doAction(operator, held, "transfer", 5, { salesActor: "missing-sales" }, 409)).status,
      "unknown_sales_actor");
    assert.equal((await caseView(held)).status, "owner_hold");
    assert.equal((await doAction(operator, held, "transfer", 5, { salesActor: "test-other-sales" })).revision, 6);
    assert.equal((await view(otherSales, "assigned")).cases[0].telegramId, held);
    assert.equal((await doAction(otherSales, held, "propose", 6, { nextAction: "send_offer" })).revision, 7);
    assert.equal((await doAction(operator, held, "takeover", 7)).revision, 8);
    assert.equal((await inbound(held, "2026-01-01T13:36:00.000Z", "90")).revision, 9);
    current = await caseView(held);
    assert.equal(current.ownerActor, "test-owner");
    assert.equal(current.status, "owner_hold");
    assert.equal(current.nextAction, null);
    assert.equal((await doAction(operator, held, "release", 9)).revision, 10);
    assert.equal((await caseView(held)).status, "open");

    await ready(blocked, "consulting");
    const stopCandidate = await attribute("stage-four-stop", "stage-four-stop", [["telegram", blocked]]);
    await doAction(sales, blocked, "claim", 4);
    await doAction(sales, blocked, "propose", 5, { nextAction: "schedule_consultation" });
    assert.equal((await trafficCommand(stopCandidate, "suppress", 200)).status, "suppressed");
    assert.equal((await caseView(blocked, sales)).status, "traffic_hold");
    assert.equal((await caseView(blocked, sales)).nextAction, null);

    await ready(other, "both");
    const firstIdentity = await attribute("stage-four-identity-one", "stage-four-identity-one", [["telegram", other]]);
    await attribute("stage-four-identity-two", "stage-four-identity-two", [["vk", "stage-four-ambiguous"]]);
    await attribute("stage-four-identity-conflict", "stage-four-identity-conflict",
      [["telegram", other], ["vk", "stage-four-ambiguous"]]);
    assert.equal((await caseView(other)).trafficCandidateId, firstIdentity);
    assert.equal((await caseView(other)).status, "traffic_hold");
    assert.deepEqual(await doAction(sales, other, "claim", 4, {}, 404), { status: "not_found" });

    // Opt-out can be the first event and carries forward to identities verified later.
    assert.equal((await doAction(operator, late, "opt_out")).revision, 1);
    assert.equal((await inbound(late)).revision, 2);
    assert.equal((await doAction(secretary, late, "permission", 2, {}, 409)).status, "opted_out");
    const earlyEvent = ["stage-four-before-verification", "stage-four-late", [["vk", late]]];
    const earlyReceipt = await observe(...earlyEvent);
    assert.deepEqual(earlyReceipt, { eventId: earlyEvent[0], status: "accepted", replayed: false });
    const earlyState = await observedState(earlyEvent[0]);
    assert.equal(earlyState.stopped, false);
    assert.equal(earlyState.qualificationStatus, "pending");

    const unauthorized = await observe("stage-four-unauthorized", late, [["telegram", late]], unverifiedObserver);
    assert.deepEqual(unauthorized, {
      eventId: "stage-four-unauthorized", status: "exception", reason: "verification_not_authorized", replayed: false,
    });
    const unauthorizedState = await observedState(unauthorized.eventId, "stage-four-unverified");
    assert.equal(unauthorizedState.stopped, false);
    assert.equal(unauthorizedState.qualificationStatus, null);

    const lateEvent = ["stage-four-late", "stage-four-late", [["telegram", late]]];
    const firstLateReceipt = await observe(...lateEvent);
    assert.deepEqual(firstLateReceipt, { eventId: lateEvent[0], status: "suppressed", replayed: false });
    assert.deepEqual(await observe(...lateEvent), { ...firstLateReceipt, replayed: true });
    assert.deepEqual(await observe(...earlyEvent), { ...earlyReceipt, replayed: true });
    assert.deepEqual(await observedState(lateEvent[0]), {
      candidateId: earlyState.candidateId, stopped: true, qualificationStatus: "blocked",
    });
    const identifiedLater = earlyState.candidateId;
    const stageThreeDetail = (await request(operations.GET, "/api/traffic/v1/operations?candidateId=" + identifiedLater,
      trafficReader, undefined, 200)).result;
    assert.equal(stageThreeDetail.suppressed, true);
    assert.equal(stageThreeDetail.preparationGate, "suppressed");
    assert.equal((await trafficCommand(identifiedLater, "claim", 409)).status, "candidate_suppressed");

    const innocent = await attribute("stage-four-innocent", "stage-four-innocent", []);
    const quarantined = await observe("stage-four-quarantined", "stage-four-innocent", [["telegram", late]]);
    assert.deepEqual(quarantined, {
      eventId: "stage-four-quarantined", status: "exception", reason: "identity_conflict", replayed: false,
    });
    assert.deepEqual(await observedState(quarantined.eventId), {
      candidateId: innocent, stopped: false, qualificationStatus: null,
    });
    assert.equal((await caseView(late)).status, "opted_out");
    assert.deepEqual(await doAction(secretary, late, "opt_out"), { status: "already_opted_out", revision: 2 });

    await ready(linkedOpt, "consulting");
    const linkedCandidate = await attribute("stage-four-already-linked", "stage-four-already-linked", [["telegram", linkedOpt]]);
    await doAction(sales, linkedOpt, "claim", 4);
    await doAction(sales, linkedOpt, "propose", 5, { nextAction: "schedule_consultation" });
    await doAction(secretary, linkedOpt, "opt_out");
    assert.equal((await owner.query("select stopped from public.traffic_candidates where id=$1", [linkedCandidate])).rows[0].stopped, true);
    assert.equal((await caseView(linkedOpt)).nextAction, null);
    assert.equal((await caseView(linkedOpt)).status, "opted_out");
    await caseView(linkedOpt, sales, 404);

    const errorInput = command(failure, "inbound", undefined, { occurredAt: startTime });
    await owner.query(`
      create function public.rehearse_engagement_failure() returns trigger language plpgsql as $$
      begin
       if new.telegram_id = 9960006 then raise exception 'synthetic failure'; end if;
       return new;
      end $$;
      create trigger rehearse_engagement_failure before insert on public.engagement_journal
       for each row execute function public.rehearse_engagement_failure();
    `);
    try {
      assert.deepEqual((await post(secretary, errorInput, 503)).result, { error: "temporarily_unavailable" });
      await caseView(failure, secretary, 404);
    } finally {
      await owner.query("drop trigger rehearse_engagement_failure on public.engagement_journal; drop function public.rehearse_engagement_failure()");
    }
    assert.deepEqual((await post(secretary, errorInput, 200)).result, { status: "applied", revision: 1 });

    const digest = await view(tracker, "digest");
    assert.deepEqual(digest, {
      outboundEnabled: false, total: 7, waiting: 0, needsPermission: 0, ready: 0, claimed: 0, proposed: 0,
      ownerHold: 0, trafficHold: 2, optedOut: 2, open: 3, offerUnavailable: 0,
    });
    assert.ok(!JSON.stringify(digest).includes(main));
    await owner.query("update public.traffic_credentials set revoked_at=now() where scope='engagement_tracker'");
    await view(tracker, "digest", 401);
    await owner.query("update public.traffic_credentials set revoked_at=now() where scope='engagement_secretary'");
    await post(secretary, opening, 401);
    const replacement = await issue("test-secretary", "engagement_secretary");
    assert.deepEqual((await post(replacement, opening, 200)).result, { status: "applied", revision: 1 });
    console.log("PASS engagement HTTP, live CRM catalogue, verified attribution, sales and owner handoff, durable opt-out, tracker isolation and retry");
  } finally {
    if (original === undefined) delete process.env.TRAFFIC_POSTGRES_URL;
    else process.env.TRAFFIC_POSTGRES_URL = original;
  }
}
