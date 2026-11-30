import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { calculateHolderStats } from "./holder-stats.js";

function tokenAccount(owner: string, amount: string): unknown {
  const seed = new Uint8Array(32).fill(owner.charCodeAt(owner.length - 1));
  const ownerAddress = Keypair.fromSeed(seed).publicKey.toBase58();
  return {
    account: {
      data: {
        parsed: {
          type: "account",
          info: { owner: ownerAddress, tokenAmount: { amount } },
        },
      },
    },
  };
}

test("aggregates multiple token accounts belonging to the same owner", () => {
  const stats = calculateHolderStats(
    [
      tokenAccount("wallet-a", "400"),
      tokenAccount("wallet-a", "100"),
      tokenAccount("wallet-b", "300"),
      tokenAccount("wallet-c", "200"),
    ],
    "1000",
  );

  assert.deepEqual(stats, { holderCount: 3, top10HolderPercent: 100, programControlledPercent: 0 });
});

test("ignores zero balances and malformed accounts", () => {
  const stats = calculateHolderStats(
    [
      tokenAccount("wallet-a", "0"),
      tokenAccount("wallet-b", "250"),
      { account: { data: { parsed: { type: "mint", info: {} } } } },
      tokenAccount("wallet-c", "not-a-number"),
    ],
    "1000",
  );

  assert.deepEqual(stats, { holderCount: 1, top10HolderPercent: 25, programControlledPercent: 0 });
});

test("rejects invalid or zero supply", () => {
  assert.throws(() => calculateHolderStats([], "0"), /supply/i);
  assert.throws(() => calculateHolderStats([], "bad"), /supply/i);
});


test("separates off-curve program authorities from wallet holder concentration", () => {
  const [poolAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("pool-authority")],
    new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
  );
  const stats = calculateHolderStats([
    tokenAccount("wallet-a", "400"),
    tokenAccount("wallet-b", "300"),
    { account: { data: { parsed: { type: "account", info: { owner: poolAuthority.toBase58(), tokenAmount: { amount: "300" } } } } } },
  ], "1000");
  assert.equal(stats.holderCount, 2);
  assert.equal(stats.top10HolderPercent, 70);
  assert.equal(stats.programControlledPercent, 30);
});
