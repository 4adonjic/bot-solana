import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PaperTradingEngine,
  type PaperQuoteAsset,
  type PaperTradingOptions,
} from "./paper-trading.js";
import type { PerformanceTrade } from "./wallet-performance.js";

const quoteMint = "TestQuoteMint";
const asset: PaperQuoteAsset = {
  mint: quoteMint,
  decimals: 6,
  initialBalanceRaw: "10000",
  buySizeRaw: "1000",
};

function sourceTrade(
  side: "buy" | "sell",
  signature: string,
  overrides: Partial<PerformanceTrade> = {},
): PerformanceTrade {
  return {
    wallet: "LeaderWallet",
    signature,
    mint: "TestTokenMint",
    side,
    tokenAmountRaw: "100",
    quoteAmountRaw: "100",
    quoteMint,
    quoteDecimals: 6,
    quoteSource: "token_balance",
    quoteAmountIsEstimate: false,
    observedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function withEngine(
  run: (engine: PaperTradingEngine, filePath: string) => Promise<void>,
  options: Pick<PaperTradingOptions, "maxPositionPercent" | "maxPortfolioExposurePercent" | "maxDailyLossPercent"> = {},
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-"));
  const filePath = join(directory, "paper.json");
  try {
    const engine = new PaperTradingEngine({
      filePath,
      quoteAssets: [asset],
      slippageBps: 100,
      feeBps: 100,
      ...options,
    });
    await engine.init();
    await run(engine, filePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("simulates a buy and a full copied exit with slippage and fees", async () => {
  await withEngine(async (engine) => {
    const buy = await engine.processTrade(sourceTrade("buy", "buy-signature"));
    assert.equal(buy.executed, true);
    if (!buy.executed) return;
    assert.equal(buy.fill.tokenAmountRaw, "980");
    assert.equal(buy.fill.quoteAmountRaw, "1000");
    assert.equal(buy.fill.feeQuoteRaw, "10");
    assert.equal(buy.balanceRaw, "9000");
    assert.equal(buy.position?.tokenAmountRaw, "980");

    const sell = await engine.processTrade(sourceTrade("sell", "sell-signature", {
      quoteAmountRaw: "120",
      tokenBalanceBeforeRaw: "100",
      tokenBalanceAfterRaw: "0",
      observedAt: "2026-01-01T00:01:00.000Z",
    }));
    assert.equal(sell.executed, true);
    if (!sell.executed) return;
    assert.equal(sell.fill.tokenAmountRaw, "980");
    assert.equal(sell.fill.quoteAmountRaw, "1153");
    assert.equal(sell.fill.feeQuoteRaw, "11");
    assert.equal(sell.position, null);
    assert.equal(sell.balanceRaw, "10153");
    assert.equal(engine.snapshot().positions.length, 0);
    assert.equal(engine.snapshot().fills.length, 2);
  });
});

test("copies only the leader sold fraction and preserves remaining cost basis", async () => {
  await withEngine(async (engine) => {
    const buy = await engine.processTrade(sourceTrade("buy", "partial-buy"));
    assert.equal(buy.executed, true);
    if (!buy.executed) return;

    const sell = await engine.processTrade(sourceTrade("sell", "partial-sell", {
      tokenAmountRaw: "25",
      quoteAmountRaw: "25",
      tokenBalanceBeforeRaw: "100",
      tokenBalanceAfterRaw: "75",
    }));
    assert.equal(sell.executed, true);
    if (!sell.executed) return;
    assert.equal(sell.fill.tokenAmountRaw, "245");
    assert.equal(sell.position?.tokenAmountRaw, "735");
    assert.equal(sell.position?.costBasisRaw, "750");
    assert.equal(engine.snapshot().positions.length, 1);
  });
});

test("rejects sells when leader pre/post balances are missing or inconsistent", async () => {
  await withEngine(async (engine) => {
    await engine.processTrade(sourceTrade("buy", "balance-check-buy"));
    const missing = await engine.processTrade(sourceTrade("sell", "balance-check-missing"));
    assert.deepEqual(missing, {
      executed: false,
      reason: "missing_leader_position_balances_for_proportional_sell",
    });
    const inconsistent = await engine.processTrade(sourceTrade("sell", "balance-check-invalid", {
      tokenBalanceBeforeRaw: "100",
      tokenBalanceAfterRaw: "80",
    }));
    assert.deepEqual(inconsistent, {
      executed: false,
      reason: "inconsistent_leader_position_balances",
    });
  });
});

test("persists balances, positions and fills across restart", async () => {
  await withEngine(async (_engine, filePath) => {
    const first = new PaperTradingEngine({ filePath, quoteAssets: [asset] });
    await first.init();
    const result = await first.processTrade(sourceTrade("buy", "persisted-buy"));
    assert.equal(result.executed, true);

    const restarted = new PaperTradingEngine({ filePath, quoteAssets: [asset] });
    await restarted.init();
    assert.equal(restarted.snapshot().balances[quoteMint], "9000");
    assert.equal(restarted.snapshot().positions.length, 1);
    assert.equal(restarted.snapshot().fills.length, 1);
    assert.match(await readFile(filePath, "utf8"), /persisted-buy/);
  });
});

test("refuses estimated quote amounts and unsupported quote assets", async () => {
  await withEngine(async (engine) => {
    const estimated = await engine.processTrade(sourceTrade("buy", "estimate", {
      quoteSource: "native_balance_estimate",
      quoteAmountIsEstimate: true,
    }));
    assert.deepEqual(estimated, { executed: false, reason: "missing_or_estimated_exact_quote_amount" });

    const unsupported = await engine.processTrade(sourceTrade("buy", "unsupported", {
      quoteMint: "UnknownMint",
    }));
    assert.deepEqual(unsupported, { executed: false, reason: "unsupported_quote_asset" });
    assert.equal(engine.snapshot().fills.length, 0);
  });
});

test("does not sell without an open position and deduplicates source signatures", async () => {
  await withEngine(async (engine) => {
    const sell = await engine.processTrade(sourceTrade("sell", "sell-first"));
    assert.deepEqual(sell, { executed: false, reason: "no_open_paper_position" });

    await engine.processTrade(sourceTrade("buy", "same-signature"));
    const duplicate = await engine.processTrade(sourceTrade("buy", "same-signature"));
    assert.deepEqual(duplicate, { executed: false, reason: "duplicate_source_trade" });
    assert.equal(engine.snapshot().fills.length, 1);
  });
});

test("serializes concurrent paper fills and respects the virtual balance", async () => {
  await withEngine(async (engine) => {
    const results = await Promise.all([
      engine.processTrade(sourceTrade("buy", "parallel-1")),
      engine.processTrade(sourceTrade("buy", "parallel-2")),
      engine.processTrade(sourceTrade("buy", "parallel-3")),
      engine.processTrade(sourceTrade("buy", "parallel-4")),
      engine.processTrade(sourceTrade("buy", "parallel-5")),
      engine.processTrade(sourceTrade("buy", "parallel-6")),
      engine.processTrade(sourceTrade("buy", "parallel-7")),
      engine.processTrade(sourceTrade("buy", "parallel-8")),
      engine.processTrade(sourceTrade("buy", "parallel-9")),
      engine.processTrade(sourceTrade("buy", "parallel-10")),
      engine.processTrade(sourceTrade("buy", "parallel-11")),
    ]);
    assert.equal(results.filter((result) => result.executed).length, 10);
    assert.equal(results.filter((result) => !result.executed && (result.reason === "insufficient_virtual_balance" || result.reason === "position_exposure_limit_reached" || result.reason === "portfolio_exposure_limit_reached")).length, 1);
    assert.equal(engine.snapshot().balances[quoteMint], "0");
    assert.equal(engine.snapshot().fills.length, 10);
  }, { maxPositionPercent: 100, maxPortfolioExposurePercent: 100 });
});

test("loads initial virtual balances only once and rejects corrupted state", async () => {
  await withEngine(async (_engine, filePath) => {
    const invalid = await import("node:fs/promises");
    await invalid.writeFile(filePath, "{broken", "utf8");
    const restarted = new PaperTradingEngine({ filePath, quoteAssets: [asset] });
    await assert.rejects(restarted.init(), /Invalid JSON in paper trading state/);
  });
});


test("uses a fresh quote after the configured delay and fails closed when unavailable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-quote-"));
  const filePath = join(directory, "paper.json");
  const quoteCalls: Array<[string, string, string]> = [];
  try {
    const engine = new PaperTradingEngine({
      filePath,
      quoteAssets: [asset],
      copyDelayMs: 0,
      minSlippageBps: 200,
      maxSlippageBps: 500,
      feeBps: 100,
      quoteProvider: async (inputMint, outputMint, amountRaw) => {
        quoteCalls.push([inputMint, outputMint, amountRaw]);
        return { outAmountRaw: "2000", priceImpactPct: "0.01" };
      },
    });
    await engine.init();
    const quoteModeTrade = sourceTrade("buy", "fresh-quote-buy");
    delete quoteModeTrade.quoteAmountRaw;
    delete quoteModeTrade.quoteSource;
    delete quoteModeTrade.quoteAmountIsEstimate;
    const result = await engine.processTrade(quoteModeTrade);
    assert.equal(result.executed, true);
    assert.equal(quoteCalls.length, 2);
    assert.deepEqual(quoteCalls[0], [quoteMint, "TestTokenMint", "990"]);
    assert.deepEqual(quoteCalls[1]?.slice(0, 2), ["TestTokenMint", quoteMint]);
    if (result.executed) assert.equal(quoteCalls[1]?.[2], result.fill.tokenAmountRaw);
    if (result.executed) {
      const simulatedTokens = BigInt(result.fill.tokenAmountRaw);
      assert.equal(simulatedTokens >= 1900n && simulatedTokens <= 1960n, true);
      assert.equal(result.fill.slippageBps >= 200 && result.fill.slippageBps <= 500, true);
    }

    const unavailable = new PaperTradingEngine({
      filePath: join(directory, "unavailable.json"),
      quoteAssets: [asset],
      copyDelayMs: 0,
      quoteProvider: async () => null,
    });
    await unavailable.init();
    const rejected = await unavailable.processTrade(sourceTrade("buy", "missing-fresh-quote"));
    assert.deepEqual(rejected, { executed: false, reason: "fresh_jupiter_quote_unavailable" });
    assert.equal(unavailable.snapshot().fills.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("rejects paper fills when Jupiter price impact is missing or above the configured limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-impact-"));
  try {
    const highImpact = new PaperTradingEngine({
      filePath: join(directory, "high-impact.json"),
      quoteAssets: [asset],
      copyDelayMs: 0,
      maxPriceImpactPercent: 5,
      quoteProvider: async () => ({ outAmountRaw: "2000", priceImpactPct: "0.051" }),
    });
    await highImpact.init();
    const rejectedHigh = await highImpact.processTrade(sourceTrade("buy", "high-impact"));
    assert.deepEqual(rejectedHigh, { executed: false, reason: "price_impact_above_limit" });
    assert.equal(highImpact.snapshot().fills.length, 0);

    const missingImpact = new PaperTradingEngine({
      filePath: join(directory, "missing-impact.json"),
      quoteAssets: [asset],
      copyDelayMs: 0,
      quoteProvider: async () => ({ outAmountRaw: "2000" }),
    });
    await missingImpact.init();
    const rejectedMissing = await missingImpact.processTrade(sourceTrade("buy", "missing-impact"));
    assert.deepEqual(rejectedMissing, { executed: false, reason: "missing_or_invalid_price_impact" });
    assert.equal(missingImpact.snapshot().fills.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("caps each token position at 20% of its initial quote balance and releases capacity after sells", async () => {
  await withEngine(async (engine) => {
    const first = await engine.processTrade(sourceTrade("buy", "cap-buy-1"));
    const second = await engine.processTrade(sourceTrade("buy", "cap-buy-2"));
    assert.equal(first.executed, true);
    assert.equal(second.executed, true);
    if (!second.executed) return;
    assert.equal(second.position?.costBasisRaw, "2000");

    const blocked = await engine.processTrade(sourceTrade("buy", "cap-buy-3"));
    assert.deepEqual(blocked, { executed: false, reason: "position_exposure_limit_reached" });
    assert.equal(engine.snapshot().fills.length, 2);

    const partialSell = await engine.processTrade(sourceTrade("sell", "cap-partial-sell", {
      tokenAmountRaw: "50",
      tokenBalanceBeforeRaw: "100",
      tokenBalanceAfterRaw: "50",
    }));
    assert.equal(partialSell.executed, true);
    if (!partialSell.executed) return;
    assert.equal(partialSell.position?.costBasisRaw, "1000");

    const allowedAgain = await engine.processTrade(sourceTrade("buy", "cap-buy-4"));
    assert.equal(allowedAgain.executed, true);
    if (allowedAgain.executed) assert.equal(allowedAgain.position?.costBasisRaw, "2000");
  });
});


test("stops new buys after the daily realized loss limit but still permits sells", async () => {
  await withEngine(async (engine) => {
    const buyLossPosition = await engine.processTrade(sourceTrade("buy", "daily-loss-buy"));
    const buyOpenPosition = await engine.processTrade(sourceTrade("buy", "daily-open-buy", {
      mint: "SecondTokenMint",
    }));
    assert.equal(buyLossPosition.executed, true);
    assert.equal(buyOpenPosition.executed, true);

    const lossExit = await engine.processTrade(sourceTrade("sell", "daily-loss-sell", {
      quoteAmountRaw: "50",
      tokenBalanceBeforeRaw: "100",
      tokenBalanceAfterRaw: "0",
    }));
    assert.equal(lossExit.executed, true);
    if (!lossExit.executed) return;
    assert.equal(lossExit.fill.realizedPnlRaw, "-519");

    const blockedBuy = await engine.processTrade(sourceTrade("buy", "daily-loss-blocked-buy", {
      mint: "ThirdTokenMint",
    }));
    assert.deepEqual(blockedBuy, { executed: false, reason: "daily_loss_limit_reached" });

    const allowedSell = await engine.processTrade(sourceTrade("sell", "daily-open-sell", {
      mint: "SecondTokenMint",
      tokenBalanceBeforeRaw: "100",
      tokenBalanceAfterRaw: "0",
      quoteAmountRaw: "120",
    }));
    assert.equal(allowedSell.executed, true);
  }, { maxPositionPercent: 100, maxDailyLossPercent: 5 });
});

test("resets the daily loss calculation at the next UTC day", async () => {
  await withEngine(async (engine) => {
    await engine.processTrade(sourceTrade("buy", "new-day-buy-1"));
    const lossExit = await engine.processTrade(sourceTrade("sell", "new-day-sell-1", {
      quoteAmountRaw: "50",
      tokenBalanceBeforeRaw: "100",
      tokenBalanceAfterRaw: "0",
    }));
    assert.equal(lossExit.executed, true);
    const nextDayBuy = await engine.processTrade(sourceTrade("buy", "new-day-buy-2", {
      observedAt: "2026-01-02T00:00:00.000Z",
    }));
    assert.equal(nextDayBuy.executed, true);
  }, { maxDailyLossPercent: 5 });
});


test("caps total open cost basis across different token positions", async () => {
  await withEngine(async (engine) => {
    const first = await engine.processTrade(sourceTrade("buy", "portfolio-cap-buy-1", {
      mint: "FirstTokenMint",
    }));
    const second = await engine.processTrade(sourceTrade("buy", "portfolio-cap-buy-2", {
      mint: "SecondTokenMint",
    }));
    const third = await engine.processTrade(sourceTrade("buy", "portfolio-cap-buy-3", {
      mint: "ThirdTokenMint",
    }));
    assert.equal(first.executed, true);
    assert.equal(second.executed, true);
    assert.equal(third.executed, true);
    if (!third.executed) return;
    assert.equal(third.position?.costBasisRaw, "1000");
    assert.equal(engine.snapshot().positions.reduce((total, item) => total + BigInt(item.costBasisRaw), 0n), 3000n);

    const blocked = await engine.processTrade(sourceTrade("buy", "portfolio-cap-buy-4", {
      mint: "FourthTokenMint",
    }));
    assert.deepEqual(blocked, { executed: false, reason: "portfolio_exposure_limit_reached" });
  }, { maxPositionPercent: 20, maxPortfolioExposurePercent: 30 });
});

test("releases portfolio exposure capacity after a partial sale", async () => {
  await withEngine(async (engine) => {
    await engine.processTrade(sourceTrade("buy", "portfolio-release-buy-1", { mint: "FirstTokenMint" }));
    await engine.processTrade(sourceTrade("buy", "portfolio-release-buy-2", { mint: "SecondTokenMint" }));
    await engine.processTrade(sourceTrade("buy", "portfolio-release-buy-3", { mint: "ThirdTokenMint" }));

    const sell = await engine.processTrade(sourceTrade("sell", "portfolio-release-sell", {
      mint: "FirstTokenMint",
      tokenAmountRaw: "50",
      quoteAmountRaw: "600",
      tokenBalanceBeforeRaw: "100",
      tokenBalanceAfterRaw: "50",
    }));
    assert.equal(sell.executed, true);
    if (!sell.executed) return;
    assert.equal(sell.position?.costBasisRaw, "500");

    const nextBuy = await engine.processTrade(sourceTrade("buy", "portfolio-release-buy-4", {
      mint: "FourthTokenMint",
    }));
    assert.equal(nextBuy.executed, true);
    assert.equal(engine.snapshot().positions.reduce((total, item) => total + BigInt(item.costBasisRaw), 0n), 3000n);
  }, { maxPositionPercent: 20, maxPortfolioExposurePercent: 30 });
});


test("bounds the paper trading queue and rejects excess pending trades", async () => {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-queue-"));
  try {
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const engine = new PaperTradingEngine({
      filePath: join(directory, "paper.json"),
      quoteAssets: [asset],
      maxQueuedTrades: 2,
      copyDelayMs: 0,
      quoteProvider: async () => {
        await firstGate;
        return { outAmountRaw: "2000", priceImpactPct: "0.01" };
      },
    });
    await engine.init();
    const first = engine.processTrade(sourceTrade("buy", "queue-first"));
    const second = engine.processTrade(sourceTrade("buy", "queue-second"));
    const overflow = await engine.processTrade(sourceTrade("buy", "queue-overflow"));
    assert.deepEqual(overflow, { executed: false, reason: "paper_queue_full" });
    releaseFirst?.();
    const results = await Promise.all([first, second]);
    assert.equal(results.filter((result) => result.executed).length, 2);
    assert.equal(engine.snapshot().fills.length, 2);
    const afterDrain = await engine.processTrade(sourceTrade("buy", "queue-after-drain"));
    assert.notDeepEqual(afterDrain, { executed: false, reason: "paper_queue_full" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("keeps a bounded state snapshot and restores the complete append-only fill history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-journal-"));
  const filePath = join(directory, "paper.json");
  const journalPath = filePath + ".fills.jsonl";
  const journalAsset = { ...asset, initialBalanceRaw: "1000000", buySizeRaw: "100" };
  try {
    const engine = new PaperTradingEngine({ filePath, quoteAssets: [journalAsset], maxPositionPercent: 100, maxPortfolioExposurePercent: 100 });
    await engine.init();
    for (let index = 0; index < 101; index++) {
      const result = await engine.processTrade(sourceTrade("buy", "journal-" + index));
      assert.equal(result.executed, true);
    }
    const persisted = JSON.parse(await readFile(filePath, "utf8")) as { fills: unknown[] };
    assert.equal(persisted.fills.length, 100);
    assert.equal((await readFile(journalPath, "utf8")).trim().split("\n").length, 101);
    const restarted = new PaperTradingEngine({ filePath, quoteAssets: [journalAsset], maxPositionPercent: 100, maxPortfolioExposurePercent: 100 });
    await restarted.init();
    assert.equal(restarted.snapshot().fills.length, 101);
    assert.equal(restarted.snapshot().balances[quoteMint], "989900");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("migrates a legacy Paper Trading snapshot into the append-only journal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-migration-"));
  const filePath = join(directory, "paper.json");
  try {
    const original = new PaperTradingEngine({ filePath, quoteAssets: [asset] });
    await original.init();
    await original.processTrade(sourceTrade("buy", "legacy-fill"));
    const legacySnapshot = original.snapshot();
    await rm(filePath + ".fills.jsonl");
    await writeFile(filePath, JSON.stringify(legacySnapshot), "utf8");
    const migrated = new PaperTradingEngine({ filePath, quoteAssets: [asset] });
    await migrated.init();
    assert.equal(migrated.snapshot().fills.length, 1);
    assert.match(await readFile(filePath + ".fills.jsonl", "utf8"), /legacy-fill/);
    assert.equal(migrated.snapshot().balances[quoteMint], "9000");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("blocks new buys on open liquidation losses while allowing exits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-open-loss-"));
  try {
    let exitQuote = "1000";
    const filePath = join(directory, "paper.json");
    const options: PaperTradingOptions = {
      filePath, quoteAssets: [asset], copyDelayMs: 0, slippageBps: 0, feeBps: 0,
      quoteProvider: async (inputMint) => ({
        outAmountRaw: inputMint === quoteMint ? "1000" : exitQuote,
        priceImpactPct: "0.01",
      }),
    };
    const engine = new PaperTradingEngine(options);
    await engine.init();
    assert.equal((await engine.processTrade(sourceTrade("buy", "open-loss-first"))).executed, true);
    exitQuote = "400";
    const restarted = new PaperTradingEngine(options);
    await restarted.init();
    assert.deepEqual(await restarted.processTrade(sourceTrade("buy", "open-loss-blocked")), {
      executed: false, reason: "daily_loss_limit_including_open_positions",
    });
    exitQuote = "900";
    assert.equal((await restarted.processTrade(sourceTrade("buy", "open-loss-recovered"))).executed, true);
    exitQuote = "400";
    assert.equal((await restarted.processTrade(sourceTrade("sell", "open-loss-exit", {
      tokenBalanceBeforeRaw: "100", tokenBalanceAfterRaw: "0",
    }))).executed, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("blocks entries when open positions cannot be valued", async () => {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-missing-mark-"));
  try {
    let missingMark = false;
    const engine = new PaperTradingEngine({
      filePath: join(directory, "paper.json"), quoteAssets: [asset], copyDelayMs: 0,
      quoteProvider: async (inputMint) => inputMint === quoteMint || !missingMark
        ? { outAmountRaw: "1000", priceImpactPct: "0.01" } : null,
    });
    await engine.init();
    assert.equal((await engine.processTrade(sourceTrade("buy", "missing-mark-first"))).executed, true);
    missingMark = true;
    assert.deepEqual(await engine.processTrade(sourceTrade("buy", "missing-mark-next")), {
      executed: false, reason: "open_position_valuation_unavailable",
    });
    assert.equal(engine.snapshot().fills.length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("rejects simulated entries without a viable reverse quote and leaves state untouched", async () => {
  const directory = await mkdtemp(join(tmpdir(), "solana-paper-reverse-"));
  try {
    const cases = [
      { reverse: null, reason: "reverse_quote_unavailable" },
      { reverse: { outAmountRaw: "1000" }, reason: "reverse_quote_invalid_price_impact" },
      { reverse: { outAmountRaw: "1000", priceImpactPct: "0.06" }, reason: "reverse_quote_invalid_price_impact" },
      { reverse: { outAmountRaw: "799", priceImpactPct: "0.01" }, reason: "reverse_quote_excessive_round_trip_loss" },
      { reverse: { outAmountRaw: "800", priceImpactPct: "0.01" }, reason: null },
    ];
    for (const [index, item] of cases.entries()) {
      const engine = new PaperTradingEngine({
        filePath: join(directory, "paper-" + index + ".json"),
        quoteAssets: [asset], copyDelayMs: 0, slippageBps: 0, feeBps: 0,
        quoteProvider: async (inputMint) => inputMint === quoteMint
          ? { outAmountRaw: "1000", priceImpactPct: "0.01" } : item.reverse,
      });
      await engine.init();
      const before = engine.snapshot();
      const result = await engine.processTrade(sourceTrade("buy", "reverse-" + index));
      if (item.reason) {
        assert.deepEqual(result, { executed: false, reason: item.reason });
        assert.deepEqual(engine.snapshot(), before);
      } else {
        assert.equal(result.executed, true);
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
