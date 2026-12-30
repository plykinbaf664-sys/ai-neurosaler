import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runTracker } from "../scripts/revenue-tracker.mjs";

const env = {
  REVENUE_TRACKER_SHEETS_SPREADSHEET_ID: "synthetic-spreadsheet-id",
  REVENUE_TRACKER_SHEETS_ACCESS_TOKEN: "synthetic.sheets-token",
  REVENUE_TRACKER_ENGAGEMENT_TOKEN: "th1_" + "s".repeat(43),
  REVENUE_ENGAGEMENT_ORIGIN: "https://revenue.example.test",
  REVENUE_ENGAGEMENT_TOKEN: "th1_" + "x".repeat(43),
};
const extraDetail = "synthetic private actor@example.test";
const digest023 = {
  outboundEnabled: false, total: 8, waiting: 0, needsPermission: 1, ready: 2, claimed: 0,
  proposed: 0, ownerHold: 2, trafficHold: 0, optedOut: 1, open: 2, offerUnavailable: 0, replyPending: 0,
};
const digest024 = { ...digest023, total: 9, contactPending: 1, dotOwned: 0 };

function sheet() {
  return {
    range: "'Воронка — экспорт'!A2:K18",
    majorDimension: "ROWS",
    values: [
      ["Источник", "Контакты People", "Ответили (люди)", "Лиды (люди)", "Квалифицированы (люди)",
        "Встречи (люди)", "Продажи (сделки)", "С оплатой (сделки)", "Получено ₽", "Получено USD", "Остаток согласованного ₽"],
      ...Array.from({ length: 15 }, (_, index) => [extraDetail + index, 9000]),
      ["ИТОГО", 104, 0, "", 7, 2, 1, 1, 123.45, 0],
    ],
  };
}

function run(options = {}) {
  return runTracker({
    env,
    sheetsRequest: async () => Response.json(sheet()),
    revenueRequest: async () => Response.json(digest024),
    ...options,
  });
}

test("versioned snapshot reads only the fixed Sheets values range and Tracker digest", async () => {
  const calls = [];
  const result = await run({
    sheetsRequest: async (url, options) => {
      calls.push([url, options]);
      return Response.json({ ...sheet(), unlisted: extraDetail });
    },
    revenueRequest: async (url, options) => {
      calls.push([url, options]);
      return Response.json({ ...digest024, telegramId: "880000001", actor: extraDetail });
    },
  });
  assert.deepEqual(result, {
    version: 1,
    ok: true,
    tracker: {
      status: "ok",
      aggregate: {
        sourceBuckets: 15,
        funnel: {
          contactPeople: 104, repliedPeople: 0, leadPeople: null, qualifiedPeople: 7,
          meetingPeople: 2, salesDeals: 1, paidDeals: 1,
        },
        money: { receivedRub: 123.45, receivedUsd: 0, agreedBalanceRub: null },
      },
    },
    revenue: { status: "ok", aggregate: digest024 },
  });
  assert.equal(calls.length, 2);
  const [sheets, revenue] = calls;
  assert.equal(sheets[0].origin, "https://sheets.googleapis.com");
  assert.equal(decodeURIComponent(sheets[0].pathname),
    "/v4/spreadsheets/synthetic-spreadsheet-id/values/'Воронка — экспорт'!A2:K18");
  assert.deepEqual(Object.fromEntries(sheets[0].searchParams), { majorDimension: "ROWS", valueRenderOption: "UNFORMATTED_VALUE" });
  assert.equal(revenue[0].href, "https://revenue.example.test/api/traffic/v1/engagement?view=digest");
  assert.equal(sheets[1].headers.Authorization, "Bearer " + env.REVENUE_TRACKER_SHEETS_ACCESS_TOKEN);
  assert.equal(revenue[1].headers.Authorization, "Bearer " + env.REVENUE_TRACKER_ENGAGEMENT_TOKEN);
  for (const [, options] of calls) {
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.body, undefined);
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test("Revenue 023 yields unknown ownership counts while 024 preserves explicit zero", async () => {
  const legacy = await run({ revenueRequest: async () => Response.json(digest023) });
  assert.deepEqual(legacy.revenue, { status: "ok", aggregate: { ...digest023, contactPending: null, dotOwned: null } });
  const current = await run();
  assert.equal(current.revenue.aggregate.dotOwned, 0);
});

test("a partial migration shape or non-numeric digest count fails closed", async () => {
  for (const value of [{ ...digest023, contactPending: 0 }, { ...digest024, total: "8" }, { error: extraDetail }]) {
    const result = await run({ revenueRequest: async () => Response.json(value) });
    assert.equal(result.tracker.status, "ok");
    assert.deepEqual(result.revenue, { status: "error", code: "invalid_response" });
    assert.equal(result.ok, false);
  }
});

test("the workbook range must match the requested tab and cells", async () => {
  for (const range of [undefined, "Unexpected!A2:K18", "'Воронка — экспорт'!A3:K19"]) {
    const result = await run({ sheetsRequest: async () => Response.json({ ...sheet(), range }) });
    assert.deepEqual(result.tracker, { status: "error", code: "invalid_response" });
    assert.deepEqual(result.revenue, { status: "ok", aggregate: digest024 });
    assert.equal(result.ok, false);
  }
  const range = "Воронка — экспорт!A2:K18";
  const result = await run({ sheetsRequest: async () => Response.json({ ...sheet(), range }) });
  assert.equal(result.ok, true);
});

test("the workbook total fails closed on header drift, total drift, and spreadsheet formula errors", async () => {
  const mutations = [
    rows => { rows[0][8] = "Received EUR"; },
    rows => { rows[0].push("Unlisted column"); },
    rows => { rows[16][0] = extraDetail; },
    rows => { rows[1][0] = " итого "; },
    rows => { rows.splice(2, 1); },
    rows => { rows[2] = []; },
    rows => { rows[16][3] = "#REF!"; },
    rows => { rows[16][1] = 1.25; },
    rows => { rows[16][9] = "0"; },
  ];
  for (const mutate of mutations) {
    const value = sheet();
    mutate(value.values);
    const result = await run({ sheetsRequest: async () => Response.json(value) });
    assert.deepEqual(result.tracker, { status: "error", code: "invalid_response" });
    assert.deepEqual(result.revenue, { status: "ok", aggregate: digest024 });
    assert.equal(result.ok, false);
  }
});

test("workbook currency values preserve signed decimals, blanks, and explicit zero", async () => {
  const value = sheet();
  value.values[16].splice(8, 3, null, -12.5, 0);
  const result = await run({ sheetsRequest: async () => Response.json(value) });
  assert.deepEqual(result.tracker.aggregate.money, { receivedRub: null, receivedUsd: -12.5, agreedBalanceRub: 0 });
});

test("upstream errors preserve independent source status and omit upstream details", async () => {
  const result = await run({
    sheetsRequest: () => { throw new Error(env.REVENUE_TRACKER_SHEETS_ACCESS_TOKEN + extraDetail); },
    revenueRequest: async () => Response.json({ error: env.REVENUE_TRACKER_ENGAGEMENT_TOKEN + extraDetail }, { status: 403 }),
  });
  assert.deepEqual(result, {
    version: 1, ok: false,
    tracker: { status: "error", code: "unavailable" },
    revenue: { status: "error", code: "http_error", httpStatus: 403 },
  });
  const partial = await run({
    sheetsRequest: async () => Response.json({ error: extraDetail }, { status: 503 }),
  });
  assert.deepEqual(partial.tracker, { status: "error", code: "http_error", httpStatus: 503 });
  assert.equal(partial.revenue.status, "ok");
  assert.equal(partial.ok, false);
});

test("injected transports reject redirects, invalid JSON, and oversized declared or streamed bodies", async () => {
  const responses = [
    [() => Response.redirect("https://untrusted.example.test"), { status: "error", code: "http_error", httpStatus: 302 }],
    [() => new Response("<html>" + extraDetail), { status: "error", code: "invalid_response" }],
    [() => new Response("{}", { headers: { "content-length": "65537" } }), { status: "error", code: "invalid_response" }],
    [() => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(32768));
      controller.enqueue(new Uint8Array(32769));
      controller.close();
    } })), { status: "error", code: "invalid_response" }],
  ];
  for (const [response, expected] of responses) {
    const result = await run({ sheetsRequest: async () => response(), revenueRequest: async () => response() });
    assert.deepEqual(result.tracker, expected);
    assert.deepEqual(result.revenue, expected);
  }
});

test("timeout bounds both stalled response body and stalled request", async () => {
  const signals = [];
  const result = await run({
    timeoutMs: 30,
    sheetsRequest: async (_url, { signal }) => {
      signals.push(signal);
      return new Response(new ReadableStream());
    },
    revenueRequest: async (_url, { signal }) => {
      signals.push(signal);
      return new Promise(() => {});
    },
  });
  assert.deepEqual(result.tracker, { status: "error", code: "unavailable" });
  assert.deepEqual(result.revenue, { status: "error", code: "unavailable" });
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
});

test("configuration rejects path injection, insecure origin, and generic Revenue token fallback", async () => {
  const calls = [];
  const result = await run({
    env: { ...env, REVENUE_TRACKER_SHEETS_SPREADSHEET_ID: "../private?extra", REVENUE_TRACKER_ENGAGEMENT_TOKEN: "" },
    sheetsRequest: async (...args) => { calls.push(args); },
    revenueRequest: async (...args) => { calls.push(args); },
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(result.tracker, { status: "error", code: "configuration" });
  assert.deepEqual(result.revenue, { status: "error", code: "configuration" });
  const insecure = await run({ env: { ...env, REVENUE_ENGAGEMENT_ORIGIN: "http://revenue.example.test" } });
  assert.deepEqual(insecure.revenue, { status: "error", code: "configuration" });
});

test("CLI prints one snapshot and exits nonzero when sources are unconfigured", () => {
  const script = fileURLToPath(new URL("../scripts/revenue-tracker.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [script], {
    env: { ...process.env, ...Object.fromEntries(Object.keys(env).map(key => [key, ""])) },
    encoding: "utf8",
  });
  assert.equal(child.status, 1);
  assert.equal(child.stderr, "");
  assert.deepEqual(JSON.parse(child.stdout), {
    version: 1, ok: false,
    tracker: { status: "error", code: "configuration" },
    revenue: { status: "error", code: "configuration" },
  });
});
