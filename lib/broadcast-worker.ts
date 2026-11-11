import "server-only";
import { failBroadcast, getBroadcastById, markBroadcastNotified } from "@/lib/storage";
import { publishBroadcast, type BroadcastMessage } from "@/lib/broadcast-queue";
import { broadcastSummary, sendBroadcastBatch } from "@/lib/telegram-broadcast";
import { sendTextMessage, TelegramApiError } from "@/lib/telegram";
import type { Broadcast } from "@/lib/broadcast-types";

export class BroadcastWait extends Error {
  afterSeconds: number;
  constructor(afterSeconds: number) { super("Broadcast lease or Telegram cooldown"); this.afterSeconds = afterSeconds; }
}

async function notify(job: Broadcast) {
  if (job.notified_at) return;
  try { await sendTextMessage(job.chat_id, broadcastSummary(job), undefined, 8_000); }
  catch (error) {
    if (error instanceof TelegramApiError && error.status === 429) throw new BroadcastWait((error.retryAfter ?? 60) + 1);
    // A blocked admin cannot receive a retry; the completed status remains in /admin.
    if (!(error instanceof TelegramApiError && error.status === 403)) throw error;
  }
  await markBroadcastNotified(job.id);
}

export async function consumeBroadcast(message: BroadcastMessage, deliveryCount = 1) {
  if (!message || typeof message.jobId !== "string" || !/^[0-9a-f-]{36}$/i.test(message.jobId) || !Number.isSafeInteger(message.revision)) throw new Error("Invalid broadcast message");
  let job = await getBroadcastById(message.jobId);
  if (!job || job.draft_status || ["failed", "cancelled"].includes(job.status)) return;
  try {
    if (job.status === "completed") { await notify(job); return; }
    if (message.revision < job.revision) {
      // The previous invocation committed a batch but may not have published its successor.
      await publishBroadcast(job);
      return;
    }
    const result = await sendBroadcastBatch(job.id);
    job = await getBroadcastById(job.id);
    if (!job || ["failed", "cancelled"].includes(job.status)) return;
    if (job.status === "completed") { await notify(job); return; }
    if (!result.status) {
      const wakeAt = Math.max(Date.parse(job.lock_until ?? "") || 0, Date.parse(job.next_attempt_at));
      throw new BroadcastWait(Math.max(2, Math.ceil((wakeAt - Date.now()) / 1_000) + 1));
    }
    await publishBroadcast(job);
  } catch (error) {
    if (error instanceof BroadcastWait) throw error;
    // Retry transient infrastructure errors. An exhausted task remains visible and
    // resumable in /admin; per-recipient receipts are retained.
    if (deliveryCount < 10) throw error;
    const failed = await failBroadcast(message.jobId, "background_delivery_failed");
    if (!failed) throw error; // An active DB lease must expire before fail/resume.
    await sendTextMessage(failed.chat_id, `Не удалось продолжить рассылку. Открой /admin, чтобы повторить запуск.\n\n${broadcastSummary(failed)}`, undefined, 8_000).catch(() => undefined);
  }
}
