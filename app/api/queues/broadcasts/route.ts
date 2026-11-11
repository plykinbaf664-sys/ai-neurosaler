import { handleCallback } from "@vercel/queue";
import { BroadcastWait, consumeBroadcast } from "@/lib/broadcast-worker";
import type { BroadcastMessage } from "@/lib/broadcast-queue";

export const runtime = "nodejs";
export const maxDuration = 60;

// This route is private on Vercel through the queue/v2beta trigger in vercel.json.
export const POST = handleCallback<BroadcastMessage>(
  (message, metadata) => consumeBroadcast(message, metadata.deliveryCount),
  { retry: (error, metadata) => ({ afterSeconds: error instanceof BroadcastWait ? Math.min(3600, error.afterSeconds) : Math.min(300, 5 * 2 ** Math.min(metadata.deliveryCount, 6)) }) },
);
