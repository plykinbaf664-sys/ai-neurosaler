import "server-only";
import { send } from "@vercel/queue";
import type { Broadcast } from "@/lib/broadcast-types";

export const BROADCAST_TOPIC = "telegram-broadcasts";
export type BroadcastMessage = { jobId: string; revision: number };

export async function publishBroadcast(job: Broadcast) {
  if (job.draft_status || !["pending", "processing"].includes(job.status)) return;
  const delaySeconds = Math.max(0, Math.ceil((Date.parse(job.next_attempt_at) - Date.now()) / 1_000));
  // Publishing is awaited before acknowledging the current message. Redelivery
  // repairs a commit/publish gap; revision keys deduplicate repeated publishes.
  await send(BROADCAST_TOPIC, { jobId: job.id, revision: job.revision } satisfies BroadcastMessage, {
    idempotencyKey: `broadcast:${job.id}:${job.revision}`,
    retentionSeconds: 604_800,
    delaySeconds: Math.min(delaySeconds, 604_799),
  });
}
