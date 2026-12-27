import "server-only";
import { createRelationalAdapter } from "@/lib/storage/relational";
import { type Filter, type RelationalQuery, type RelationalRequest, type RequestOptions } from "@/lib/storage/relational-query";

function getSupabaseConfig() {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/$/, "");
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!url || !serviceRoleKey) {
    throw new Error("Supabase storage requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }

  return { url, serviceRoleKey };
}

function buildUrl(resource: string, query: Record<string, string | number> = {}) {
  const { url } = getSupabaseConfig();
  const requestUrl = new URL(`${url}/rest/v1/${resource}`);

  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) requestUrl.searchParams.set(key, String(value));
  }

  return requestUrl;
}


export function hasSupabaseStorage() {
  return Boolean(process.env.SUPABASE_URL?.trim() && process.env.SUPABASE_SERVICE_ROLE_KEY?.trim());
}

function encodeFilter({ operator, value }: Filter) {
  if (operator === "isNull") return "is.null";
  if (operator === "in") return "in.(" + (value as readonly unknown[]).join(",") + ")";
  return operator + "." + value;
}

export const supabaseRequest: RelationalRequest = async <T>(resource: Parameters<RelationalRequest>[0], query: RelationalQuery = {}, init: RequestOptions = {}) => {
  const { operation, body, returnRows, timeout } = init;
  const { serviceRoleKey } = getSupabaseConfig();
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (key === "or") continue;
    params[key === "conflict" ? "on_conflict" : key] = typeof value === "object" ? encodeFilter(value as Filter) : value;
  }
  if (query.or) {
    const clauses = Object.entries(query.or).flatMap(([column, filters]) =>
      (Array.isArray(filters) ? filters : [filters]).map(filter => column + "." + encodeFilter(filter)));
    params.or = "(" + clauses.join(",") + ")";
  }
  const method = operation === "count" ? "HEAD" : operation === "delete" ? "DELETE" :
    operation === "update" ? "PATCH" : operation === "insert" || operation === "rpc" ? "POST" : "GET";
  const prefer = operation === "count" ? "count=exact" :
    query.conflict ? "resolution=merge-duplicates,return=" + (returnRows ? "representation" : "minimal") :
      returnRows ? "return=representation" : null;
  const response = await fetch(buildUrl(operation === "rpc" ? "rpc/" + resource : resource, params), {
    method,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: timeout ? AbortSignal.timeout(timeout) : undefined,
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 600);
    throw new Error(`Supabase ${method} ${resource} failed (${response.status}): ${detail}`);
  }
  if (operation === "count") {
    const count = Number.parseInt(response.headers.get("content-range")?.split("/")[1] ?? "0", 10);
    return { data: undefined as T, count: Number.isFinite(count) ? count : 0 };
  }
  if (response.status === 204) return { data: undefined as T };
  return { data: (await response.json()) as T };
};

export const supabaseStorageAdapter = createRelationalAdapter("supabase", supabaseRequest);

export async function readSupabaseThreadsAgentAsset() {
  const { url, serviceRoleKey } = getSupabaseConfig();
  const request = {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
    cache: "no-store" as const,
    signal: AbortSignal.timeout(2400),
  };
  const [bucket, response] = await Promise.all([
    fetch(`${url}/storage/v1/bucket/threads-agent`, request),
    fetch(`${url}/storage/v1/object/authenticated/threads-agent/threads-agent.html`, request),
  ]);
  if (!bucket.ok || (await bucket.json() as { public?: boolean }).public !== false || !response.ok) {
    throw new Error("Private Threads Agent asset unavailable");
  }
  return new Uint8Array(await response.arrayBuffer());
}
