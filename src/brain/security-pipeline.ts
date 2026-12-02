import type { Connection } from "@solana/web3.js";
import {
  assessTokenSecurity,
  type SecurityAssessment,
  type TokenSecuritySnapshot,
} from "./security.js";
import { fetchMintAuthorities } from "./security-onchain.js";
import { fetchHolderStats } from "./holder-stats.js";
import { fetchTokenLiquidityUsd } from "./liquidity.js";

export interface TokenSecurityReport {
  mint: string;
  snapshot: TokenSecuritySnapshot;
  assessment: SecurityAssessment;
  sourceErrors: string[];
}

/**
 * Fetches mint metadata and liquidity concurrently, then queries holder accounts
 * only under the token program that actually owns the mint. A failed source
 * stays missing in the snapshot, which makes the scorer require review.
 */
export async function analyzeTokenSecurity(
  connection: Connection,
  mint: string,
  requestHolderPage?: typeof fetch,
): Promise<TokenSecurityReport> {
  const [authorities, liquidity] = await Promise.allSettled([
    fetchMintAuthorities(connection, mint),
    fetchTokenLiquidityUsd(mint),
  ]);

  const snapshot: TokenSecuritySnapshot = {};
  const sourceErrors: string[] = [];

  if (authorities.status === "fulfilled") {
    Object.assign(snapshot, authorities.value);
    const tokenProgram = authorities.value.tokenProgram;
    if (tokenProgram) {
      try {
        Object.assign(snapshot, await fetchHolderStats(connection, mint, tokenProgram, requestHolderPage));
      } catch (error) {
        sourceErrors.push(`Holders: ${errorMessage(error)}`);
      }
    } else {
      sourceErrors.push("Holders: mint token program could not be determined");
    }
  } else {
    sourceErrors.push(`Authorities: ${errorMessage(authorities.reason)}`);
    sourceErrors.push("Holders: skipped because the mint token program is unknown");
  }

  if (liquidity.status === "fulfilled") {
    Object.assign(snapshot, liquidity.value);
  } else {
    sourceErrors.push(`Liquidity: ${errorMessage(liquidity.reason)}`);
  }

  return {
    mint,
    snapshot,
    assessment: assessTokenSecurity(snapshot),
    sourceErrors,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
