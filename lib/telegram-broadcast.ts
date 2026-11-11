import "server-only";
import { randomUUID } from "node:crypto";
import { claimBroadcastBatch, createBroadcast, enqueueBroadcast, failBroadcast, getAdminBroadcast, patchBroadcast, resumeBroadcast, settleBroadcastBatch } from "@/lib/storage";
import { publishBroadcast } from "@/lib/broadcast-queue";
import { generateBroadcastVisual } from "@/lib/neiroclozer/visuals";
import { sendPhoto, sendTextMessage as sendTelegramText, TelegramApiError, type TelegramPrivateTextMessage } from "@/lib/telegram";
import type { Broadcast } from "@/lib/broadcast-types";

const PREFIX = "admin:bc:";
const sendTextMessage = (chatId: number, text: string, markup?: Parameters<typeof sendTelegramText>[2]) => sendTelegramText(chatId, text, markup, 8_000);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const activeDraft = (job: Broadcast) => job.draft_status !== null;

export function formatBroadcastText(text: string) {
  const normalized = text.replace(/\r\n?/g, "\n").split("\n").map(line => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const [heading, ...body] = normalized.split("\n\n");
  // Emphasize a short standalone opening; never rewrite words or existing markup.
  if (body.length && normalized.length <= 3996 && heading.length <= 100 && !/[\n*`]|https?:\/\//.test(heading)) return `**${heading}**\n\n${body.join("\n\n")}`;
  return normalized;
}

function controls(job: Broadcast) {
  const button = (text: string, action: string) => ({ text, callback_data: `${PREFIX}${action}:${job.id}:${job.revision}` });
  if (job.draft_status !== "preview") return { inline_keyboard: [
    ...(job.draft_status === "preparing" ? [[button("✏️ Изменить текст", "edit")]] : []),
    [button("❌ Отмена", "cancel")],
  ] };
  return { inline_keyboard: [
    [button("✅ Отправить всем", "send")],
    [button("✏️ Изменить текст", "edit"), button("🖼 Перегенерировать картинку", "image")],
    [button("❌ Отмена", "cancel")],
  ] };
}

async function preview(job: Broadcast, photoAlreadyShown = false) {
  const caption = job.text.length <= 900;
  if (job.photo_file_id && !photoAlreadyShown) {
    await sendPhoto(job.chat_id, job.photo_file_id, caption ? job.text : undefined, caption ? controls(job) : undefined);
  }
  if (!job.photo_file_id || !caption || photoAlreadyShown) await sendTextMessage(job.chat_id, job.text, controls(job));
}

async function prepare(job: Broadcast, text: string) {
  const claimed = await patchBroadcast(job.id, job.revision, { status: "preparing", text, photo_file_id: null });
  if (!claimed) return;
  let fileId: string | null = null;
  // Upload the image once to Telegram; recipient delivery reuses its durable file_id.
  try {
    const image = await generateBroadcastVisual(text);
    const latest = await getAdminBroadcast(job.admin_id);
    if (latest?.id !== claimed.id || latest.revision !== claimed.revision || latest.draft_status !== "preparing") return;
    fileId = await sendPhoto(job.chat_id, image);
  }
  catch (error) {
    console.error("Broadcast image unavailable:", error instanceof Error ? error.name : "unknown");
  }
  const ready = await patchBroadcast(job.id, claimed.revision, { status: "preview", photo_file_id: fileId });
  if (!ready) return; // A cancel/edit superseded this preparation.
  if (!fileId) await sendTextMessage(job.chat_id, "Картинка недоступна. Можно отправить рассылку без картинки или попробовать генерацию ещё раз.");
  await sleep(1_100);
  const latest = await getAdminBroadcast(job.admin_id);
  if (latest?.id !== ready.id || latest.revision !== ready.revision || latest.draft_status !== "preview") return;
  await preview(ready, Boolean(fileId));
}

export function broadcastRetryMarkup(job: Broadcast) {
  return { inline_keyboard: [[{ text: "🔄 Повторить запуск", callback_data: `${PREFIX}retry:${job.id}:${job.revision}` }],
    [{ text: "❌ Отмена", callback_data: `${PREFIX}cancel:${job.id}:${job.revision}` }]] };
}

async function launch(job: Broadcast) {
  try { await publishBroadcast(job); }
  catch (error) {
    console.error("Broadcast queue unavailable:", error instanceof Error ? error.name : "unknown");
    const failed = await failBroadcast(job.id, "queue_unavailable");
    await sendTextMessage(job.chat_id, "Не удалось запустить фоновую рассылку. Попробуй повторить запуск.", broadcastRetryMarkup(failed ?? job));
    return;
  }
  await sendTextMessage(job.chat_id, "✅ Рассылка запущена");
}

export async function handleBroadcastAdmin(message: TelegramPrivateTextMessage) {
  // Defense in depth: this module must remain safe if called outside telegram-admin.
  const adminId = Number(process.env.TELEGRAM_ADMIN_USER_ID);
  if (!Number.isSafeInteger(adminId) || adminId <= 0 || message.telegramUserId !== adminId || message.telegramChatId !== adminId) return false;
  const text = message.text;
  if (text === `${PREFIX}start` && message.callbackQueryId) {
    const job = await createBroadcast(adminId, message.telegramChatId);
    if (job.draft_status === "preview") await preview(job);
    else if (job.status === "failed") await sendTextMessage(job.chat_id, "Фоновая рассылка остановлена. Можно повторить запуск с сохранённого места.", broadcastRetryMarkup(job));
    else if (!job.draft_status) await sendTextMessage(job.chat_id, `Рассылка выполняется: ${job.cursor}/${job.total}. Итог придёт сюда после завершения.`,
      { inline_keyboard: broadcastRetryMarkup(job).inline_keyboard.slice(0, 1) });
    else await sendTextMessage(job.chat_id, job.draft_status === "preparing" ? "Готовлю превью. Можно изменить текст или отменить рассылку." : "Отправь текст поста обычным сообщением (до 4000 символов).", controls(job));
    return true;
  }
  const job = await getAdminBroadcast(adminId);
  if (text.startsWith(PREFIX)) {
    if (!message.callbackQueryId) return true; // Text cannot confirm a broadcast.
    const [action, id, version] = text.slice(PREFIX.length).split(":");
    // Repeated confirmation repairs a crash between snapshot and queue publish.
    if (job?.id === id && !job.draft_status && ["send", "retry"].includes(action) && ["pending", "processing", "failed"].includes(job.status)) {
      const resumed = job.status === "failed" ? await resumeBroadcast(job.id) : job;
      if (resumed) await launch(resumed);
      return true;
    }
    if (!job || job.id !== id || String(job.revision) !== version || (!activeDraft(job) && !(job.status === "failed" && action === "cancel"))) {
      await sendTextMessage(message.telegramChatId, "Эта кнопка устарела. Открой «📣 Рассылка» в /admin.");
      return true;
    }
    if (action === "cancel") {
      if (await patchBroadcast(job.id, job.revision, { status: "cancelled" })) await sendTextMessage(job.chat_id, "Рассылка отменена.");
    } else if (action === "edit") {
      const editing = await patchBroadcast(job.id, job.revision, { status: "editing" });
      if (editing) await sendTextMessage(job.chat_id, "Отправь новый текст поста целиком.", controls(editing));
    } else if (action === "image" && job.draft_status === "preview") await prepare(job, job.text);
    else if (action === "send" && job.draft_status === "preview") {
      const excluded = [adminId, Number(process.env.ADMIN_TELEGRAM_ID)].filter(id => Number.isSafeInteger(id) && id > 0);
      const queued = await enqueueBroadcast(job.id, job.revision, excluded);
      if (queued) await launch(queued);
    }
    return true;
  }
  if (!job || !activeDraft(job)) return false;
  if (message.callbackQueryId || text.startsWith("/")) {
    // Explicit navigation exits draft composition without touching the user's existing flow.
    await patchBroadcast(job.id, job.revision, { status: "cancelled" });
    return false;
  }
  if (message.isPlainText === false || message.document || message.photoFileId || message.videoNoteFileId) {
    await sendTextMessage(job.chat_id, "Нужен текст обычным сообщением."); return true;
  }
  if (job.draft_status === "input" || job.draft_status === "editing") {
    const formatted = formatBroadcastText(text);
    if (!formatted || formatted.length > 4000) await sendTextMessage(job.chat_id, "Пришли непустой текст до 4000 символов.", controls(job));
    else await prepare(job, formatted);
  } else await sendTextMessage(job.chat_id, "Используй кнопки превью. Для нового текста нажми «✏️ Изменить текст».", controls(job));
  return true;
}

export function broadcastSummary(job: Broadcast) {
  return `${job.status === "failed" ? "📣 Рассылка остановлена" : "📣 Рассылка завершена"}\n\nОтправлено: ${job.sent}\nНе доставлено: ${job.failed}\nВсего: ${job.total}`;
}

export async function sendBroadcastBatch(jobId?: string) {
  const token = randomUUID();
  const batch = await claimBroadcastBatch(token, new Date().toISOString(), jobId);
  if (!batch) return { processed: 0 };
  const { job, recipients } = batch;
  const started = Date.now();
  let processed = 0;
  let retryAt = new Date().toISOString();
  for (const recipient of recipients) {
    if (Date.now() - started > 25_000) break; // At most two bounded Telegram requests remain.
    if (!await settleBroadcastBatch(job.id, token, [{ user_id: recipient.user_id, status: "processing" }], false, retryAt)) throw new Error("Lost broadcast lease");
    const caption = job.text.length <= 900;
    let photoSent = recipient.photo_sent;
    let outcome: "sent" | "failed" | "pending" = "sent";
    let blocked = false;
    try {
      if (job.photo_file_id && !photoSent) {
        await sendPhoto(recipient.chat_id, job.photo_file_id, caption ? job.text : undefined);
        photoSent = true;
        if (!caption) {
          // Persist the first half, so retry_after on text does not duplicate the photo.
          if (!await settleBroadcastBatch(job.id, token, [{ user_id: recipient.user_id, status: "processing", photo_sent: true }], false, retryAt)) throw new Error("Lost broadcast lease");
          await sleep(1_100); // One message per second per private chat.
        }
      }
      if (!job.photo_file_id || !caption) await sendTextMessage(recipient.chat_id, job.text);
    } catch (error) {
      if (error instanceof TelegramApiError && error.status === 429) {
        outcome = "pending";
        const delay = Number.isFinite(error.retryAfter) && error.retryAfter! > 0 ? error.retryAfter! : 60;
        retryAt = new Date(Date.now() + delay * 1_000 + 1_000).toISOString();
      } else {
        outcome = "failed";
        blocked = error instanceof TelegramApiError && (error.status === 403 || (error.status === 400 && /chat not found|user is deactivated/i.test(error.message)));
      }
    }
    // Storage failure stops the worker. Its expired claim becomes an uncertain failure, never an automatic duplicate.
    if (!await settleBroadcastBatch(job.id, token, [{ user_id: recipient.user_id, status: outcome, photo_sent: photoSent, blocked }], false, retryAt)) throw new Error("Lost broadcast lease");
    if (outcome === "pending") break;
    processed++;
    await sleep(150); // Below the free global broadcast limit, leaving room for normal bot traffic.
  }
  const final = await settleBroadcastBatch(job.id, token, [], true, retryAt);
  return { processed, status: final?.status, sent: final?.sent, failed: final?.failed, total: final?.total };
}
