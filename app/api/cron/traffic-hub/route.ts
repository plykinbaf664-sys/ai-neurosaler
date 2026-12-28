import { authorizedTrafficCron, trafficError, trafficResponse } from "@/lib/traffic-hub/http";
import { processTrafficObservation } from "@/lib/traffic-hub/postgres";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(request: Request) {
  if (!authorizedTrafficCron(request)) return trafficResponse({ error: "unauthorized" }, 401);
  if (process.env.TRAFFIC_WORKER_ENABLED !== "1") return trafficResponse({ error: "worker_disabled" }, 503);
  try {
    const results = { done: 0, retry: 0, failed: 0, blocked: 0 };
    const deadline = Date.now() + 20_000;
    for (let i = 0; i < 50 && Date.now() < deadline; i++) {
      const result = await processTrafficObservation();
      if (result === "idle") break;
      if (result !== "skipped") results[result]++;
    }
    return trafficResponse({ ...results, health: results.failed ? "critical" : results.retry ? "degraded" : "ok" });
  } catch (error) {
    return trafficError(error);
  }
}
