const CREDIT_INTERVAL_MS = 500;
const MAX_WAITING_REQUESTS = 20;
const RPC_TIMEOUT_MS = 15_000;

export function getRpcCreditCost(body: RequestInit["body"]): number {
  if (typeof body !== "string") return 1;
  const parsed = JSON.parse(body) as { method?: string } | { method?: string }[];
  const requests = Array.isArray(parsed) ? parsed : [parsed];
  return Math.max(1, requests.reduce((cost, request) => cost + (request.method === "getProgramAccounts" ? 10 : 1), 0));
}

export function createRateLimitedRpcFetch(fetchRequest: typeof fetch, creditIntervalMs = CREDIT_INTERVAL_MS) {
  let nextRequestAt = 0;
  let waiting = 0;
  let schedule = Promise.resolve();
  const usage = { requests: 0, estimatedCredits: 0, rateLimited: 0, queueRejected: 0 };

  const pacedFetch: typeof fetch = async (input, init) => {
    if (waiting >= MAX_WAITING_REQUESTS) {
      usage.queueRejected++;
      throw new Error("RPC request queue is full");
    }

    const credits = getRpcCreditCost(init?.body);
    waiting++;
    const admitted = schedule.then(async () => {
      const delay = Math.ceil(nextRequestAt - performance.now());
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      nextRequestAt = performance.now() + creditIntervalMs * credits;
      waiting--;
    });
    schedule = admitted;
    await admitted;

    const timeout = AbortSignal.timeout(RPC_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    usage.requests++;
    usage.estimatedCredits += credits;
    const response = await fetchRequest(input, { ...init, signal });
    if (response.status === 429) usage.rateLimited++;
    return response;
  };

  return { fetch: pacedFetch, usage: () => ({ ...usage }) };
}

// Two estimated Helius credits per second across all HTTP Connection instances.
// Standard WebSocket subscriptions and usage by other apps are metered separately.
const rpc = createRateLimitedRpcFetch(fetch);
export const rateLimitedRpcFetch = rpc.fetch;
export const getRpcUsage = rpc.usage;
