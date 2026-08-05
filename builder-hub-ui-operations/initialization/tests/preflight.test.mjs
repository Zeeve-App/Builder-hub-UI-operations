import assert from "node:assert/strict";
import test from "node:test";

import { isAddress } from "viem";

import { buildPreflight } from "../scripts/deploy-step-5.mjs";

test("preflight estimates both deployments without a transaction-sending client", async () => {
  const estimateCalls = [];
  const publicClient = {
    getBalance: async () => 100_000_000_000_000_000_000n,
    getTransactionCount: async () => 0,
    getGasPrice: async () => 1_000_000_000n,
    estimateGas: async (parameters) => {
      estimateCalls.push(parameters);
      return 3_000_000n;
    },
  };
  const account = { address: "0x1111111111111111111111111111111111111111" };
  const config = { nativeSymbol: "MOCK" };

  const result = await buildPreflight(publicClient, account, config);

  assert.equal(estimateCalls.length, 2);
  assert.equal(result.libraryGas, 3_000_000n);
  assert.equal(result.managerGas, 3_000_000n);
  assert.equal(result.costWithBuffer, 7_200_000_000_000_000n);
  assert.equal(isAddress(result.predictedLibraryAddress), true);
  assert.equal(isAddress(result.predictedManagerAddress), true);
  assert.notEqual(result.predictedLibraryAddress, result.predictedManagerAddress);
});
