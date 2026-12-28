import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

const maxRequestBytes = 128 * 1024;
export const maxTrafficBatch = 25;
export const candidateUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function trafficResponse(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

class TrafficRequestError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function trafficCredential(request: Request) {
  const match = /^Bearer (th1_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "");
  if (!match) throw new TrafficRequestError(401, "unauthorized");
  return createHash("sha256").update(match[1]).digest("hex");
}

export function authorizedTrafficCron(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const value = request.headers.get("authorization") ?? "";
  const digest = (input: string) => createHash("sha256").update(input).digest();
  return timingSafeEqual(digest(value), digest(`Bearer ${secret}`));
}

export function trafficObject(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

export async function trafficBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new TrafficRequestError(415, "expected_json");
  }
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxRequestBytes)) {
    throw new TrafficRequestError(413, "request_too_large");
  }
  if (!request.body) throw new TrafficRequestError(400, "invalid_json");

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxRequestBytes) {
        await reader.cancel().catch(() => {});
        throw new TrafficRequestError(413, "request_too_large");
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch (error) {
    if (error instanceof TrafficRequestError) throw error;
    throw new TrafficRequestError(400, "invalid_json");
  } finally {
    reader.releaseLock();
  }
}

export function trafficError(error: unknown) {
  if (error instanceof TrafficRequestError) return trafficResponse({ error: error.code }, error.status);
  const code = (error as { code?: string } | null)?.code;
  if (code === "28000") return trafficResponse({ error: "unauthorized" }, 401);
  if (code === "42501") return trafficResponse({ error: "forbidden" }, 403);
  if (code === "22023" || code === "22P05" || code === "22P02") {
    return trafficResponse({ error: "invalid_request" }, 400);
  }
  console.error("Traffic Hub database request failed", code ?? "unavailable");
  return trafficResponse({ error: "temporarily_unavailable" }, 503);
}
