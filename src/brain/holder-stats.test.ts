import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { calculateHolderStats, fetchHolderStats } from "./holder-stats.js";

function tokenAccount(owner: PublicKey, amount: bigint): unknown {
  const data = Buffer.alloc(40);
  owner.toBuffer().copy(data, 0);
  data.writeBigUInt64LE(amount, 32);
  return { account: { data } };
}

function wallet(label: string): PublicKey {
  const seed = new Uint8Array(32).fill(label.charCodeAt(label.length - 1));
  return Keypair.fromSeed(seed).publicKey;
}

test("aggregates multiple token accounts belonging to the same owner", () => {
  const stats = calculateHolderStats(
    [
      tokenAccount(wallet("wallet-a"), 400n),
      tokenAccount(wallet("wallet-a"), 100n),
      tokenAccount(wallet("wallet-b"), 300n),
      tokenAccount(wallet("wallet-c"), 200n),
    ],
    "1000",
  );

  assert.deepEqual(stats, { holderCount: 3, top10HolderPercent: 100, programControlledPercent: 0 });
});

test("ignores zero balances and malformed raw account slices", () => {
  const stats = calculateHolderStats(
    [
      tokenAccount(wallet("wallet-a"), 0n),
      tokenAccount(wallet("wallet-b"), 250n),
      { account: { data: Buffer.from([1, 2, 3]) } },
      { account: { data: "not-binary-data" } },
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
    tokenAccount(wallet("wallet-a"), 400n),
    tokenAccount(wallet("wallet-b"), 300n),
    tokenAccount(poolAuthority, 300n),
  ], "1000");
  assert.equal(stats.holderCount, 2);
  assert.equal(stats.top10HolderPercent, 70);
  assert.equal(stats.programControlledPercent, 30);
});

test("queries only the requested token program and slices the owner and amount bytes", async () => {
  const calls: Array<{ programId: string; config: unknown }> = [];
  const connection = {
    getTokenSupply: async () => ({ value: { amount: "1000" } }),
    getProgramAccounts: async (programId: PublicKey, config: unknown) => {
      calls.push({ programId: programId.toBase58(), config });
      return [tokenAccount(wallet("wallet-a"), 1000n)];
    },
  } as unknown as Parameters<typeof fetchHolderStats>[0];

  const stats = await fetchHolderStats(
    connection,
    "So11111111111111111111111111111111111111112",
    "token-2022",
  );

  assert.equal(calls.length, 1);
  assert.ok(calls[0]);
  assert.equal(calls[0].programId, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  assert.deepEqual(calls[0].config, {
    commitment: "confirmed",
    filters: [{ memcmp: { offset: 0, bytes: "So11111111111111111111111111111111111111112" } }],
    dataSlice: { offset: 32, length: 40 },
  });
  assert.equal(stats.holderCount, 1);
});

test("combines holders from short pages until the last cursor", async () => {
  const mint = wallet("mint").toBase58();
  const connection = { rpcEndpoint: "https://rpc.example.test", getTokenSupply: async () => ({ value: { amount: "1000" } }) } as unknown as Parameters<typeof fetchHolderStats>[0];
  const makeRow = (amount: bigint, address: PublicKey) => {
    const { account } = tokenAccount(wallet("owner"), amount) as { account: { data: Buffer } };
    return { pubkey: address.toBase58(), account: { data: [account.data.toString("base64"), "base64"] } };
  };
  const cursors = [undefined, "next", "end"];
  let calls = 0;
  const stats = await fetchHolderStats(connection, mint, "spl-token", async (_input, options) => {
    const query = JSON.parse(String(options?.body));
    assert.equal(query.method, "getProgramAccountsV2");
    assert.equal(query.params[1].paginationKey, cursors[calls]);
    const pages = [[makeRow(350n, wallet("a"))], [makeRow(650n, wallet("b"))], []];
    const accounts = pages[calls++];
    return Response.json({ result: { accounts, paginationKey: cursors[calls] ?? null } });
  });
  assert.equal(calls, 3);
  assert.deepEqual(stats, { holderCount: 1, top10HolderPercent: 100, programControlledPercent: 0 });
});

test("incomplete pagination cannot produce holder statistics", async () => {
  const connection = { rpcEndpoint: "https://rpc.example.test", getTokenSupply: async () => ({ value: { amount: "1000" } }) } as unknown as Parameters<typeof fetchHolderStats>[0];
  let calls = 0;
  await assert.rejects(fetchHolderStats(connection, wallet("mint").toBase58(), "spl-token", async () =>
    Response.json({ result: { accounts: [], paginationKey: "page-" + ++calls } })), /page budget/);
  assert.equal(calls, 4);
});
