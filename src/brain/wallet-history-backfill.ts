import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { PublicKey, type Connection } from "@solana/web3.js";
import type { TransactionDecoder } from "../decoder/decoder.js";
import type { StoredWalletCandidate, WalletCandidateStore } from "./wallet-candidate-store.js";
import type { WalletTradeStore } from "./wallet-trade-store.js";

interface BackfillState {
  version: 1;
  wallets: Record<string, { before?: string; scanned: number; complete: boolean }>;
}

export interface WalletHistoryBackfillOptions {
  connection: Pick<Connection, "getSignaturesForAddress">;
  decoder: Pick<TransactionDecoder, "decodeWalletCandidates">;
  loadImported?: () => Promise<string[]>;
  candidates: WalletCandidateStore;
  trades: WalletTradeStore;
  statePath?: string;
  walletsPerRun?: number;
  signaturesPerWalletRun?: number;
  maxSignaturesPerWallet?: number;
}

const DEFAULT_STATE_PATH = "data/wallet-history-backfill.json";

function hasBuyAndSell(candidate: StoredWalletCandidate): boolean {
  const buys = new Set<string>();
  const sells = new Set<string>();
  for (const trade of candidate.recentObservations) {
    if (!trade.quoteMint || trade.quoteSource !== "token_balance" || trade.quoteAmountIsEstimate !== false) continue;
    const [same, opposite] = trade.side === "buy" ? [buys, sells] : [sells, buys];
    if (opposite.has(trade.quoteMint)) return true;
    same.add(trade.quoteMint);
  }
  return false;
}

/**
 * Conservative, resumable historical backfill. It scans a bounded number of
 * signatures per wallet and per cycle; the shared RPC fetch limiter is applied
 * by the Connection supplied by the caller. It never submits transactions.
 */
export class WalletHistoryBackfill {
  private readonly options: Required<Omit<WalletHistoryBackfillOptions, "connection" | "decoder" | "candidates" | "trades">> &
    Pick<WalletHistoryBackfillOptions, "connection" | "decoder" | "candidates" | "trades">;
  private state: BackfillState = { version: 1, wallets: {} };
  private initialized = false;
  private readonly pending = new Set<string>();
  private nextTurn = 0;
  private running = false;

  constructor(options: WalletHistoryBackfillOptions) {
    this.options = {
      ...options,
      loadImported: options.loadImported ?? (async () => []),
      statePath: options.statePath ?? DEFAULT_STATE_PATH,
      walletsPerRun: options.walletsPerRun ?? 3,
      signaturesPerWalletRun: options.signaturesPerWalletRun ?? 20,
      maxSignaturesPerWallet: options.maxSignaturesPerWallet ?? 100,
    };
    for (const [name, value] of Object.entries({
      walletsPerRun: this.options.walletsPerRun,
      signaturesPerWalletRun: this.options.signaturesPerWalletRun,
      maxSignaturesPerWallet: this.options.maxSignaturesPerWallet,
    })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await mkdir(dirname(this.options.statePath), { recursive: true });
    try {
      const parsed: unknown = JSON.parse(await readFile(this.options.statePath, "utf8"));
      if (typeof parsed !== "object" || parsed === null ||
        (parsed as BackfillState).version !== 1 ||
        typeof (parsed as BackfillState).wallets !== "object" ||
        (parsed as BackfillState).wallets === null) {
        throw new Error("Invalid wallet history backfill state");
      }
      this.state = parsed as BackfillState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.initialized = true;
  }

  async runBatch(): Promise<{ walletsVisited: number; signaturesScanned: number; tradesInserted: number }> {
    if (!this.initialized) throw new Error("WalletHistoryBackfill.init() must be called first");
    if (this.running) return { walletsVisited: 0, signaturesScanned: 0, tradesInserted: 0 };
    this.running = true;
    let walletsVisited = 0;
    let signaturesScanned = 0;
    let tradesInserted = 0;
    const visited: string[] = [];
    try {
      const candidates = new Map(this.options.candidates.list().map(candidate => [candidate.wallet, candidate]));
      const imported = new Set(await this.options.loadImported());
      for (const wallet of imported) {
        if (this.canScan(wallet)) this.pending.add(wallet);
      }
      for (const wallet of this.pending) {
        if (!candidates.has(wallet) && !imported.has(wallet)) this.pending.delete(wallet);
      }
      for (const wallet of candidates.keys()) {
        if (this.canScan(wallet)) this.pending.add(wallet);
      }
      while (walletsVisited < this.options.walletsPerRun && this.pending.size > 0) {
        let wallet = this.pending.values().next().value!;
        // Keep one turn in four for the oldest waiting wallet.
        const unseen = Array.from(imported).find(address => this.pending.has(address) && !this.state.wallets[address]);
        if (unseen) {
          wallet = unseen;
        } else if (imported.size && this.nextTurn % 4 === 0) {
          wallet = Array.from(this.pending).find(address => imported.has(address)) ?? wallet;
        } else if (this.nextTurn % 4 !== 3) {
          for (const candidate of this.pending) {
            const observed = candidates.get(candidate);
            if (observed && hasBuyAndSell(observed)) {
              wallet = candidate;
              break;
            }
          }
        }
        this.nextTurn++;
        this.pending.delete(wallet);
        visited.push(wallet);
        const progress = { ...(this.state.wallets[wallet] ?? { scanned: 0, complete: false }) };
        walletsVisited++;
        const remaining = this.options.maxSignaturesPerWallet - progress.scanned;
        const limit = Math.min(this.options.signaturesPerWalletRun, remaining);
        const signatures = await this.options.connection.getSignaturesForAddress(
          new PublicKey(wallet),
          { ...(progress.before ? { before: progress.before } : {}), limit },
          "confirmed",
        );
        if (signatures.length === 0) {
          progress.complete = true;
          await this.persist(wallet, progress);
          continue;
        }
        for (const info of signatures) {
          // Strict decoding produces at most one trade per wallet in a transaction.
          const known = typeof info.blockTime === "number" &&
            this.options.trades.hasExactTransaction(wallet, info.signature, info.slot, info.blockTime);
          const decoded = info.err || known ? [] : await this.options.decoder.decodeWalletCandidates(info.signature, true);
          signaturesScanned++;
          for (const trade of decoded) {
            if (trade.wallet !== wallet || trade.timestamp === undefined || !trade.quoteAmountRaw ||
              trade.quoteSource !== "token_balance" || trade.quoteAmountIsEstimate !== false ||
              !trade.quoteMint || trade.quoteDecimals === undefined) continue;
            // ParsedTrade.timestamp is already expressed in milliseconds (the decoder
            // converts Solana blockTime seconds at the parsing boundary).
            // Multiplying again shifts dates tens of thousands of years forward.
            const observedAt = new Date(trade.timestamp).toISOString();
            const observedAtMs = Date.parse(observedAt);
            if (!Number.isFinite(observedAtMs) || observedAtMs < Date.UTC(2009, 0, 1) ||
              observedAtMs > Date.now() + 5 * 60 * 1000) continue;
            const stored = await this.options.trades.record({
              wallet: trade.wallet,
              signature: trade.signature,
              mint: trade.mint,
              side: trade.side,
              tokenAmountRaw: trade.tokenAmountRaw,
              tokenDecimals: trade.tokenDecimals,
              ...(trade.tokenBalanceBeforeRaw === undefined ? {} : { tokenBalanceBeforeRaw: trade.tokenBalanceBeforeRaw }),
              ...(trade.tokenBalanceAfterRaw === undefined ? {} : { tokenBalanceAfterRaw: trade.tokenBalanceAfterRaw }),
              quoteAmountRaw: trade.quoteAmountRaw,
              quoteMint: trade.quoteMint,
              quoteDecimals: trade.quoteDecimals,
              quoteSource: "token_balance",
              quoteAmountIsEstimate: false,
              observedAt,
              slot: info.slot,
              timestampIsEstimated: false,
              ...(trade.dexProgramId ? { dexProgramId: trade.dexProgramId } : {}),
            });
            if (stored.inserted) tradesInserted++;

          }
          progress.before = info.signature;
          progress.scanned++;
          await this.persist(wallet, progress);
        }
        if (signatures.length < limit) {
          progress.complete = true;
          await this.persist(wallet, progress);
        }
      }
      return { walletsVisited, signaturesScanned, tradesInserted };
    } finally {
      for (const wallet of visited) {
        if (this.canScan(wallet)) this.pending.add(wallet);
      }
      this.running = false;
    }
  }

  private canScan(wallet: string): boolean {
    const progress = this.state.wallets[wallet];
    return !progress || (!progress.complete && progress.scanned < this.options.maxSignaturesPerWallet);
  }

  private async persist(wallet: string, progress: BackfillState["wallets"][string]): Promise<void> {
    const state: BackfillState = { version: 1, wallets: { ...this.state.wallets, [wallet]: { ...progress } } };
    const temporary = `${this.options.statePath}.tmp`;
    await writeFile(temporary, JSON.stringify(state, null, 2), "utf8");
    await rename(temporary, this.options.statePath);
    this.state = state;
  }
}
