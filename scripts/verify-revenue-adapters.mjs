import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import "../tests/register-typescript.mjs";
const { createRelationalAdapter } = await import("../lib/storage/relational.ts");
const { callPostgresRpc, createPostgresRequest } = await import("../lib/storage/postgres.ts");
const { supabaseRequest, supabaseStorageAdapter } = await import("../lib/storage/supabase.ts");

const time = () => new Date().toISOString();
const past = "2026-01-01T00:00:00.000Z";
const future = "2040-01-01T00:00:00.000Z";
const id = 4_852_000_002;

export async function checkAdapters(pool, origin, jwt) {
  process.env.AI_MAP_ENABLED = "true";
  const rest = origin ? supabaseStorageAdapter : null;
  const direct = createRelationalAdapter("postgres", createPostgresRequest(() => pool));
  const writer = rest ?? direct;
  const nativeRequest = createPostgresRequest(() => pool);
  const request = globalThis.fetch;
  if (origin) {
    process.env.SUPABASE_URL = origin;
    process.env.SUPABASE_SERVICE_ROLE_KEY = jwt;
    globalThis.fetch = (input, options) => {
      const url = new URL(input);
      assert.equal(url.origin, origin);
      assert.ok(url.pathname.startsWith("/rest/v1/"));
      url.pathname = url.pathname.slice("/rest/v1".length);
      return request(url, options);
    };
  }
  try {
    const profile = await direct.getActiveExpertProfile();
    assert.ok(profile);
    const [material] = await direct.getActiveLibraryMaterials();
    assert.ok(material);
    const lead = await direct.createLead({
      expertProfileId: profile.id, telegramUserId: id, telegramChatId: id, firstName: "", source: "synthetic",
      status: "active", currentStage: "gift", warmthLevel: "cold", giftFollowupDueAt: past,
    });
    assert.equal(lead.telegram_user_id, id);
    assert.equal(lead.first_name, "");
    assert.equal(lead.last_name, null);
    await assert.rejects(direct.createLead({
      expertProfileId: profile.id, telegramUserId: id, telegramChatId: id, status: "active", source: "duplicate",
    }), { code: "23505" });
    await direct.updateLeadById(lead.id, { firstName: "Synthetic", lastName: null });
    const item = await direct.createLeadMaterial({ leadId: lead.id, materialType: "text", rawText: "synthetic material" });
    assert.deepEqual(await direct.updateLeadMaterialById(item.id, { analysis: "", status: "analyzed" }), item);
    for (let i = 0; i < 25; i++) {
      await direct.insertMessage({ leadId: lead.id, expertProfileId: profile.id, direction: "incoming",
        channel: "telegram", telegramMessageId: i, text: "synthetic message " + i, messageType: "user" });
    }
    await direct.insertUserEvent({ userId: lead.id, eventName: "library_dialogue_message", metadata: { question: "Synthetic?" } });
    await direct.upsertUserLibraryProfile(lead.id, {
      selected_categories: ["life"], opened_topics: [], completed_topics: [], recommended_material_ids: [material.id],
      next_followup_due_at: past, last_interaction_at: past, material_feedback: {},
    });
    await direct.upsertUserLibraryProfile(lead.id, {});
    assert.deepEqual((await direct.getUserLibraryProfile(lead.id)).recommended_material_ids, [material.id]);
    assert.equal(await direct.hasUserEvent(lead.id, "library_dialogue_message", null), true);
    assert.equal(await direct.hasUserEvent(lead.id, "library_dialogue_message", ""), false);

    assert.equal((await direct.getDueLibraryFollowupProfiles(time()))[0].user_id, lead.id);
    const followups = await Promise.all([direct, writer].map(store => store.claimLibraryFollowup(lead.id, past, time(), past)));
    assert.deepEqual(followups.sort(), [false, true]);
    await direct.recordUserActivity(lead.id);
    await direct.recordUserActivity(lead.id);
    assert.equal((await direct.getUserLibraryProfile(lead.id)).active_days, 1);
    const spins = await Promise.all([1, 2].map(() => direct.claimPredictionBallSpin(lead.id, "synthetic")));
    assert.deepEqual(spins.sort(), [false, true]);
    const rewards = await Promise.all([direct, writer].map(store => store.grantUserReward(lead.id, "synthetic", { test: true })));
    assert.deepEqual(rewards.sort(), [false, true]);
    await direct.upsertLibraryProgress(lead.id, material.id, "opened");
    await Promise.all([1, 2].map(() => direct.completeLibraryMaterial(lead.id, material.id)));
    assert.equal((await direct.upsertLibraryProgress(lead.id, material.id, "opened")).status, "completed");
    assert.equal(await direct.saveAiMap(lead.id, null, { answers: [], version: "v1", resultShownAt: past }, past), true);
    assert.equal((await direct.getDueAiMapProfiles(time()))[0].user_id, lead.id);
    assert.deepEqual((await Promise.all([1, 2].map(() => direct.claimAiMapFollowup(lead.id, "v1", 1, time(), future)))).sort(), [false, true]);
    await direct.stopAiMapFollowups(lead.id);
    assert.equal((await direct.getUserLibraryProfile(lead.id)).ai_map.stopped, true);
    assert.equal(await direct.claimVisualAsset("test:asset", "lease", time(), future), true);
    assert.equal(await direct.claimVisualAsset("test:asset", "other", time(), future), false);
    await direct.finishVisualAsset("test:asset", "other", "wrong", future);
    assert.equal((await direct.getVisualAsset("test:asset")).file_id, null);
    await direct.finishVisualAsset("test:asset", "lease", "file-id", future);
    assert.equal((await direct.getVisualAsset("test:asset")).file_id, "file-id");
    await direct.updateRuntimeSettings({ giftFollowupsEnabled: true });

    const job = await direct.createBroadcast(id + 10, id + 10);
    assert.equal((await direct.getAdminBroadcast(id + 10)).id, job.id);
    const preview = await direct.patchBroadcast(job.id, job.revision, { status: "preview", text: "synthetic" });
    assert.equal(await direct.patchBroadcast(job.id, job.revision, { status: "cancelled" }), null);
    const queued = await direct.enqueueBroadcast(job.id, preview.revision, []);
    assert.equal(queued.total, 1);
    await direct.failBroadcast(job.id, "synthetic-pause");
    const resumed = await direct.resumeBroadcast(job.id);
    assert.equal(resumed.status, "pending");
    // PostgreSQL records microseconds and JavaScript timestamps are rounded down to milliseconds.
    const claimAt = new Date(Date.parse(resumed.next_attempt_at) + 1).toISOString();
    const claims = await Promise.all([
      direct.claimBroadcastBatch("worker-1", claimAt, job.id), writer.claimBroadcastBatch("worker-2", claimAt, job.id),
    ]);
    assert.equal(claims.filter(Boolean).length, 1);
    const token = claims[0] ? "worker-1" : "worker-2";
    await direct.settleBroadcastBatch(job.id, token, [{ user_id: lead.id, status: "processing" }], false, time());
    const result = await direct.settleBroadcastBatch(job.id, token, [{ user_id: lead.id, status: "sent" }], true, time());
    assert.equal(result.status, "completed");
    await direct.markBroadcastNotified(job.id);

    const commerce = async (action, extra = {}, user = id, request = nativeRequest) => {
      const body = { p_action: action, p_bot_scope: "test:458", p_telegram_user_id: user, ...extra };
      return (await request("threads_agent_commerce", {}, { operation: "rpc", body, timeout: 2400 })).data;
    };
    const terms = { p_terms_key: "test-terms", p_terms_version: "v1", p_terms_url: "https://example.test/terms" };
    assert.equal((await commerce("accept_terms", terms)).accepted, true);
    const invoice = { ...terms, p_amount: 143, p_provider: "stars" };
    const issued = await commerce("issue", invoice);
    const receipt = { ...invoice, p_invoice_id: issued.invoice_id, p_pre_checkout_id: "synthetic-approval", p_charge_id: "synthetic-stars-charge" };
    assert.equal((await commerce("approve", receipt)).approved, true);
    const [first, second] = await Promise.all([commerce("settle", receipt), commerce("settle", receipt, id, rest ? supabaseRequest : nativeRequest)]);
    assert.equal(first.purchase_id, second.purchase_id);
    const owned = { p_purchase_id: first.purchase_id, p_claim: randomUUID(), p_success: true, p_provider: "stars" };
    assert.equal((await commerce("claim_delivery", owned)).purchase_id, first.purchase_id);
    assert.equal((await commerce("claim_delivery", { ...owned, p_claim: randomUUID() })).busy, true);
    assert.equal(await commerce("claim_delivery", owned, id + 3), null);
    assert.ok(await commerce("finish_delivery", owned));
    assert.ok(await commerce("claim_notice", owned));
    assert.ok(await commerce("finish_notice", owned));
    assert.ok(await commerce("claim_refund", owned));
    assert.equal((await commerce("finish_refund", owned)).purchase_id, first.purchase_id);
    assert.equal((await commerce("lookup")).purchase_id, null);
    const tribute = { p_tribute_purchase_id: 9_000_000_000, p_tribute_transaction_id: 9_000_000_001,
      p_tribute_product_id: 9_000_000_002, p_amount: 64900 };
    const paid = await commerce("settle_tribute", tribute, id + 1);
    assert.equal(paid.awaiting_start, true);
    assert.equal((await commerce("settle_tribute", tribute, id + 1, rest ? supabaseRequest : nativeRequest)).purchase_id, paid.purchase_id);
    assert.equal((await commerce("lookup", {}, id + 1)).purchase_id, paid.purchase_id);
    assert.ok(await commerce("observe_tribute_refund", tribute, id + 1));
    assert.equal((await commerce("lookup", {}, id + 1)).purchase_id, null);
    const activeTribute = { ...tribute, p_tribute_purchase_id: 9_000_000_010, p_tribute_transaction_id: 9_000_000_011 };
    assert.ok((await commerce("settle_tribute", activeTribute, id + 2)).purchase_id);

    if (rest) {
      await assert.rejects(rest.createLead({
        expertProfileId: profile.id, telegramUserId: id, telegramChatId: id, status: "active", source: "duplicate",
      }), /23505/);
      const reads = [
        ["getActiveExpertProfile"], ["getActiveExpertOffers", profile.id], ["getActiveExpertFaq", profile.id],
        ["getActiveExpertObjections", profile.id], ["getLeadById", lead.id], ["getLeadByTelegramUserId", id],
        ["getDueGiftFollowupLeads", time()], ["getRecentMessagesByLeadId", lead.id],
        ["getLeadMaterialsCount", lead.id], ["getRuntimeSettings"], ["getAdminOverview"], ["getAdminAnalytics", 0],
        ["getLeadDialogue", lead.id], ["getActiveLibraryMaterials"], ["getLibraryMaterialById", material.id],
        ["getActiveLibraryMaterialBySlug", material.category, material.slug], ["getLibraryProgress", lead.id, [material.id]],
        ["getRecentUserEvents", lead.id], ["getUserRewards", lead.id], ["getUserLibraryProfile", lead.id],
        ["getVisualAsset", "test:asset"], ["getBroadcastById", job.id],
      ];
      for (const [method, ...params] of reads) {
        assert.deepEqual(await rest[method](...params), await direct[method](...params), method);
      }
      assert.deepEqual((await supabaseRequest("threads_agent_commerce", {}, {
        operation: "rpc", body: { p_action: "lookup", p_bot_scope: "test:458", p_telegram_user_id: id },
      })).data, await commerce("lookup"));
      await rest.updateLeadById(lead.id, { firstName: "synthetic via rest" });
      assert.equal((await direct.getLeadById(lead.id)).first_name, "synthetic via rest");
    }
    console.log("PASS native adapter, all 18 RPCs, concurrent claims, refunds, and " + (rest ? "PostgREST parity" : "native checks"));
    return { lead, job };
  } finally {
    globalThis.fetch = request;
  }
}

export async function checkTraffic(pool) {
  const fixture = { schemaVersion: 1, adapter: "telegram", eventId: "synthetic-event",
    identity: { platform: "telegram", externalId: "synthetic-identity" }, source: "synthetic",
    observedAt: past, evidenceUrl: "https://example.test/event", direction: "education" };
  const first = await callPostgresRpc(pool, "traffic_ingest_v1", { p: fixture });
  assert.equal(first.replayed, false);
  assert.deepEqual(await callPostgresRpc(pool, "traffic_ingest_v1", { p: fixture }), { ...first, replayed: true });
  assert.equal(await callPostgresRpc(pool, "traffic_stop_candidate_v1", { p_candidate_id: first.candidateId }), true);
  assert.equal((await pool.query("select status from public.traffic_jobs")).rows[0].status, "blocked");
  await assert.rejects(pool.query("update public.traffic_jobs set status='pending'"), { code: "42501" });
  await assert.rejects(pool.query("select * from public.leads"), { code: "42501" });
  console.log("PASS native Traffic Hub role, ingest, stop, RLS and write denial");
}
