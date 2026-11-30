import assert from "node:assert/strict";
import { test } from "node:test";
import { createRateLimitedRpcFetch, getRpcCreditCost } from "./rpc-fetch.js";

test("counts ordinary and archival RPCs at one credit, plus ten per holder lookup", () => {
  assert.equal(getRpcCreditCost(JSON.stringify({ method: "getTransaction" })), 1);
  assert.equal(getRpcCreditCost(JSON.stringify({ method: "getSignaturesForAddress" })), 1);
  assert.equal(getRpcCreditCost(JSON.stringify([
    { method: "getProgramAccounts" },
    { method: "getAccountInfo" },
  ])), 11);
});

test("bounds queued RPCs and counts attempted credits and upstream throttling", async () => {
  const limiter = createRateLimitedRpcFetch(async (_url, init) => {
    assert.ok(init?.signal);
    return new Response(null, { status: 429 });
  }, 0);
  const url = "https://rpc.example.test";
  const requests = Array.from({ length: 20 }, () =>
    limiter.fetch(url, { body: JSON.stringify({ method: "getProgramAccounts" }) }));
  await assert.rejects(limiter.fetch(url), /queue is full/);
  await Promise.all(requests);
  assert.deepEqual(limiter.usage(), { requests: 20, estimatedCredits: 200, rateLimited: 20, queueRejected: 1 });
});
