// Runs the real webhook, Supabase adapter and PostgreSQL migration, with no external requests.
import "../tests/register-typescript.mjs";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const { PGlite } = await import(process.env.PGLITE_MODULE ? pathToFileURL(process.env.PGLITE_MODULE).href : "@electric-sql/pglite");
const db = new PGlite();
const migrations = new URL("../supabase/sql/", import.meta.url);
const filename = "threads-agent.html";
const source = await readFile(process.env.THREADS_TEST_FIXTURE_PATH || new URL("../.private/threads-agent/" + filename, import.meta.url));
const expectedSha = "a14e1712104e20ba02a6c709769193c36a97f022eb2a1a42b69f429ff53af43f";
assert.equal(createHash("sha256").update(source).digest("hex"), expectedSha);

const webhookSecret = "isolated-telegram-secret";
const admin = 91003;
const buyer = 91001;
const other = 91002;
Object.assign(process.env, {
  VERCEL: "1", STORAGE_DRIVER: "supabase", SUPABASE_URL: "https://stars-db.test", SUPABASE_SERVICE_ROLE_KEY: "isolated-db-key",
  TELEGRAM_BOT_TOKEN: "12345:isolated-token", TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_TEST_MODE: "true",
  TELEGRAM_ADMIN_USER_ID: String(admin), THREADS_AGENT_SALES_ENABLED: "true", THREADS_AGENT_PRICE_STARS: "143",
  THREADS_AGENT_TERMS_URL: "https://seller.test/terms/v1", THREADS_AGENT_TERMS_VERSION: "test-v1",
  THREADS_AGENT_SUPPORT_URL: "https://seller.test/support", IMAGE_GENERATION_ENABLED: "false",
});
const { POST } = await import("../app/api/telegram/webhook/route.ts");
const { POST: tributeWebhook } = await import("../app/api/tribute/webhook/route.ts");
const originalFetch = globalThis.fetch;
const telegram = [];
const providerRefunds = [];
const tributeKey = "isolated-tribute-key";
let messageId = 0;
let asset = "valid";
let failDoc = false;
let failNotice = false;
let failRefund = false;
let sendApprovalError = false;
let ledgerAvailable = true;
let tributeQuote = 64_900;
let tributeStatus = "approved";

async function ledger(params) {
  const entries = Object.entries(params);
  const args = entries.map(([key], i) => key + " => $" + (i + 1)).join(",");
  return (await db.query("select public.threads_agent_commerce(" + args + ") as value", entries.map(([, value]) => value))).rows[0].value;
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const path = url.pathname;
  if (url.origin === "https://stars-db.test") {
    assert.equal(init.headers.Authorization, "Bearer isolated-db-key");
    if (path === "/storage/v1/bucket/threads-agent") return Response.json({ public: asset === "public" });
    if (path === "/storage/v1/object/authenticated/threads-agent/threads-agent.html") {
      if (asset === "missing") return new Response(null, { status: 404 });
      return new Response(asset === "corrupt" ? "wrong asset" : source);
    }
    if (path === "/rest/v1/rpc/threads_agent_commerce") {
      if (!ledgerAvailable) return new Response(null, { status: 503 });
      return Response.json(await ledger(JSON.parse(init.body)));
    }
    if (path === "/rest/v1/expert_profile") return Response.json([{ id: "4cf7f0d2-6cb8-4564-8526-10562284cc94" }]);
    if (path === "/rest/v1/leads") {
      return Response.json((await db.query("select * from public.leads where telegram_user_id=$1",
        [url.searchParams.get("telegram_user_id").slice(3)])).rows);
    }
    if (path === "/rest/v1/user_events" && init.method === "POST") {
      const event = JSON.parse(init.body);
      return Response.json((await db.query("insert into public.user_events(user_id,event_name) values($1,$2) returning id",
        [event.user_id, event.event_name])).rows);
    }
    assert.fail("unexpected isolated REST path " + path);
  }

  if (url.origin === "https://tribute.tg") {
    assert.equal(init.headers["Api-Key"], tributeKey);
    if (path === "/api/v1/products/456") {
      return Response.json({ id: 456, type: "digital", status: tributeStatus, amount: tributeQuote, currency: "rub",
        link: "https://t.me/tribute_bot/app?startapp=opaque_456" });
    }
    assert.equal(init.method, "POST");
    assert.match(path, /^\/api\/v1\/products\/purchases\/\d+\/cancel$/);
    const purchaseId = Number(path.split("/").at(-2));
    providerRefunds.push(purchaseId);
    return Response.json({ success: true, purchaseId });
  }
  assert.equal(url.origin, "https://api.telegram.org");
  assert.ok(path.startsWith("/bot12345:isolated-token/" + (process.env.TELEGRAM_TEST_MODE === "true" ? "test/" : "")));
  const method = path.split("/").at(-1);
  const body = init.body instanceof FormData ? Object.fromEntries(init.body) : JSON.parse(init.body);
  telegram.push({ method, ...body });
  if (method === "sendDocument") {
    assert.ok(init.signal);
    assert.equal("protect_content" in body, false);
    assert.equal(body.document.name, filename);
    assert.equal(body.document.type, "text/html;charset=utf-8");
    assert.equal(createHash("sha256").update(Buffer.from(await body.document.arrayBuffer())).digest("hex"), expectedSha);
    const paid = await db.query("select 1 from threads_agent_charges c where c.telegram_user_id=$1 and c.paid_at is not null " +
      "and c.refunded_at is null", [body.chat_id]);
    assert.ok(paid.rows.length);
    if (failDoc) return Response.json({ ok: false }, { status: 503 });
  }
  if (method === "sendMessage" && body.chat_id === admin && /\/threadsrefund [a-f0-9-]+/u.test(body.text) && failNotice) {
    return Response.json({ ok: false }, { status: 503 });
  }
  if (method === "answerPreCheckoutQuery" && body.ok && sendApprovalError) {
    return Response.json({ ok: false }, { status: 503 });
  }
  if (method === "refundStarPayment" && failRefund) return Response.json({ ok: false }, { status: 503 });
  return Response.json({ ok: true, result: method === "refundStarPayment" || method === "answerPreCheckoutQuery"
    ? true : { message_id: ++messageId, text: body.text } });
};

async function post(update, status = 200, secret = webhookSecret) {
  const response = await POST(new Request("https://stars-app.test/api/telegram/webhook", {
    method: "POST", headers: secret ? { "x-telegram-bot-api-secret-token": secret } : {}, body: JSON.stringify(update),
  }));
  assert.ok([status].flat().includes(response.status), await response.text());
}

const chatMessage = (userId, fields = {}, chatId = userId, type = "private") => ({
  message_id: ++messageId, from: { id: userId, is_bot: false }, chat: { id: chatId, type }, ...fields,
});
const callback = (data, userId = buyer, chatId = userId) => post({ callback_query: {
  id: "callback-" + ++messageId, from: { id: userId }, message: chatMessage(userId, {}, chatId), data,
} });
const last = method => telegram.findLast(message => message.method === method);
const buttons = () => last("sendMessage").reply_markup?.inline_keyboard.flat() ?? [];
const count = (method, predicate = () => true) => telegram.filter(message => message.method === method && predicate(message)).length;

async function buy(userId = buyer) {
  await callback("threads:buy", userId);
  const agreement = buttons().find(button => button.callback_data?.startsWith("threads:agree:"));
  assert.ok(agreement);
  assert.equal(buttons().find(button => button.url).url, process.env.THREADS_AGENT_TERMS_URL);
  await callback(agreement.callback_data, userId);
  const choice = buttons().find(button => button.callback_data?.startsWith("threads:stars:"))?.callback_data;
  assert.ok(choice);
  assert.equal(buttons().some(button => button.url), false);
  await callback(choice, userId);
  const invoice = last("sendInvoice");
  assert.equal(invoice.chat_id, userId);
  assert.equal(invoice.currency, "XTR");
  assert.equal(invoice.provider_token, undefined);
  assert.deepEqual(invoice.prices, [{ label: "HTML-инструкция", amount: Number(process.env.THREADS_AGENT_PRICE_STARS) }]);
  assert.ok(invoice.start_parameter);
  return { invoice, agreement: agreement.callback_data, choice };
}

const checkout = (invoice, id, userId = buyer, overrides = {}) => ({ pre_checkout_query: {
  id, from: { id: userId, is_bot: false }, invoice_payload: invoice.payload, currency: invoice.currency,
  total_amount: invoice.prices[0].amount, ...overrides,
} });
const receipt = (invoice, charge, userId = buyer, chatId = userId, type = "private", kind = "successful_payment") => ({
  message: chatMessage(userId, { [kind]: { invoice_payload: invoice.payload, currency: invoice.currency,
    total_amount: invoice.prices[0].amount, telegram_payment_charge_id: charge } }, chatId, type),
});

async function tributePost(payloadOverrides = {}, options = {}) {
  const body = JSON.stringify({ name: options.event ?? "new_digital_product", payload: {
    product_id: 456, amount: 64_900, currency: "rub", telegram_user_id: 91005, purchase_id: 701, transaction_id: 1701,
    ...payloadOverrides,
  } }, null, 2);
  const signature = createHmac("sha256", tributeKey).update(body).digest("hex");
  const response = await tributeWebhook(new Request("https://stars-app.test/api/tribute/webhook", {
    method: "POST", headers: { "trbt-signature": options.signature ?? signature }, body: options.changeBody ? body + " " : body,
  }));
  assert.equal(response.status, options.status ?? 200, await response.text());
}

try {
  await db.exec("create role anon; create role authenticated; create role service_role;");
  for (const name of (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort()) {
    await db.exec((await readFile(new URL(name, migrations), "utf8")).replace("create extension if not exists pgcrypto;", ""));
  }
  await db.exec(await readFile(new URL("019_threads_agent_stars.sql", migrations), "utf8"));
  await db.query("insert into leads(telegram_user_id,telegram_chat_id) values ($1,$1),($2,$2),($3,$3),($4,$4)", [buyer, other, 91004, 91005]);
  for (const role of ["anon", "authenticated", "service_role"]) {
    const { rows } = await db.query("select has_function_privilege($1,'public.threads_agent_commerce(text,text,bigint,uuid,integer,text,text,text,uuid,uuid,boolean,text,text,bigint,bigint,bigint,text)','execute') as rpc, " +
      "has_table_privilege($1,'threads_agent_invoices','select') as invoices, has_table_privilege($1,'threads_agent_charges','select') as charges, " +
      "has_table_privilege($1,'threads_agent_checkout_preferences','select') as preferences", [role]);
    assert.deepEqual(Object.values(rows[0]), Array(4).fill(role === "service_role"));
  }
  assert.equal((await db.query("select count(*)::int n from pg_class where relname in " +
    "('threads_agent_invoices','threads_agent_charges','threads_agent_checkout_preferences') and relrowsecurity")).rows[0].n, 3);

  await post({ message: chatMessage(buyer, { text: "/terms" }) });
  assert.equal(buttons()[0].url, process.env.THREADS_AGENT_TERMS_URL);
  await post({ message: chatMessage(buyer, { text: "/paysupport@IsolatedBot" }) });
  assert.equal(buttons()[0].url, process.env.THREADS_AGENT_SUPPORT_URL);
  assert.match(last("sendMessage").text, /поддержку продавца/u);

  for (const unready of ["missing", "corrupt", "public", "ledger", "disabled", "unpriced"]) {
    asset = ["missing", "corrupt", "public"].includes(unready) ? unready : "valid";
    ledgerAvailable = unready !== "ledger";
    process.env.THREADS_AGENT_SALES_ENABLED = String(unready !== "disabled");
    process.env.THREADS_AGENT_PRICE_STARS = unready === "unpriced" ? "" : "143";
    await callback("threads:open");
    assert.match(last("sendMessage").text, /<b>Threads-агент.*<\/b>/u);
    assert.match(last("sendMessage").text, /Playwright и Chromium/u);
    assert.deepEqual(buttons().map(button => button.text), ["Назад"]);
    await callback("threads:buy");
    assert.equal(count("sendInvoice"), 0);
  }
  process.env.THREADS_AGENT_PRICE_STARS = "143";
  const first = await buy();
  const invoicesBeforeRetry = count("sendInvoice");
  await callback(first.agreement); // Checkout closed before pre-checkout: safe re-entry.
  assert.equal(count("sendInvoice"), invoicesBeforeRetry);
  await callback(first.choice);
  assert.equal(count("sendInvoice"), invoicesBeforeRetry + 1);
  assert.equal(last("sendInvoice").payload, first.invoice.payload);
  assert.equal((await db.query("select terms_version,terms_url,accepted_at from threads_agent_invoices")).rows[0].terms_version, "test-v1");

  const pre = checkout(first.invoice, "query-approved");
  const validReceipt = receipt(first.invoice, "charge-one");
  await post(pre, 401, null);
  const answersBefore = count("answerPreCheckoutQuery");
  delete process.env.TELEGRAM_WEBHOOK_SECRET;
  await post(pre, 200, null);
  await post(validReceipt, 200, null);
  process.env.TELEGRAM_WEBHOOK_SECRET = webhookSecret;
  assert.equal(count("answerPreCheckoutQuery"), answersBefore);
  await post(validReceipt); // No approved pre-checkout.
  assert.equal((await db.query("select count(*)::int n from threads_agent_charges")).rows[0].n, 0);
  for (const invalid of [checkout(first.invoice, "wrong-user", other), checkout(first.invoice, "wrong-price", buyer, { total_amount: 2 }),
    checkout(first.invoice, "wrong-currency", buyer, { currency: "USD" })]) {
    await post(invalid);
    assert.equal(last("answerPreCheckoutQuery").ok, false);
  }

  process.env.THREADS_AGENT_PRICE_STARS = "173";
  const oldAgreement = count("sendInvoice");
  await callback(first.agreement);
  assert.equal(count("sendInvoice"), oldAgreement);
  const second = await buy();
  assert.notEqual(second.invoice.payload, first.invoice.payload);
  await post(checkout(first.invoice, "outdated-price"));
  assert.equal(last("answerPreCheckoutQuery").ok, false);

  const current = checkout(second.invoice, "current-query");
  await Promise.all([post(current), post(checkout(second.invoice, "competitor-query")), post(checkout(first.invoice, "stale-invoice"))]);
  const approvals = telegram.filter(item => item.method === "answerPreCheckoutQuery" && item.ok);
  assert.equal(approvals.length, 1);
  const winner = approvals[0].pre_checkout_query_id;
  await post(checkout(second.invoice, winner));
  assert.equal(last("answerPreCheckoutQuery").ok, true);
  await callback("threads:open");
  assert.match(last("sendMessage").text, /платёж на проверке/u);

  process.env.THREADS_AGENT_SALES_ENABLED = "false";
  process.env.THREADS_AGENT_PRICE_STARS = "";
  asset = "missing";
  failNotice = true;
  const confirmed = receipt(second.invoice, "charge-two");
  await post(receipt(second.invoice, "different-chat", buyer, other));
  await post(receipt(second.invoice, "group-charge", buyer, buyer, "group"));
  await post(confirmed, 401, "wrong");
  await post(confirmed, 500);
  assert.equal((await db.query("select count(*)::int n from threads_agent_charges")).rows[0].n, 1);
  assert.equal(count("sendDocument"), 0);
  failNotice = false;
  asset = "valid";
  failDoc = true;
  await post(confirmed, 500);
  assert.equal(count("sendDocument"), 1);
  failDoc = false;
  await Promise.all([post(confirmed, [200, 500]), post(confirmed, [200, 500])]);
  await post(confirmed);
  assert.equal(count("sendDocument"), 2);
  assert.equal(count("sendMessage", message => message.chat_id === admin), 2);
  const events = (await db.query("select event_name,count(*)::int n from user_events group by 1")).rows;
  for (const [eventName, expected] of [["threads_agent_checkout_started", 2], ["threads_agent_purchased", 1], ["threads_agent_delivered", 1]]) {
    assert.equal(events.find(event => event.event_name === eventName)?.n, expected);
  }
  assert.ok(events.some(event => event.event_name === "threads_agent_opened"));

  await callback("threads:open");
  assert.match(last("sendMessage").text, /✅ У тебя уже есть доступ к Threads-агенту/u);
  assert.equal(buttons()[0].text, "📥 Получить инструкцию повторно");
  await callback("threads:resend", other);
  await callback("threads:resend", buyer, other);
  assert.equal(count("sendDocument"), 2);
  await callback("threads:resend");
  assert.equal(count("sendDocument"), 3);
  assert.equal(last("sendDocument").chat_id, String(buyer));

  const notice = telegram.findLast(item => item.method === "sendMessage" && item.chat_id === admin);
  const command = /\/threadsrefund [a-f0-9-]+/u.exec(notice.text)[0];
  await post({ message: chatMessage(other, { text: command }) });
  await post({ message: chatMessage(admin, { text: command }, other) });
  assert.equal(count("refundStarPayment"), 0);
  failRefund = true;
  await post({ message: chatMessage(admin, { text: command }) });
  await callback("threads:resend");
  assert.equal(count("sendDocument"), 3);
  failRefund = false;
  await Promise.all([post({ message: chatMessage(admin, { text: command }) }),
    post({ message: chatMessage(admin, { text: command }) })]);
  assert.equal(count("refundStarPayment"), 2);
  assert.equal(last("refundStarPayment").user_id, buyer);
  assert.equal(last("refundStarPayment").telegram_payment_charge_id, "charge-two");
  await post(confirmed);
  assert.equal(count("sendDocument"), 3);
  assert.ok((await db.query("select refunded_at from threads_agent_charges")).rows[0].refunded_at);

  process.env.THREADS_AGENT_SALES_ENABLED = "true";
  process.env.THREADS_AGENT_PRICE_STARS = "173";
  const afterRefund = await buy();
  assert.notEqual(afterRefund.invoice.payload, second.invoice.payload);
  sendApprovalError = true;
  await post(checkout(afterRefund.invoice, "lost-answer"), 500);
  sendApprovalError = false;
  await post(checkout(afterRefund.invoice, "would-double-charge"));
  assert.equal(last("answerPreCheckoutQuery").ok, false);
  await post(checkout(afterRefund.invoice, "lost-answer"));
  assert.equal(last("answerPreCheckoutQuery").ok, true);

  const external = await buy(other);
  await post(checkout(external.invoice, "external-reversal", other));
  await post(receipt(external.invoice, "charge-reversed", 12345, other, "private", "refunded_payment"));
  await post(receipt(external.invoice, "charge-reversed", other));
  assert.equal(count("sendDocument", item => item.chat_id === String(other)), 0);
  assert.equal(await ledger({ p_action: "claim_resend", p_bot_scope: "live:12345", p_telegram_user_id: buyer,
    p_purchase_id: randomUUID(), p_claim: randomUUID() }), null);

  // Process stopped after committing both claims, before sending either Telegram message.
  const crashedBuyer = 91004;
  const crash = await buy(crashedBuyer);
  await post(checkout(crash.invoice, "crashed-process", crashedBuyer));
  const recovery = receipt(crash.invoice, "recover-after-lease", crashedBuyer);
  const persisted = await ledger({
    p_action: "settle", p_bot_scope: "test:12345", p_telegram_user_id: crashedBuyer,
    p_invoice_id: crash.invoice.payload.split(":")[1], p_amount: 173, p_charge_id: "recover-after-lease",
  });
  for (const action of ["claim_delivery", "claim_notice"]) {
    assert.equal((await ledger({ p_action: action, p_bot_scope: "test:12345",
      p_purchase_id: persisted.purchase_id, p_telegram_user_id: crashedBuyer, p_claim: randomUUID() })).telegram_user_id, crashedBuyer);
  }
  const docsBefore = count("sendDocument");
  const noticesBefore = count("sendMessage", item => item.chat_id === admin);
  await post(recovery, 500);
  assert.equal(count("sendDocument"), docsBefore);
  assert.equal(count("sendMessage", item => item.chat_id === admin), noticesBefore);
  await db.query("update threads_agent_charges set delivery_claim_until=now()-interval '1 second', notice_claim_until=now()-interval '1 second' where id=$1",
    [persisted.purchase_id]);
  await post(recovery);
  await post(recovery);
  assert.equal(count("sendDocument"), docsBefore + 1);
  assert.equal(count("sendMessage", item => item.chat_id === admin), noticesBefore + 1);

  Object.assign(process.env, {
    TELEGRAM_TEST_MODE: "false", THREADS_AGENT_TRIBUTE_ENABLED: "true", THREADS_AGENT_TRIBUTE_API_KEY: tributeKey,
    THREADS_AGENT_TRIBUTE_PRODUCT_ID: "456", THREADS_AGENT_TRIBUTE_PRICE_KOPECKS: "64900",
    THREADS_AGENT_TRIBUTE_MINI_APP_URL: "https://web.tribute.tg/p/pf6",
  });
  const tributeBuyer = 91005;
  await callback("threads:open", tributeBuyer);
  assert.doesNotMatch(last("sendMessage").text, /Tribute/u); // The browser URL cannot be sold from the bot.
  process.env.THREADS_AGENT_TRIBUTE_MINI_APP_URL = "https://t.me/tribute_bot/app?startapp=opaque_456";
  tributeQuote = 12;
  await callback("threads:open", tributeBuyer);
  assert.doesNotMatch(last("sendMessage").text, /Tribute/u); // Configured price differs from the approved product.
  tributeQuote = 64_900;

  const newProductBuyer = 91010;
  await db.query("insert into leads(telegram_user_id,telegram_chat_id) values ($1,$1)", [newProductBuyer]);
  const starsPrice = process.env.THREADS_AGENT_PRICE_STARS;
  process.env.THREADS_AGENT_PRICE_STARS = "";
  for (const status of ["pending", "rejected", "unknown"]) {
    tributeStatus = status;
    await callback("threads:open", newProductBuyer);
    assert.equal(buttons().some(button => button.callback_data === "threads:buy"), false, status);
  }
  tributeStatus = "new";
  await callback("threads:open", newProductBuyer);
  const buyNewProduct = buttons().find(button => button.callback_data === "threads:buy");
  assert.ok(buyNewProduct);
  await callback(buyNewProduct.callback_data, newProductBuyer);
  const acceptNewProduct = buttons().find(button => button.callback_data?.startsWith("threads:agree:"));
  await callback(acceptNewProduct.callback_data, newProductBuyer);
  const chooseNewProduct = buttons().find(button => button.callback_data?.startsWith("threads:tribute:"));
  await callback(chooseNewProduct.callback_data, newProductBuyer);
  assert.equal(buttons().find(button => button.url)?.url, process.env.THREADS_AGENT_TRIBUTE_MINI_APP_URL);
  tributeStatus = "approved";
  process.env.THREADS_AGENT_PRICE_STARS = starsPrice;

  await callback("threads:buy", tributeBuyer);
  const accepted = buttons().find(button => button.callback_data?.startsWith("threads:agree:"));
  assert.equal(buttons().some(button => button.url?.includes("t.me/tribute_bot/")), false);
  await callback(accepted.callback_data, tributeBuyer);
  assert.equal(buttons().some(button => button.url), false);
  const starsChoice = buttons().find(button => button.callback_data?.startsWith("threads:stars:")).callback_data;
  const tributeChoice = buttons().find(button => button.callback_data?.startsWith("threads:tribute:")).callback_data;
  assert.equal((await db.query("select provider from threads_agent_checkout_preferences where bot_scope='live:12345' and telegram_user_id=$1", [tributeBuyer])).rows[0].provider, null);
  const invoiceCount = count("sendInvoice");
  await callback(starsChoice, buyer); // Link consent only belongs to the buyer who accepted.
  assert.equal(count("sendInvoice"), invoiceCount);
  await callback(tributeChoice, tributeBuyer);
  assert.equal(buttons().find(button => button.url).url, process.env.THREADS_AGENT_TRIBUTE_MINI_APP_URL);
  await callback(starsChoice, tributeBuyer);
  assert.equal(count("sendInvoice"), invoiceCount);
  const nativeBeforeTribute = (await db.query("insert into threads_agent_invoices(bot_scope,telegram_user_id,amount,terms_key,terms_version,terms_url) " +
    "select bot_scope,telegram_user_id,173,terms_key,'test-v1','https://seller.test/terms/v1' from threads_agent_checkout_preferences " +
    "where bot_scope='live:12345' and telegram_user_id=$1 returning id", [tributeBuyer])).rows[0];
  await post(checkout({ payload: "threads_agent:" + nativeBeforeTribute.id, currency: "XTR", prices: [{ amount: 173 }] }, "stale-issued-native", tributeBuyer));
  assert.equal(last("answerPreCheckoutQuery").ok, false);
  for (const [payload, options] of [[{}, { signature: "0".repeat(64), status: 401 }], [{}, { changeBody: true, status: 401 }],
    [{ product_id: 123 }, {}], [{ amount: 649 }, { status: 422 }], [{ currency: "XTR" }, { status: 422 }],
    [{ transaction_id: null }, { status: 422 }]]) await tributePost(payload, options);
  assert.equal((await db.query("select count(*)::int n from threads_agent_charges where provider='tribute'")).rows[0].n, 0);

  process.env.THREADS_AGENT_TRIBUTE_ENABLED = "false";
  process.env.THREADS_AGENT_SALES_ENABLED = "false";
  await tributePost();
  await tributePost();
  assert.equal(count("sendDocument", item => item.chat_id === String(tributeBuyer)), 1);
  await tributePost({ telegram_user_id: other }, { status: 409 });
  await tributePost({ purchase_id: 702 }, { status: 409 }); // Transaction ID cannot be attached to a different purchase.
  process.env.THREADS_AGENT_TRIBUTE_ENABLED = "true";
  process.env.THREADS_AGENT_SALES_ENABLED = "true";
  await callback(starsChoice, tributeBuyer);
  assert.equal(count("sendInvoice"), invoiceCount);
  await callback("threads:resend", tributeBuyer);
  assert.equal(count("sendDocument", item => item.chat_id === String(tributeBuyer)), 2);
  await callback(starsChoice, tributeBuyer);
  assert.equal(count("sendInvoice"), invoiceCount); // The old provider pin remains after refund.

  const raceBuyer = 91008;
  await db.query("insert into leads(telegram_user_id,telegram_chat_id) values ($1,$1)", [raceBuyer]);
  await callback("threads:buy", raceBuyer);
  await callback(buttons().find(button => button.callback_data?.startsWith("threads:agree:")).callback_data, raceBuyer);
  const checkoutOutputs = () => telegram.filter(item => item.chat_id === raceBuyer && (
    item.method === "sendInvoice" || item.reply_markup?.inline_keyboard.flat().some(button => button.url?.startsWith("https://t.me/tribute"))
  ));
  await Promise.all([callback(starsChoice, raceBuyer), callback(tributeChoice, raceBuyer)]);
  assert.equal(checkoutOutputs().length, 1);
  const pinned = (await db.query("select provider from threads_agent_checkout_preferences where bot_scope='live:12345' and telegram_user_id=$1", [raceBuyer])).rows[0].provider;
  assert.equal(checkoutOutputs()[0].method === "sendInvoice", pinned === "stars");
  const otherChoice = pinned === "stars" ? tributeChoice : starsChoice;
  await callback(otherChoice, raceBuyer);
  assert.equal(checkoutOutputs().length, 1);

  const starsBuyer = 91009;
  await db.query("insert into leads(telegram_user_id,telegram_chat_id) values ($1,$1)", [starsBuyer]);
  const starsChosen = await buy(starsBuyer);
  await callback(tributeChoice, starsBuyer);
  assert.equal(buttons().some(button => button.url), false);
  process.env.THREADS_AGENT_PRICE_STARS = "";
  await callback(tributeChoice, starsBuyer);
  assert.equal(buttons().some(button => button.url), false);
  process.env.THREADS_AGENT_PRICE_STARS = "173";
  await callback(starsChosen.choice, starsBuyer);
  assert.equal(last("sendInvoice").chat_id, starsBuyer);
  assert.equal(last("sendInvoice").payload, starsChosen.invoice.payload);
  const tributeNotice = telegram.findLast(item => /\/threadstributerefund [a-f0-9-]+/u.test(item.text ?? ""));
  const tributeCommand = /\/threadstributerefund [a-f0-9-]+/u.exec(tributeNotice.text)[0];
  await post({ message: chatMessage(other, { text: tributeCommand }) });
  await post({ message: chatMessage(admin, { text: tributeCommand.replace("threadstributerefund", "threadsrefund") }) });
  assert.equal(providerRefunds.length, 0);
  await post({ message: chatMessage(admin, { text: tributeCommand }) });
  await post({ message: chatMessage(admin, { text: tributeCommand }) });
  assert.deepEqual(providerRefunds, [701]);
  await tributePost({}, { event: "digital_product_refunded" });
  await callback("threads:resend", tributeBuyer);
  assert.equal(count("sendDocument", item => item.chat_id === String(tributeBuyer)), 2);

  const browserBuyer = 91006;
  const browserReceipt = { telegram_user_id: browserBuyer, purchase_id: 703, transaction_id: 1703 };
  await tributePost(browserReceipt);
  assert.equal(count("sendDocument", item => item.chat_id === String(browserBuyer)), 0);
  await db.query("insert into leads(telegram_user_id,telegram_chat_id) values ($1,$1)", [browserBuyer]);
  await callback("threads:open", browserBuyer); // Lead now exists after starting the bot.
  assert.equal(count("sendDocument", item => item.chat_id === String(browserBuyer)), 1);
  const reversed = { telegram_user_id: other, purchase_id: 704, transaction_id: 1704 };
  await tributePost(reversed, { event: "digital_product_refunded" });
  await tributePost(reversed);
  assert.equal(count("sendDocument", item => item.chat_id === String(other)), 0);

  // Tribute can settle a shared checkout after a native invoice has already been approved.
  const parallelBuyer = 91007;
  await db.query("insert into leads(telegram_user_id,telegram_chat_id) values ($1,$1)", [parallelBuyer]);
  process.env.THREADS_AGENT_TRIBUTE_ENABLED = "false";
  const parallel = await buy(parallelBuyer);
  await post(checkout(parallel.invoice, "approved-before-tribute", parallelBuyer));
  assert.equal(last("answerPreCheckoutQuery").ok, true);
  await db.query("update threads_agent_invoices set expires_at=now()-interval '1 second' where id=$1",
    [parallel.invoice.payload.split(":")[1]]);
  await post(checkout(parallel.invoice, "approved-before-tribute", parallelBuyer));
  assert.equal(last("answerPreCheckoutQuery").ok, false);
  const parallelTribute = { telegram_user_id: parallelBuyer, purchase_id: 705, transaction_id: 1705 };
  await tributePost(parallelTribute);
  await post(receipt(parallel.invoice, "native-paid-after-tribute", parallelBuyer));
  assert.equal(count("sendDocument", item => item.chat_id === String(parallelBuyer)), 1);
  assert.deepEqual((await db.query("select provider from threads_agent_charges where telegram_user_id=$1 order by provider", [parallelBuyer])).rows,
    [{ provider: "stars" }, { provider: "tribute" }]);
  await tributePost(parallelTribute, { event: "digital_product_refunded" });
  await callback("threads:resend", parallelBuyer);
  assert.equal(count("sendDocument", item => item.chat_id === String(parallelBuyer)), 2);

  console.log("PASS: migration 019, Stars and Tribute webhooks, entitlements, provider-specific refunds and recovery after expired claims.");
} finally {
  globalThis.fetch = originalFetch;
  await db.close();
}
