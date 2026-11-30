import { Connection, PublicKey } from "@solana/web3.js";
import type { TokenSecuritySnapshot } from "./security.js";

interface ParsedMintInfo {
  mintAuthority?: unknown;
  freezeAuthority?: unknown;
  extensions?: unknown;
}

interface ParsedAccountDataLike {
  parsed?: { type?: string; info?: ParsedMintInfo };
}

const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export function parseMintAuthorities(data: unknown, tokenProgram?: "spl-token" | "token-2022"): Partial<TokenSecuritySnapshot> {
  if (typeof data !== "object" || data === null || !("parsed" in data)) return {};
  const parsedData = data as ParsedAccountDataLike;
  if (parsedData.parsed?.type !== "mint" || !parsedData.parsed.info) return {};
  const info = parsedData.parsed.info;
  const snapshot: Partial<TokenSecuritySnapshot> = {};
  if (tokenProgram) snapshot.tokenProgram = tokenProgram;
  if (info.mintAuthority === null || typeof info.mintAuthority === "string") snapshot.mintAuthority = info.mintAuthority;
  if (info.freezeAuthority === null || typeof info.freezeAuthority === "string") snapshot.freezeAuthority = info.freezeAuthority;
  if (tokenProgram === "token-2022" && Array.isArray(info.extensions) && info.extensions.every((item) =>
    typeof item === "object" && item !== null && "extension" in item && typeof item.extension === "string")) {
    snapshot.token2022Extensions = info.extensions.map((item) => (item as { extension: string }).extension);
  }
  return snapshot;
}

export async function fetchMintAuthorities(connection: Pick<Connection, "getParsedAccountInfo">, mintAddress: string): Promise<Partial<TokenSecuritySnapshot>> {
  const mint = new PublicKey(mintAddress);
  const account = await connection.getParsedAccountInfo(mint, "confirmed");
  if (!account.value) throw new Error("Mint account not found on Solana");
  const owner = account.value.owner.toBase58();
  const tokenProgram = owner === SPL_TOKEN_PROGRAM ? "spl-token" : owner === TOKEN_2022_PROGRAM ? "token-2022" : undefined;
  if (!tokenProgram) throw new Error("Mint is owned by an unsupported token program");
  const snapshot = parseMintAuthorities(account.value.data, tokenProgram);
  if (snapshot.mintAuthority === undefined || snapshot.freezeAuthority === undefined) {
    throw new Error("Mint account data is not a recognized parsed SPL Token mint");
  }
  return snapshot;
}
