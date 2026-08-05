import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getAddress } from "viem";

import { loadPersistedUiSnapshot } from "../lib/builder-hub-ui.mjs";
import {
  addressFromStorageSlot,
  buildStep6Preflight,
} from "../scripts/upgrade-proxy-step-6.mjs";

const PROXY = getAddress("0xfacade0000000000000000000000000000000000");
const ADMIN = getAddress("0xdad0000000000000000000000000000000000000");
const OWNER = getAddress("0x1111111111111111111111111111111111111111");
const CURRENT = getAddress("0x1212121212121212121212121212121212121212");
const DESIRED = getAddress("0x2222222222222222222222222222222222222222");
const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);

function slotFor(address) {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

function makePublicClient(currentImplementation = CURRENT) {
  const calls = { simulate: 0, estimate: 0 };
  return {
    calls,
    getBytecode: async () => "0x60006000",
    getStorageAt: async ({ slot }) =>
      slot.endsWith("103") ? slotFor(ADMIN) : slotFor(currentImplementation),
    getBalance: async () => 10n ** 18n,
    readContract: async ({ functionName }) => {
      if (functionName === "owner") return OWNER;
      if (functionName === "getProxyAdmin") return ADMIN;
      if (functionName === "getProxyImplementation") return currentImplementation;
      throw new Error(`Unexpected function ${functionName}`);
    },
    simulateContract: async () => {
      calls.simulate += 1;
      return { result: undefined };
    },
    estimateContractGas: async () => {
      calls.estimate += 1;
      return 50_000n;
    },
    getGasPrice: async () => 1_000_000_000n,
  };
}

test("extracts the final 20 bytes from an EIP-1967 storage slot", () => {
  assert.equal(addressFromStorageSlot(slotFor(ADMIN)), ADMIN);
  assert.throws(() => addressFromStorageSlot(`0x${"0".repeat(64)}`), /is zero/);
});

test("Step 6 preflight verifies authority and simulates the exact upgrade", async () => {
  const publicClient = makePublicClient();
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const result = await buildStep6Preflight(
    publicClient,
    { address: OWNER },
    {
      proxyAddress: PROXY,
      implementationAddress: DESIRED,
      nativeSymbol: "MOCK",
    },
    snapshot.proxyAdminArtifact.abi,
  );

  assert.equal(result.proxyAdminAddress, ADMIN);
  assert.equal(result.currentImplementation, CURRENT);
  assert.equal(result.alreadyAtDesiredImplementation, false);
  assert.equal(result.gasEstimate, 50_000n);
  assert.equal(result.costWithBuffer, 60_000_000_000_000n);
  assert.equal(publicClient.calls.simulate, 1);
  assert.equal(publicClient.calls.estimate, 1);
});

test("Step 6 preflight is idempotent and skips simulation when already upgraded", async () => {
  const publicClient = makePublicClient(DESIRED);
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const result = await buildStep6Preflight(
    publicClient,
    { address: OWNER },
    {
      proxyAddress: PROXY,
      implementationAddress: DESIRED,
      nativeSymbol: "MOCK",
    },
    snapshot.proxyAdminArtifact.abi,
  );

  assert.equal(result.alreadyAtDesiredImplementation, true);
  assert.equal(result.gasEstimate, null);
  assert.equal(publicClient.calls.simulate, 0);
  assert.equal(publicClient.calls.estimate, 0);
});
