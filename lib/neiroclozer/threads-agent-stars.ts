import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readPrivateThreadsAgentAsset, threadsAgentCommerce } from "@/lib/storage/supabase";
import {
  getTributeCheckout, getTributeReceiptSettings, hasTributeSignature, refundTributePurchase, verifyTributeProduct,
} from "@/lib/neiroclozer/threads-agent-tribute";
import { sendGeneratedVisual } from "@/lib/neiroclozer/visuals";
import {
  answerStarsPreCheckout, refundStarPayment, sendDocument, sendTextMessage, sendThreadsAgentInvoice,
  type TelegramPrivateTextMessage, type TelegramUpdate,
} from "@/lib/telegram";
import { trackUserEvent } from "@/lib/tracking/events";

export const THREADS_AGENT_OPEN = "threads:open";
export const THREADS_AGENT_BACK = "threads:back";
const BUY = "threads:buy";
const RESEND = "threads:resend";
const AGREE = "threads:agree:";
const PAY_STARS = "threads:stars:";
const PAY_TRIBUTE = "threads:tribute:";
const PAYLOAD_PREFIX = "threads_agent:";
const FILE_NAME = "threads-agent.html";
const FILE_SHA256 = "a14e1712104e20ba02a6c709769193c36a97f022eb2a1a42b69f429ff53af43f";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const payloadPattern = new RegExp("^" + PAYLOAD_PREFIX + "(" + UUID + ")$");
const refundPattern = new RegExp("^/(threadsrefund|threadstributerefund)(?:@[a-z0-9_]+)?(?: (" + UUID + "))?$", "i");

export const THREADS_AGENT_WELCOME = "Также я собрал готовые AI-решения для работы и повседневной жизни, которые ты можешь попробовать самостоятельно.\n\n🔥 Новинка: Threads-агент. Узнай, как собрать собственного AI-агента, который будет искать потенциальных клиентов в Threads по горячим запросам";

const back = [{ text: "Назад", callback_data: THREADS_AGENT_BACK }];
const unavailable = "Покупка Threads-агента пока недоступна. Если ты уже оплатил инструкцию, напиши продавцу через /paysupport.";
const alreadyOwned = "✅ У тебя уже есть доступ к Threads-агенту";
const paymentPending = "Уже есть платёж на проверке. Если доступ не появился, обратись в /paysupport.";

type CommerceInput = Omit<Parameters<typeof threadsAgentCommerce>[0], "p_bot_scope">;

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function adminId() {
  const value = Number(process.env.TELEGRAM_ADMIN_USER_ID);
  return positiveId(value) ? value : null;
}

function merchantLink(value: string | undefined) {
  try {
    const url = new URL(value?.trim() ?? "");
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function paymentScope() {
  const bot = process.env.TELEGRAM_BOT_TOKEN?.trim().split(":")[0];
  if (!bot || !/^[1-9]\d*$/.test(bot)) throw new Error("Threads Agent bot configuration missing");
  return (process.env.TELEGRAM_TEST_MODE === "true" ? "test:" : "live:") + bot;
}

function authenticatedCommerce() {
  // The webhook already checked the header. Legacy mode without a secret cannot use commerce.
  return /^[A-Za-z0-9_-]{1,256}$/.test(process.env.TELEGRAM_WEBHOOK_SECRET ?? "");
}

async function commerce(input: CommerceInput) {
  try {
    return await threadsAgentCommerce({ ...input, p_bot_scope: paymentScope() });
  } catch {
    throw new Error("Threads Agent ledger unavailable");
  }
}

function saleSettings() {
  const amountValue = process.env.THREADS_AGENT_PRICE_STARS?.trim() ?? "";
  const parsedAmount = Number(amountValue);
  const amount = /^[1-9]\d*$/.test(amountValue) && positiveId(parsedAmount) && parsedAmount <= 2_147_483_647
    ? parsedAmount : null;
  const tribute = getTributeCheckout();
  const termsUrl = merchantLink(process.env.THREADS_AGENT_TERMS_URL);
  const supportUrl = merchantLink(process.env.THREADS_AGENT_SUPPORT_URL);
  const version = process.env.THREADS_AGENT_TERMS_VERSION?.trim();
  if (process.env.THREADS_AGENT_SALES_ENABLED !== "true" || !authenticatedCommerce() ||
    process.env.STORAGE_DRIVER?.trim().toLowerCase() !== "supabase" || !adminId() ||
    (!amount && !tribute) ||
    !termsUrl || !supportUrl || !version || version.length > 64) return null;

  const termsKey = createHash("sha256").update(JSON.stringify([version, termsUrl, supportUrl, amount, tribute])).digest("hex");
  const key = termsKey.slice(0, 32);
  return { amount, tribute, termsUrl, version, termsKey, agreement: AGREE + key, stars: PAY_STARS + key, tributeChoice: PAY_TRIBUTE + key };
}

async function verifiedAsset() {
  const bytes = process.env.VERCEL || process.env.NODE_ENV === "production"
    ? await readPrivateThreadsAgentAsset()
    : await readFile(join(process.cwd(), ".private", "threads-agent", FILE_NAME));
  if (createHash("sha256").update(bytes).digest("hex") !== FILE_SHA256) throw new Error("Threads Agent asset checksum mismatch");
  return bytes;
}

async function readySale(verifyTribute = false) {
  const settings = saleSettings();
  if (!settings) return null;
  try {
    const [, tributeReady] = await Promise.all([
      verifiedAsset(),
      verifyTribute && settings.tribute ? verifyTributeProduct(settings.tribute) : true,
    ]);
    return settings.amount || tributeReady ? { ...settings, tribute: tributeReady ? settings.tribute : null } : null;
  } catch {
    return null;
  }
}

function rubles(kopecks: number) {
  return new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" }).format(kopecks / 100);
}

function availableMethods(settings: NonNullable<ReturnType<typeof saleSettings>>, selected?: "stars" | "tribute" | null) {
  const methods = [];
  if (settings.amount && (!selected || selected === "stars")) {
    methods.push({ provider: "stars" as const, amount: settings.amount, choice: settings.stars, label: "⭐ Telegram Stars · " + settings.amount + " ⭐", url: null });
  }
  if (settings.tribute && (!selected || selected === "tribute")) {
    methods.push({ provider: "tribute" as const, amount: settings.tribute.amount, choice: settings.tributeChoice,
      label: "Tribute · базовая цена " + rubles(settings.tribute.amount), url: settings.tribute.url });
  }
  return methods;
}

function paymentFields(payment: { currency: string; total_amount: number; invoice_payload: string }) {
  const match = typeof payment.invoice_payload === "string" && payloadPattern.exec(payment.invoice_payload);
  return match && payment.currency === "XTR" && positiveId(payment.total_amount) && payment.total_amount <= 2_147_483_647
    ? { p_invoice_id: match[1], p_amount: payment.total_amount }
    : null;
}

async function deliver(purchaseId: string, userId: number, resend = false) {
  const claim = randomUUID();
  const scope = { p_purchase_id: purchaseId, p_telegram_user_id: userId, p_claim: claim };
  const row = await commerce({ ...scope, p_action: resend ? "claim_resend" : "claim_delivery" });
  if (row?.busy && !resend) throw new Error("Threads Agent document delivery is in progress");
  if (row?.telegram_user_id !== userId) return false;
  try {
    const bytes = await verifiedAsset();
    await sendDocument(userId, new Blob([new Uint8Array(bytes)], { type: "text/html;charset=utf-8" }), FILE_NAME,
      "Threads-агент. Скачай HTML-файл и открой его в браузере.", 8000);
  } catch {
    await commerce({ ...scope, p_action: "finish_delivery" });
    throw new Error("Threads Agent document delivery failed");
  }
  await commerce({ ...scope, p_action: "finish_delivery", p_success: true });
  return true;
}

async function notifySale(purchaseId: string, userId: number) {
  const scope = { p_purchase_id: purchaseId, p_telegram_user_id: userId, p_claim: randomUUID() };
  const row = await commerce({ ...scope, p_action: "claim_notice" });
  if (row?.busy) throw new Error("Threads Agent admin notice is in progress");
  if (row?.telegram_user_id !== userId) return;
  try {
    const admin = adminId();
    if (!admin) throw new Error("Threads Agent admin notice configuration missing");
    const status = row.refunded ? " (возврат уже зарегистрирован)" : "";
    const tribute = row.provider === "tribute";
    const amount = tribute ? rubles(row.amount ?? 0) : row.amount + " ⭐";
    await sendTextMessage(admin, "Threads-агент · " + (tribute ? "Tribute" : "Telegram Stars") + ": оплата **" + amount + "**" + status +
      "\nПокупатель Telegram: " + userId + "\n" + (tribute ? "Возврат оплаты Stars в Tribute: /threadstributerefund " : "Возврат: /threadsrefund ") + purchaseId +
      (tribute ? "\nПо оплате картой обращайся в поддержку Tribute." : ""),
    undefined, 8000);
  } catch {
    await commerce({ ...scope, p_action: "finish_notice" });
    throw new Error("Threads Agent admin notice failed");
  }
  await commerce({ ...scope, p_action: "finish_notice", p_success: true });
}

async function completePayment(purchaseId: string, userId: number, awaitingStart = false) {
  const effects = await Promise.allSettled([awaitingStart ? undefined : deliver(purchaseId, userId), notifySale(purchaseId, userId)]);
  if (effects.some(effect => effect.status === "rejected")) throw new Error("Threads Agent post-payment effect requires retry");
}

export async function handleThreadsPaymentUpdate(update: TelegramUpdate) {
  const checkout = update.pre_checkout_query;
  if (checkout) {
    if (!authenticatedCommerce() || typeof checkout.id !== "string" || !checkout.id) return true;
    let approved = false;
    const fields = paymentFields(checkout);
    const buyer = checkout.from;
    if (fields && positiveId(buyer?.id) && !buyer.is_bot) {
      try {
        const settings = await readySale();
        if (settings?.amount === fields.p_amount) {
          const row = await commerce({ ...fields, p_action: "approve", p_telegram_user_id: buyer.id,
            p_terms_key: settings.termsKey, p_pre_checkout_id: checkout.id });
          approved = row?.approved === true;
        }
      } catch {
        console.error("Threads Agent pre-checkout readiness failed");
      }
    }
    await answerStarsPreCheckout(checkout.id, approved);
    return true;
  }

  const message = update.message;
  const paid = message?.successful_payment;
  const refund = message?.refunded_payment;
  if (!message || (!paid && !refund)) return false;
  // A refund service message can have a different sender. Match its private chat and exact ledger keys.
  if (!authenticatedCommerce() || message.chat?.type !== "private" || !positiveId(message.chat.id) ||
    (paid && (message.from?.id !== message.chat.id || message.from.is_bot))) return true;

  const receipt = paid ?? refund!;
  const fields = paymentFields(receipt);
  const chargeId = receipt.telegram_payment_charge_id;
  if (!fields || typeof chargeId !== "string" || !chargeId || chargeId.length > 512) return true;
  const userId = message.chat.id;
  const result = await commerce({ ...fields, p_action: paid ? "settle" : "observe_refund",
    p_telegram_user_id: userId, p_charge_id: chargeId });
  const purchaseId = result?.purchase_id;
  if (!purchaseId) {
    console.error("Threads Agent received an unmatched Telegram receipt");
    return true;
  }
  if (paid) await completePayment(purchaseId, userId);
  return true;
}

export async function handleTributePaymentUpdate(request: Request) {
  const settings = getTributeReceiptSettings();
  if (!settings) return Response.json({ status: "unavailable" }, { status: 503 });
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!hasTributeSignature(bytes, request.headers.get("trbt-signature"), settings.key)) {
    return Response.json({ status: "invalid signature" }, { status: 401 });
  }
  let event: { name?: unknown; payload?: Record<string, unknown> };
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return Response.json({ status: "invalid event" }, { status: 400 });
  }
  if (typeof event?.name !== "string") return Response.json({ status: "invalid event" }, { status: 400 });
  const paid = event.name === "new_digital_product";
  if (!paid && event.name !== "digital_product_refunded") return Response.json({ status: "ok" });
  const payload = event.payload;
  if (!positiveId(payload?.product_id)) return Response.json({ status: "invalid product" }, { status: 400 });
  if (payload.product_id !== settings.productId) return Response.json({ status: "ok" });
  if (payload.amount !== settings.amount || typeof payload.currency !== "string" || payload.currency.toUpperCase() !== "RUB" ||
    !positiveId(payload.telegram_user_id) || !positiveId(payload.purchase_id) || !positiveId(payload.transaction_id)) {
    return Response.json({ status: "invalid receipt" }, { status: 422 });
  }
  const row = await commerce({
    p_action: paid ? "settle_tribute" : "observe_tribute_refund",
    p_telegram_user_id: payload.telegram_user_id, p_amount: settings.amount, p_tribute_product_id: settings.productId,
    p_tribute_purchase_id: payload.purchase_id, p_tribute_transaction_id: payload.transaction_id,
  });
  if (!row?.purchase_id) return Response.json({ status: "receipt conflict" }, { status: 409 });
  if (paid) await completePayment(row.purchase_id, payload.telegram_user_id, row.awaiting_start);
  return Response.json({ status: "ok" });
}

export async function handleThreadsPaymentCommand(message: TelegramPrivateTextMessage) {
  const command = message.text.trim();
  const termsCommand = /^\/terms(?:@[a-z0-9_]+)?$/i.test(command);
  const supportCommand = /^\/paysupport(?:@[a-z0-9_]+)?$/i.test(command);
  const refund = refundPattern.exec(command);
  if (!termsCommand && !supportCommand && !refund) return false;
  const chat = message.telegramChatId;
  if (!message.isPlainText || !positiveId(chat) || message.telegramUserId !== chat || !authenticatedCommerce()) return true;
  if (termsCommand) {
    const termsUrl = merchantLink(process.env.THREADS_AGENT_TERMS_URL);
    await sendTextMessage(chat, termsUrl
      ? "**Условия покупки Threads-агента**\n\nПосле подтверждения оплаты бот пришлёт HTML-файл в этот чат. Скачать его повторно можно из раздела «Threads-агент». Вопросы по оплате и возврату — /paysupport."
      : "Условия покупки Threads-агента пока недоступны. По уже проведённым платежам — /paysupport.",
    termsUrl ? { inline_keyboard: [[{ text: "Прочитать условия продавца", url: termsUrl }]] } : undefined);
    return true;
  }
  if (supportCommand) {
    const url = merchantLink(process.env.THREADS_AGENT_SUPPORT_URL);
    await sendTextMessage(chat, url ? "Вопрос по оплате, получению инструкции или возврату? Напиши в поддержку продавца и приложи квитанцию из Telegram."
      : "Контакт поддержки сейчас недоступен. Сохрани квитанцию об оплате и попробуй /paysupport позже.",
    url ? { inline_keyboard: [[{ text: "Написать в поддержку", url }]] } : undefined);
    return true;
  }

  if (!refund || chat !== adminId()) return true;
  const tribute = refund[1].toLowerCase() === "threadstributerefund";
  if (!refund[2]) {
    await sendTextMessage(chat, "Скопируй команду возврата и ID покупки из уведомления о платеже.");
    return true;
  }
  const tributeSettings = tribute ? getTributeReceiptSettings() : null;
  if (tribute && !tributeSettings) {
    await sendTextMessage(chat, "Возврат через Tribute пока недоступен. Проверь настройки Tribute.");
    return true;
  }
  const scope = { p_purchase_id: refund[2], p_claim: randomUUID(), p_provider: tribute ? "tribute" as const : "stars" as const };
  const row = await commerce({ ...scope, p_action: "claim_refund" });
  const owner = row?.telegram_user_id;
  if (!row || !positiveId(owner) || (tribute ? !positiveId(row.tribute_purchase_id) : !row.charge_id)) {
    await sendTextMessage(chat, "Возврат недоступен. Проверь ID покупки и её статус.");
    return true;
  }
  let refunded = false;
  try {
    refunded = tributeSettings
      ? await refundTributePurchase(row.tribute_purchase_id!, tributeSettings.key)
      : await refundStarPayment(owner, row.charge_id!);
  } catch {
    // Even a lost response can represent a real refund. Keep access suspended until reconciliation.
  }
  await commerce({ ...scope, p_action: "finish_refund", p_success: refunded });
  await sendTextMessage(chat, refunded ? "Возврат подтверждён. Доступ по этой покупке закрыт."
    : "Возврат не подтверждён. Доступ по этой покупке приостановлен до сверки платежа." +
      (tribute ? " Возврат оплаты картой оформляется через поддержку Tribute." : ""));
  return true;
}

export async function handleThreadsAgentOffer(message: TelegramPrivateTextMessage, leadId: string | undefined) {
  const action = message.text;
  if (!action.startsWith("threads:")) return false;
  const chat = message.telegramChatId;
  if (!message.callbackQueryId || !positiveId(chat) || message.telegramUserId !== chat) return true;
  if (action === THREADS_AGENT_BACK) return false;
  const reply = (text: string, buttons: Parameters<typeof sendTextMessage>[2] = { inline_keyboard: [back] }) =>
    sendTextMessage(chat, text, buttons);

  if (action === THREADS_AGENT_OPEN && leadId && authenticatedCommerce()) {
    await trackUserEvent({ userId: leadId, eventName: "threads_agent_opened" }).catch(() => undefined);
  }

  const canCheckAccess = authenticatedCommerce() && process.env.SUPABASE_URL?.trim() && process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const access = canCheckAccess ? await commerce({ p_action: "lookup", p_telegram_user_id: chat }).catch(() => null) : null;
  if (access?.purchase_id) {
    if (action === RESEND) {
      try {
        if (!await deliver(access.purchase_id, chat, true)) await reply("Выдача уже обрабатывается. Попробуй чуть позже.");
      } catch {
        await reply("Файл временно недоступен. Попробуй получить его повторно или обратись в /paysupport.");
      }
    } else {
      await reply(alreadyOwned, { inline_keyboard: [[{ text: "📥 Получить инструкцию повторно", callback_data: RESEND }], back] });
      await deliver(access.purchase_id, chat).catch(() => console.error("Threads Agent document delivery requires retry"));
    }
    await notifySale(access.purchase_id, chat).catch(() => console.error("Threads Agent admin notice requires retry"));
    return true;
  }
  const settings = access && !access.pending && leadId ? await readySale(true) : null;
  const methods = settings ? availableMethods(settings, access?.provider) : [];
  if (action === THREADS_AGENT_OPEN) {
    if (leadId && authenticatedCommerce()) await sendGeneratedVisual(chat, leadId, {
      screenKey: "threads-agent:true-space", type: "material", title: "Threads Agent / TRUE SPACE", category: "business",
      description: "True Space field manual cover. Cream and warm paper, charcoal ink and a single rust red accent. " +
        "Editorial still life: a stack of printed discussion fragments with unreadable lines, one highlighted warm lead, and a slim laptop in natural sidelight. " +
        "Show the process of spotting a hot discussion among everyday conversation. Cropped objects and quiet negative space, no readable type.",
    });
    await reply([
      "**Threads-агент. Находи в Threads людей, которым сейчас нужны твои услуги**",
      "Для экспертов, фрилансеров и сервисных бизнесов, которые тратят время на ручной поиск таких публикаций.",
      "По инструкции из шести шагов соберёшь в Codex локального помощника на Playwright и Chromium. Он помогает находить релевантные обсуждения и готовить черновики ответов для твоей проверки.",
      "В HTML-инструкции есть мастер-промпт, ручной вход в Threads, настройка под твой контекст и проверка на тестовых публикациях.",
      methods.length ? methods.map(method => "**" + method.label + "**").join("\n") + "\nУсловия — /terms. Поддержка продавца — /paysupport."
        : access?.pending ? paymentPending : unavailable,
    ].join("\n\n"), { inline_keyboard: [...(methods.length ? [[{ text: "🔥 Купить инструкцию", callback_data: BUY }]] : []), back] });
  } else if (!settings || !methods.length || action === RESEND) {
    await reply(access?.pending ? paymentPending : unavailable);
  } else if (action === BUY || (action.startsWith(AGREE) && action !== settings.agreement) ||
    (action.startsWith(PAY_STARS) && action !== settings.stars) ||
    (action.startsWith(PAY_TRIBUTE) && action !== settings.tributeChoice)) {
    await reply("**Условия покупки**\n\n" + methods.map(method => method.label).join("\n") + "\n\n" +
      "Ознакомься с условиями и подтверди их перед оплатой. Вопросы по оплате — /paysupport.", { inline_keyboard: [
      [{ text: "Прочитать условия", url: settings.termsUrl }],
      [{ text: "Принимаю условия", callback_data: settings.agreement }],
      back,
    ] });
  } else if (action === settings.agreement) {
    const accepted = await commerce({ p_action: "accept_terms", p_telegram_user_id: chat, p_terms_key: settings.termsKey });
    const available = accepted?.accepted ? availableMethods(settings, accepted.provider) : [];
    if (available.length) {
      await reply(available.length > 1 ? "**Выбери способ оплаты**\n\nБот сохранит способ для этой инструкции, когда откроешь оплату."
        : "**Выбранный доступный способ оплаты**", { inline_keyboard: [
        ...available.map(method => [{ text: method.label, callback_data: method.choice }]), back,
      ] });
      return true;
    }
    await reply(paymentPending);
  } else if (action === settings.stars || action === settings.tributeChoice) {
    const method = methods.find(candidate => candidate.choice === action);
    const issued = method ? await commerce({
      p_action: "issue", p_telegram_user_id: chat, p_terms_key: settings.termsKey,
      p_terms_version: settings.version, p_terms_url: settings.termsUrl, p_provider: method.provider, p_amount: method.amount,
    }) : null;
    if (method && issued?.invoice_id) {
      if (method.url) {
        await reply("Tribute покажет итоговую сумму в Stars перед оплатой. Если в мини-приложении доступно пополнение через СБП, можешь воспользоваться им.",
          { inline_keyboard: [[{ text: "Оплатить через Tribute", url: method.url }], back] });
      } else {
        await sendThreadsAgentInvoice(chat, PAYLOAD_PREFIX + issued.invoice_id, method.amount);
      }
      return true;
    }
    await reply("Продолжи оплату выбранным способом. Открой предложение, чтобы уточнить статус и условия.", { inline_keyboard: [
      [{ text: "🤖 Threads-агент", callback_data: THREADS_AGENT_OPEN }], back,
    ] });
  }
  return true;
}
