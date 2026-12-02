import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { Connection, PublicKey, type Logs } from "@solana/web3.js";
import { config } from "./config/env.js";
import { logger } from "./core/logger.js";
import { getRpcUsage, rateLimitedRpcFetch, withCopyPriority } from "./core/rpc-fetch.js";
import { LOG_STREAM_WINDOW_MS, LogStreamBudget } from "./core/log-stream-budget.js";
import { defaultRadar } from "./radar/radar.js";
import { defaultDexRadar } from "./radar/dex-radar.js";
import { defaultDecoder } from "./decoder/decoder.js";
import { analyzeTokenSecurity } from "./brain/security-pipeline.js";
import { createSecurityAnalysisCache } from "./brain/security-cache.js";
import { createConcurrencyLimiter } from "./brain/concurrency-limit.js";
import { WalletCandidateStore } from "./brain/wallet-candidate-store.js";
import { WalletTradeStore } from "./brain/wallet-trade-store.js";
import { WalletHistoryBackfill } from "./brain/wallet-history-backfill.js";
import { calculateWalletPerformance } from "./brain/wallet-performance.js";
import { rankWallets } from "./brain/wallet-ranking.js";
import { selectWalletsForPaperTrading, walletSelectionKey } from "./brain/wallet-selection.js";
import { WalletSelectionStore } from "./brain/wallet-selection-store.js";
import { PaperTradingEngine } from "./brain/paper-trading.js";
import { JupiterQuoteProvider } from "./brain/jupiter-quote-provider.js";
import { auditDataDirectory } from "./brain/data-integrity.js";

const activeIntervals: NodeJS.Timeout[] = [];
const activeWork = new Set<Promise<unknown>>();
let shuttingDown = false;
let stopPriority: (() => Promise<void>) | undefined;
let cancelHistory: (() => void) | undefined;

function track<T>(work: Promise<T>): Promise<T> {
  activeWork.add(work);
  const finished = () => { activeWork.delete(work); };
  void work.then(finished, finished);
  return work;
}

async function main(): Promise<void> {
  const connection = new Connection(config.rpcHttpUrl, { commitment: "confirmed", fetch: rateLimitedRpcFetch });
  const rpcHostname = new URL(config.rpcHttpUrl).hostname;
  const holderPageFetch = /(^|\.)(helius-rpc\.com|helius\.xyz)$/.test(rpcHostname) ? rateLimitedRpcFetch : undefined;
  const analyzeLimitedSecurity = createConcurrencyLimiter(
    (mint: string) => analyzeTokenSecurity(connection, mint, holderPageFetch),
    { maxConcurrent: 2, maxQueued: 100 },
  );
  // Cache first: duplicate mints share one promise before entering the queue.
  const analyzeCachedSecurity = createSecurityAnalysisCache(
    analyzeLimitedSecurity,
    { resultTtlMs: report => report.assessment.missingChecks.length ? 10_000 : 60_000, maxEntries: 500 },
  );

  const version = await connection.getVersion();
  if (shuttingDown) return;
  logger.info(
    { rpcHostname: new URL(config.rpcHttpUrl).hostname, targetWallets: config.targetWallets, version },
    "Connexion RPC etablie - Module 1 initialise",
  );

  const wsBudget = new LogStreamBudget();
  let reserved = 0;
  let subscriptionPause: Promise<unknown> | undefined;
  let subscriptionsInitialized = false;
  let switchingStreams = false;
  const stopStreams = () => Promise.allSettled([defaultRadar.stop(), defaultDexRadar.stop()]);
  const allowLog = (logs: Logs) => {
    const allowed = wsBudget.consume(logs, reserved);
    if (!allowed && !subscriptionPause && !shuttingDown) {
      logger.warn(wsBudget.usage(), "Budget WebSocket atteint : abonnements en pause jusqu’au prochain intervalle");
      subscriptionPause = track(stopStreams());
    }
    return allowed && !subscriptionPause && !shuttingDown;
  };
  defaultRadar.setLogGate(allowLog);
  defaultDexRadar.setLogGate(allowLog);
  activeIntervals.push(setInterval(() => {
    wsBudget.resetWindow();
    if (shuttingDown || !subscriptionsInitialized || switchingStreams ||
      (!subscriptionPause && !config.enableDexDiscovery)) return;
    switchingStreams = true;
    void track((async () => {
      if (config.enableDexDiscovery) await defaultDexRadar.stop();
      await subscriptionPause;
      if (shuttingDown) return;
      subscriptionPause = undefined;
      const results = await Promise.allSettled([
        ...(config.targetWallets.length > 0 ? [defaultRadar.start()] : []),
        ...(config.enableDexDiscovery ? [defaultDexRadar.start()] : []),
      ]);
      if (results.some(result => result.status === "rejected")) {
        logger.warn("Reprise incomplète du flux WebSocket : nouvel essai au prochain intervalle");
        if (!shuttingDown) {
          subscriptionPause ??= track(stopStreams());
        }
      }
    })().catch((error: unknown) => {
      logger.warn({ err: error }, "Échec de la rotation des abonnements WebSocket");
    }).finally(() => { switchingStreams = false; }));
  }, LOG_STREAM_WINDOW_MS));

  // Module 1 : surveillance des wallets cibles.
  // Modules 2 et 3 : décodage puis analyse de sécurité en lecture seule.
  const inspectTarget = createConcurrencyLimiter(async ({ signature, slot }: { signature: string; slot: number }) => {
    if (shuttingDown) return;
    logger.info({ signature, slot }, "Transaction détectée par le radar, décodage en cours...");

    const trade = await defaultDecoder.decode(signature);
    if (!trade) return;

    logger.info(
      {
        signature: trade.signature,
        side: trade.side,
        mint: trade.mint,
        amountIn: trade.amountIn,
        amountOut: trade.amountOut,
        quoteAmountRaw: trade.quoteAmountRaw,
        quoteMint: trade.quoteMint,
        quoteDecimals: trade.quoteDecimals,
        quoteSource: trade.quoteSource,
        quoteAmountIsEstimate: trade.quoteAmountIsEstimate,
        dexProgramId: trade.dexProgramId,
      },
      "Trade détecté et décodé",
    );

    try {
      const report = await analyzeCachedSecurity(trade.mint);
      logger.info(
        {
          mint: report.mint,
          decision: report.assessment.decision,
          riskScore: report.assessment.riskScore,
          reasons: report.assessment.reasons,
          missingChecks: report.assessment.missingChecks,
          snapshot: report.snapshot,
          sourceErrors: report.sourceErrors,
        },
        "Analyse de sécurité du token terminée (lecture seule)",
      );
    } catch (error) {
      // A security-analysis failure must never stop the radar.
      logger.error({ mint: trade.mint, error }, "Échec inattendu de l'analyse de sécurité");
    }
  }, { maxConcurrent: 2, maxQueued: 12 });
  defaultRadar.setOnTransaction((signature, slot) => {
    if (!shuttingDown) return track(inspectTarget({ signature, slot }).catch((error: unknown) => {
      logger.debug({ err: error }, "Observation ciblée ignorée");
    }));
  });

  if (config.targetWallets.length > 0) {
    await defaultRadar.start();
  } else {
    logger.info("Aucun wallet manuel configuré : radar ciblé désactivé.");
  }
  if (shuttingDown) return;

  if (config.enableDexDiscovery) {
    const integrity = await auditDataDirectory("data");
    logger.info(
      { checkedFiles: integrity.checkedFiles, findingCount: integrity.findings.length },
      "Contrôle de cohérence des données persistantes terminé (lecture seule)",
    );
    for (const finding of integrity.findings) {
      const details = { file: finding.file, message: finding.message };
      if (finding.severity === "error") logger.error(details, "Anomalie de données persistantes détectée");
      else logger.warn(details, "Point de vigilance sur les données persistantes");
    }
    const candidateStore = new WalletCandidateStore();
    await candidateStore.init();
    const tradeStore = new WalletTradeStore();
    await tradeStore.init();
    const historyBackfill = new WalletHistoryBackfill({
      connection,
      decoder: defaultDecoder,
      candidates: candidateStore,
      loadImported: async () => {
        try {
          const list = JSON.parse(await readFile("data/imported-wallets.json", "utf8"));
          if (list.version !== 1 || !Array.isArray(list.wallets)) throw new Error("Liste importée invalide");
          return list.wallets;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
      },
      trades: tradeStore,
      walletsPerRun: 1,
      signaturesPerWalletRun: 5,
      maxSignaturesPerWallet: 5_000,
    });
    await historyBackfill.init();
    const selectionStore = new WalletSelectionStore();
    await selectionStore.init();
    const jupiterQuotes = config.enablePaperTrading
      ? new JupiterQuoteProvider({ ...(config.jupiterApiKey ? { apiKey: config.jupiterApiKey } : {}) })
      : null;
    const paperEngine = config.enablePaperTrading
      ? new PaperTradingEngine({
          quoteProvider: (inputMint, outputMint, amountRaw) =>
            jupiterQuotes!.getQuote(inputMint, outputMint, amountRaw),
          copyDelayMs: 3_000,
          minSlippageBps: 200,
          maxSlippageBps: 500,
          maxPriceImpactPercent: 5,
          maxPositionPercent: 20,
          maxPortfolioExposurePercent: 60,
          maxDailyLossPercent: 5,
          feeBps: 10,
        })
      : null;
    let selectedAddresses: string[] = [];
    let selectedWalletKeys = new Set<string>();
    const manualPaperWallets = new Set<string>();
    const refreshManualPaperWallets = async (): Promise<void> => {
      try {
        const parsed: unknown = JSON.parse(await readFile('data/manual-paper-wallets.json', 'utf8'));
        if (typeof parsed !== 'object' || parsed === null || !('version' in parsed) || parsed.version !== 1 ||
          !('wallets' in parsed) || !Array.isArray(parsed.wallets) ||
          !parsed.wallets.every((wallet) => typeof wallet === 'string') || parsed.wallets.length > 100) {
          throw new Error('Format du fichier manual-paper-wallets.json invalide');
        }
        const wallets = parsed.wallets as string[];
        for (const wallet of wallets) new PublicKey(wallet);
        manualPaperWallets.clear();
        for (const wallet of wallets) manualPaperWallets.add(wallet);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn({ err: error }, 'Impossible de recharger les wallets Paper Trading manuels');
        }
      }
    };
    if (paperEngine) {
      await paperEngine.init();
      await refreshManualPaperWallets();
      if (!shuttingDown) {
        const manualWalletRefreshInterval = setInterval(() => void refreshManualPaperWallets(), 2_000);
        activeIntervals.push(manualWalletRefreshInterval);
        manualWalletRefreshInterval.unref();
      }
      const paperSnapshot = paperEngine.snapshot();
      logger.warn(
        {
          virtualBalancesRaw: paperSnapshot.balances,
          openPositions: paperSnapshot.positions.length,
          simulatedFills: paperSnapshot.fills.length,
          defaultStartingBalances: { SOL: "1", USDC: "100" },
          fixedBuySizes: { SOL: "0.05", USDC: "5" },
          copyDelayMs: 3_000,
          slippageRangeBps: [200, 500],
          maxPriceImpactPercent: 5,
          maxPositionPercent: 20,
          maxPortfolioExposurePercent: 60,
          maxDailyLossPercent: 5,
          minimumLiquidityUsd: 20_000,
          feeBps: 10,
          marketQuotes: "Jupiter Swap API v2 (read-only)",
          stateFile: "data/paper-trading.json",
        },
        "PAPER TRADING ACTIF : portefeuille fictif uniquement, aucune transaction blockchain ne sera envoyée",
      );
    }
    let rankingRefresh: Promise<void> | undefined;
    const refreshWalletRanking = (): Promise<void> => {
      rankingRefresh ??= track((async (): Promise<void> => {
        const trades = tradeStore.list();
        const performance = calculateWalletPerformance(trades);
        const rankings = rankWallets(performance);
        // Keep provisional rankings so the dashboard can explain ineligibility.
        await mkdir("data", { recursive: true });
        const rankingPath = "data/wallet-rankings.json";
        const rankingTempPath = rankingPath + ".tmp";
        await writeFile(rankingTempPath, JSON.stringify({
          version: 1,
          generatedAt: new Date().toISOString(),
          wallets: rankings,
        }, null, 2), "utf8");
        await rename(rankingTempPath, rankingPath);
        const eligible = rankings.filter((item) => item.eligible);
        const selected = selectWalletsForPaperTrading(rankings);
        const persistentWatchlist = await selectionStore.sync(rankings, selected);
        const activeWallets = persistentWatchlist.filter((item) => item.active);
        selectedAddresses = activeWallets.map(item => item.wallet);
        selectedWalletKeys = new Set(activeWallets.map((item) => walletSelectionKey(item.wallet, item.quoteMint)));
        logger.info(
          {
            historicalTradesLoaded: trades.length,
            performanceGroupsLoaded: performance.length,
            walletsWithEnoughData: eligible.length,
            topWallets: eligible.slice(0, 10),
            selectedForPaperTrading: activeWallets,
            persistentWatchlistSize: persistentWatchlist.length,
          },
          "Classement des wallets et sélection automatique Paper Trading (score minimum 65, maximum 10)",
        );
      })().finally(() => { rankingRefresh = undefined; }));
      return rankingRefresh;
    };
    logger.info(
      { candidateWalletsLoaded: candidateStore.list().length, historicalTradesLoaded: tradeStore.count() },
      "Registres persistants chargés",
    );
    await refreshWalletRanking();
    if (shuttingDown) return;
    let newTradesSinceRanking = 0;
    const refreshAfterTrades = (count: number): void => {
      newTradesSinceRanking += count;
      if (shuttingDown || newTradesSinceRanking < 100) return;
      newTradesSinceRanking = 0;
      void refreshWalletRanking().catch((error: unknown) => {
        logger.error({ err: error }, "Échec du recalcul du classement des wallets");
      });
    };
    let historyTimer: NodeJS.Timeout | undefined;
    cancelHistory = () => clearTimeout(historyTimer);
    let pendingCopies = 0;
    let droppedCopies = 0;
    const paperRefusals = { missingData: 0, liquidity: 0, security: 0, simulator: 0 };
    const runHistoryBackfill = async (): Promise<void> => {
      let delay = 15000;
      const before = getRpcUsage();
      try {
        const result = pendingCopies >= 4 ? { walletsVisited: 0, signaturesScanned: 0, tradesInserted: 0 } : await historyBackfill.runBatch();
        if (result.walletsVisited > 0) delay = 50;
        const after = getRpcUsage();
        if (after.rateLimited > before.rateLimited || after.queueRejected > before.queueRejected) delay = 15000;
        if (result.signaturesScanned > 0) {
          logger.info(result, "Backfill historique des wallets (lecture seule)");
          refreshAfterTrades(result.tradesInserted);
        }
      } catch (error) {
        logger.warn({ err: error }, "Échec d’un lot de backfill historique; reprise au prochain cycle");
      }
      if (!shuttingDown) {
        historyTimer = setTimeout(() => void track(runHistoryBackfill()), delay);
        historyTimer.unref();
      }
    };
    void track(runHistoryBackfill());

    // Reassess the full rolling 14-day window even during quiet periods.
    // This lets wallets expire out of eligibility and updates the watchlist
    // without waiting for another 100 newly discovered trades.
    const WALLET_REASSESSMENT_INTERVAL_MS = 5 * 60_000;
    const walletReassessmentInterval = setInterval(() => {
      void refreshWalletRanking().catch((error: unknown) => {
        logger.error({ err: error }, "Échec de la réévaluation périodique des wallets");
      });
    }, WALLET_REASSESSMENT_INTERVAL_MS);
    walletReassessmentInterval.unref();
    activeIntervals.push(walletReassessmentInterval);
    // Keep discovery below the shared Helius HTTP RPC budget. DEX logs can
    // arrive in large bursts, so sample before enqueueing any transaction fetch.
    const DEX_DECODE_MIN_INTERVAL_MS = 1_000;
    let nextDexDecodeAt = 0;
    const dexStats = {
      eventsReceived: 0,
      sampledOut: 0,
      queueFull: 0,
      decodeErrors: 0,
      transactionsDecoded: 0,
      candidateTrades: 0,
    };
    const dexStatsInterval = setInterval(() => {
      if (droppedCopies) {
        logger.warn({ droppedCopies, pendingCopies }, "File de copie pleine : signaux écartés sur les 15 dernières secondes");
        droppedCopies = 0;
      }
      const snapshot = { ...dexStats };
      dexStats.eventsReceived = 0;
      dexStats.sampledOut = 0;
      dexStats.queueFull = 0;
      dexStats.decodeErrors = 0;
      dexStats.transactionsDecoded = 0;
      dexStats.candidateTrades = 0;
      logger.info({ ...snapshot, paperRefusals, rpcSinceStartup: getRpcUsage(), webSocketSinceStartup: wsBudget.usage(),
        rssMiB: Math.round(process.memoryUsage.rss() / 2 ** 20) },
        "Statistiques du flux DEX (intervalle de 15 secondes)");
    }, 15_000);
    dexStatsInterval.unref();
    activeIntervals.push(dexStatsInterval);

    const handleTransaction = async ({ signature, slot }: { signature: string; slot: number }) => {
      if (shuttingDown) return;
      let candidates;
      try {
        candidates = await defaultDecoder.decodeWalletCandidates(signature);
      } catch (error) {
        dexStats.decodeErrors += 1;
        logger.debug({ signature, err: error }, "Transaction DEX indisponible");
        return;
      }
      dexStats.transactionsDecoded += 1;
      dexStats.candidateTrades += candidates.length;
      if (candidates.length === 0) return;

      for (const candidate of candidates) {
        try {
          const observedAt = candidate.timestamp === undefined
            ? new Date().toISOString()
            : new Date(candidate.timestamp).toISOString();
          const historyResult = await tradeStore.record({
            wallet: candidate.wallet,
            signature: candidate.signature,
            mint: candidate.mint,
            side: candidate.side,
            tokenAmountRaw: candidate.tokenAmountRaw,
            tokenDecimals: candidate.tokenDecimals,
            ...(candidate.tokenBalanceBeforeRaw === undefined ? {} : { tokenBalanceBeforeRaw: candidate.tokenBalanceBeforeRaw }),
            ...(candidate.tokenBalanceAfterRaw === undefined ? {} : { tokenBalanceAfterRaw: candidate.tokenBalanceAfterRaw }),
            observedAt,
            slot,
            timestampIsEstimated: candidate.timestamp === undefined,
            ...(candidate.quoteAmountRaw ? { quoteAmountRaw: candidate.quoteAmountRaw } : {}),
            ...(candidate.quoteMint ? { quoteMint: candidate.quoteMint } : {}),
            ...(candidate.quoteDecimals === undefined ? {} : { quoteDecimals: candidate.quoteDecimals }),
            ...(candidate.quoteSource ? { quoteSource: candidate.quoteSource } : {}),
            ...(candidate.quoteAmountIsEstimate === undefined ? {} : { quoteAmountIsEstimate: candidate.quoteAmountIsEstimate }),
            ...(candidate.dexProgramId ? { dexProgramId: candidate.dexProgramId } : {}),
          });
          if (historyResult.inserted) refreshAfterTrades(1);
          const stored = await candidateStore.record({
            wallet: candidate.wallet,
            signature: candidate.signature,
            slot,
            mint: candidate.mint,
            side: candidate.side,
            tokenAmountRaw: candidate.tokenAmountRaw,
            ...(candidate.quoteAmountRaw ? { quoteAmountRaw: candidate.quoteAmountRaw } : {}),
            ...(candidate.quoteMint ? { quoteMint: candidate.quoteMint } : {}),
            ...(candidate.quoteDecimals === undefined ? {} : { quoteDecimals: candidate.quoteDecimals }),
            ...(candidate.quoteSource ? { quoteSource: candidate.quoteSource } : {}),
            ...(candidate.quoteAmountIsEstimate === undefined ? {} : { quoteAmountIsEstimate: candidate.quoteAmountIsEstimate }),
            ...(candidate.dexProgramId ? { dexProgramId: candidate.dexProgramId } : {}),
          });

          if (!shuttingDown && paperEngine && historyResult.inserted && candidate.quoteMint) {
            const automaticallySelected = selectedWalletKeys.has(walletSelectionKey(candidate.wallet, candidate.quoteMint));
            const manuallySelected = manualPaperWallets.has(candidate.wallet);
            if (!automaticallySelected && !manuallySelected) {
              logger.debug(
                { wallet: candidate.wallet, quoteMint: candidate.quoteMint },
                "Paper Trading ignoré : wallet non retenu automatiquement et non sélectionné manuellement (classement périodique)",
              );
            } else {
              const security = await analyzeCachedSecurity(candidate.mint);
              const { liquidityUsd } = security.snapshot;
              if (
                security.assessment.decision !== "allow" ||
                typeof liquidityUsd !== "number" ||
                liquidityUsd < 20_000
              ) {
                if (typeof liquidityUsd === "number" && liquidityUsd < 20_000) paperRefusals.liquidity++;
                else if (security.assessment.decision === "reject") paperRefusals.security++;
                else if (security.assessment.missingChecks.length || typeof liquidityUsd !== "number") paperRefusals.missingData++;
                else paperRefusals.security++;
                logger.info(
                  {
                    wallet: candidate.wallet,
                    mint: candidate.mint,
                    decision: security.assessment.decision,
                    riskScore: security.assessment.riskScore,
                    liquidityUsd: security.snapshot.liquidityUsd,
                    minimumLiquidityUsd: 20_000,
                    missingChecks: security.assessment.missingChecks,
                    reasons: security.assessment.reasons,
                  },
                  "Paper Trading ignoré : sécurité ou liquidité minimale non validée (même pour les wallets forcés manuellement)",
                );
              } else if (!shuttingDown) {
                const paperResult = await paperEngine.processTrade({
                  wallet: candidate.wallet,
                  signature: candidate.signature,
                  mint: candidate.mint,
                  side: candidate.side,
                  tokenAmountRaw: candidate.tokenAmountRaw,
                  ...(candidate.tokenBalanceBeforeRaw === undefined ? {} : { tokenBalanceBeforeRaw: candidate.tokenBalanceBeforeRaw }),
                  ...(candidate.tokenBalanceAfterRaw === undefined ? {} : { tokenBalanceAfterRaw: candidate.tokenBalanceAfterRaw }),
                  quoteMint: candidate.quoteMint,
                  observedAt,
                  ...(candidate.quoteAmountRaw ? { quoteAmountRaw: candidate.quoteAmountRaw } : {}),
                  ...(candidate.quoteDecimals === undefined ? {} : { quoteDecimals: candidate.quoteDecimals }),
                  ...(candidate.quoteSource ? { quoteSource: candidate.quoteSource } : {}),
                  ...(candidate.quoteAmountIsEstimate === undefined ? {} : { quoteAmountIsEstimate: candidate.quoteAmountIsEstimate }),
                  slot,
                });
                if (paperResult.executed) {
                  logger.info(
                    { ...paperResult.fill, virtualBalanceRaw: paperResult.balanceRaw, openPosition: paperResult.position },
                    "ORDRE SIMULÉ exécuté (aucune transaction réelle)",
                  );
                } else {
                  paperRefusals.simulator++;
                  logger.debug(
                    { wallet: candidate.wallet, mint: candidate.mint, side: candidate.side, reason: paperResult.reason },
                    "Ordre Paper Trading non exécuté",
                  );
                }
              }
            }
          }

          logger.info(
            {
              wallet: stored.wallet,
              signature: candidate.signature,
              slot,
              mint: candidate.mint,
              side: candidate.side,
              tokenAmountRaw: candidate.tokenAmountRaw,
              tokenBalanceBeforeRaw: candidate.tokenBalanceBeforeRaw,
              tokenBalanceAfterRaw: candidate.tokenBalanceAfterRaw,
              quoteAmountRaw: candidate.quoteAmountRaw,
              quoteMint: candidate.quoteMint,
              quoteSource: candidate.quoteSource,
              quoteAmountIsEstimate: candidate.quoteAmountIsEstimate,
              observationCount: stored.observationCount,
              historyInserted: historyResult.inserted,
              historicalTradeCount: tradeStore.count(),
              firstSeenAt: stored.firstSeenAt,
              lastSeenAt: stored.lastSeenAt,
            },
            "Wallet candidat enregistré (observation uniquement)",
          );
        } catch (error) {
          logger.error(
            { wallet: candidate.wallet, signature, err: error },
            "Impossible d'enregistrer le wallet candidat",
          );
        }
      }
    };
    const processDexTransaction = createConcurrencyLimiter(handleTransaction, { maxConcurrent: 6, maxQueued: 4 });
    if (paperEngine) {
      const feed = new Connection(config.rpcHttpUrl, { wsEndpoint: config.rpcWsUrl, commitment: "confirmed", fetch: rateLimitedRpcFetch });
      const subscriptions = new Map<string, number>();
      const processCopy = createConcurrencyLimiter(handleTransaction, { maxConcurrent: 2, maxQueued: 12 });
      let pausedUntil = 0;
      const remove = (wallet: string, id: number) => {
        subscriptions.delete(wallet);
        return track(feed.removeOnLogsListener(id).catch(error => logger.warn({ err: error }, "Retrait du suivi prioritaire incomplet")));
      };
      stopPriority = async () => { await Promise.all([...subscriptions].map(([wallet, id]) => remove(wallet, id))); };
      // Only skip transactions whose complete invocation trace contains exclusively
      // infrastructure programs. Unknown programs can still represent a swap.
      const infrastructure = new Set(["11111111111111111111111111111111", "ComputeBudget111111111111111111111111111111",
        "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"]);
      const recent = new Set<string>();
      const sync = () => {
        if (shuttingDown || Date.now() < pausedUntil) return;
        const wanted = new Set([...selectedAddresses, ...manualPaperWallets]);
        reserved = wanted.size ? 200_000 : 0;
        for (const [wallet, id] of subscriptions) if (!wanted.has(wallet)) void remove(wallet, id);
        for (const wallet of wanted) {
          if (subscriptions.has(wallet)) continue;
          const id = feed.onLogs(new PublicKey(wallet), (logs, ctx) => {
            if (shuttingDown || !subscriptions.has(wallet)) return;
            if (!wsBudget.consume(logs)) {
              pausedUntil = Date.now() + LOG_STREAM_WINDOW_MS;
              void stopPriority?.();
              return;
            }
            if (logs.err || recent.has(logs.signature)) return;
            const programs = logs.logs.flatMap(line => /^Program (\w+) invoke \[\d+\]$/.exec(line)?.[1] ?? []);
            if (programs.length && programs.every(program => infrastructure.has(program)) &&
                !logs.logs.some(line => /truncated/i.test(line))) return;
            if (pendingCopies >= 14) { droppedCopies++; return; }
            pendingCopies++;
            recent.add(logs.signature);
            if (recent.size > 512) recent.delete(recent.values().next().value!);
            void track(withCopyPriority(() => processCopy({ signature: logs.signature, slot: ctx.slot }))
              .catch(error => logger.warn({ err: error }, "Signal de copie prioritaire non traité"))
              .finally(() => { pendingCopies--; }));
          }, "confirmed");
          subscriptions.set(wallet, id);
        }
      };
      sync();
      activeIntervals.push(setInterval(sync, 2000));
    }

    defaultDexRadar.setOnTransaction((signature, slot) => {
      if (shuttingDown) return;
      dexStats.eventsReceived += 1;
      const now = performance.now();
      if (pendingCopies >= 4 || now < nextDexDecodeAt) {
        dexStats.sampledOut += 1;
        return;
      }
      nextDexDecodeAt = now + DEX_DECODE_MIN_INTERVAL_MS;
      return track(processDexTransaction({ signature, slot }).catch((error: unknown) => {
        dexStats.queueFull += 1;
        logger.debug({ err: error }, "Traitement DEX ignoré");
      }));
    });

    if (!subscriptionPause) await defaultDexRadar.start();
  } else {
    logger.info(
      "Découverte DEX désactivée. Définir ENABLE_DEX_DISCOVERY=true pour activer le flux.",
    );
  }
  subscriptionsInitialized = true;
}

let shutdownPromise: Promise<void> | undefined;

async function shutdown(signal: string): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  cancelHistory?.();
  shutdownPromise = (async () => {
    logger.info({ signal }, "Arrêt propre du bot demandé");
    for (const interval of activeIntervals) clearInterval(interval);
    activeIntervals.length = 0;
    const results = await Promise.allSettled([defaultRadar.stop(), defaultDexRadar.stop(), stopPriority?.()]);
    await Promise.allSettled([...activeWork]);
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length > 0) logger.error({ failures: failures.length }, "Certaines ressources n'ont pas pu être arrêtées proprement");
    logger.info("Arrêt du bot terminé");
    if (process.connected) process.disconnect?.();
  })();
  return shutdownPromise;
}

process.once("SIGINT", () => {
  void shutdown("SIGINT").finally(() => { process.exitCode = 0; });
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM").finally(() => { process.exitCode = 0; });
});

process.on("message", (message: unknown) => {
  if (message === "shutdown") void shutdown("desktop");
});
if (process.connected) process.once("disconnect", () => void shutdown("desktop disconnected"));

track(main()).then(() => {
  if (shuttingDown) return;
  if (process.connected) process.send?.("ready");
}).catch((error: unknown) => {
  logger.error({ err: error }, "Erreur fatale au demarrage");
  void shutdown("startup failure").finally(() => { process.exitCode = 1; });
});
