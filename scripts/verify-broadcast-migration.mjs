// Isolated PostgreSQL/WASM integration; no live credentials, Telegram or AI calls.
import "../tests/register-typescript.mjs";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
const { PGlite } = await import(process.env.PGLITE_MODULE ? pathToFileURL(process.env.PGLITE_MODULE).href : "@electric-sql/pglite");
const { supabaseStorageAdapter: store } = await import("../lib/storage/supabase.ts");
const db = new PGlite();
const originalFetch = globalThis.fetch;
Object.assign(process.env, { SUPABASE_URL: "https://broadcast-db.test", SUPABASE_SERVICE_ROLE_KEY: "isolated-test" });
const functions = new Set(["create_broadcast", "patch_broadcast", "enqueue_broadcast", "claim_broadcast_batch", "settle_broadcast_batch", "fail_broadcast", "resume_broadcast", "mark_broadcast_notified"]);
globalThis.fetch = async (url, init) => {
  const parsed = new URL(String(url));
  assert.equal(parsed.origin, "https://broadcast-db.test");
  assert.equal(init.headers.Authorization, "Bearer isolated-test");
  const name = parsed.pathname.split("/").at(-1);
  if (name === "broadcast_jobs") {
    if (parsed.searchParams.has("id")) return Response.json((await db.query("select * from broadcast_jobs where id=$1", [parsed.searchParams.get("id").slice(3)])).rows);
    const admin = Number(parsed.searchParams.get("admin_id").slice(3));
    return Response.json((await db.query("select * from broadcast_jobs where admin_id=$1 order by created_at desc,id desc limit 1", [admin])).rows);
  }
  assert.ok(functions.has(name));
  const body = JSON.parse(init.body);
  const args = Object.entries(body).map(([key], i) => `${key} => $${i + 1}`).join(",");
  const values = Object.entries(body).map(([key, value]) => key === "p_excluded_ids" ? `{${value.join(",")}}` : typeof value === "object" && value !== null ? JSON.stringify(value) : value);
  const result = await db.query(`select public.${name}(${args}) as value`, values);
  return Response.json(result.rows[0].value);
};
const now = () => new Date().toISOString();
try {
  await db.exec("create role anon; create role authenticated; create role service_role;");
  for (const name of (await readdir("supabase/sql")).filter(n => n.endsWith(".sql")).sort()) {
    if (name.startsWith("018_")) await db.exec("insert into broadcast_jobs(admin_id,chat_id,status,text) values(9988,9988,'preview','legacy draft'),(9989,9989,'sending','legacy job');");
    await db.exec((await readFile(`supabase/sql/${name}`, "utf8")).replace("create extension if not exists pgcrypto;", ""));
  }
  const legacy = (await db.query("select * from broadcast_jobs where admin_id in (9988,9989) order by admin_id")).rows;
  assert.deepEqual([legacy[0].status,legacy[0].draft_status,legacy[0].text], ["pending","preview","legacy draft"]);
  assert.equal(legacy[1].status, "processing"); assert.ok(legacy[1].started_at);
  await db.exec("update broadcast_jobs set status='cancelled',draft_status=null where admin_id in (9988,9989)");
  await db.exec(await readFile("supabase/sql/018_broadcast_push_queue.sql", "utf8"));
  await db.exec("insert into leads(telegram_user_id,telegram_chat_id) select n,n from generate_series(1,503) n; insert into leads(telegram_user_id,telegram_chat_id,status) values(9001,9001,'active'),(9002,9002,'active'),(9003,9003,'inactive'),(9004,9004,'blocked'),(9005,9005,'deleted');");
  const admin = 9001;
  const created = await Promise.all([store.createBroadcast(admin, admin), store.createBroadcast(admin, admin)]);
  assert.equal(created[0].id, created[1].id);
  const first = created[0];
  assert.equal((await store.getAdminBroadcast(admin)).id, first.id);
  const preview = await store.patchBroadcast(first.id, first.revision, { status: "preview", text: "Проверочный пост", photo_file_id: "photo" });
  assert.equal(await store.patchBroadcast(first.id, first.revision, { status: "cancelled" }), null);
  assert.equal(await store.enqueueBroadcast(first.id, first.revision, [admin,9002]), null);
  const queued = await Promise.all([store.enqueueBroadcast(first.id, preview.revision, [admin,9002]), store.enqueueBroadcast(first.id, preview.revision, [admin,9002])]);
  assert.equal(queued.filter(Boolean).length, 1);
  assert.equal(queued.find(Boolean).total, 503);
  assert.equal((await db.query("select count(*)::int n from user_events where event_name='broadcast_created'")).rows[0].n, 1);
  const batch = await store.claimBroadcastBatch("worker-1", now());
  assert.equal(batch.recipients.length, 50);
  assert.equal(await store.claimBroadcastBatch("worker-2", now()), null);
  const target = batch.recipients[0];
  await store.settleBroadcastBatch(first.id, "worker-1", [{ user_id: target.user_id, status: "processing", photo_sent: true }], false, now());
  const retry = new Date(Date.now() + 60_000).toISOString();
  await store.settleBroadcastBatch(first.id, "worker-1", [{ user_id: target.user_id, status: "pending", photo_sent: true }], true, retry);
  assert.equal(await store.claimBroadcastBatch("worker-2", now()), null);
  await db.query("update broadcast_jobs set next_attempt_at=now() where id=$1", [first.id]);
  const next = await store.claimBroadcastBatch("worker-2", now());
  assert.equal(next.recipients.find(r => r.user_id === target.user_id).photo_sent, true);
  // One permanent rejection and one uncertain in-flight attempt. Untouched batch survives.
  await store.settleBroadcastBatch(first.id, "worker-2", [{ user_id: target.user_id, status: "processing" }], false, now());
  await store.settleBroadcastBatch(first.id, "worker-2", [{ user_id: target.user_id, status: "failed", blocked: true }], false, now());
  const uncertain = next.recipients.find(r => r.user_id !== target.user_id);
  await store.settleBroadcastBatch(first.id, "worker-2", [{ user_id: uncertain.user_id, status: "processing" }], false, now());
  await db.query("update broadcast_jobs set lock_until=now()-interval '1 second' where id=$1", [first.id]);
  assert.equal(await store.settleBroadcastBatch(first.id, "worker-2", [], true, now()), null);
  const recovered = await store.claimBroadcastBatch("worker-3", now());
  assert.ok(recovered.recipients.every(r => r.user_id !== target.user_id && r.user_id !== uncertain.user_id));
  let active = recovered, token = "worker-3", final;
  while (true) {
    await store.settleBroadcastBatch(first.id, token, active.recipients.map(r => ({ user_id: r.user_id, status: "processing" })), false, now());
    final = await store.settleBroadcastBatch(first.id, token, active.recipients.map(r => ({ user_id: r.user_id, status: "sent" })), true, now());
    if (final.status === "completed") break;
    token = `next-${final.sent}`;
    active = await store.claimBroadcastBatch(token, now());
  }
  assert.deepEqual([final.sent, final.failed, final.total], [501,2,503]);
  assert.equal(await store.settleBroadcastBatch(first.id, token, [], true, now()), null);
  const event = (await db.query("select metadata from user_events where event_name='broadcast_sent'")).rows;
  assert.equal(event.length, 1); assert.equal(event[0].metadata.failed, 2);
  const second = await store.createBroadcast(admin, admin);
  const secondPreview = await store.patchBroadcast(second.id, 0, { status: "preview", text: "Следующий" });
  assert.equal((await store.enqueueBroadcast(second.id, secondPreview.revision, [admin,9002])).total, 502);
  // Eligibility is checked again after snapshot, and deletion still contributes to totals.
  const pending = (await db.query("select user_id from broadcast_recipients where broadcast_id=$1 order by user_id limit 2", [second.id])).rows;
  await db.query("update leads set status='inactive' where id=$1", [pending[0].user_id]);
  await db.query("delete from leads where id=$1", [pending[1].user_id]);
  while (true) {
    token = `second-${Math.random()}`;
    active = await store.claimBroadcastBatch(token, now());
    await store.settleBroadcastBatch(second.id, token, active.recipients.map(r => ({ user_id: r.user_id, status: "processing" })), false, now());
    final = await store.settleBroadcastBatch(second.id, token, active.recipients.map(r => ({ user_id: r.user_id, status: "sent" })), true, now());
    if (final.status === "completed") break;
  }
  assert.deepEqual([final.sent,final.failed,final.total], [500,2,502]);
  for (const signature of ["create_broadcast(bigint,bigint)","patch_broadcast(uuid,integer,jsonb)","enqueue_broadcast(uuid,integer,bigint[])","claim_broadcast_batch(text,timestamptz,uuid)","settle_broadcast_batch(uuid,text,jsonb,boolean,timestamptz)", "fail_broadcast(uuid,text)", "resume_broadcast(uuid)", "mark_broadcast_notified(uuid)"]) {
    for (const role of ["anon","authenticated"]) assert.equal((await db.query("select has_function_privilege($1,$2,'execute') allowed", [role,`public.${signature}`])).rows[0].allowed, false);
    assert.equal((await db.query("select has_function_privilege('service_role',$1,'execute') allowed", [`public.${signature}`])).rows[0].allowed, true);
  }
  assert.equal((await db.query("select count(*)::int n from pg_class where relname in ('broadcast_jobs','broadcast_recipients','telegram_delivery_blocks') and relrowsecurity")).rows[0].n, 3);
  assert.equal(final.cursor, final.total);
  assert.ok(final.created_at && final.started_at && final.finished_at);
  await store.markBroadcastNotified(second.id);
  assert.ok((await store.getBroadcastById(second.id)).notified_at);
  const third = await store.createBroadcast(admin, admin);
  const thirdPreview = await store.patchBroadcast(third.id, 0, { status: "preview", text: "Resume test" });
  const pendingJob = await store.enqueueBroadcast(third.id, thirdPreview.revision, [admin,9002]);
  const stopped = await store.failBroadcast(third.id, "queue_unavailable");
  assert.equal(stopped.status, "failed"); assert.ok(stopped.finished_at);
  const resumed = await store.resumeBroadcast(third.id);
  assert.equal(resumed.status, "pending"); assert.equal(resumed.finished_at, null);
  assert.equal(resumed.total, pendingJob.total); assert.equal(resumed.revision, pendingJob.revision+1);
  console.log("018 repeatable; real Supabase adapter → isolated PostgreSQL: CAS, 503 recipients, exclusions, worker lock/expiry, photo cursor, 429 cooldown, blocked records, deletion totals, events and RPC/RLS permissions passed.");
} finally { globalThis.fetch = originalFetch; await db.close(); }
