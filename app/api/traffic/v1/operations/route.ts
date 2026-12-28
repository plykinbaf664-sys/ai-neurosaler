import { operateTraffic, readTrafficOperations } from "@/lib/traffic-hub/postgres";
import {
  candidateUuid, trafficBody, trafficCredential, trafficError, trafficObject, trafficResponse,
} from "@/lib/traffic-hub/http";

export const runtime = "nodejs";

const successfulCommands = new Set(["claimed", "suppressed", "paused", "resumed", "prepared", "already_recorded", "acknowledged"]);

export async function GET(request: Request) {
  try {
    const digest = trafficCredential(request);
    const query = new URL(request.url).searchParams;
    const candidateId = query.get("candidateId") ?? undefined;
    if ([...query.keys()].some(key => key !== "candidateId") || query.getAll("candidateId").length > 1
      || (candidateId !== undefined && !candidateUuid.test(candidateId))) {
      return trafficResponse({ error: "invalid_candidate_query" }, 400);
    }
    const result = await readTrafficOperations(digest, candidateId);
    return result === null ? trafficResponse({ error: "not_found" }, 404) : trafficResponse(result);
  } catch (error) {
    return trafficError(error);
  }
}

export async function POST(request: Request) {
  try {
    const digest = trafficCredential(request);
    const command = await trafficBody(request);
    if (!trafficObject(command)) return trafficResponse({ error: "invalid_command" }, 400);
    const result = await operateTraffic(digest, command);
    const status = result.status === "not_found" ? 404 : successfulCommands.has(result.status) ? 200 : 409;
    return trafficResponse(result, status);
  } catch (error) {
    return trafficError(error);
  }
}
