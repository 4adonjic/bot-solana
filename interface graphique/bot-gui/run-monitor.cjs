function readTelemetry(message) {
  if (!message.startsWith('{') || !message.includes('"rpcSinceStartup"')) return null;
  let event;
  try { event = JSON.parse(message); }
  catch { return null; }
  const http = event?.rpcSinceStartup;
  const ws = event?.webSocketSinceStartup;
  const counters = {
    at: event?.time,
    pid: event?.pid,
    rssMiB: event?.rssMiB,
    eventsReceived: event?.eventsReceived,
    transactionsDecoded: event?.transactionsDecoded,
    decodeErrors: event?.decodeErrors,
    queueFull: event?.queueFull,
    httpCredits: http?.estimatedCredits,
    httpRequests: http?.requests,
    httpRateLimited: http?.rateLimited,
    httpQueueRejected: http?.queueRejected,
    websocketCredits: ws?.estimatedCredits,
    websocketPauses: ws?.pauses,
  };
  return Object.values(counters).every(value => Number.isSafeInteger(value) && value >= 0) &&
    counters.at <= 8_640_000_000_000_000 ? counters : null;
}

module.exports = { readTelemetry };
