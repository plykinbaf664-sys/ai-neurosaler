import process from "node:process";
import { pathToFileURL } from "node:url";
import { runEngagement } from "./revenue-engagement.mjs";

const trackerTab = "Воронка — экспорт";
const trackerCells = "A2:K18";
const trackerRange = `'${trackerTab}'!${trackerCells}`;
const normalizedTrackerRange = `${trackerTab}!${trackerCells}`;
const headers = [
  "Источник", "Контакты People", "Ответили (люди)", "Лиды (люди)",
  "Квалифицированы (люди)", "Встречи (люди)", "Продажи (сделки)", "С оплатой (сделки)",
  "Получено ₽", "Получено USD", "Остаток согласованного ₽",
];
const funnelCounts = [
  "contactPeople", "repliedPeople", "leadPeople", "qualifiedPeople", "meetingPeople",
  "salesDeals", "paidDeals",
];
const digestCounts = [
  "total", "waiting", "needsPermission", "ready", "claimed", "proposed", "ownerHold",
  "trafficHold", "optedOut", "open", "offerUnavailable", "replyPending",
];
const maxResponseBytes = 64 * 1024;

class SourceError extends Error {
  constructor(code, httpStatus) {
    super(code);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function sheetMetric(value, valid) {
  if (value == null || value === "") return null;
  if (!valid(value)) throw new SourceError("invalid_response");
  return value;
}

function money(value) {
  return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

function trackerAggregate(payload) {
  const rows = payload?.values;
  if ((payload?.range !== trackerRange && payload?.range !== normalizedTrackerRange)
      || !Array.isArray(rows) || rows.length !== 17 || (payload.majorDimension ?? "ROWS") !== "ROWS"
      || rows.some(row => !Array.isArray(row) || row.length > headers.length)
      || rows[0].length !== headers.length || headers.some((header, index) => rows[0][index] !== header)) {
    throw new SourceError("invalid_response");
  }
  const sourceRows = rows.slice(1, -1);
  const total = rows.at(-1);
  if (total[0] !== "ИТОГО" || sourceRows.some(([source]) =>
    typeof source !== "string" || !source.trim() || source.trim().toUpperCase() === "ИТОГО")) {
    throw new SourceError("invalid_response");
  }
  return {
    sourceBuckets: sourceRows.length,
    funnel: Object.fromEntries(funnelCounts.map((key, index) => [key, sheetMetric(total[index + 1], count)])),
    money: {
      receivedRub: sheetMetric(total[8], money),
      receivedUsd: sheetMetric(total[9], money),
      agreedBalanceRub: sheetMetric(total[10], money),
    },
  };
}

function operationalDigest(value) {
  if (typeof value?.outboundEnabled !== "boolean" || digestCounts.some(key => !count(value[key]))) {
    throw new SourceError("invalid_response");
  }
  const hasOwnershipCounts = Object.hasOwn(value, "contactPending") || Object.hasOwn(value, "dotOwned");
  if (hasOwnershipCounts && (!count(value.contactPending) || !count(value.dotOwned))) {
    throw new SourceError("invalid_response");
  }
  return {
    outboundEnabled: value.outboundEnabled,
    ...Object.fromEntries(digestCounts.map(key => [key, value[key]])),
    contactPending: value.contactPending ?? null,
    dotOwned: value.dotOwned ?? null,
  };
}

async function readResponse(response) {
  const reader = response.body?.getReader();
  try {
    if (!reader || Number(response.headers.get("content-length")) > maxResponseBytes) {
      throw new SourceError("invalid_response");
    }
    const buffer = new Uint8Array(maxResponseBytes);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > buffer.length) throw new SourceError("invalid_response");
      buffer.set(value, length);
      length += value.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
  } finally {
    void reader?.cancel().catch(() => {});
  }
}

async function fetchJson(url, options, request) {
  let response;
  try {
    response = await request(url, options);
  } catch {
    throw new SourceError("unavailable");
  }
  if (!response.ok || response.redirected) {
    void response.body?.cancel().catch(() => {});
    const status = response.status;
    throw new SourceError("http_error", Number.isInteger(status) && status >= 300 && status <= 599 ? status : undefined);
  }
  try {
    const value = await readResponse(response);
    return { ok: true, status: response.status, json: async () => value };
  } catch {
    throw new SourceError(options.signal.aborted ? "unavailable" : "invalid_response");
  }
}

async function boundedFetch(url, options, request, timeoutMs) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SourceError("unavailable"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchJson(url, { ...options, signal }, request), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function readTracker(env, request, timeoutMs) {
  const id = env.REVENUE_TRACKER_SHEETS_SPREADSHEET_ID;
  // Supply an existing token scoped to https://www.googleapis.com/auth/spreadsheets.readonly.
  const token = env.REVENUE_TRACKER_SHEETS_ACCESS_TOKEN;
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(id ?? "") || !/^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/.test(token ?? "")) {
    throw new SourceError("configuration");
  }
  const url = new URL("/v4/spreadsheets/" + id + "/values/" + encodeURIComponent(trackerRange),
    "https://sheets.googleapis.com");
  url.searchParams.set("majorDimension", "ROWS");
  url.searchParams.set("valueRenderOption", "UNFORMATTED_VALUE");
  const response = await boundedFetch(url, {
    method: "GET", redirect: "error", headers: { Authorization: "Bearer " + token, Accept: "application/json" },
  }, request, timeoutMs);
  return trackerAggregate(await response.json());
}

async function readRevenue(env, request, timeoutMs) {
  let requestError;
  const result = await runEngagement(["digest"], {
    env: {
      REVENUE_ENGAGEMENT_ORIGIN: env.REVENUE_ENGAGEMENT_ORIGIN,
      // Revenue enforces the engagement_tracker scope when serving the digest.
      REVENUE_ENGAGEMENT_TOKEN: env.REVENUE_TRACKER_ENGAGEMENT_TOKEN,
    },
    request: async (url, options) => {
      try {
        return await boundedFetch(url, options, request, timeoutMs);
      } catch (error) {
        requestError = error;
        throw error;
      }
    },
  }).catch(() => { throw requestError ?? new SourceError("configuration"); });
  return operationalDigest(result.value);
}

async function source(read) {
  try {
    return { status: "ok", aggregate: await read };
  } catch (error) {
    if (!(error instanceof SourceError)) return { status: "error", code: "unavailable" };
    const failure = { status: "error", code: error.code };
    if (error.httpStatus !== undefined) failure.httpStatus = error.httpStatus;
    return failure;
  }
}

export async function runTracker({
  env = process.env, sheetsRequest = globalThis.fetch, revenueRequest = globalThis.fetch, timeoutMs = 10_000,
} = {}) {
  const [tracker, revenue] = await Promise.all([
    source(readTracker(env, sheetsRequest, timeoutMs)),
    source(readRevenue(env, revenueRequest, timeoutMs)),
  ]);
  return {
    version: 1,
    ok: tracker.status === "ok" && revenue.status === "ok",
    tracker,
    revenue,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 2) {
    console.error("Usage: node scripts/revenue-tracker.mjs");
    process.exitCode = 1;
  } else {
    const snapshot = await runTracker();
    console.log(JSON.stringify(snapshot));
    if (!snapshot.ok) process.exitCode = 1;
  }
}
