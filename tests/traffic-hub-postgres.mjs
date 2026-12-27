// Started by scripts/verify-traffic-hub-postgres.mjs against a disposable PostgreSQL cluster.
import "./register-typescript.mjs";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test, after } from "node:test";
const { ingestTrafficEvent } = await import("../lib/traffic-hub/ingest.ts");
import { invalidVariants, trafficEvent as event, validVariants } from "./traffic-hub-fixtures.mjs";

const { default: pg } = await import(process.env.TRAFFIC_PG_MODULE ? pathToFileURL(process.env.TRAFFIC_PG_MODULE).href : "pg");

const port = Number(process.env.TRAFFIC_AUDIT_PORT);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
assert.ok(process.env.TRAFFIC_AUDIT_PASSWORD);
const conn = { host: "127.0.0.1", port, user: "traffic_audit_admin", password: process.env.TRAFFIC_AUDIT_PASSWORD,
  database: "traffic_audit", statement_timeout: 8000, connectionTimeoutMillis: 3000 };
const admin = new pg.Client(conn);
await admin.connect();
after(() => admin.end());
const version = await admin.query("select version(), current_setting('transaction_isolation') as isolation");
console.log(version.rows[0]);

const migrationDirectory = new URL("../supabase/sql/", import.meta.url);
const migration = async (name) => readFile(new URL(name, migrationDirectory), "utf8");
const migration020 = await migration("020_traffic_hub.sql");
const tables = ["traffic_candidates", "traffic_identities", "traffic_events", "traffic_jobs"];
const rpc = async (client, event) => (await client.query("select public.traffic_ingest_v1($1::jsonb) as result", [JSON.stringify(event)])).rows[0].result;
const withRole = async (role, run, options = conn) => {
  const client = new pg.Client(options);
  await client.connect();
  try {
    await client.query("set role " + role);
    return await run(client);
  } finally {
    await client.end();
  }
};
const counts = async (client = admin) => (await client.query("select " + tables.map(table => "(select count(*)::int from public." + table + ") as " + table).join(", "))).rows[0];
const candidate = async (id) => (await admin.query("select * from public.traffic_candidates where id=$1", [id])).rows[0];
const jobs = async (id, client = admin) => (await client.query("select j.event_id, j.status, j.kind from public.traffic_jobs j join public.traffic_events e using(adapter,event_id) where e.candidate_id=$1 order by j.event_id", [id])).rows;
const hasACL = async (client, role, privilege) => (await client.query(
  "select relname from pg_class where relnamespace='public'::regnamespace and relname=any($1) and has_table_privilege($2,oid,$3) order by relname",
  [tables, role, privilege],
)).rows.map(row => row.relname);

const roleSetup = "create role anon; create role authenticated; create role service_role bypassrls; create role unaffiliated; " +
  "grant usage on schema public to anon,authenticated,service_role,unaffiliated";
await admin.query(roleSetup);
const files = (await readdir(migrationDirectory)).filter(name => /^0[01]\d_.*\.sql$/.test(name)).sort();
assert.equal(files.length, 19);
for (const name of files) {
  try {
    await admin.query(await migration(name));
  } catch (error) {
    throw new Error("Could not apply " + name + ": " + error.message, { cause: error });
  }
}
const previousObjects = async () => (await admin.query(`
  select 'relation' as kind, relname as name, coalesce(relacl::text,'') as acl, relrowsecurity as rls
  from pg_class where relnamespace='public'::regnamespace and relname not like 'traffic_%'
  union all
  select 'function', oid::regprocedure::text, coalesce(proacl::text,''), false
  from pg_proc where pronamespace='public'::regnamespace and proname not like 'traffic_%'
  order by 1,2
`)).rows;
const baseline = await previousObjects();
await admin.query(migration020);

test("001-020 install and existing schema and ACL inventory are unchanged by 020", async () => {
  assert.deepEqual(await previousObjects(), baseline);
  assert.deepEqual(await counts(), Object.fromEntries(tables.map(table => [table, 0])));
});

test("Sequential replay, JSON key order, conflict and identity namespace", async () => {
  const fixture = event("dedup-1", "dedup-person");
  await withRole("service_role", async client => {
    const created = await rpc(client, fixture);
    const state = await counts();
    assert.equal(created.replayed, false);
    const reordered = Object.fromEntries(Object.entries(fixture).reverse());
    assert.deepEqual(await rpc(client, reordered), { ...created, replayed: true });
    await assert.rejects(rpc(client, { ...fixture, source: "different-source" }), { code: "23505", message: "event_conflict" });
    assert.deepEqual(await counts(), state);
    assert.deepEqual(await jobs(created.candidateId), [{ event_id: fixture.eventId, status: "pending", kind: "review" }]);
    const otherAdapter = await rpc(client, { ...fixture, adapter: "second-adapter" });
    assert.deepEqual(otherAdapter, { ...created, replayed: false });
    const otherPlatform = await rpc(client, event("dedup-2", "dedup-person", "consulting", {
      identity: { ...fixture.identity, platform: "other-platform" },
    }));
    assert.notEqual(otherPlatform.candidateId, created.candidateId);
  });
});

const waitForLock = async (blocker, waiter, waitEvent) => {
  for (let i = 0; i < 80; i++) {
    const result = await admin.query("select $1::int = any(pg_blocking_pids($2::int)) as blocked, wait_event from pg_stat_activity where pid=$2", [blocker, waiter]);
    if (result.rows[0]?.blocked && (!waitEvent || result.rows[0].wait_event === waitEvent)) return;
    await delay(25);
  }
  throw new Error("Second connection did not wait for the first transaction");
};

const concurrent = async (left, right, inspect) => withRole("service_role", async firstClient => withRole("service_role", async secondClient => {
  await firstClient.query("begin isolation level read committed");
  const first = await rpc(firstClient, left);
  const deferred = rpc(secondClient, right).then(result => ({ result }), error => ({ error }));
  try {
    await waitForLock(firstClient.processID, secondClient.processID, "advisory");
    await firstClient.query("commit");
    const second = await deferred;
    if (second.error) throw second.error;
    await inspect(first, second.result);
  } finally {
    await firstClient.query("rollback");
    await deferred;
  }
}));

test("Concurrent same event creates one candidate, identity, event and job", async () => {
  const start = await counts();
  const fixture = event("concurrent-same", "concurrent-same-person");
  await concurrent(fixture, fixture, async (first, second) => {
    assert.equal(first.replayed, false);
    assert.deepEqual(second, { ...first, replayed: true });
    const end = await counts();
    for (const table of tables) assert.equal(end[table] - start[table], 1, table);
  });
});

test("Concurrent same event with a changed payload conflicts without additional writes", async () => {
  const start = await counts();
  const fixture = event("concurrent-conflict", "concurrent-conflict-person");
  await assert.rejects(
    concurrent(fixture, { ...fixture, source: "conflicting-source" }, () => assert.fail("changed payload was accepted")),
    { code: "23505", message: "event_conflict" },
  );
  const end = await counts();
  for (const table of tables) assert.equal(end[table] - start[table], 1, table);
});
test("Concurrent distinct events for the same identity share a candidate and merge routing", async () => {
  const start = await counts();
  await concurrent(event("concurrent-left", "concurrent-both", "education"), event("concurrent-right", "concurrent-both", "consulting"), async (first, second) => {
    assert.deepEqual(second, first);
    assert.equal(first.replayed, false);
    assert.equal((await candidate(first.candidateId)).direction, "both");
    const end = await counts();
    for (const table of ["traffic_candidates", "traffic_identities"]) assert.equal(end[table] - start[table], 1);
    for (const table of ["traffic_events", "traffic_jobs"]) assert.equal(end[table] - start[table], 2);
  });
});

test("Routing covers every direction pair, first accepted source/date and stopped candidates", async () => {
  const directions = ["education", "consulting", "both", "unknown"];
  const expected = {
    education: ["education", "both", "both", "education"],
    consulting: ["both", "consulting", "both", "consulting"],
    both: ["both", "both", "both", "both"],
    unknown: ["education", "consulting", "both", "unknown"],
  };
  const old = "2025-01-05T10:30:00.000Z";
  await withRole("service_role", async client => {
    for (const left of directions) {
      for (const [index, right] of directions.entries()) {
        const key = "route-" + left + "-" + right;
        const initial = event(key + "-first", key, left);
        const first = await rpc(client, initial);
        const second = await rpc(client, event(key + "-second", key, right, { source: "older-source", observedAt: old }));
        assert.equal(second.candidateId, first.candidateId);
        const row = await candidate(first.candidateId);
        assert.equal(row.direction, expected[left][index], key);
        assert.equal(row.first_source, initial.source);
        assert.equal(row.first_observed_at.toISOString(), initial.observedAt);
      }
    }
    const first = await rpc(client, event("stop-first", "stop-person"));
    await admin.query("update public.traffic_candidates set stopped=true where id=$1", [first.candidateId]);
    const later = event("stop-second", "stop-person", "education");
    const second = await rpc(client, later);
    assert.equal(first.candidateId, second.candidateId);
    assert.equal((await candidate(first.candidateId)).stopped, true);
    assert.deepEqual(await jobs(first.candidateId), [
      { event_id: "stop-first", status: "blocked", kind: "review" },
      { event_id: "stop-second", status: "blocked", kind: "review" },
    ]);
    assert.deepEqual(await rpc(client, later), { ...second, replayed: true });
  });
});

test("Failure during job insert rolls back new rows and existing candidate routing update; explicit rollback also clears all writes", async () => {
  const initial = event("rollback-seed", "rollback-existing", "education");
  const existing = await withRole("service_role", client => rpc(client, initial));
  const countBefore = await counts();
  await admin.query("alter table public.traffic_jobs add constraint audit_job_failure check (event_id not like 'rollback-fail-%')");
  try {
    await withRole("service_role", async client => {
      await assert.rejects(rpc(client, event("rollback-fail-new", "rollback-new")), { code: "23514", constraint: "audit_job_failure" });
      await assert.rejects(rpc(client, event("rollback-fail-existing", "rollback-existing")), { code: "23514", constraint: "audit_job_failure" });
      assert.deepEqual(await counts(), countBefore);
      assert.equal((await candidate(existing.candidateId)).direction, "education");
      await client.query("begin");
      try {
        const first = await rpc(client, event("rollback-explicit", "rollback-explicit-person"));
        assert.equal(first.replayed, false);
        assert.deepEqual(await counts(), countBefore);
      } finally {
        await client.query("rollback");
      }
      assert.deepEqual(await counts(), countBefore);
      const retry = await rpc(client, event("rollback-explicit", "rollback-explicit-person"));
      assert.equal(retry.replayed, false);
    });
  } finally {
    await admin.query("alter table public.traffic_jobs drop constraint audit_job_failure");
  }
  const retry = await withRole("service_role", client => rpc(client, event("rollback-fail-new", "rollback-new")));
  assert.equal(retry.replayed, false);
});

const stop = async (client, id) => (await client.query("select public.traffic_stop_candidate_v1($1) as result", [id])).rows[0].result;

const roleChecks = async (options, inspector) => {
  const relations = (await inspector.query(
    "select relname,relrowsecurity from pg_class where relnamespace='public'::regnamespace and relname=any($1)",
    [tables],
  )).rows;
  assert.equal(relations.length, tables.length);
  assert.ok(relations.every(row => row.relrowsecurity));

  const functions = ["traffic_ingest_v1(jsonb)", "traffic_stop_candidate_v1(uuid)", "traffic_block_pending_jobs()"];
  const tablePrivileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
  const databaseVersion = await inspector.query("show server_version_num");
  if (Number(databaseVersion.rows[0].server_version_num) >= 170000) tablePrivileges.push("MAINTAIN");
  for (const role of ["anon", "authenticated", "unaffiliated", "service_role"]) {
    for (const privilege of tablePrivileges) {
      const expected = role === "service_role" && privilege === "SELECT" ? [...tables].sort() : [];
      assert.deepEqual(await hasACL(inspector, role, privilege), expected, role + " " + privilege);
      assert.deepEqual(await hasACL(inspector, role, privilege + " WITH GRANT OPTION"), []);
    }
    for (const name of functions) {
      const result = await inspector.query(
        "select has_function_privilege($1,$2,'EXECUTE') as allowed, has_function_privilege($1,$2,'EXECUTE WITH GRANT OPTION') as grantable",
        [role, "public." + name],
      );
      assert.equal(result.rows[0].allowed, role === "service_role" && name !== functions[2], role + " " + name);
      assert.equal(result.rows[0].grantable, false);
    }
    if (role !== "service_role") {
      await withRole(role, async client => {
        await assert.rejects(rpc(client, event("acl-" + role, "acl-person")), { code: "42501" });
        await assert.rejects(stop(client, "00000000-0000-0000-0000-000000000001"), { code: "42501" });
        for (const table of tables) await assert.rejects(client.query("select * from public." + table), { code: "42501" });
      }, options);
    }
  }
  await withRole("service_role", async client => {
    const checked = await rpc(client, event("acl-service", "acl-person"));
    for (const table of tables) await client.query("select * from public." + table + " limit 1");
    await assert.rejects(
      client.query("update public.traffic_candidates set stopped=true where id=$1", [checked.candidateId]),
      { code: "42501" },
    );
    assert.equal(await stop(client, checked.candidateId), true);
  }, options);
};

test("roles work on a new PostgreSQL database with stock defaults", async () => {
  await roleChecks(conn, admin);
});

test("legacy Supabase ACL defaults are stripped before granting even when PUBLIC and service_role get extra access", async () => {
  await admin.query("create database traffic_audit_legacy");
  const options = { ...conn, database: "traffic_audit_legacy" };
  const legacy = new pg.Client(options);
  await legacy.connect();
  try {
    await legacy.query(
      "alter default privileges in schema public grant all on tables to public,anon,authenticated,service_role; " +
      "alter default privileges in schema public grant execute on functions to anon,authenticated,service_role with grant option",
    );
    await legacy.query(migration020);
    await roleChecks(options, legacy);
  } finally {
    await legacy.end();
  }
});

test("shared v1 fixtures agree on new and existing identities before any database writes", async () => {
  await withRole("service_role", async client => {
    const existingFixture = event("validation-seed", "validation-existing", "education");
    const { candidateId } = await rpc(client, existingFixture);
    const start = await counts();
    for (const [name, mutate] of invalidVariants) {
      for (const externalId of ["validation-new", "validation-existing"]) {
        await assert.rejects(
          rpc(client, mutate(event("validation-invalid", externalId, "consulting"))),
          { code: "22023", message: "invalid_event" },
          name + " on " + externalId,
        );
      }
    }
    await assert.rejects(
      rpc(client, { ...existingFixture, observedAt: "0000-01-01T00:00:00.000Z" }),
      { code: "22023", message: "invalid_event" },
    );
    await assert.rejects(client.query("select public.traffic_ingest_v1(null)"), { code: "22023", message: "invalid_event" });
    assert.deepEqual(await counts(), start);
    assert.equal((await candidate(candidateId)).direction, "education");

    for (const [index, [name, extra]] of [...validVariants].entries()) {
      const firstEvent = event("validation-valid-" + index, "valid-" + index, "consulting", extra);
      const secondEvent = { ...firstEvent, eventId: firstEvent.eventId + "-later" };
      const first = await ingestTrafficEvent(firstEvent, value => rpc(client, value));
      const second = await ingestTrafficEvent(secondEvent, value => rpc(client, value));
      assert.equal(first.replayed, false, name);
      assert.deepEqual(second, first, name);
      const stored = await admin.query(
        "select payload from public.traffic_events where adapter=$1 and event_id=$2",
        [firstEvent.adapter, firstEvent.eventId],
      );
      assert.deepEqual(stored.rows[0].payload, firstEvent, name);
      assert.equal((await candidate(first.candidateId)).first_observed_at.toISOString(), firstEvent.observedAt, name);
    }
  });
});

test("stopping blocks pending review jobs atomically and preserves all terminal states", async () => {
  await withRole("service_role", async client => {
    const statuses = ["pending", "pending", "done", "failed", "blocked"];
    let candidateId;
    for (const [index, status] of statuses.entries()) {
      const fixture = event("stop-atomic-" + index, "stop-atomic");
      ({ candidateId } = await rpc(client, fixture));
      if (status !== "pending") {
        await admin.query(
          "update public.traffic_jobs set status=$1, attempts=1, last_error='fixture' where adapter=$2 and event_id=$3",
          [status, fixture.adapter, fixture.eventId],
        );
      }
    }
    assert.equal(await stop(client, "00000000-0000-0000-0000-000000000001"), false);
    await client.query("begin");
    try {
      assert.equal(await stop(client, candidateId), true);
      assert.deepEqual((await jobs(candidateId, client)).map(job => job.status), ["blocked", "blocked", ...statuses.slice(2)]);
      assert.equal((await candidate(candidateId)).stopped, false);
      assert.deepEqual((await jobs(candidateId)).map(job => job.status), statuses);
    } finally {
      await client.query("rollback");
    }
    assert.equal((await candidate(candidateId)).stopped, false);
    assert.deepEqual((await jobs(candidateId)).map(job => job.status), statuses);

    await admin.query("alter table public.traffic_jobs add constraint stop_rollback check (status <> 'blocked' or event_id <> 'stop-atomic-0')");
    try {
      await assert.rejects(stop(client, candidateId), { code: "23514", constraint: "stop_rollback" });
      assert.equal((await candidate(candidateId)).stopped, false);
      assert.deepEqual((await jobs(candidateId)).map(job => job.status), statuses);
    } finally {
      await admin.query("alter table public.traffic_jobs drop constraint stop_rollback");
    }

    assert.equal(await stop(client, candidateId), true);
    assert.equal(await stop(client, candidateId), true);
    assert.equal((await candidate(candidateId)).stopped, true);
    assert.deepEqual((await jobs(candidateId)).map(job => job.status), ["blocked", "blocked", ...statuses.slice(2)]);
    const metadata = await admin.query(
      "select event_id,attempts,last_error from public.traffic_jobs where event_id like 'stop-atomic-%' order by event_id",
    );
    assert.deepEqual(metadata.rows.map(row => [row.attempts, row.last_error]), [
      [0, null], [0, null], [1, "fixture"], [1, "fixture"], [1, "fixture"],
    ]);
  });
});

for (const stopFirst of [false, true]) {
  test("concurrent stop/intake leaves no pending jobs when " + (stopFirst ? "stop" : "intake") + " writes first", async () => {
    const key = stopFirst ? "race-stop-first" : "race-intake-first";
    await withRole("service_role", async first => withRole("service_role", async second => {
      const original = event(key + "-1", key);
      const { candidateId } = await rpc(first, original);
      const later = event(key + "-2", key, "education");
      await first.query("begin isolation level read committed");
      let deferred;
      try {
        if (stopFirst) assert.equal(await stop(first, candidateId), true);
        else assert.deepEqual(await rpc(first, later), { candidateId, replayed: false });
        deferred = (stopFirst ? rpc(second, later) : stop(second, candidateId))
          .then(result => ({ result }), error => ({ error }));
        await waitForLock(first.processID, second.processID);
        await first.query("commit");
        const settled = await deferred;
        if (settled.error) throw settled.error;
        assert.deepEqual(settled.result, stopFirst ? { candidateId, replayed: false } : true);
      } finally {
        await first.query("rollback");
        await deferred;
      }
      assert.deepEqual((await jobs(candidateId)).map(job => job.status), ["blocked", "blocked"]);
      assert.deepEqual(await rpc(first, original), { candidateId, replayed: true });
      assert.equal((await candidate(candidateId)).direction, "both");
    }));
  });
}
