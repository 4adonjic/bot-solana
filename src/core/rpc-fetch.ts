import { AsyncLocalStorage } from "node:async_hooks";
const priority = new AsyncLocalStorage<boolean>();
export function withCopyPriority<T>(work: () => T): T { return priority.run(true, work); }
const CREDIT_INTERVAL_MS = 500;
const MAX_WAITING_REQUESTS = 20;
const RPC_TIMEOUT_MS = 15_000;

export function getRpcCreditCost(body: RequestInit["body"]): number {
  if (typeof body !== "string") return 1;
  const parsed = JSON.parse(body) as { method?: string } | { method?: string }[];
  const requests = Array.isArray(parsed) ? parsed : [parsed];
  return Math.max(1, requests.reduce((cost, request) => cost + ((request.method === "getProgramAccounts" || request.method === "getProgramAccountsV2") ? 10 : 1), 0));
}

export function createRateLimitedRpcFetch(fetchRequest: typeof fetch, creditIntervalMs = CREDIT_INTERVAL_MS) {
  let nextRequestAt = 0;
  let waiting = 0;
  type Admission = { credits: number; ready: () => void };
  const regular: Admission[] = [];
  const copy: Admission[] = [];
  let scheduled = false;
  function schedule(): void {
    if (scheduled || !waiting) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      const job = copy.shift() ?? regular.shift();
      if (!job) return;
      waiting--;
      nextRequestAt = performance.now() + creditIntervalMs * job.credits;
      job.ready();
      schedule();
    }, Math.max(0, Math.ceil(nextRequestAt - performance.now())));
  }
  const usage = { requests: 0, estimatedCredits: 0, rateLimited: 0, queueRejected: 0 };

  const pacedFetch: typeof fetch = async (input, init) => {
    init?.signal?.throwIfAborted();
    if (waiting >= MAX_WAITING_REQUESTS + (priority.getStore() ? 4 : 0)) {
      usage.queueRejected++;
      throw new Error("RPC request queue is full");
    }

    const credits = getRpcCreditCost(init?.body);
    waiting++;
    await new Promise<void>(ready => {
      (priority.getStore() ? copy : regular).push({ credits, ready });
      schedule();
    });

    init?.signal?.throwIfAborted();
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
