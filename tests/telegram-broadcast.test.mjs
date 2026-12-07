import "./register-typescript.mjs";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

Object.assign(process.env, { STORAGE_DRIVER: "local", LOCAL_DATA_MODE: "memory", TELEGRAM_BOT_TOKEN: "broadcast-test",
  TELEGRAM_ADMIN_USER_ID: "99001", ADMIN_TELEGRAM_ID: "99002", TELEGRAM_WEBHOOK_SECRET: "test-secret", CRON_SECRET: "cron-test",
  VERCEL_OIDC_TOKEN: `test.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString("base64url")}.test`, VERCEL_DEPLOYMENT_ID: "dpl_test", VERCEL_REGION: "iad1", IMAGE_GENERATION_ENABLED: "true", IMAGE_PROVIDER: "openai", IMAGE_MODEL: "test-image", IMAGE_API_KEY: "test-key" });
const store = await import("../lib/storage/index.ts");
const { handleTelegramAdminMessage } = await import("../lib/telegram-admin.ts");
const { sendBroadcastBatch, formatBroadcastText } = await import("../lib/telegram-broadcast.ts");
const { consumeBroadcast } = await import("../lib/broadcast-worker.ts");
const { POST: queueCallback } = await import("../app/api/queues/broadcasts/route.ts");
const { POST } = await import("../app/api/telegram/webhook/route.ts");
const originalFetch = globalThis.fetch;
const calls = [];
let seq = 0, failImage = false, imageGate = null, failQueue = false;
const publishes = [];
const queueReceipts = [];
const failures = new Map();
globalThis.fetch = async (url, init = {}) => {
  if (new URL(String(url)).hostname.endsWith(".vercel-queue.com")) {
    if (["DELETE", "PATCH"].includes(init.method)) {
      queueReceipts.push({ method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      return new Response(null, { status: 204 });
    }
    if (failQueue) return Response.json({ message: "queue unavailable" }, { status: 503 });
    const headers = new Headers(init.headers);
    publishes.push({ payload: JSON.parse(Buffer.from(init.body).toString()), key: headers.get("Vqs-Idempotency-Key"), delay: Number(headers.get("Vqs-Delay-Seconds")), retention: Number(headers.get("Vqs-Retention-Seconds")) });
    return Response.json({ messageId: `queue-${++seq}` });
  }
  if (String(url) === "https://api.openai.com/v1/images/generations") {
    calls.push({ method: "image", ...JSON.parse(init.body) });
    if (imageGate) await imageGate;
    return failImage ? Response.json({}, { status: 503 }) : Response.json({ data: [{ b64_json: Buffer.from("png").toString("base64") }] });
  }
  assert.ok(String(url).startsWith("https://api.telegram.org/botbroadcast-test/"), `Unexpected fetch: ${url}`);
  const body = init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(init.body ?? "{}");
  const call = { method: String(url).split("/").at(-1), ...body };
  if (typeof call.reply_markup === "string") call.reply_markup = JSON.parse(call.reply_markup);
  call.chat_id = Number(call.chat_id);
  calls.push(call);
  const failure = failures.get(`${call.chat_id}:${call.method}`);
  if (failure) {
    if (failure.once) failures.delete(`${call.chat_id}:${call.method}`);
    if (failure.network) throw new TypeError("Unknown network delivery");
    return Response.json({ ok: false, description: failure.description ?? "failed", parameters: failure.retryAfter ? { retry_after: failure.retryAfter } : undefined }, { status: failure.status });
  }
  return Response.json({ ok: true, result: { message_id: ++seq, text: call.text, photo: [{ file_id: `photo-${seq}` }] } });
};
after(() => { globalThis.fetch = originalFetch; });
beforeEach(() => {
  delete globalThis[Symbol.for("ai-neurosaler.local-store")];
  calls.length = 0; failures.clear(); failImage = false; imageGate = null; failQueue = false; publishes.length = 0; queueReceipts.length = 0;
  process.env.IMAGE_GENERATION_ENABLED = "true";
});

const admin = 99001;
function message(text, callback = false, user = admin, extras = {}) {
  return { telegramUserId: user, telegramChatId: user, telegramUsername: null, firstName: "Test", lastName: null,
    text, telegramMessageId: ++seq, ...(callback ? { callbackQueryId: `callback-${seq}` } : {}), ...extras };
}
const post = (text, callback = false, user = admin) => handleTelegramAdminMessage(message(text, callback, user));
const current = () => store.getAdminBroadcast(admin);
const button = (job, action) => `admin:bc:${action}:${job.id}:${job.revision}`;
async function lead(user, status = "active") {
  return store.createLead({ expertProfileId: null, telegramUserId: user, telegramChatId: user, telegramUsername: null,
    firstName: "Test", lastName: null, source: "test", status, currentStage: "existing-stage", matchedOffer: null,
    lastUserMessage: "old", warmthLevel: "cold" });
}
async function draft(text = "Заголовок\n\nОбычный текст **без смены голоса**.") {
  await post("admin:bc:start", true);
  await post(text);
  return current();
}
async function queue(text) {
  const job = await draft(text);
  await post(button(job, "send"), true);
  return current();
}

test("admin menu has broadcast; unauthorized and typed confirmation cannot enqueue", async () => {
  await post("/admin");
  assert.ok(calls.some(c => c.reply_markup?.inline_keyboard.flat().some(b => b.text === "📣 Рассылка")));
  await post("admin:bc:start", true, 123);
  assert.equal(await current(), null);
  const job = await draft();
  await post(button(job, "send"));
  assert.equal((await current()).draft_status, "preview");
  await handleTelegramAdminMessage(message(button(job, "send"), true, admin, { telegramChatId: 888 }));
  assert.equal((await current()).draft_status, "preview");
});

test("text formatting preserves wording and image uses existing editorial style", async () => {
  assert.equal(formatBroadcastText("  Один  голос  \r\n\r\n\r\nТекст.  "), "**Один  голос**\n\nТекст.");
  const user = await lead(100);
  const before = structuredClone(await store.getLeadById(user.id));
  const job = await draft("Практичный пост\n\nКак освободить время команды.");
  assert.equal(job.draft_status, "preview"); assert.ok(job.photo_file_id);
  const image = calls.find(c => c.method === "image");
  assert.match(image.prompt, /No robots/); assert.match(image.prompt, /No text in the image/);
  assert.match(image.prompt, /Как освободить время команды/);
  assert.match(image.prompt, /premium editorial/);
  assert.deepEqual(await store.getLeadById(user.id), before);
  assert.equal(calls.some(c => c.chat_id === 100), false);
  const buttons = calls.at(-1).reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map(b => b.text), ["✅ Отправить всем", "✏️ Изменить текст", "🖼 Перегенерировать картинку", "❌ Отмена"]);
  assert.ok(buttons.every(b => Buffer.byteLength(b.callback_data) <= 64));
});

test("edit, regenerate and cancel invalidate old previews", async () => {
  const first = await draft();
  await post(button(first, "edit"), true);
  await post(button(first, "send"), true);
  assert.equal((await current()).draft_status, "editing");
  await post("Новый текст");
  const second = await current();
  assert.equal(second.text, "Новый текст");
  await post(button(second, "image"), true);
  const third = await current();
  assert.notEqual(third.photo_file_id, second.photo_file_id);
  await post(button(second, "send"), true);
  assert.equal((await current()).draft_status, "preview");
  await post(button(third, "cancel"), true);
  assert.equal((await current()).status, "cancelled");
  assert.equal((await sendBroadcastBatch()).processed, 0);
});

test("image failure permits text-only delivery and admin totals; events are recorded once", async () => {
  await lead(admin); const user = await lead(101);
  failImage = true;
  const job = await queue();
  assert.equal(job.photo_file_id, null); assert.equal(job.total, 1);
  assert.ok(calls.some(c => c.text?.includes("без картинки")));
  assert.equal(calls.some(c => c.chat_id === 101), false);
  const before = structuredClone(await store.getLeadById(user.id));
  const results = await Promise.all([sendBroadcastBatch(), sendBroadcastBatch()]);
  assert.equal(results.filter(r => r.status === "completed").length, 1);
  assert.equal(calls.filter(c => c.chat_id === 101).length, 1);
  assert.deepEqual(await store.getLeadById(user.id), before);
  await consumeBroadcast(publishes[0].payload);
  assert.ok(calls.some(c => c.text === "📣 Рассылка завершена\n\nОтправлено: 1\nНе доставлено: 0\nВсего: 1"));
  const events = await store.getRecentUserEvents((await store.getLeadByTelegramUserId(admin)).id);
  assert.deepEqual(events.map(e => e.event_name).sort(), ["broadcast_created", "broadcast_sent"]);
  assert.equal(events.find(e => e.event_name === "broadcast_sent").metadata.sent, 1);
  assert.equal((await sendBroadcastBatch()).processed, 0);
});

test("duplicate incoming text and repeated confirmation prepare and enqueue once", async () => {
  await lead(102); await post("admin:bc:start", true);
  await Promise.all([post("Текст"), post("Текст")]);
  assert.equal(calls.filter(c => c.method === "image").length, 1);
  const job = await current();
  await Promise.all([post(button(job, "send"), true), post(button(job, "send"), true)]);
  assert.equal((await current()).total, 1);
  await sendBroadcastBatch();
  assert.equal(calls.filter(c => c.chat_id === 102).length, 1);
});

test("cancel during generation suppresses the stale image and confirmation buttons", async () => {
  let finish;
  imageGate = new Promise(resolve => { finish = resolve; });
  await post("admin:bc:start", true);
  const preparing = post("Отменённый пост");
  while (!calls.some(c => c.method === "image")) await new Promise(resolve => setImmediate(resolve));
  const job = await current();
  assert.equal(job.draft_status, "preparing");
  await post(button(job, "cancel"), true);
  finish(); await preparing;
  assert.equal((await current()).status, "cancelled");
  assert.equal(calls.some(c => c.method === "sendPhoto"), false);
  assert.equal(calls.some(c => c.reply_markup?.inline_keyboard.flat().some(b => b.text === "✅ Отправить всем")), false);
});

test("recipient errors are isolated; blocked, inactive, deleted and both admins excluded subsequently", async () => {
  await lead(admin); await lead(99002); await lead(103, "inactive"); await lead(104, "deleted"); await lead(105, "blocked");
  await lead(106); await lead(107); await lead(108);
  failures.set("106:sendPhoto", { status: 403, description: "bot blocked" });
  failures.set("108:sendPhoto", { network: true });
  await queue();
  const result = await sendBroadcastBatch();
  assert.deepEqual([result.sent, result.failed, result.total], [1, 2, 3]);
  const recipientCalls = calls.filter(c => c.chat_id && c.chat_id !== admin);
  assert.deepEqual(recipientCalls.map(c => c.chat_id).sort(), [106, 107, 108]);
  const next = await queue();
  assert.equal(next.total, 2); // 403 persists outside lead stage/status.
});

test("429 defers global queue; long-post retry resumes text without duplicating photo", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await lead(109); await lead(110);
  failures.set("109:sendMessage", { status: 429, retryAfter: 60, once: true });
  await queue("Длинный пост. ".repeat(90));
  const first = await sendBroadcastBatch();
  assert.equal(first.status, "processing"); assert.equal(first.sent, 0);
  assert.equal(calls.filter(c => c.chat_id === 110).length, 0);
  assert.equal((await sendBroadcastBatch()).processed, 0);
  t.mock.timers.setTime(Date.now() + 62_000);
  const final = await sendBroadcastBatch();
  assert.equal(final.status, "completed"); assert.equal(final.sent, 2);
  assert.equal(calls.filter(c => c.chat_id === 109 && c.method === "sendPhoto").length, 1);
  assert.equal(calls.filter(c => c.chat_id === 109 && c.method === "sendMessage").length, 2);
});

test("crashed worker lease expires into failed delivery without automatic resend", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await lead(111); await queue();
  const abandoned = await store.claimBroadcastBatch("abandoned", new Date().toISOString());
  assert.equal(abandoned.recipients.length, 1);
  await store.settleBroadcastBatch(abandoned.job.id, "abandoned", [{ user_id: abandoned.recipients[0].user_id, status: "processing" }], false, new Date().toISOString());
  assert.equal(await store.claimBroadcastBatch("parallel", new Date().toISOString()), null);
  t.mock.timers.setTime(Date.now() + 121_000);
  assert.equal(await store.settleBroadcastBatch(abandoned.job.id, "abandoned", [], true, new Date().toISOString()), null);
  const result = await sendBroadcastBatch();
  assert.deepEqual([result.status, result.sent, result.failed], ["completed", 0, 1]);
  assert.equal(calls.some(c => c.chat_id === 111), false);
});

test("worker crash before delivery preserves every unattempted recipient", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  process.env.IMAGE_GENERATION_ENABLED = "false";
  await lead(112); await lead(113); await queue();
  await store.claimBroadcastBatch("crash-before-send", new Date().toISOString());
  t.mock.timers.setTime(Date.now() + 121_000);
  const result = await sendBroadcastBatch();
  assert.deepEqual([result.sent,result.failed,result.total], [2,0,2]);
});

test("snapshot covers more than 500 leads, batches are bounded and recheck inactive status", async () => {
  process.env.IMAGE_GENERATION_ENABLED = "false";
  const users = await Promise.all(Array.from({ length: 503 }, (_, i) => lead(2000 + i)));
  const job = await queue();
  assert.equal(job.total, 503);
  await store.updateLeadById(users[0].id, { status: "inactive" });
  let processed = 0, final;
  while (true) {
    const batch = await store.claimBroadcastBatch(`test-${processed}`, new Date().toISOString());
    assert.ok(batch); assert.ok(batch.recipients.length <= 50);
    processed += batch.recipients.length;
    await store.settleBroadcastBatch(job.id, batch.job.lock_token, batch.recipients.map(r => ({ user_id: r.user_id, status: "processing" })), false, new Date().toISOString());
    final = await store.settleBroadcastBatch(job.id, batch.job.lock_token, batch.recipients.map(r => ({ user_id: r.user_id, status: "sent" })), true, new Date().toISOString());
    if (final.status === "completed") break;
  }
  assert.deepEqual([processed, final.sent, final.failed, final.total], [502, 502, 1, 503]);
});

test("non-text and oversized posts are rejected; navigation exits draft safely", async () => {
  await post("admin:bc:start", true);
  await handleTelegramAdminMessage(message("[document]", false, admin, { document: { fileId: "file" } }));
  assert.equal((await current()).draft_status, "input");
  await post("x".repeat(4001)); assert.equal((await current()).draft_status, "input");
  assert.equal(await post("/start"), false);
  assert.equal((await current()).status, "cancelled");
});

test("webhook routes plain admin posts before user flow and preserves nonadmin media behavior", async () => {
  await post("admin:bc:start", true);
  const sticker = await POST(new Request("https://example.test/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "test-secret" },
    body: JSON.stringify({ message: { message_id: ++seq, from: { id: admin }, chat: { id: admin, type: "private" }, sticker: { file_id: "sticker" } } }) }));
  assert.equal(sticker.status, 200); assert.equal((await current()).draft_status, "input");
  const request = user => new Request("https://example.test/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "test-secret" },
    body: JSON.stringify({ message: { message_id: ++seq, from: { id: user }, chat: { id: user, type: "private" }, text: "Пост из webhook" } }) });
  const response = await POST(request(admin));
  assert.equal(response.status, 200); assert.equal((await response.json()).admin, true);
  assert.equal((await current()).text, "Пост из webhook");
  assert.equal(await store.getLeadByTelegramUserId(admin), null);
});

test("CONTENT OS download and return preserve an admin broadcast draft", async () => {
  const job = structuredClone(await draft());
  const from = { id: admin };
  const sendUpdate = async (text, callback = false) => {
    const message = { message_id: ++seq, from, chat: { id: admin, type: "private" }, text };
    const update = callback ? { callback_query: { id: `download-${seq}`, from, message, data: text } } : { message };
    const response = await POST(new Request("https://example.test/api/telegram/webhook", {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": "test-secret" }, body: JSON.stringify(update),
    }));
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await sendUpdate("/start content_os")).contentOs, true);
  assert.deepEqual(await current(), job);
  const [[back]] = calls.find(call => call.method === "sendDocument").reply_markup.inline_keyboard;
  await sendUpdate(back.callback_data, true);
  assert.deepEqual(await current(), job);
  const download = calls.at(-1).reply_markup.inline_keyboard.flat().find(button => button.callback_data === "content-os:open");
  assert.ok(download);
  assert.equal((await sendUpdate(download.callback_data, true)).contentOs, true);
  assert.deepEqual(await current(), job);
});

test("queue callback rejects malformed requests; empty audience completes in background", async () => {
  assert.equal((await queueCallback(new Request("https://test/api/queues/broadcasts", { method: "POST", body: "{}" }))).status, 400);
  await queue();
  assert.equal((await current()).status, "pending");
  assert.ok(calls.some(c => c.text === "✅ Рассылка запущена"));
  await consumeBroadcast(publishes[0].payload);
  const result = await current();
  assert.deepEqual([result.status, result.sent, result.failed, result.total], ["completed", 0, 0, 0]);
  assert.ok(result.created_at && result.started_at && result.finished_at && result.notified_at);
});

test("confirmation only publishes durable work; unavailable queue is visible and retry resumes same snapshot", async () => {
  await lead(301); const preview = await draft();
  failQueue = true;
  await post(button(preview, "send"), true);
  const failed = await current();
  assert.equal(failed.status, "failed"); assert.ok(failed.finished_at);
  assert.equal(failed.total, 1); assert.equal(failed.last_error, "queue_unavailable");
  assert.equal(calls.some(c => c.chat_id === 301), false);
  assert.equal(calls.some(c => c.text === "✅ Рассылка запущена"), false);
  failQueue = false;
  await post(button(failed, "retry"), true);
  assert.equal((await current()).id, failed.id); assert.equal((await current()).total, 1);
  assert.equal((await current()).finished_at, null);
  assert.equal(calls.some(c => c.chat_id === 301), false);
  assert.equal(publishes.length, 1); assert.equal(publishes[0].retention, 604800);
  await consumeBroadcast(publishes[0].payload);
  assert.equal((await current()).sent, 1);
});

test("continuation advances batches automatically, persists cursor/timestamps and ignores old delivery", async () => {
  process.env.IMAGE_GENERATION_ENABLED = "false";
  await Promise.all(Array.from({ length: 52 }, (_, i) => lead(400 + i)));
  const job = await queue();
  const original = publishes[0].payload;
  assert.equal(job.status, "pending"); assert.equal(job.cursor, 0); assert.equal(job.started_at, null);
  await consumeBroadcast(original);
  const mid = await current();
  assert.equal(mid.cursor, 50); assert.equal(mid.sent, 50); assert.ok(mid.started_at); assert.equal(mid.finished_at, null);
  assert.equal(publishes.length, 2);
  const next = publishes[1];
  assert.notEqual(next.key, publishes[0].key);
  const before = calls.filter(c => c.chat_id >= 400 && c.chat_id < 452).length;
  await consumeBroadcast(original); // commit/publish gap recovery republishes the same continuation key.
  assert.equal(publishes.at(-1).key, next.key);
  assert.equal(calls.filter(c => c.chat_id >= 400 && c.chat_id < 452).length, before);
  await consumeBroadcast(next.payload);
  const final = await current();
  assert.deepEqual([final.status,final.sent,final.failed,final.cursor], ["completed",52,0,52]);
  assert.ok(final.finished_at && final.notified_at);
  await consumeBroadcast(next.payload);
  for (let user = 400; user < 452; user++) assert.equal(calls.filter(c => c.chat_id === user).length, 1);
  assert.equal(calls.filter(c => c.text?.startsWith("📣 Рассылка завершена")).length, 1);
});

test("failed continuation publish redelivers safely after module restart", async () => {
  process.env.IMAGE_GENERATION_ENABLED = "false";
  await Promise.all(Array.from({ length: 51 }, (_, i) => lead(500 + i)));
  await queue(); const original = publishes[0].payload;
  failQueue = true;
  await assert.rejects(consumeBroadcast(original));
  assert.equal((await current()).cursor, 50);
  failQueue = false;
  const { consumeBroadcast: restarted } = await import("../lib/broadcast-worker.ts?restart=push");
  await restarted(original);
  assert.equal((await current()).cursor, 50);
  await restarted(publishes.at(-1).payload);
  assert.equal((await current()).sent, 51);
  assert.equal(calls.filter(c => c.chat_id === 500).length, 1);
});

test("Telegram retry_after creates delayed durable continuation instead of an in-process wait", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  process.env.IMAGE_GENERATION_ENABLED = "false";
  await lead(601); await lead(602);
  failures.set("601:sendMessage", { status: 429, retryAfter: 180, once: true });
  await queue(); await consumeBroadcast(publishes[0].payload);
  assert.equal((await current()).cursor, 0);
  assert.ok(publishes.at(-1).delay >= 180);
  assert.equal(calls.some(c => c.chat_id === 602), false);
  t.mock.timers.setTime(Date.now() + 182000);
  await consumeBroadcast(publishes.at(-1).payload);
  assert.equal((await current()).sent, 2);
});

test("retry after worker lease expiry preserves receipts and restarts only unattempted sends", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  process.env.IMAGE_GENERATION_ENABLED = "false";
  await lead(701); await lead(702); await queue();
  const task = publishes[0].payload;
  const abandoned = await store.claimBroadcastBatch("old-process", new Date().toISOString(), task.jobId);
  await store.settleBroadcastBatch(task.jobId, "old-process", [{ user_id: abandoned.recipients[0].user_id, status: "processing" }], false, new Date().toISOString());
  await store.settleBroadcastBatch(task.jobId, "old-process", [{ user_id: abandoned.recipients[0].user_id, status: "sent" }], false, new Date().toISOString());
  await assert.rejects(consumeBroadcast(task), error => error.afterSeconds >= 120);
  t.mock.timers.setTime(Date.now() + 121000);
  await consumeBroadcast(task);
  assert.deepEqual([(await current()).sent,(await current()).failed], [2,0]);
  assert.equal(calls.filter(c => c.chat_id === 701).length, 0);
  assert.equal(calls.filter(c => c.chat_id === 702).length, 1);
});

test("summary delivery retries separately after job completion and never resends recipients", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  process.env.IMAGE_GENERATION_ENABLED = "false";
  await lead(801); await queue();
  failures.set(`${admin}:sendMessage`, { status: 429, retryAfter: 30, once: true });
  const task = publishes[0].payload;
  await assert.rejects(consumeBroadcast(task), error => error.afterSeconds === 31);
  assert.equal((await current()).status, "completed"); assert.equal((await current()).notified_at, null);
  t.mock.timers.setTime(Date.now() + 31000);
  await consumeBroadcast(task);
  assert.ok((await current()).notified_at);
  assert.equal(calls.filter(c => c.chat_id === 801).length, 1);
});

test("actual SDK push callback acknowledges completion; duplicate push cannot resend", async () => {
  process.env.IMAGE_GENERATION_ENABLED = "false";
  await lead(901); await queue();
  const payload = publishes[0].payload;
  const request = () => new Request("https://test/api/queues/broadcasts", { method: "POST", headers: {
    "ce-type": "com.vercel.queue.v2beta", "ce-vqsqueuename": "telegram-broadcasts", "ce-vqsconsumergroup": "test-consumer",
    "ce-vqsmessageid": "test-message", "ce-vqsreceipthandle": "test-receipt", "ce-vqsdeliverycount": "1", "content-type": "application/json",
  }, body: JSON.stringify(payload) });
  assert.equal((await queueCallback(request())).status, 200);
  assert.equal((await current()).status, "completed");
  assert.ok(queueReceipts.some(r => r.method === "DELETE"));
  assert.equal((await queueCallback(request())).status, 200);
  assert.equal(calls.filter(c => c.chat_id === 901).length, 1);
});

test("webhook confirmation returns with a pending task before any recipient delivery", async () => {
  await lead(902); const job = await draft();
  const response = await POST(new Request("https://test/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "test-secret" }, body: JSON.stringify({
    callback_query: { id: "confirm-callback", from: { id: admin }, message: { message_id: ++seq, chat: { id: admin, type: "private" } }, data: button(job, "send") },
  }) }));
  assert.equal(response.status, 200);
  assert.equal((await current()).status, "pending"); assert.equal((await current()).started_at, null);
  assert.equal(publishes.length, 1); assert.equal(calls.some(c => c.chat_id === 902), false);
});
