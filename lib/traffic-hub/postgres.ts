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
