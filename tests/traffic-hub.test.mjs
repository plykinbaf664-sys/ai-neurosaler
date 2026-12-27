import "./register-typescript.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { invalidVariants, trafficEvent, validVariants } from "./traffic-hub-fixtures.mjs";
const { ingestTrafficEvent } = await import("../lib/traffic-hub/ingest.ts");
import { parseTrafficEvent } from "../lib/traffic-hub/types.ts";

for (const [name, extra] of validVariants) {
  test("accepts " + name, () => {
    const input = trafficEvent("event", "person", "consulting", extra);
    assert.deepEqual(parseTrafficEvent(input), input);
  });
}

for (const [name, variant] of invalidVariants) {
  test("rejects " + name + " before intake", async () => {
    await assert.rejects(ingestTrafficEvent(variant(trafficEvent()), () => assert.fail("invalid event reached RPC")));
  });
}

test("rejects non-JSON shape and strings unsupported by PostgreSQL text", () => {
  assert.throws(() => parseTrafficEvent(Object.create(trafficEvent())), /invalid_schema/);
  assert.throws(() => parseTrafficEvent({ ...trafficEvent(), source: "invalid\u0000source" }), /invalid_field/);
  assert.throws(() => parseTrafficEvent({ ...trafficEvent(), source: "invalid\ud800source" }), /invalid_field/);
});

test("intake passes a validated event and requires a typed RPC result", async () => {
  const input = trafficEvent();
  const result = { candidateId: "candidate", replayed: false };
  assert.deepEqual(await ingestTrafficEvent(input, async event => {
    assert.deepEqual(event, input);
    return result;
  }), result);
  await assert.rejects(ingestTrafficEvent(input, async () => ({ ...result, candidateId: "" })), /invalid_storage_result/);
  await assert.rejects(ingestTrafficEvent(input, async () => ({ ...result, replayed: 1 })), /invalid_storage_result/);
});
