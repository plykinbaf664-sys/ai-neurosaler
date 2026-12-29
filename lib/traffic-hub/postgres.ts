import "server-only";
import type { Pool } from "pg";
import { callPostgresRpc, createPostgresPool } from "@/lib/storage/postgres";
import { ingestTrafficEvent } from "@/lib/traffic-hub/ingest";

let trafficPool: Pool | undefined;

function getTrafficPool() {
  const url = process.env.TRAFFIC_POSTGRES_URL?.trim();
  if (!url) throw new Error("Traffic Hub requires TRAFFIC_POSTGRES_URL");
  return trafficPool ??= createPostgresPool(url, 2);
}

export function ingestPostgresTrafficEvent(input: unknown) {
  return ingestTrafficEvent(input, event => callPostgresRpc(getTrafficPool(), "traffic_ingest_v1", { p: event }));
}

export function stopPostgresTrafficCandidate(candidateId: string) {
  return callPostgresRpc<boolean>(getTrafficPool(), "traffic_stop_candidate_v1", { p_candidate_id: candidateId });
}

export interface TrafficReceipt {
  eventId: string;
  status: "accepted" | "exception" | "suppressed" | "conflict";
  replayed?: boolean;
  reason?: string;
}

export function receiveTrafficObservations(digest: string, events: unknown[]) {
  return callPostgresRpc<TrafficReceipt[]>(getTrafficPool(), "traffic_receive_observations", { p_digest: digest, p: events });
}

export function readTrafficOperations(digest: string, candidateId?: string) {
  return callPostgresRpc<object | null>(getTrafficPool(), "traffic_read_operations", { p_digest: digest, p_candidate: candidateId });
}

export function operateTraffic(digest: string, command: object) {
  return callPostgresRpc<{ status: string }>(getTrafficPool(), "traffic_operate", { p_digest: digest, p: command });
}

export function processTrafficObservation() {
  return callPostgresRpc<"done" | "blocked" | "retry" | "failed" | "idle" | "skipped">(getTrafficPool(), "traffic_process_observation", {});
}

export function readEngagement(digest: string, view: string, telegramId?: string) {
  return callPostgresRpc<object | null>(getTrafficPool(), "engagement_read", {
    p_digest: digest, p_view: view, p_telegram_id: telegramId,
  });
}

export function operateEngagement(digest: string, command: Record<string, unknown>) {
  return callPostgresRpc<{ status: string; revision?: number; reservationId?: string; accountActivity?: "dot" | "unattributed" }>(getTrafficPool(), "engagement_operate", {
    p_digest: digest, p: command,
  });
}
