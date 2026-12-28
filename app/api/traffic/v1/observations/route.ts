import { receiveTrafficObservations } from "@/lib/traffic-hub/postgres";
import {
  maxTrafficBatch, trafficBody, trafficCredential, trafficError, trafficObject, trafficResponse,
} from "@/lib/traffic-hub/http";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const digest = trafficCredential(request);
    const body = await trafficBody(request);
    const events = trafficObject(body) && Object.keys(body).length === 1 && Array.isArray(body.events) ? body.events : [body];
    if (events.length < 1 || events.length > maxTrafficBatch || !events.every(trafficObject)) {
      return trafficResponse({ error: "invalid_batch" }, 400);
    }
    const results = await receiveTrafficObservations(digest, events);
    const status = results.some(result => result.status === "conflict") ? 409 : 200;
    return trafficResponse({ results }, status);
  } catch (error) {
    return trafficError(error);
  }
}
