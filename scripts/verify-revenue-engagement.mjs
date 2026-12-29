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
      ownerHold: 0, trafficHold: 2, optedOut: 2, open: 3, offerUnavailable: 0, replyPending: 0,
      contactPending: 0, dotOwned: 0,
    });
    assert.ok(!JSON.stringify(digest).includes(main));

    // Stage 5 uses the same handlers and scoped credentials as existing connectors.
    await assert.rejects(traffic.query("select * from public.engagement_followups"), { code: "42501" });
    await assert.rejects(traffic.query("select * from public.engagement_replies"), { code: "42501" });
    await assert.rejects(traffic.query("select public.engagement_catalogue()"), { code: "42501" });
    const scheduled = "9960100";
    const agreed = "9960101";
    const replying = "9960102";
    const competing = "9960103";
    const sameCommand = "9960104";
    const directHold = "9960105";
    const schedule = (id, revision, reason, options = {}, key = secretary, status = 200) =>
      doAction(key, id, "schedule_followup", revision, { reason, ...options }, status);
    await inbound(scheduled);
    await qualify(scheduled, 1);
    assert.equal((await schedule(scheduled, 2, "education", {}, secretary, 409)).status, "needs_permission");
    await schedule(scheduled, 2, "agreed", { notBefore: "2026-13-01T12:00:00.000Z" }, secretary, 400);
    assert.equal((await schedule(scheduled, 2, "agreed", { notBefore: startTime }, secretary, 409)).status, "needs_permission");
    await schedule(scheduled, 2, "development", { notBefore: startTime }, secretary, 400);
    await schedule(scheduled, 2, "consulting", {}, sales, 403);
    await permission(scheduled, 2);

    for (const [offset, reason, seconds] of [[0, "education", 172800], [1, "consulting", 43200], [2, "development", 604800]]) {
      assert.equal((await schedule(scheduled, 3 + offset, reason, {}, offset === 2 ? operator : secretary)).revision, 4 + offset);
      const detail = await caseView(scheduled);
      assert.equal(detail.status, "waiting");
      assert.equal(detail.followupReason, reason);
      assert.equal(Date.parse(detail.readyAt) - Date.parse(detail.waitingSince), seconds * 1000);
    }
    assert.ok(!(await view(sales, "queue")).cases.some(item => item.telegramId === scheduled));

    await inbound(agreed);
    await qualify(agreed, 1);
    const agreedAt = new Date(Date.now() + 2 * 86400000).toISOString();
    assert.equal((await schedule(agreed, 2, "agreed", { notBefore: agreedAt }, secretary, 409)).status, "needs_permission");
    assert.equal((await permission(agreed, 2)).revision, 3);
    const exactSchedule = command(agreed, "schedule_followup", 3, { reason: "agreed", notBefore: agreedAt });
    const agreedResult = await post(secretary, exactSchedule, 200);
    assert.deepEqual(await post(secretary, exactSchedule, 200), agreedResult);
    const agreedCase = await caseView(agreed);
    assert.equal(agreedCase.followupReason, "agreed");
    assert.equal(new Date(agreedCase.readyAt).toISOString(), agreedAt);
    assert.ok(agreedCase.permissionAt);
    await owner.query("update public.engagement_followups set not_before=now()-interval '1 minute' where telegram_id=$1", [agreed]);
    assert.ok((await view(sales, "queue")).cases.some(item => item.telegramId === agreed));
    assert.equal((await doAction(sales, agreed, "claim", 4)).revision, 5);
    assert.equal((await doAction(sales, agreed, "propose", 5, { nextAction: "schedule_consultation" })).revision, 6);
    assert.equal((await doAction(secretary, agreed, "owner_hold")).revision, 7);
    assert.equal((await caseView(agreed)).salesActor, null);
    assert.equal((await caseView(agreed)).nextAction, null);
    await caseView(agreed, sales, 404);
    assert.equal((await inbound(agreed, "2026-01-01T13:45:00.000Z", "83")).revision, 8);
    assert.equal((await caseView(agreed)).status, "owner_hold");
    assert.equal((await caseView(agreed)).followupReason, null);
    assert.equal((await doAction(operator, agreed, "release", 8)).revision, 9);
    assert.equal((await caseView(agreed)).status, "open");
    assert.equal((await schedule(agreed, 9, "agreed", { notBefore: agreedAt }, secretary, 409)).status, "needs_permission");
    assert.equal((await schedule(agreed, 9, "education", {}, secretary, 409)).status, "needs_permission");
    assert.equal((await doAction(secretary, directHold, "owner_hold")).revision, 1);
    assert.equal((await inbound(directHold)).revision, 2);
    assert.equal((await caseView(directHold)).ownerReflected, true);
    assert.equal((await doAction(operator, directHold, "takeover", 2)).revision, 3);
    assert.equal((await doAction(otherOwner, directHold, "release", 3, {}, 409)).status, "ownership_hold");

    let version = (await view(secretary, "catalogue")).catalogueVersion;
    assert.match(version, /^[0-9a-f]{64}$/);
    assert.equal((await view(operator, "catalogue")).catalogueVersion, version);
    const reserve = (id, revision, messageId, catalogueVersion = version) =>
      command(id, "reserve_reply", revision, { messageId, catalogueVersion });
    const settle = (id, reservationId, outcome, providerMessageId) => command(id, "settle_reply", undefined,
      { reservationId, outcome, ...(providerMessageId === undefined ? {} : { providerMessageId }) });
    const alternateSecretary = await issue("stage-five-alternate", "engagement_secretary");
    await inbound(replying);
    await post(sales, reserve(replying, 1, "81"), 403);
    await post(operator, reserve(replying, 1, "81"), 403);
    await post(tracker, reserve(replying, 1, "81"), 403);
    await post(secretary, reserve(replying, 1, 81), 400);
    assert.equal((await post(secretary, reserve(replying, 1, "82"), 409)).result.status, "stale_inbound");

    await owner.query("update public.expert_offers set price_text = '12 credits' where id = $1", [offer.id]);
    assert.equal((await post(secretary, reserve(replying, 1, "81"), 409)).result.status, "stale_catalogue");
    const refreshed = (await view(secretary, "catalogue")).catalogueVersion;
    assert.notEqual(refreshed, version);
    version = refreshed;
    await qualify(replying, 1);
    assert.equal((await post(secretary, reserve(replying, 1, "81"), 409)).result.status, "stale_revision");

    const requests = [reserve(replying, 2, "81"), reserve(replying, 2, "81")];
    const results = await Promise.all([post(secretary, requests[0]), post(alternateSecretary, requests[1])]);
    assert.deepEqual(results.map(item => item.status).sort(), [200, 409]);
    const winner = results.findIndex(item => item.status === 200);
    const [winnerKey, loserKey] = winner === 0 ? [secretary, alternateSecretary] : [alternateSecretary, secretary];
    const reservation = requests[winner];
    assert.deepEqual(results[winner].result, { status: "reserved", reservationId: reservation.commandId, revision: 3 });
    assert.equal((await post(winnerKey, reservation, 409)).result.status, "reservation_replayed");
    assert.equal((await post(secretary, reserve(replying, 3, "81"), 409)).result.status, "reply_pending");
    await post(loserKey, settle(replying, reservation.commandId, "not_sent"), 404);
    await post(winnerKey, settle(replying, reservation.commandId, "sent"), 400);
    await post(winnerKey, settle(agreed, reservation.commandId, "not_sent"), 404);

    const unknown = settle(replying, reservation.commandId, "unknown");
    assert.deepEqual((await post(winnerKey, unknown, 200)).result, { status: "applied", revision: 4 });
    assert.deepEqual(await post(winnerKey, unknown, 200), { status: 200, result: { status: "applied", revision: 4 } });
    assert.equal((await inbound(replying, "2026-01-01T13:45:00.000Z", "82")).revision, 5);
    assert.equal((await post(secretary, reserve(replying, 5, "82"), 409)).result.status, "reply_pending");
    assert.equal((await caseView(replying)).replyState.status, "unknown");
    assert.equal((await post(winnerKey, settle(replying, reservation.commandId, "sent", "88"), 409)).result.status, "reply_pending");
    const ownerSettlement = settle(replying, reservation.commandId, "sent", "88");
    assert.equal((await post(operator, ownerSettlement, 409)).result.status, "ownership_hold");
    await doAction(operator, replying, "takeover", 5);
    assert.equal((await post(secretary, reserve(replying, 6, "82"), 409)).result.status, "owner_hold");
    const reconcile = settle(replying, reservation.commandId, "sent", "88");
    assert.deepEqual((await post(operator, reconcile, 200)).result, { status: "applied", revision: 7 });
    assert.deepEqual(await post(operator, reconcile, 200), { status: 200, result: { status: "applied", revision: 7 } });
    assert.equal((await post(winnerKey, settle(replying, reservation.commandId, "sent", "88"), 200)).result.status, "already_settled");
    assert.equal((await post(winnerKey, settle(replying, reservation.commandId, "sent", "89"), 409)).result.status, "settlement_conflict");
    assert.equal((await caseView(replying)).lastInboundMessageId, "82");
    await doAction(operator, replying, "release", 7);
    const second = reserve(replying, 8, "82");
    await post(secretary, second, 200);
    const acknowledged = settle(replying, second.commandId, "sent", "91");
    await post(secretary, acknowledged, 200);
    assert.equal((await post(secretary, reserve(replying, 10, "82"), 409)).result.status, "reply_already_sent");
    const history = (await caseView(replying)).history;
    assert.equal(history.filter(item => item.action === "reserve_reply").length, 2);
    assert.ok(history.some(item => item.action === "settle_reply" && item.fact.providerMessageId === "91"));

    await inbound(sameCommand);
    const retrySame = reserve(sameCommand, 1, "81");
    const sameResults = await Promise.all([post(secretary, retrySame), post(secretary, retrySame)]);
    assert.deepEqual(sameResults.map(item => item.result.status).sort(), ["reservation_replayed", "reserved"]);
    assert.equal((await inbound(sameCommand, "2026-01-01T13:45:00.000Z", "82")).revision, 3);
    assert.equal((await post(secretary, reserve(sameCommand, 3, "82"), 409)).result.status, "reply_pending");
    await doAction(operator, sameCommand, "opt_out");
    assert.equal((await post(secretary, settle(sameCommand, retrySame.commandId, "not_sent"), 200)).result.status, "applied");
    assert.equal((await post(secretary, reserve(sameCommand, 5, "82"), 409)).result.status, "opted_out");

    await ready(competing, "both");
    const [claimRace, reserveRace] = await Promise.all([
      post(sales, command(competing, "claim", 4)),
      post(secretary, reserve(competing, 4, "81")),
    ]);
    assert.equal([claimRace, reserveRace].filter(item => item.status === 200).length, 1);
    if (reserveRace.status === 200) {
      assert.equal((await caseView(competing)).status, "reply_pending");
    } else {
      assert.equal((await post(secretary, reserve(competing, 5, "81"), 200)).result.status, "reserved");
    }
    assert.equal((await post(secretary, reserve(blocked, 6, "81"), 409)).result.status, "traffic_hold");
    const edited = "9960106";
    await inbound(edited);
    const qualifies = { direction: "education", offerId: offer.id };
    const firstEvidence = command(edited, "qualify", 1, { ...qualifies, messageId: "81" });
    const firstApplied = await post(secretary, firstEvidence, 200);
    assert.deepEqual(await post(secretary, firstEvidence, 200), firstApplied);
    await inbound(edited, "2026-01-01T13:45:00.000Z", "82");
    await doAction(secretary, edited, "qualify", 3, { ...qualifies, messageId: "82" });
    await doAction(secretary, edited, "invalidate_evidence", undefined, { messageId: "81" });
    assert.equal((await caseView(edited)).offerId, offer.id);
    await inbound(edited, "2026-01-01T13:46:00.000Z", "83");
    await doAction(secretary, edited, "permission", 6, { messageId: "83" });
    await schedule(edited, 7, "education");
    assert.equal((await caseView(edited)).status, "waiting");
    await doAction(secretary, edited, "invalidate_evidence", undefined, { messageId: "83" });
    const withdrawn = await caseView(edited);
    assert.equal(withdrawn.permissionAt, null);
    assert.equal(withdrawn.offerId, offer.id);
    assert.equal(withdrawn.readyAt, null);
    assert.equal((await post(secretary, reserve(edited, 9, "83"), 409)).result.status, "stale_inbound");
    await doAction(secretary, edited, "invalidate_evidence", undefined, { messageId: "82" });
    assert.equal((await caseView(edited)).offerId, null);

    const receiptKey = await issue("test-sales", "engagement_dot_receipt");
    const proactive = "9960201", reactivated = "9960202", unmatched = "9960203", handoffRace = "9960204";
    const connectionFingerprint = createHash("sha256").update("synthetic-business-connection").digest("hex");
    const receiptFields = providerMessageId => ({ connectionFingerprint, providerMessageId });
    const reflect = (id, message, fields = {}) =>
      doAction(secretary, id, "account_activity", undefined, { ...receiptFields(message), ...fields });
    const proactiveReceipt = command(proactive, "dot_receipt", 0, receiptFields("190"));
    await post(sales, proactiveReceipt, 403);
    await post(operator, proactiveReceipt, 403);
    await view(receiptKey, "case&telegramId=" + proactive, 403);
    const registered = await post(receiptKey, proactiveReceipt, 200);
    assert.deepEqual(await post(receiptKey, proactiveReceipt, 200), registered);
    current = await caseView(proactive);
    assert.equal(current.status, "contact_pending");
    assert.equal(current.dialogueOwner, "unknown");
    assert.equal(current.secretaryAllowed, false);
    await inbound(proactive);
    assert.equal((await caseView(proactive)).secretaryAllowed, false);
    assert.equal((await reflect(proactive, "190")).accountActivity, "dot");
    assert.equal((await reflect(proactive, "190")).status, "already_recorded");
    current = await caseView(proactive, sales);
    assert.equal(current.dialogueOwner, "dot");
    assert.equal(current.dialogueSalesActor, "test-sales");
    assert.equal(current.lastInboundMessageId, "81");
    assert.equal((await post(secretary, reserve(proactive, current.revision, "81"), 409)).result.status, "ownership_hold");
    await caseView(proactive, otherSales, 404);
    await doAction(sales, proactive, "propose", current.revision, { nextAction: "send_offer" });
    assert.equal((await caseView(proactive, sales)).nextAction, "send_offer");
    await inbound(proactive, "2026-01-01T13:34:01.000Z", "82");
    current = await caseView(proactive, sales);
    assert.equal(current.dialogueOwner, "dot");
    assert.equal(current.nextAction, null);
    assert.ok(current.history.some(item => item.action === "account_activity" && item.accountActivity === "dot"));
    const otherReceiptKey = await issue("test-other-sales", "engagement_dot_receipt");
    await doAction(otherReceiptKey, proactive, "dot_receipt", current.revision, receiptFields("192"), 404);
    await doAction(receiptKey, proactive, "dot_receipt", current.revision, receiptFields("192"));
    assert.equal((await reflect(proactive, "192")).accountActivity, "dot");
    assert.equal((await caseView(proactive, sales)).dialogueOwner, "dot");

    await ready(reactivated, "education");
    await doAction(sales, reactivated, "claim", 4);
    await doAction(sales, reactivated, "propose", 5, { nextAction: "share_learning" });
    current = await caseView(reactivated, sales);
    assert.equal(current.dialogueOwner, "secretary");
    assert.equal(current.secretaryAllowed, true);
    await doAction(receiptKey, reactivated, "dot_receipt", 6, receiptFields("190"));
    assert.equal((await reflect(reactivated, "190")).accountActivity, "dot");
    await inbound(reactivated, "2026-01-01T13:34:01.000Z", "82");
    assert.equal((await caseView(reactivated, sales)).dialogueOwner, "dot");
    assert.equal((await reflect(reactivated, "191")).accountActivity, "unattributed");
    current = await caseView(reactivated, sales);
    assert.equal(current.dialogueOwner, "dot");
    assert.equal(current.status, "owner_hold");
    await doAction(operator, reactivated, "handoff", current.revision, { to: "secretary" });
    assert.equal((await caseView(reactivated)).secretaryAllowed, true);
    await caseView(reactivated, sales, 404);

    await doAction(receiptKey, unmatched, "dot_receipt", 0, receiptFields("191"));
    assert.equal((await reflect(unmatched, "191", { connectionFingerprint: "a".repeat(64) })).accountActivity, "unattributed");
    assert.equal((await reflect(unmatched, "191")).accountActivity, "unattributed");
    await inbound(unmatched);
    current = await caseView(unmatched);
    assert.equal(current.dialogueOwner, "secretary");
    assert.equal(current.status, "owner_hold");
    await doAction(secretary, unmatched, "opt_out");
    assert.equal((await doAction(operator, unmatched, "handoff", current.revision + 1, { to: "dot", salesActor: "test-sales" }, 409)).status,
      "opted_out");
    assert.equal((await caseView(unmatched)).status, "opted_out");

    await inbound(handoffRace);
    const explicit = command(handoffRace, "handoff", 1, { to: "dot", salesActor: "test-sales" });
    const race = await Promise.all([post(operator, explicit), post(secretary, reserve(handoffRace, 1, "81"))]);
    assert.deepEqual(race.map(result => result.status).sort(), [200, 409]);
    current = await caseView(handoffRace);
    if (race[0].status === 200) {
      assert.equal(current.dialogueOwner, "dot");
      assert.deepEqual(await post(operator, explicit, 200), race[0]);
    } else {
      assert.equal(current.dialogueOwner, "secretary");
      assert.equal((await doAction(operator, handoffRace, "handoff", current.revision, { to: "dot", salesActor: "test-sales" }, 409)).status,
        "reply_pending");
    }
    assert.equal((await doAction(operator, blocked, "handoff", 6, { to: "dot", salesActor: "test-sales" }, 409)).status, "traffic_hold");
    const aba = "9960205";
    await inbound(aba);
    const openedWithEpoch = await caseView(aba);
    await qualify(aba, 1);
    assert.equal((await caseView(aba)).ownershipEpoch, openedWithEpoch.ownershipEpoch);
    await doAction(operator, aba, "takeover", 2);
    await doAction(operator, aba, "release", 3);
    const returned = await caseView(aba);
    assert.equal(returned.secretaryAllowed, true);
    assert.ok(returned.ownershipEpoch > openedWithEpoch.ownershipEpoch);
    const expiredDraft = { ...reserve(aba, returned.revision, "81"), ownershipEpoch: openedWithEpoch.ownershipEpoch };
    assert.equal((await post(secretary, expiredDraft, 409)).result.status, "stale_ownership");
    await post(secretary, { ...reserve(aba, returned.revision, "81"), ownershipEpoch: returned.ownershipEpoch }, 200);
    console.log("PASS Stage 6 scoped Dot receipts, durable ownership, shared-account holds, handoffs, suppression and admission races");

    console.log("PASS Stage 5 HTTP follow-up timing, explicit consent, reflected hold, catalogue and inbound freshness, one-use admission, settlement, reconciliation and sales race");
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
