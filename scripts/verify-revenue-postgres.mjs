// Creates authenticated loopback-only databases and random credentials for a single rehearsal.
import "../tests/register-typescript.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { Readable } from "node:stream";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
const { readVerifiedThreadsAgentAsset } = await import("../lib/storage/commerce.ts");
import { checkAdapters, checkTraffic } from "./verify-revenue-adapters.mjs";
import { checkTrafficOperations } from "./verify-traffic-hub-operations.mjs";
import { consumeData, exportData } from "./revenue-postgres-data.mjs";
import { checkRevenueEngagement } from "./verify-revenue-engagement.mjs";
import { checkSourcePilot, checkDotPilot, pilotConfiguration, pilotSystemEnvironment } from "./verify-revenue-pilot.mjs";

const pilot = pilotConfiguration(process.argv, process.env);
const dotPilot = pilot.mode === "--dot-pilot" || pilot.mode === "--dot-pilot-mock";
const cancellation = new AbortController();
const cancel = () => cancellation.abort();
if (dotPilot) process.on("SIGINT", cancel);
if (dotPilot) process.on("SIGTERM", cancel);
if (pilot.mode) {
  const system = pilotSystemEnvironment();
  const tooling = new Set([
    "REVENUE_PG_BIN", "REVENUE_OPENSSL_EXE", "REVENUE_AGE_BIN", "REVENUE_POSTGREST_EXE",
    "REVENUE_VERIFY_NATIVE_ONLY", "REVENUE_THREADS_WORKTREE",
    "REVENUE_SECRETARY_WORKTREE", "REVENUE_SECRETARY_PYTHON",
  ]);
  for (const name of Object.keys(process.env)) {
    if (!Object.hasOwn(system, name) && !tooling.has(name)) delete process.env[name];
  }
}

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:PG[A-Z_]+|REVENUE_(?:SOURCE|TARGET|BACKUP)_URL|POSTGRES_(?:URL|TLS_CA)|SUPABASE_(?:URL|SERVICE_ROLE_KEY))$/i.test(name)));
const password = () => randomBytes(32).toString("hex");
const restJwtSecret = password();
const jwtBody = [JSON.stringify({ alg: "HS256", typ: "JWT" }), JSON.stringify({ role: "neuroseller_app" })]
  .map(part => Buffer.from(part).toString("base64url")).join(".");
const restJwt = jwtBody + "." + createHmac("sha256", restJwtSecret).update(jwtBody).digest("base64url");
const users = {
  revenue_admin: password(),
  neuroseller_app: password(),
  neuroseller_migrator: password(),
  neuroseller_backup: password(),
  traffic_app: password(),
  tg_secretary_app: password(),
  tg_secretary_migrator: password(),
  tg_secretary_backup: password(),
};
for (const [user, secret] of Object.entries(users)) env[user.toUpperCase() + "_PASSWORD"] = secret;
const root = resolve(".data");
await mkdir(root, { recursive: true });
const work = await mkdtemp(join(root, "revenue-rehearsal-"));
const cluster = join(work, "cluster");
const log = join(work, "postgres.log");
let ssl = false;
const pw = join(work, "init-password");
let started = false;
let postgrest;
let success = false;

function binary(name, dir = process.env.REVENUE_PG_BIN) {
  return dir ? join(dir, name + (process.platform === "win32" ? ".exe" : "")) : name;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    windowsHide: true, timeout: 120_000, encoding: "utf8", env,
    maxBuffer: 5 * 1024 * 1024, ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function check(result, name, expected = 0) {
  if (result.status !== expected) throw new Error(name + " exited " + result.status + "\n" + result.stdout + "\n" + result.stderr);
  return result.stdout;
}

async function port() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const selected = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return selected;
}

const pgPort = await port();
const dsn = (database, user) => "postgres://" + user + ":" + users[user] + "@127.0.0.1:" + pgPort + "/" + database;
const pool = (database, user) => new pg.Pool({ connectionString: dsn(database, user), max: 4, connectionTimeoutMillis: 4000, ssl });

async function withPool(database, user, action) {
  const client = pool(database, user);
  try {
    return await action(client);
  } finally {
    await client.end();
  }
}

function psql(database, user, args, input) {
  const config = {
    ...env, PGHOST: "127.0.0.1", PGPORT: String(pgPort), PGUSER: user, PGPASSWORD: users[user],
    PGDATABASE: database, PGSSLMODE: ssl ? "verify-full" : "disable",
    ...(ssl ? { PGSSLROOTCERT: env.REVENUE_PG_SSLROOTCERT } : {}),
  };
  return check(run(binary("psql"), ["-X", "-v", "ON_ERROR_STOP=1", ...args], { env: config, input }), "psql");
}

async function migrate(database, through = 24) {
  psql(database, "neuroseller_migrator", ["--single-transaction", "--file=-"],
    "create schema if not exists extensions; revoke all on schema extensions from public; create extension if not exists pgcrypto schema extensions;\n");
  const paths = (await readdir("supabase/sql")).filter(name => /^\d{3}_.*\.sql$/.test(name) && Number(name.slice(0, 3)) <= through).sort();
  for (const file of paths) {
    const source = (await readFile(join("supabase/sql", file), "utf8")).replace(/^(?:begin|commit);\r?$/gmi, "");
    psql(database, "neuroseller_migrator", ["--single-transaction", "--file=-"], source);
  }
  psql(database, "neuroseller_migrator", ["--single-transaction", "--file=-"],
    "create table public.neuroseller_schema_migrations (version integer primary key);\ninsert into public.neuroseller_schema_migrations select generate_series(1," + paths.length + ");\n\\i postgres/neuroseller-acl.sql\n");
}

async function createTarget(app, recreate = false) {
  const database = app + "_rehearsal";
  const owner = app + "_migrator";
  await withPool("postgres", "revenue_admin", async admin => {
    if (recreate) await admin.query("drop database " + database);
    await admin.query("create database " + database + " owner " + owner);
    await admin.query("alter database " + database + " set timezone to 'UTC'");
    await admin.query("revoke all on database " + database + " from public");
  });
  await withPool(database, owner, target => target.query("revoke all on schema public from public"));
  return database;
}

function runCli(args, extra) {
  return run(process.execPath, ["scripts/revenue-postgres.mjs", ...args], { env: { ...env, ...extra } });
}

function cli(args, extra, expected = 0) {
  return check(runCli(args, extra), args[0], expected);
}

async function checkDialogueSnapshots() {
  const target = await createTarget("neuroseller");
  async function snapshot(database) {
    const lines = [];
    const manifest = await withPool(database, "neuroseller_migrator", async db => {
      const client = await db.connect();
      try {
        return await exportData(client, line => lines.push(line + "\n"));
      } finally {
        client.release();
      }
    });
    return { lines, manifest };
  }

  async function verifyLegacyAssignments(db) {
    const { rows } = await db.query(`
      select public.engagement_dot_actor(c) as dot_actor from public.engagement_cases c
      where telegram_id in (9960022,9960023) order by telegram_id
    `);
    assert.deepEqual(rows.map(row => row.dot_actor), [null, "legacy-sales"]);
  }

  for (const through of [22, 23, 24]) {
    let source = "neuroseller";
    if (through < 24) {
      source = target;
      await migrate(target, through);
      await withPool(target, "neuroseller_migrator", db => db.query(`
        insert into public.engagement_cases(telegram_id,revision,last_inbound_at,last_inbound_message_id,sales_actor)
        values (9960022,4,'2026-12-20T09:00:00Z',22,'legacy-sales'), (9960023,5,'2026-12-20T09:00:00Z',23,'legacy-sales');
        with credential as (
          insert into public.traffic_credentials(token_digest,actor,scope)
          values (decode(repeat('a',64),'hex'),'legacy-owner','engagement_owner') returning id
        )
        insert into public.engagement_journal(scope,actor,command_id,credential_id,telegram_id,occurred_at,request,result)
        select 'engagement_owner','legacy-owner',gen_random_uuid(),id,9960023,clock_timestamp(),
          '{"action":"transfer","salesActor":"legacy-sales"}','{"status":"applied","revision":5}' from credential;
      `));
      if (through === 23) {
        await withPool(target, "neuroseller_migrator", db => db.query(`
          insert into public.engagement_followups(telegram_id,reason,not_before) values (9960022,'education',now());
        `));
      }
    }
    const original = await snapshot(source);
    assert.equal(Object.keys(original.manifest).length, through === 22 ? 32 : through === 23 ? 34 : 35);

    if (through < 24) {
      if (through === 22) psql(target, "neuroseller_migrator", ["-f", "supabase/sql/023_revenue_lifecycle.sql"]);
      psql(target, "neuroseller_migrator", ["-f", "supabase/sql/024_revenue_dialogue_ownership.sql"]);
      await withPool(target, "neuroseller_migrator", verifyLegacyAssignments);
    }
    await createTarget("neuroseller", true);
    await migrate(target);
    await withPool(target, "neuroseller_migrator", async db => {
      const client = await db.connect();
      try {
        const restored = await consumeData(client, Readable.from(original.lines), true, async () => {});
        for (const [table, tableManifest] of Object.entries(original.manifest)) {
          assert.deepEqual(restored[table], tableManifest);
        }
        if (through < 24) {
          assert.equal(restored.engagement_dialogues.count, 0);
          await verifyLegacyAssignments(client);
        } else {
          assert.ok(restored.engagement_dialogues.count > 0);
        }
      } finally {
        client.release();
      }
    });
    if (through === 22) await createTarget("neuroseller", true);
  }
  console.log("PASS native upgrades and snapshot reconciliation for migrations 022, 023 and 024");
}

async function startRest() {
  const restBin = process.env.REVENUE_POSTGREST_EXE;
  if (!restBin) return null;
  const restPort = await port();
  const restLog = openSync(join(work, "postgrest.log"), "w");
  try {
    postgrest = spawn(restBin, [], {
      env: {
        ...env,
        PATH: [process.env.REVENUE_PG_BIN, env.PATH || env.Path].filter(Boolean).join(process.platform === "win32" ? ";" : ":"),
        PGRST_DB_URI: dsn("neuroseller", "neuroseller_app"), PGRST_DB_ANON_ROLE: "neuroseller_app", PGRST_JWT_SECRET: restJwtSecret,
        ...(ssl ? { PGSSLMODE: "verify-full", PGSSLROOTCERT: env.REVENUE_PG_SSLROOTCERT } : {}),
        PGRST_DB_SCHEMAS: "public", PGRST_DB_POOL: "3", PGRST_DB_CHANNEL_ENABLED: "false", PGRST_SERVER_HOST: "127.0.0.1", PGRST_SERVER_PORT: String(restPort),
      },
      stdio: ["ignore", restLog, restLog], windowsHide: true,
    });
    postgrest.on("error", error => console.error(error.message));
  } finally {
    closeSync(restLog);
  }
  const origin = "http://127.0.0.1:" + restPort;
  for (let i = 0; i < 100; i++) {
    if (postgrest.exitCode !== null) break;
    try {
      if ((await fetch(origin + "/leads?select=id&limit=1", { signal: AbortSignal.timeout(1000) })).ok) return origin;
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== "TimeoutError") throw error;
    }
    await delay(500);
  }
  throw new Error("Isolated PostgREST did not start");
}

async function aclChecks() {
  for (const [database, user] of [
    ["tg_secretary", "neuroseller_app"], ["tg_secretary", "neuroseller_migrator"], ["tg_secretary", "neuroseller_backup"],
    ["tg_secretary", "traffic_app"], ["neuroseller", "tg_secretary_app"], ["neuroseller", "tg_secretary_migrator"],
    ["neuroseller", "tg_secretary_backup"], ["postgres", "neuroseller_app"],
  ]) {
    await assert.rejects(withPool(database, user, db => db.query("select 1")), { code: "42501" });
  }
  await withPool("neuroseller", "neuroseller_app", async db => {
    await assert.rejects(db.query("select * from public.threads_agent_charges"), { code: "42501" });
    await assert.rejects(db.query("select public.traffic_stop_candidate_v1(null)"), { code: "42501" });
    await assert.rejects(db.query("select public.traffic_receive_observations(null,null)"), { code: "42501" });
    await assert.rejects(db.query("select public.engagement_read(null,null)"), { code: "42501" });
    await assert.rejects(db.query("select * from public.engagement_cases"), { code: "42501" });
    await assert.rejects(db.query("select * from public.engagement_followups"), { code: "42501" });
    await assert.rejects(db.query("select * from public.engagement_replies"), { code: "42501" });
    await assert.rejects(db.query("select * from public.engagement_dialogues"), { code: "42501" });
    await assert.rejects(db.query("create table public.denied(id int)"), { code: "42501" });
  });
  await withPool("neuroseller", "neuroseller_backup", async db => {
    assert.equal((await db.query("select count(*)::int as n from public.threads_agent_charges")).rows[0].n, 3);
    await assert.rejects(db.query("delete from public.threads_agent_charges"), { code: "42501" });
    assert.ok((await db.query("select count(*)::int as n from public.engagement_journal")).rows[0].n > 0);
    await assert.rejects(db.query("delete from public.engagement_cases"), { code: "42501" });
    assert.ok((await db.query("select count(*)::int as n from public.engagement_replies")).rows[0].n > 0);
    await assert.rejects(db.query("delete from public.engagement_replies"), { code: "42501" });
    assert.ok((await db.query("select count(*)::int as n from public.engagement_dialogues")).rows[0].n > 0);
    await assert.rejects(db.query("delete from public.engagement_dialogues"), { code: "42501" });
  });
  console.log("PASS isolation and read-only backup role across both databases");
}

async function rehearse(records) {
  const age = binary("age", process.env.REVENUE_AGE_BIN);
  const keygen = binary("age-keygen", process.env.REVENUE_AGE_BIN);
  const identity = join(work, "identity.txt");
  const recipients = join(work, "recipients.txt");
  const privateDir = join(work, "private");
  await mkdir(privateDir);
  check(run(keygen, ["--output", identity]), "age-keygen");
  await writeFile(recipients, check(run(keygen, ["-y", identity]), "age-keygen public key"), { flag: "wx" });
  check(run(age, ["--version"]), "age");
  Object.assign(env, { REVENUE_AGE_IDENTITY: identity, REVENUE_AGE_RECIPIENTS: recipients });
  const html = join(privateDir, "threads-agent.html");
  const bytes = Buffer.from("<!doctype html><title>Synthetic receipt</title>\n");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const htmlArchive = join(work, "paid-html.age");
  await writeFile(html, bytes);
  Object.assign(process.env, {
    STORAGE_DRIVER: "postgres", POSTGRES_URL: dsn("neuroseller", "neuroseller_app"), POSTGRES_PRIVATE_ASSET_DIR: privateDir,
  });
  assert.deepEqual(await readVerifiedThreadsAgentAsset(sha), bytes);
  await assert.rejects(readVerifiedThreadsAgentAsset("0".repeat(64)), /checksum mismatch/);
  const oldCwd = process.cwd();
  try {
    process.chdir(work);
    const exposed = join(work, "public", "..unexpected-child");
    await mkdir(exposed, { recursive: true });
    await writeFile(join(exposed, "threads-agent.html"), bytes);
    process.env.POSTGRES_PRIVATE_ASSET_DIR = exposed;
    await assert.rejects(readVerifiedThreadsAgentAsset(sha), /outside public/);
  } finally {
    process.chdir(oldCwd);
    process.env.POSTGRES_PRIVATE_ASSET_DIR = privateDir;
  }
  cli(["backup-asset", htmlArchive, html, sha]);
  await rm(html);
  cli(["restore-asset", htmlArchive, html, sha]);
  assert.deepEqual(await readVerifiedThreadsAgentAsset(sha), bytes);

  const target = await createTarget("neuroseller");
  await migrate(target);
  const snapshot = join(work, "snapshot.age");
  const source = { REVENUE_SOURCE_URL: dsn("neuroseller", "neuroseller_backup") };
  await withPool("neuroseller", "neuroseller_migrator", async db => {
    await db.query("create table public.unrecognized_source (id integer primary key); insert into public.unrecognized_source values (1)");
    try {
      const rejected = runCli(["export", snapshot], source);
      check(rejected, "unrecognized source table export", 1);
      assert.match(rejected.stderr, /Unrecognized public source tables: unrecognized_source/);
      await assert.rejects(access(snapshot), { code: "ENOENT" });
      await assert.rejects(access(snapshot + ".json"), { code: "ENOENT" });
    } finally {
      await db.query("drop table public.unrecognized_source");
    }
  });
  console.log("PASS unrecognized public source table prevents export");
  const exportManifest = JSON.parse(cli(["export", snapshot], source));
  const config = { REVENUE_TARGET_URL: dsn(target, "neuroseller_migrator") };
  const reconciliation = JSON.parse(cli(["import", snapshot], config));
  assert.deepEqual(reconciliation, exportManifest);
  cli(["import", snapshot], config, 1);
  assert.deepEqual(JSON.parse(cli(["reconcile", snapshot], config)), exportManifest);
  assert.equal(Object.keys(exportManifest).length, 35);
  assert.equal(exportManifest.threads_agent_charges.count, 3);
  for (const table of ["traffic_credentials", "traffic_observations", "traffic_subject_keys", "traffic_exceptions",
    "traffic_qualifications", "traffic_commands", "traffic_preparations", "engagement_cases", "engagement_journal",
    "engagement_followups", "engagement_replies", "engagement_dialogues"]) {
    assert.ok(exportManifest[table].count > 0, table + " has data covered by reconciliation");
  }
  console.log("PASS encrypted data export, transactional import, repeat protection, and 35-table reconciliation");


  for (const [version, tableCount] of [[19, 19], [20, 23], [21, 30], [22, 32], [23, 34]]) {
    await createTarget("neuroseller", true);
    await migrate(target, version);
    if (version >= 20) {
      await withPool(target, "neuroseller_migrator", db => db.query("select public.traffic_ingest_v1($1)", [{
        schemaVersion: 1, adapter: "observations:alpha", eventId: "legacy-snapshot-namespace",
        identity: { platform: "telegram", externalId: "synthetic-snapshot-namespace" },
        source: "legacy-snapshot", direction: "education", observedAt: "2026-12-20T10:20:30.000Z",
        evidenceUrl: "https://example.test/legacy-snapshot",
      }]));
    }
    if (version >= 21) {
      await withPool(target, "neuroseller_migrator", db => db.query(`
        insert into public.traffic_credentials(token_digest,actor,scope) values ($1,'legacy-operator','operate')
      `, [randomBytes(32)]));
    }
    if (version >= 22) {
      await withPool(target, "neuroseller_migrator", db => db.query(`
        insert into public.engagement_cases(telegram_id,revision,last_inbound_at,last_inbound_message_id,waiting_since)
        values (9960022,3,'2026-12-20T09:00:00Z',22,'2026-12-20T10:00:00Z')
      `));
    }
    const archive = join(work, "migration-" + version + ".age");
    const manifest = JSON.parse(cli(["export", archive], {
      REVENUE_SOURCE_URL: dsn(target, "neuroseller_migrator"),
    }));
    assert.equal(Object.keys(manifest).length, tableCount);
    assert.match(cli(["import", snapshot], config, 1), /^$/);
    assert.deepEqual(JSON.parse(cli(["reconcile", archive], config)), manifest);
    await createTarget("neuroseller", true);
    await migrate(target);
    const restored = JSON.parse(cli(["import", archive], config));
    for (const name of Object.keys(manifest)) assert.deepEqual(restored[name], manifest[name]);
    assert.equal(restored.engagement_cases.count, version >= 22 ? 1 : 0);
    assert.equal(restored.engagement_followups.count, 0);
    assert.equal(restored.engagement_replies.count, 0);
    assert.equal(restored.engagement_dialogues.count, 0);
    if (version >= 22) {
      await withPool(target, "neuroseller_migrator", async db => {
        const { rows: [legacy] } = await db.query(`select public.engagement_ready_at(s) = s.waiting_since + interval '24 hours' as preserved
          from public.engagement_cases s where telegram_id = 9960022`);
        assert.equal(legacy.preserved, true);
      });
    }
    assert.equal(restored.engagement_journal.count, 0);
    assert.equal(restored.traffic_credentials.count, version >= 21 ? 1 : 0);
    assert.equal(restored.traffic_events.count, version >= 20 ? 1 : 0);
    assert.deepEqual(JSON.parse(cli(["reconcile", archive], config)), restored);
  }
  console.log("PASS migration 019 through 023 snapshots on original schemas and imports into 024");

  const start = performance.now();
  for (const app of ["neuroseller", "tg_secretary"]) {
    const database = await createTarget(app, app === "neuroseller");
    const archive = join(work, app + ".pgdump.age");
    cli(["backup", archive, app], {
      REVENUE_BACKUP_URL: dsn(app, app + "_backup"),
      ...(app === "neuroseller" ? { REVENUE_ASSET_MANIFEST: htmlArchive + ".json" } : {}),
    });
    const targetConfig = { REVENUE_TARGET_URL: dsn(database, app + "_migrator") };
    cli(["restore", archive, app], targetConfig);
    await assert.rejects(withPool(database, app + "_app", db => db.query("select 1")), { code: "42501" });
    if (app === "neuroseller") {
      assert.deepEqual(JSON.parse(cli(["reconcile", snapshot], targetConfig)), exportManifest);
      await withPool(database, app + "_migrator", async db => {
        const { rows: [restored] } = await db.query(`
          select l.telegram_user_id, j.status, j.notified_at,
            (select count(*)::int from public.threads_agent_charges where refunded_at is not null) as refunds,
            (select count(*)::int from pg_constraint where connamespace='public'::regnamespace and contype in ('f','p')) as keys
          from public.leads l, public.broadcast_jobs j where l.id=$1 and j.id=$2
        `, [records.lead.id, records.job.id]);
        assert.equal(restored.telegram_user_id, String(records.lead.telegram_user_id));
        assert.equal(restored.status, "completed");
        assert.ok(restored.notified_at);
        assert.equal(restored.refunds, 2);
        assert.ok(restored.keys > 20);
      });
    } else {
      await withPool(database, app + "_migrator", async db => {
        assert.equal((await db.query("select subject from public.deletion_registry")).rows[0].subject, "synthetic");
        assert.equal((await db.query("select version_num from public.alembic_version")).rows[0].version_num, "synthetic-v1");
      });
    }
    await withPool("postgres", "revenue_admin", admin => admin.query("grant connect on database " + database + " to " + app + "_backup"));
    await withPool(database, app + "_backup", async db => {
      const table = app === "neuroseller" ? "threads_agent_charges" : "deletion_registry";
      assert.equal((await db.query("select count(*)::int as n from public." + table)).rows[0].n, app === "neuroseller" ? 3 : 1);
      await assert.rejects(db.query("delete from public." + table), { code: "42501" });
    });
  }
  console.log("PASS encrypted pg_dump/restore for both databases, restored ACLs, paid HTML checksum, and reconciliation (" +
    Math.round(performance.now() - start) + " ms for both synthetic backup/restore checks)");
}

try {
  await writeFile(pw, users.revenue_admin + "\n", { flag: "wx", mode: 0o600 });
  const initLog = openSync(join(work, "initdb.log"), "w");
  try {
    check(run(binary("initdb"), ["-D", cluster, "-U", "revenue_admin", "--pwfile=" + pw,
      "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C"], { stdio: ["ignore", initLog, initLog] }), "initdb");
  } finally {
    closeSync(initLog);
    await rm(pw, { force: true });
  }
  if (process.env.REVENUE_OPENSSL_EXE) {
    const certificate = join(cluster, "server.crt");
    const key = join(cluster, "server.key");
    check(run(process.env.REVENUE_OPENSSL_EXE, ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-x509",
      "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", key, "-out", certificate]), "openssl");
    const pem = await readFile(certificate, "utf8");
    ssl = { ca: pem, rejectUnauthorized: true };
    process.env.POSTGRES_TLS_CA = pem;
    env.REVENUE_PG_SSLROOTCERT = certificate;
    await writeFile(join(cluster, "postgresql.auto.conf"), "ssl = on\n");
    await writeFile(join(cluster, "pg_hba.conf"), "hostssl all all 127.0.0.1/32 scram-sha-256\n");
  }
  started = true;
  check(run(binary("pg_ctl"), ["-D", cluster, "-l", log, "-o", "-h 127.0.0.1 -p " + pgPort,
    "-w", "-t", "25", "start"], { stdio: "inherit" }), "pg_ctl start");
  // Bootstrap SQL uses its session connection for database creation.
  psql("postgres", "revenue_admin", ["-f", "postgres/bootstrap-roles.sql"]);
  if (ssl) {
    await withPool("neuroseller", "neuroseller_app", async db => {
      assert.equal((await db.query("select ssl from pg_stat_ssl where pid=pg_backend_pid()")).rows[0].ssl, true);
    });
    const config = { connectionString: dsn("neuroseller", "neuroseller_app"), connectionTimeoutMillis: 3000 };
    for (const tls of [false, { rejectUnauthorized: true }]) {
      const insecure = new pg.Client({ ...config, ssl: tls });
      try {
        await assert.rejects(insecure.connect());
      } finally {
        await insecure.end();
      }
    }
    console.log("PASS verified TLS, untrusted certificate and plaintext rejection");
  }
  await migrate("neuroseller");
  await withPool("neuroseller", "neuroseller_migrator", db => db.query(`
    insert into public.expert_profile (is_active,expert_name,welcome_message,gift_message,gift_url,first_qual_question)
    values (true, 'Synthetic expert', 'Welcome', 'Gift', 'https://example.test/gift', 'Question?')
  `));
  if (dotPilot) {
    await withPool("neuroseller", "neuroseller_migrator", owner => checkDotPilot({
      owner, trafficDsn: dsn("neuroseller", "traffic_app"), work, mock: pilot.mode === "--dot-pilot-mock",
      waitMs: pilot.waitMs, signal: cancellation.signal,
    }));
  } else {
    await withPool("tg_secretary", "tg_secretary_migrator", db => db.query(`
      create table public.alembic_version(version_num text primary key);
      insert into public.alembic_version values ('synthetic-v1');
      create table public.deletion_registry(id uuid primary key, subject text not null);
      alter table public.deletion_registry enable row level security;
      insert into public.deletion_registry values ('${randomUUID()}', 'synthetic');
    `));
    psql("tg_secretary", "tg_secretary_migrator", ["-f", "postgres/tg-secretary-acl.sql"]);
    const origin = process.argv.includes("--without-postgrest") ? null : await startRest();
    const records = await withPool("neuroseller", "neuroseller_app", db => checkAdapters(db, origin, restJwt));
    await withPool("neuroseller", "traffic_app", checkTraffic);
    await withPool("neuroseller", "neuroseller_migrator", owner =>
      withPool("neuroseller", "traffic_app", traffic => checkTrafficOperations(owner, traffic, dsn("neuroseller", "traffic_app"))));
    await withPool("neuroseller", "neuroseller_migrator", owner =>
      withPool("neuroseller", "traffic_app", traffic => checkRevenueEngagement(owner, traffic, dsn("neuroseller", "traffic_app"))));
    await aclChecks();
    if (process.env.REVENUE_VERIFY_NATIVE_ONLY === "1") {
      console.log("SKIP encrypted migration and restore requested by REVENUE_VERIFY_NATIVE_ONLY");
      await checkDialogueSnapshots();
    } else {
      await rehearse(records);
    }
    if (process.env.REVENUE_SECRETARY_WORKTREE) {
      const database = "secretary_v1_synthetic";
      await withPool("postgres", "revenue_admin", async admin => {
        await admin.query("create database secretary_v1_synthetic owner tg_secretary_migrator");
        await admin.query("revoke all on database secretary_v1_synthetic from public");
        await admin.query("grant connect on database secretary_v1_synthetic to tg_secretary_app");
      });
      const { checkSecretaryLifecycle } = await import("./verify-revenue-secretary.mjs");
      await withPool("neuroseller", "neuroseller_migrator", revenueOwner => checkSecretaryLifecycle({
        revenueOwner, trafficDsn: dsn("neuroseller", "traffic_app"),
        secretaryMigrationDsn: dsn(database, "tg_secretary_migrator"), secretaryAppDsn: dsn(database, "tg_secretary_app"),
        tlsRoot: env.REVENUE_PG_SSLROOTCERT,
      }));
    }
    if (!origin) console.log("SKIP PostgREST parity without REVENUE_POSTGREST_EXE");
    if (pilot.mode === "--integration-pilot") {
      await withPool("neuroseller", "neuroseller_migrator", owner => checkSourcePilot({
        owner, trafficDsn: dsn("neuroseller", "traffic_app"), threadsDirectory: process.env.REVENUE_THREADS_WORKTREE,
      }));
    }
  }
  success = true;
} finally {
  if (postgrest && postgrest.exitCode === null) {
    const exited = once(postgrest, "close");
    postgrest.kill();
    await exited;
  }
  if (started) {
    const pid = await readFile(join(cluster, "postmaster.pid")).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (pid) check(run(binary("pg_ctl"), ["-D", cluster, "-m", "fast", "-w", "-t", "90", "stop"]), "pg_ctl stop");
  }
  if (dotPilot) {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  if (success || dotPilot) {
    assert.equal(dirname(resolve(work)), root);
    assert.ok(work.startsWith(join(root, "revenue-rehearsal-")));
    await rm(work, { recursive: true, force: true });
  } else {
    console.error("Stopped disposable cluster retained for local diagnosis at " + work);
  }
}
