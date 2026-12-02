import { Connection, PublicKey } from "@solana/web3.js";
import type { TokenSecuritySnapshot } from "./security.js";

const TOKEN_PROGRAM_IDS = {
  "spl-token": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "token-2022": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
} as const;

// SPL Token and Token-2022 share the same base token-account layout:
// mint (0..32), owner (32..64), amount (64..72).
const OWNER_OFFSET_IN_SLICE = 0;
const AMOUNT_OFFSET_IN_SLICE = 32;
const HOLDER_SLICE_LENGTH = 40;

interface RawTokenAccount {
  account?: { data?: unknown };
}

export interface HolderStats {
  /** Distinct on-curve wallet owners; program-derived authorities are reported separately. */
  holderCount: number;
  /** Top ten wallet owners as a percentage of total mint supply. */
  top10HolderPercent: number;
  /** Share of supply controlled by off-curve authorities, including pool/vault PDAs. */
  programControlledPercent: number;
}

/** Aggregate raw 40-byte owner+amount slices using exact integer arithmetic. */
export function calculateHolderStats(
  accounts: readonly unknown[],
  supplyRaw: string,
): HolderStats {
  if (!/^\d+$/.test(supplyRaw) || BigInt(supplyRaw) <= 0n) {
    throw new Error("Invalid or zero token supply");
  }

  const balancesByOwner = new Map<string, bigint>();
  let programControlledRaw = 0n;

  for (const candidate of accounts) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const data = (candidate as RawTokenAccount).account?.data;
    if (!(data instanceof Uint8Array) || data.byteLength !== HOLDER_SLICE_LENGTH) continue;

    let owner: PublicKey;
    try {
      owner = new PublicKey(data.subarray(OWNER_OFFSET_IN_SLICE, AMOUNT_OFFSET_IN_SLICE));
    } catch {
      continue;
    }
    const amount = Buffer.from(data.subarray(AMOUNT_OFFSET_IN_SLICE)).readBigUInt64LE(0);
    if (amount <= 0n) continue;

    if (!PublicKey.isOnCurve(owner.toBytes())) {
      programControlledRaw += amount;
      continue;
    }

    const ownerAddress = owner.toBase58();
    balancesByOwner.set(ownerAddress, (balancesByOwner.get(ownerAddress) ?? 0n) + amount);
  }

  const sortedBalances = [...balancesByOwner.values()].sort((a, b) =>
    a > b ? -1 : a < b ? 1 : 0,
  );
  const top10Raw = sortedBalances.slice(0, 10).reduce((sum, amount) => sum + amount, 0n);
  const supply = BigInt(supplyRaw);
  const top10HolderPercent = Number((top10Raw * 1_000_000n) / supply) / 10_000;
  const programControlledPercent =
    Number((programControlledRaw * 1_000_000n) / supply) / 10_000;

  return {
    holderCount: balancesByOwner.size,
    top10HolderPercent: Math.min(100, top10HolderPercent),
    programControlledPercent: Math.min(100, programControlledPercent),
  };
}

/**
 * Reads only the mint's actual token program and requests the 40 bytes needed
 * for owner and amount. This avoids scanning both token programs and avoids
 * returning/parsing the full (potentially extended) account payload.
 */
export async function fetchHolderStats(
  connection: Pick<Connection, "getProgramAccounts" | "getTokenSupply" | "rpcEndpoint">,
  mintAddress: string,
  tokenProgram: keyof typeof TOKEN_PROGRAM_IDS,
  request?: typeof fetch,
): Promise<Pick<TokenSecuritySnapshot, "holderCount" | "top10HolderPercent" | "programControlledPercent">> {
  const mint = new PublicKey(mintAddress);
  const supplyResponse = await connection.getTokenSupply(mint, "confirmed");
  const supplyRaw = supplyResponse.value.amount;

  if (!/^\d+$/.test(supplyRaw) || BigInt(supplyRaw) <= 0n) {
    throw new Error("Mint supply is unavailable or zero");
  }

  const programId = new PublicKey(TOKEN_PROGRAM_IDS[tokenProgram]);
  const filter = { memcmp: { offset: 0, bytes: mint.toBase58() } };
  const dataSlice = { offset: 32, length: HOLDER_SLICE_LENGTH };
  const accounts = request
    ? await fetchHolderPages(connection.rpcEndpoint, programId, filter, dataSlice, request)
    : await connection.getProgramAccounts(
        programId, { commitment: "confirmed", filters: [filter], dataSlice },
      );

  return calculateHolderStats(accounts, supplyRaw);
}

const HOLDER_PAGE_LIMIT = 5000;
const HOLDER_MAX_PAGES = 4;
const HOLDER_COLLECTION_TIMEOUT_MS = 22_000;

async function fetchHolderPages(
  endpoint: string,
  program: PublicKey,
  filter: { memcmp: { offset: number; bytes: string } },
  dataSlice: { offset: number; length: number },
  request: typeof fetch,
): Promise<RawTokenAccount[]> {
  const signal = AbortSignal.timeout(HOLDER_COLLECTION_TIMEOUT_MS);
  const accounts: RawTokenAccount[] = [];
  const addresses = new Set<string>();
  const cursors = new Set<string>();
  let paginationKey: string | null = null;
  for (let page = 1; page <= HOLDER_MAX_PAGES; page++) {
    signal.throwIfAborted();
    const response = await request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal,
      body: JSON.stringify({
        jsonrpc: "2.0", id: page, method: "getProgramAccountsV2",
        params: [program.toBase58(), {
          encoding: "base64", commitment: "confirmed", filters: [filter], dataSlice,
          limit: HOLDER_PAGE_LIMIT,
          ...(paginationKey === null ? {} : { paginationKey }),
        }],
      }),
    });
    if (!response.ok) throw new Error("Holder page HTTP " + response.status);
    const payload = await response.json() as {
      result?: { accounts?: unknown; paginationKey?: unknown };
      error?: { code?: number };
    };
    if (payload?.error) throw new Error("Holder page RPC error " + Number(payload.error.code));
    const result = payload?.result;
    if (!Array.isArray(result?.accounts) || result.accounts.length > HOLDER_PAGE_LIMIT ||
        (result.paginationKey !== null && (typeof result.paginationKey !== "string" || !result.paginationKey))) {
      throw new Error("Invalid holder page");
    }
    for (const row of result.accounts) {
      const pubkey: unknown = row?.pubkey;
      const data: unknown = row?.account?.data;
      if (typeof pubkey !== "string" || !pubkey || addresses.has(pubkey) || !Array.isArray(data) ||
          data[1] !== "base64" || typeof data[0] !== "string") {
        throw new Error("Invalid or duplicate account in holder page");
      }
      const slice = Buffer.from(data[0], "base64");
      if (slice.length !== HOLDER_SLICE_LENGTH || slice.toString("base64") !== data[0]) {
        throw new Error("Invalid account balance in holder page");
      }
      addresses.add(pubkey);
      accounts.push({ account: { data: slice } });
    }
    paginationKey = result.paginationKey;
    if (paginationKey === null) return accounts;
    if (cursors.has(paginationKey)) throw new Error("Repeated holder page cursor");
    cursors.add(paginationKey);
  }
  throw new Error("Holder scan exceeded page budget");
}
