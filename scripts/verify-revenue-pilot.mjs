import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const observations = "/api/traffic/v1/observations";
const engagement = "/api/traffic/v1/engagement";
const preload = pathToFileURL(resolve("scripts/verify-revenue-pilot-fetch.mjs")).href;
const systemKeys = /^(appdata|comspec|lang|localappdata|path|programdata|systemroot|temp|tmp|userprofile|windir)$/i;

export function pilotSystemEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => systemKeys.test(key)));
}

async function issue(owner, actor, scope, source = null) {
  const token = "th1_" + randomBytes(32).toString("base64url");
  const { rows: [credential] } = await owner.query(
    "insert into public.traffic_credentials(token_digest,actor,scope,source) values ($1,$2,$3,$4) returning id",
    [createHash("sha256").update(token).digest(), actor, scope, source],
  );
  return { token, id: credential.id };
}

async function runCli({ cwd = process.cwd(), args, origin, env, input, status = 0 }) {
  const child = spawn(process.execPath, ["--import", preload, ...args], {
    cwd, env: { ...pilotSystemEnvironment(), REVENUE_PILOT_ORIGIN: origin, ...env },
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true, signal: AbortSignal.timeout(35_000),
  });
  // The supplied data is synthetic. Keep even failure diagnostics free of raw CLI output.
  const closed = once(child, "close");
  child.stdin.on("error", () => {});
  child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    if (output.length + chunk.length > 65_536) {
      child.kill();
      return;
    }
    output += chunk;
  });
  const [actual] = await closed;
  assert.equal(actual, status, "pilot CLI exit status");
  try {
    return JSON.parse(output);
  } catch {
    throw new Error("Pilot CLI returned an invalid JSON result");
  }
}

async function withBridge(trafficDsn, dispatch, exercise) {
  const db = new URL(trafficDsn);
  if (db.protocol !== "postgres:" || db.hostname !== "127.0.0.1"
    || !db.port || db.username !== "traffic_app" || db.pathname !== "/neuroseller") {
    throw new Error("Pilot must use the disposable Traffic Hub database");
  }
  const previous = process.env.TRAFFIC_POSTGRES_URL;
  process.env.TRAFFIC_POSTGRES_URL = trafficDsn;
  let origin;
  let bridgeFailed = false;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (request, response) => {
    try {
      if (request.headers.host !== new URL(origin).host || !request.url?.startsWith("/")) {
        response.writeHead(404).end();
        return;
      }
      const url = new URL(request.url, origin);
      if (url.origin !== origin || !["GET", "POST"].includes(request.method)) {
        response.writeHead(404).end();
        return;
      }
      const headers = new Headers();
      for (const name of ["authorization", "content-type"]) {
        if (request.headers[name]) headers.set(name, request.headers[name]);
      }
      const chunks = [];
      let size = 0;
      if (request.method === "POST") {
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 128 * 1024) {
            response.writeHead(413).end();
            return;
          }
          chunks.push(chunk);
        }
      }
      const result = await dispatch(new Request(url, {
        method: request.method, headers, ...(request.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
      }), url, callback => response.once("finish", callback));
      response.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text());
    } catch {
      if (request.destroyed && !request.complete) return;
      bridgeFailed = true;
      if (!response.headersSent) response.writeHead(500).end();
      else response.destroy();
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
    await exercise(origin);
    assert.equal(bridgeFailed, false, "an unexpected pilot bridge error occurred");
  } finally {
    try {
      if (server.listening) {
        const closed = new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
        server.closeAllConnections();
        await closed;
      }
    } finally {
      if (previous === undefined) delete process.env.TRAFFIC_POSTGRES_URL;
      else process.env.TRAFFIC_POSTGRES_URL = previous;
    }
  }
}

export async function checkSourcePilot({ owner, trafficDsn, threadsDirectory }) {
  const source = "pilot-threads";
  const threads = await issue(owner, "pilot-threads-source", "ingest", source);
  const tracker = await issue(owner, "pilot-tracker-aggregate", "engagement_tracker");
  const tenchat = await issue(owner, "pilot-tenchat-manual", "ingest", "pilot-tenchat");
  const observationRoute = await import("../app/api/traffic/v1/observations/route.ts");
  const engagementRoute = await import("../app/api/traffic/v1/engagement/route.ts");
  const receipts = [];
  const digestStatuses = [];
  await withBridge(trafficDsn, async (request, url) => {
    if (url.pathname === observations && !url.search && request.method === "POST") {
      const response = await observationRoute.POST(request);
      const { results } = await response.clone().json();
      receipts.push({ status: response.status, results });
      return response;
    }
    if (url.pathname === engagement && url.search === "?view=digest" && request.method === "GET") {
      const response = await engagementRoute.GET(request);
      digestStatuses.push(response.status);
      return response;
    }
    return new Response(null, { status: 404 });
  }, async origin => {
    const threadsCli = (token, status = 0) => runCli({
      cwd: threadsDirectory, origin, status,
      args: ["scripts/traffic-hub.mjs", "--candidates", "scripts/fixtures/traffic-hub-candidates.json",
        "--evidence", "scripts/fixtures/traffic-hub-evidence.json", "--upload"],
      env: { TRAFFIC_HUB_ORIGIN: origin, TRAFFIC_HUB_INGEST_TOKEN: token },
    });
    for (const replayed of [0, 2]) {
      const summary = await threadsCli(threads.token);
      assert.equal(summary.events, 2);
      assert.equal(summary.accepted, 2);
      assert.equal(summary.replayed, replayed);
      assert.equal(summary.conflict, 0);
    }
    const denied = await threadsCli(tracker.token, 1);
    assert.equal(denied.accepted, 0);
    assert.match(denied.error, /HTTP 403/);
    assert.deepEqual(receipts.map(item => item.status), [200, 200, 403]);
    assert.equal(receipts[0].results.length, 2);
    assert.deepEqual(receipts[1].results, receipts[0].results.map(item => ({ ...item, replayed: true })));
    assert.ok(receipts[0].results.every(item => item.status === "accepted" && item.replayed === false));

    const { rows } = await owner.query(
      "select e.candidate_id, e.payload from public.traffic_events e join public.traffic_observations o using(adapter,event_id) where o.source=$1",
      [source],
    );
    assert.equal(rows.length, 2);
    assert.ok(rows[0].candidate_id);
    assert.equal(rows[1].candidate_id, rows[0].candidate_id);
    assert.ok(rows.every(row => row.payload.verified.length === 0));
    assert.deepEqual(rows.flatMap(row => row.payload.signals.map(signal => signal.code)), ["consulting_need"]);

    const tenchatEvent = {
      schemaVersion: 1, eventId: "synthetic-tenchat-comment-1", subjectId: "synthetic-tenchat-author-1",
      channel: "web", observedAt: "2026-12-20T10:20:30.000Z",
      evidenceUrl: "https://example.test/tenchat/synthetic-post/synthetic-comment",
      signals: [{ code: "education_need", quote: "I want to learn how to track my sales funnel." }],
      verified: [],
    };
    for (const replayed of [false, true]) {
      const response = await fetch(origin + observations, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: "Bearer " + tenchat.token, "Content-Type": "application/json" },
        body: JSON.stringify(tenchatEvent),
      });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).results, [{ eventId: tenchatEvent.eventId, status: "accepted", replayed }]);
    }
    const { rows: manualRows } = await owner.query(
      "select e.candidate_id, e.payload, o.permission_at_ingest from public.traffic_events e"
      + " join public.traffic_observations o using(adapter,event_id) where o.source='pilot-tenchat'",
    );
    assert.equal(manualRows.length, 1);
    assert.notEqual(manualRows[0].candidate_id, rows[0].candidate_id);
    assert.deepEqual(manualRows[0].payload.signals, tenchatEvent.signals);
    assert.deepEqual(manualRows[0].payload.verified, []);
    assert.equal(manualRows[0].permission_at_ingest, false);

    // Use the executable Tracker entry point. The preload replaces only its pinned Sheets GET.
    const trackerCli = (token, sheetMode, status) => runCli({
      origin, status, args: ["scripts/revenue-tracker.mjs"],
      env: {
        REVENUE_ENGAGEMENT_ORIGIN: origin, REVENUE_TRACKER_ENGAGEMENT_TOKEN: token,
        REVENUE_TRACKER_SHEETS_SPREADSHEET_ID: "pilot-tracker",
        REVENUE_TRACKER_SHEETS_ACCESS_TOKEN: "synthetic.sheets-token",
        REVENUE_PILOT_SHEETS: sheetMode,
      },
    });
    const good = await trackerCli(tracker.token, "aggregate", 0);
    assert.equal(good.ok, true);
    assert.equal(good.tracker.aggregate.sourceBuckets, 15);
    assert.deepEqual(good.tracker.aggregate.funnel, {
      contactPeople: 6, repliedPeople: null, leadPeople: 0, qualifiedPeople: 0,
      meetingPeople: 1, salesDeals: 1, paidDeals: 1,
    });
    assert.deepEqual(good.tracker.aggregate.money, { receivedRub: 5.25, receivedUsd: 8, agreedBalanceRub: null });
    assert.equal(good.revenue.status, "ok");
    assert.equal(good.revenue.aggregate.outboundEnabled, false);
    const { rows: [cases] } = await owner.query(
      "select count(*)::int as n from public.engagement_cases",
    );
    assert.ok(cases.n > 0, "the seeded Revenue digest must be nonempty");
    assert.equal(good.revenue.aggregate.total, cases.n);
    assert.ok(Number.isInteger(good.revenue.aggregate.dotOwned));
    assert.ok(Number.isInteger(good.revenue.aggregate.contactPending));

    const badRevenue = await trackerCli(threads.token, "aggregate", 1);
    assert.deepEqual(badRevenue, {
      version: 1, ok: false, tracker: good.tracker, revenue: { status: "error", code: "http_error", httpStatus: 403 },
    });
    const badSheets = await trackerCli(tracker.token, "unavailable", 1);
    assert.deepEqual(badSheets, {
      version: 1, ok: false, tracker: { status: "error", code: "http_error", httpStatus: 503 }, revenue: good.revenue,
    });
    assert.deepEqual(digestStatuses, [200, 403, 200]);
  });
  console.log("PASS Threads CLI → observations HTTP → PostgreSQL: accepted 2, replayed 2, one candidate, no verified identity; wrong scope rejected");
  console.log("PASS synthetic TenChat manual observation: accepted and replayed, distinct candidate, exact quote, no identity or contact permission");
  console.log("PASS Business Tracker CLI: scoped PostgreSQL digest and synthetic Sheets aggregate; blank, zero and partial failure preserved");
}

async function restrictDirectory(directory) {
  if (process.platform !== "win32") {
    await chmod(directory, 0o700);
    return;
  }
  const system = (name, args) => spawnSync(join(process.env.SystemRoot, "System32", name), args, {
    env: pilotSystemEnvironment(), encoding: "utf8", windowsHide: true, timeout: 5000,
  });
  const identity = system("whoami.exe", ["/user", "/fo", "csv", "/nh"]);
  const sid = identity.stdout?.match(/"(S-1-(?:[0-9]+-)*[0-9]+)"/)?.[1];
  if (identity.status !== 0 || !sid) throw new Error("Could not identify the Windows account for the pilot file");
  const acl = system("icacls.exe", [directory, "/inheritance:r", "/grant:r", "*" + sid + ":(OI)(CI)F"]);
  if (acl.status !== 0) throw new Error("Could not restrict the pilot directory to the current Windows account");
}

function authorized(request, token) {
  const got = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + token);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export async function checkDotPilot({ owner, trafficDsn, work, mock, waitMs, signal }) {
  const telegramId = "990002430";
  const actor = "pilot-sales";
  const sales = await issue(owner, actor, "engagement_sales");
  const { rows: [offer] } = await owner.query(
    "insert into public.expert_offers(expert_profile_id,title,description,price_text,cta_text,is_active)"
      + " select id,'Disposable pilot aid','Synthetic learning aid','10 synthetic credits','Read the pilot aid',true"
      + " from public.expert_profile where is_active returning id",
  );
  await owner.query(
    "insert into public.engagement_cases(telegram_id,revision,last_inbound_at,last_inbound_message_id,permission_at,"
      + " waiting_since,direction,offer_id,sales_actor)"
      + " values ($1,1,now()-interval '4 days',1,now()-interval '4 days',now()-interval '3 days','education',$2,$3)",
    [telegramId, offer.id, actor],
  );
  const route = await import("../app/api/traffic/v1/engagement/route.ts");
  const reads = new Set();
  let proposalResponded = false;
  let deadline = mock ? Infinity : 0;
  const open = () => !signal.aborted && performance.now() < deadline;
  const evidence = async () => {
    if (!proposalResponded) return false;
    const { rows } = await owner.query(
      "select request->>'action' as action, request->>'nextAction' as step, result->>'status' as status,"
      + " exists(select from public.engagement_cases where telegram_id=$2 and sales_actor=$3"
      + " and next_action='share_learning' and revision=2) as reflected"
      + " from public.engagement_journal where credential_id=$1 and telegram_id=$2",
      [sales.id, telegramId, actor],
    );
    return reads.has("catalogue") && reads.has("case") && rows.length === 1
      && rows[0].action === "propose" && rows[0].step === "share_learning" && rows[0].status === "applied" && rows[0].reflected;
  };
  const file = join(work, "dot-pilot.env");
  try {
    await restrictDirectory(work);
    await withBridge(trafficDsn, async (request, url, afterResponse) => {
      if (url.pathname !== engagement) return new Response(null, { status: 404 });
      if (!authorized(request, sales.token)) return new Response(null, { status: 401 });
      if (!open()) return new Response(null, { status: 410 });
      if (request.method === "GET") {
        const view = url.searchParams.get("view");
        if (url.search !== "?view=catalogue" && url.search !== "?view=case&telegramId=" + telegramId) {
          return new Response(null, { status: 403 });
        }
        const response = await route.GET(request);
        if (response.ok) {
          const value = await response.clone().json();
          if ((view === "catalogue" && value.offers?.length === 1 && value.offers[0].offerId === offer.id)
            || (view === "case" && value.telegramId === telegramId && value.offer?.offerId === offer.id)) afterResponse(() => {
              if (open()) reads.add(view);
            });
        }
        return response;
      }
      if (url.search || !reads.has("catalogue") || !reads.has("case")) return new Response(null, { status: 403 });
      let command;
      try {
        command = await request.clone().json();
      } catch {
        return new Response(null, { status: 400 });
      }
      if (command?.telegramId !== telegramId || command.action !== "propose"
        || command.nextAction !== "share_learning" || command.expectedRevision !== 1) {
        return new Response(null, { status: 403 });
      }
      if (!open()) return new Response(null, { status: 410 });
      const response = await route.POST(request);
      if (response.ok) afterResponse(() => {
        if (open()) proposalResponded = true;
      });
      return response;
    }, async origin => {
      const env = { REVENUE_ENGAGEMENT_ORIGIN: origin, REVENUE_ENGAGEMENT_TOKEN: sales.token };
      await writeFile(file, Object.entries(env).map(([key, value]) => key + "=" + value + "\n").join(""), {
        flag: "wx", mode: 0o600,
      });
      if (mock) {
        const command = { commandId: "6d44b083-c35f-413e-a37c-a86a62d990e4", telegramId, action: "propose",
          expectedRevision: 1, nextAction: "share_learning" };
        const cli = (args, input) => runCli({ origin, env, input, args: ["scripts/revenue-engagement.mjs", ...args] });
        const probe = (path, options) => fetch(origin + path, {
          ...options, redirect: "error", signal: AbortSignal.timeout(5000),
        });
        const auth = { Authorization: "Bearer " + sales.token, "Content-Type": "application/json" };
        assert.equal((await probe(engagement + "?view=catalogue")).status, 401);
        assert.equal((await probe(engagement + "?view=digest", { headers: auth })).status, 403);
        assert.equal((await probe(engagement + "?view=case&telegramId=990002431", { headers: auth })).status, 403);
        assert.equal((await probe(engagement, { method: "POST", headers: auth, body: JSON.stringify(command) })).status, 403);
        const catalogue = await cli(["catalogue"]);
        assert.equal(catalogue.offers[0].offerId, offer.id);
        const pilot = await cli(["case", telegramId]);
        assert.equal(pilot.revision, 1);
        const ownerAction = { ...command, action: "takeover" };
        assert.equal((await probe(engagement, { method: "POST", headers: auth, body: JSON.stringify(ownerAction) })).status, 403);
        assert.deepEqual(await cli(["command"], command), { status: "applied", revision: 2 });
        assert.equal(await evidence(), true, "scripted sales CLI evidence");
      } else {
        deadline = performance.now() + waitMs;
        console.log("DOT_PILOT_READY " + JSON.stringify({ envFile: file, telegramId, seconds: waitMs / 1000 }));
        for (;;) {
          if (!open()) {
            throw new Error(signal.aborted ? "External CLI pilot cancelled" : "External CLI pilot timed out without complete evidence");
          }
          const complete = await evidence();
          if (complete && open()) break;
          if (open()) await delay(Math.min(250, Math.max(0, deadline - performance.now())), undefined, { signal });
        }
      }
      console.log("DOT_PILOT_EVIDENCE " + JSON.stringify({
        exercise: mock ? "scripted_cli" : "externally_exercised_cli",
        authorizedReads: ["catalogue", "case"], journalAction: "propose",
        nextAction: "share_learning", outcome: "applied",
        providerIdentityVerified: false, deliveryVerified: false,
      }));
    });
  } finally {
    try {
      await rm(file, { force: true });
    } finally {
      await owner.query("update public.traffic_credentials set revoked_at=now() where id=$1", [sales.id]);
    }
  }
}

export function pilotConfiguration(argv, env) {
  const flags = ["--integration-pilot", "--dot-pilot", "--dot-pilot-mock"].filter(flag => argv.includes(flag));
  if (flags.length > 1) throw new Error("Select one pilot mode");
  const [mode] = flags;
  if (mode === "--integration-pilot") {
    for (const name of ["REVENUE_THREADS_WORKTREE", "REVENUE_SECRETARY_WORKTREE", "REVENUE_SECRETARY_PYTHON"]) {
      if (!env[name] || !isAbsolute(env[name])) throw new Error("Set " + name + " to an absolute path");
    }
  }
  const seconds = env.REVENUE_DOT_PILOT_SECONDS ?? "180";
  if (mode === "--dot-pilot" && (!/^[0-9]{1,3}$/.test(seconds) || Number(seconds) < 5 || Number(seconds) > 300)) {
    throw new Error("Set REVENUE_DOT_PILOT_SECONDS to an integer from 5 to 300");
  }
  return { mode, waitMs: Number(seconds) * 1000 };
}
