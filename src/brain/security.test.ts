import assert from "node:assert/strict";
import { test } from "node:test";
import { assessTokenSecurity } from "./security.js";
import type { TokenSecuritySnapshot } from "./security.js";

const safeSnapshot: TokenSecuritySnapshot = {
  mintAuthority: null,
  freezeAuthority: null,
  liquidityUsd: 100_000,
  top10HolderPercent: 20,
  holderCount: 1_000,
};

test("allows a token only when all checks are present and low risk", () => {
  const result = assessTokenSecurity(safeSnapshot);
  assert.equal(result.decision, "allow");
  assert.equal(result.riskScore, 0);
  assert.deepEqual(result.missingChecks, []);
});

test("rejects a token with both authorities active", () => {
  const result = assessTokenSecurity({
    ...safeSnapshot,
    mintAuthority: "active-authority",
    freezeAuthority: "active-authority",
  });
  assert.equal(result.decision, "reject");
  assert.equal(result.riskScore, 60);
});

test("adds risk for low liquidity and concentrated holders", () => {
  const result = assessTokenSecurity({
    ...safeSnapshot,
    liquidityUsd: 2_000,
    top10HolderPercent: 65,
  });
  assert.equal(result.riskScore, 50);
  assert.equal(result.decision, "review");
});

test("requires review when security data is missing", () => {
  const result = assessTokenSecurity({});
  assert.equal(result.decision, "review");
  assert.equal(result.missingChecks.length, 5);
});

test("does not allow invalid metric values", () => {
  const result = assessTokenSecurity({
    ...safeSnapshot,
    liquidityUsd: Number.NaN,
    top10HolderPercent: 140,
    holderCount: -1,
  });
  assert.equal(result.decision, "review");
  assert.equal(result.missingChecks.length, 3);
});

test("caps the risk score at 100", () => {
  const result = assessTokenSecurity({
    mintAuthority: "active",
    freezeAuthority: "active",
    liquidityUsd: 0,
    top10HolderPercent: 99,
    holderCount: 1,
  });
  assert.equal(result.riskScore, 100);
  assert.equal(result.decision, "reject");
});

test("requires parsed Token-2022 extension metadata before allowing a token", () => {
  const result = assessTokenSecurity({ ...safeSnapshot, tokenProgram: "token-2022" });
  assert.equal(result.decision, "review");
  assert.ok(result.missingChecks.includes("Token-2022 mint extensions"));
});

test("flags Token-2022 permanent delegates and transfer hooks for review", () => {
  const result = assessTokenSecurity({ ...safeSnapshot, tokenProgram: "token-2022", token2022Extensions: ["permanentDelegate", "transferHook"] });
  assert.equal(result.decision, "reject");
  assert.ok(result.reasons.some((reason) => reason.includes("permanent delegate")));
  assert.ok(result.reasons.some((reason) => reason.includes("transfer hook")));
});

test("rejects non-transferable Token-2022 mints", () => {
  const result = assessTokenSecurity({ ...safeSnapshot, tokenProgram: "token-2022", token2022Extensions: ["nonTransferable"] });
  assert.equal(result.decision, "reject");
});

test("keeps unknown Token-2022 extensions under review", () => {
  const result = assessTokenSecurity({ ...safeSnapshot, tokenProgram: "token-2022", token2022Extensions: ["futureUnknownExtension"] });
  assert.equal(result.decision, "review");
  assert.ok(result.reasons.some((reason) => reason.includes("Unreviewed Token-2022 extension")));
});

test("flags a large share held by program-derived authorities for review", () => {
  const result = assessTokenSecurity({ ...safeSnapshot, programControlledPercent: 40 });
  assert.equal(result.decision, "review");
  assert.ok(result.reasons.some((reason) => reason.includes("Program-derived authorities")));
});

test("rejects malformed program-controlled supply percentages as missing data", () => {
  const result = assessTokenSecurity({ ...safeSnapshot, programControlledPercent: 150 });
  assert.equal(result.decision, "review");
  assert.ok(result.missingChecks.includes("valid program-controlled supply percentage"));
});

test("raises the program-controlled supply risk when it exceeds half the mint", () => {
  const result = assessTokenSecurity({ ...safeSnapshot, programControlledPercent: 60 });
  assert.equal(result.decision, "review");
  assert.equal(result.riskScore, 35);
});
