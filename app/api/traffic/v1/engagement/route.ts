import { operateEngagement, readEngagement } from "@/lib/traffic-hub/postgres";
import { trafficBody, trafficCredential, trafficError, trafficObject, trafficResponse } from "@/lib/traffic-hub/http";

export const runtime = "nodejs";

const views = new Set(["catalogue", "queue", "assigned", "case", "digest"]);
const successfulCommands = new Set(["applied", "out_of_order", "already_opted_out", "reserved", "already_settled", "already_recorded"]);

export async function GET(request: Request) {
  try {
    const digest = trafficCredential(request);
    const query = new URL(request.url).searchParams;
    const view = query.get("view");
    const telegramId = query.get("telegramId") ?? undefined;
    if (!view || !views.has(view) || [...query.keys()].some(key => key !== "view" && key !== "telegramId")
      || query.getAll("view").length !== 1 || query.getAll("telegramId").length > 1
      || (view === "case" ? !telegramId || !/^[1-9][0-9]{0,18}$/.test(telegramId) : telegramId !== undefined)) {
      return trafficResponse({ error: "invalid_engagement_query" }, 400);
    }
    const result = await readEngagement(digest, view, telegramId);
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
    const result = await operateEngagement(digest, command);
    const status = result.status === "not_found" ? 404 : successfulCommands.has(result.status) ? 200 : 409;
    return trafficResponse(result, status);
  } catch (error) {
    return trafficError(error);
  }
}
