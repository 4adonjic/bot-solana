const test = require('node:test');
const assert = require('node:assert/strict');
const { readTelemetry } = require('./run-monitor.cjs');

const event = {
  time: 1796109907259, pid: 123, rssMiB: 181, eventsReceived: 238,
  transactionsDecoded: 5, decodeErrors: 0, queueFull: 0,
  rpcSinceStartup: { estimatedCredits: 35043, requests: 27096, rateLimited: 0, queueRejected: 0 },
  webSocketSinceStartup: { estimatedCredits: 23664, pauses: 1663 },
  address: 'internal.example', msg: 'Statistiques du flux DEX',
};

test('exposes only the run counters needed by the console', () => {
  const result = readTelemetry(JSON.stringify(event));
  assert.equal(result.httpCredits + result.websocketCredits, 58707);
  assert.equal(result.websocketPauses, 1663);
  assert.equal(result.rssMiB, 181);
  assert.equal(result.address, undefined);
});

test('ignores malformed events and rejects invalid or missing counters', () => {
  assert.equal(readTelemetry('not JSON'), null);
  assert.equal(readTelemetry('{"rpcSinceStartup":'), null);
  assert.equal(readTelemetry(JSON.stringify({ ...event, rssMiB: -1 })), null);
  assert.equal(readTelemetry(JSON.stringify({ ...event, webSocketSinceStartup: undefined })), null);
});
