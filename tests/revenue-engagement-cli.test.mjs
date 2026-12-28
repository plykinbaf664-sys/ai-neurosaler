import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { runEngagement } from "../scripts/revenue-engagement.mjs";

const env = {
  REVENUE_ENGAGEMENT_ORIGIN: "https://revenue.example.test",
  REVENUE_ENGAGEMENT_TOKEN: "th1_" + "a".repeat(43),
};

test("connector reads only one specific Revenue OS view with its scoped token", async () => {
  for (const view of ["catalogue", "queue", "assigned", "digest", "case"]) {
    const args = view === "case" ? [view, "880000001"] : [view];
    const expected = view === "case" ? "?view=case&telegramId=880000001" : "?view=" + view;
    const result = await runEngagement(args, {
      env,
      request: async (url, options) => {
        assert.equal(url.href, "https://revenue.example.test/api/traffic/v1/engagement" + expected);
        assert.equal(options.method, "GET");
        assert.equal(options.headers.Authorization, "Bearer " + env.REVENUE_ENGAGEMENT_TOKEN);
        assert.equal(options.redirect, "error");
        return Response.json({ view });
      },
    });
    assert.deepEqual(result, { ok: true, status: 200, value: { view } });
  }
});

test("connector forwards one command unchanged and preserves conflict response", async () => {
  const command = { commandId: "5c267840-05ce-467b-92f7-e41cf41922c0", telegramId: "880000001", action: "claim", expectedRevision: 7 };
  const result = await runEngagement(["command"], {
    env: { ...env, REVENUE_ENGAGEMENT_ORIGIN: "http://127.0.0.1:9876" },
    input: Readable.from([JSON.stringify(command)]),
    request: async (url, options) => {
      assert.equal(url.href, "http://127.0.0.1:9876/api/traffic/v1/engagement");
      assert.equal(options.method, "POST");
      assert.equal(options.headers["Content-Type"], "application/json");
      assert.deepEqual(JSON.parse(options.body), command);
      return Response.json({ error: "stale_revision" }, { status: 409 });
    },
  });
  assert.deepEqual(result, { ok: false, status: 409, value: { error: "stale_revision" } });
});

test("connector rejects insecure origins and malformed input before any request", async () => {
  const request = () => assert.fail("unexpected request");
  for (const origin of ["http://revenue.example.test", "https://name:password@revenue.example.test",
    "https://revenue.example.test/other", "https://revenue.example.test/?x=1"]) {
    await assert.rejects(runEngagement(["queue"], { env: { ...env, REVENUE_ENGAGEMENT_ORIGIN: origin }, request }), /HTTPS origin/);
  }
  await assert.rejects(runEngagement(["case", "-1"], { env, request }), /positive decimal/);
  await assert.rejects(runEngagement(["command"], { env, input: Readable.from(["[]"]), request }), /JSON command object/);
  await assert.rejects(runEngagement(["command"], { env, input: Readable.from(["x".repeat(16385)]), request }), /16 KiB/);
  await assert.rejects(runEngagement(["queue"], {
    env: { ...env, REVENUE_ENGAGEMENT_TOKEN: "wrong" },
    request,
  }), /secret store/);
});

test("transport errors do not expose the configured token or underlying details", async () => {
  await assert.rejects(runEngagement(["digest"], {
    env, request: async () => { throw new Error(env.REVENUE_ENGAGEMENT_TOKEN); },
  }), error => !error.message.includes(env.REVENUE_ENGAGEMENT_TOKEN) && /request failed/.test(error.message));
});
