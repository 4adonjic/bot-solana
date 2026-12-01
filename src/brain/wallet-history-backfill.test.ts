import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WalletCandidateStore } from "./wallet-candidate-store.js";
import { WalletTradeStore } from "./wallet-trade-store.js";
import { WalletHistoryBackfill } from "./wallet-history-backfill.js";
import type { ParsedTrade } from "../decoder/types.js";

const wallet = "11111111111111111111111111111111";

test("backfill resumes after a transient decode failure without skipping a signature", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wallet-backfill-"));
  try {
    const candidates = new WalletCandidateStore({ filePath: join(directory, "candidates.json") });
    const trades = new WalletTradeStore({ filePath: join(directory, "trades.jsonl") });
    await candidates.init();
    await trades.init();
    await candidates.record({
      wallet, signature: "discovery-signature", slot: 1, mint: "TokenMint",
      side: "buy", tokenAmountRaw: "100",
    });

    const pages = new Map<string, Array<{ signature: string; slot: number; blockTime: number | null }>>([
      ["", [
        { signature: "history-1", slot: 10, blockTime: 1_700_000_001 },
        { signature: "history-2", slot: 9, blockTime: 1_700_000_000 },
      ]],
      ["history-2", []],
    ]);
    const cursors: Array<string | undefined> = [];
    const connection = {
      getSignaturesForAddress: async (_address: unknown, options?: { before?: string; limit?: number }) => {
        cursors.push(options?.before);
        return (pages.get(options?.before ?? "") ?? []).slice(0, options?.limit ?? 1000);
      },
    };
    pages.set("history-1", [pages.get("")![1]!]);
    let fail = true;
    const decoder = {
      decodeWalletCandidates: async (signature: string, requireTransaction?: boolean): Promise<ParsedTrade[]> => {
        assert.equal(requireTransaction, true);
        if (signature === "history-2" && fail) {
          fail = false;
          throw new Error("temporary RPC error");
        }
        return [{
          wallet, signature, mint: "TokenMint", side: "buy", amountIn: 1, amountOut: 0,
          tokenAmountRaw: "100", tokenDecimals: 6, quoteAmountRaw: "50",
          quoteMint: "QuoteMint", quoteDecimals: 6, quoteSource: "token_balance",
          quoteAmountIsEstimate: false, timestamp: 1_700_000_001_000,
        }];
      },
    };
    const options = {
      connection: connection as never,
      decoder: decoder as never,
      candidates,
      trades,
      statePath: join(directory, "backfill.json"),
      walletsPerRun: 1,
      signaturesPerWalletRun: 2,
      maxSignaturesPerWallet: 10,
    };
    const first = new WalletHistoryBackfill(options);
    await first.init();
    await assert.rejects(first.runBatch(), /temporary RPC error/);
    assert.equal(trades.count(), 1);
    const persistedTrades = trades.list();
    assert.equal(persistedTrades[0]?.observedAt, "2023-11-14T22:13:21.000Z");

    const restarted = new WalletHistoryBackfill(options);
    await restarted.init();
    assert.deepEqual(await restarted.runBatch(), {
      walletsVisited: 1, signaturesScanned: 1, tradesInserted: 1,
    });
    assert.deepEqual(cursors, [undefined, "history-1"]);
    assert.deepEqual(await restarted.runBatch(), { walletsVisited: 0, signaturesScanned: 0, tradesInserted: 0 });
    assert.equal(trades.count(), 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("backfill favours wallets with usable buys and sells and reuses their exact history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wallet-backfill-priority-"));
  try {
    const strong = "So11111111111111111111111111111111111111112";
    const weak = "11111111111111111111111111111111";
    const candidates = new WalletCandidateStore({ filePath: join(directory, "candidates.json") });
    const filePath = join(directory, "trades.jsonl");
    const trades = new WalletTradeStore({ filePath });
    await candidates.init();
    await trades.init();
    const exact = {
      wallet: strong, mint: "TokenMint", slot: 1, tokenAmountRaw: "100",
      quoteMint: "QuoteMint", quoteAmountRaw: "50", quoteDecimals: 6,
      quoteSource: "token_balance" as const, quoteAmountIsEstimate: false,
    };
    await candidates.record({ ...exact, signature: "buy", side: "buy" });
    await candidates.record({ ...exact, signature: "sell", side: "sell" });
    await candidates.record({ ...exact, wallet: weak, signature: "weak", side: "buy" });
    const blockTime = 1_700_000_000;
    await trades.record({ ...exact, signature: "buy", side: "buy", tokenDecimals: 6,
      observedAt: new Date(blockTime * 1000).toISOString() });
    const restartedTrades = new WalletTradeStore({ filePath });
    await restartedTrades.init();

    const visited: string[] = [];
    const rpcDecodes: string[] = [];
    const backfill = new WalletHistoryBackfill({
      candidates,
      trades: restartedTrades,
      statePath: join(directory, "backfill.json"),
      walletsPerRun: 1,
      signaturesPerWalletRun: 1,
      connection: {
        getSignaturesForAddress: async (key, options) => {
          visited.push(key.toBase58());
          return [{
            signature: options?.before ? options.before + "-older" : "buy",
            slot: 1, blockTime, err: null, memo: null,
          }];
        },
      },
      decoder: {
        decodeWalletCandidates: async signature => {
          rpcDecodes.push(signature);
          return [];
        },
      },
    });
    await backfill.init();
    assert.deepEqual(await backfill.runBatch(), { walletsVisited: 1, signaturesScanned: 1, tradesInserted: 0 });
    assert.deepEqual(rpcDecodes, []);
    await backfill.runBatch();
    await backfill.runBatch();
    await backfill.runBatch();
    assert.deepEqual(visited, [strong, strong, strong, weak]);
    assert.deepEqual(rpcDecodes, ["buy-older", "buy-older-older", "buy"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
