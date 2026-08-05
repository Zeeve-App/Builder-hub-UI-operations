import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getAddress, zeroAddress } from "viem";
import { ValidatorManagerAbi } from "@avalanche-sdk/interchain/validator-manager";

import { loadPersistedUiSnapshot } from "../lib/builder-hub-ui.mjs";
import {
  buildStep7Preflight,
  encodeSubnetId,
  stringifyRecord,
} from "../scripts/initialize-manager-step-7.mjs";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);
const PROXY = getAddress("0xfacade0000000000000000000000000000000000");
const IMPLEMENTATION = getAddress("0x2222222222222222222222222222222222222222");
const ADMIN = getAddress("0x1111111111111111111111111111111111111111");
const SUBNET_ID = "26xSC4wFgZaXFFyhrATeQ5GJV1gfsbhgSiDQ4Tb7pkUDBoZXR4";
const SUBNET_HEX = encodeSubnetId(SUBNET_ID);
const ZERO_BYTES32 = `0x${"0".repeat(64)}`;

function slotFor(address) {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

function makePublicClient({
  owner = zeroAddress,
  subnetID = ZERO_BYTES32,
  churnPeriodSeconds = 0,
  maximumChurnPercentage = 0,
  initializedLogs = [],
} = {}) {
  const calls = { simulate: [], estimate: [] };
  return {
    calls,
    getBlockNumber: async () => 20n,
    getBytecode: async () => "0x60006000",
    getStorageAt: async () => slotFor(IMPLEMENTATION),
    getBalance: async () => 10n ** 18n,
    readContract: async ({ functionName }) => {
      if (functionName === "owner") return owner;
      if (functionName === "subnetID") return subnetID;
      if (functionName === "getChurnTracker") {
        return [
          BigInt(churnPeriodSeconds),
          maximumChurnPercentage,
          { startTime: 0n, initialWeight: 0n, totalWeight: 0n, churnAmount: 0n },
        ];
      }
      if (functionName === "isValidatorSetInitialized") return false;
      throw new Error(`Unexpected function ${functionName}`);
    },
    getLogs: async () => initializedLogs,
    simulateContract: async (parameters) => {
      calls.simulate.push(parameters);
      return { result: undefined };
    },
    estimateContractGas: async (parameters) => {
      calls.estimate.push(parameters);
      return 100_000n;
    },
    getGasPrice: async () => 1_000_000_000n,
  };
}

function makeConfig() {
  return {
    proxyAddress: PROXY,
    expectedImplementation: IMPLEMENTATION,
    initializedLogStartBlock: 13n,
    adminAddress: ADMIN,
    subnetId: SUBNET_ID,
    churnPeriodSeconds: 0,
    maximumChurnPercentage: 20,
    nativeSymbol: "MOCK",
  };
}

test("CB58 conversion requires a non-primary 32-byte Subnet ID", () => {
  assert.match(SUBNET_HEX, /^0x[0-9a-f]{64}$/);
  assert.throws(
    () => encodeSubnetId("11111111111111111111111111111111LpoYY"),
    /not the Primary Network/,
  );
  assert.throws(() => encodeSubnetId("not-cb58"), /not valid CB58/);
});

test("Step 7 deployment records serialize BigInt handoff fields as decimal strings", () => {
  const serialized = stringifyRecord({ initializedLogStartBlock: 13n, nested: { value: 0n } });
  assert.deepEqual(JSON.parse(serialized), {
    initializedLogStartBlock: "13",
    nested: { value: "0" },
  });
});

test("Step 7 preflight simulates exact UI-compatible initialization", async () => {
  const publicClient = makePublicClient();
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const result = await buildStep7Preflight(
    publicClient,
    { address: ADMIN },
    makeConfig(),
    ValidatorManagerAbi,
    snapshot.validatorManagerArtifact.abi,
  );

  assert.equal(result.initialized, false);
  assert.equal(result.settings.subnetID, SUBNET_HEX);
  assert.equal(result.settings.admin, ADMIN);
  assert.equal(result.gasEstimate, 100_000n);
  assert.equal(result.costWithBuffer, 120_000_000_000_000n);
  assert.equal(publicClient.calls.simulate.length, 1);
  assert.equal(publicClient.calls.simulate[0].address, PROXY);
  assert.equal(publicClient.calls.simulate[0].functionName, "initialize");
});

test("Step 7 preflight is idempotent for the exact stored settings", async () => {
  const publicClient = makePublicClient({
    owner: ADMIN,
    subnetID: SUBNET_HEX,
    maximumChurnPercentage: 20,
    initializedLogs: [{ blockNumber: 14n }],
  });
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const result = await buildStep7Preflight(
    publicClient,
    { address: ADMIN },
    makeConfig(),
    ValidatorManagerAbi,
    snapshot.validatorManagerArtifact.abi,
  );

  assert.equal(result.initialized, true);
  assert.equal(result.alreadyAtDesiredSettings, true);
  assert.equal(result.gasEstimate, null);
  assert.equal(publicClient.calls.simulate.length, 0);
});

test("Step 7 refuses to call the one-time initializer with conflicting settings", async () => {
  const publicClient = makePublicClient({
    owner: getAddress("0x3333333333333333333333333333333333333333"),
    subnetID: SUBNET_HEX,
    maximumChurnPercentage: 20,
    initializedLogs: [{ blockNumber: 14n }],
  });
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);

  await assert.rejects(
    buildStep7Preflight(
      publicClient,
      { address: ADMIN },
      makeConfig(),
      ValidatorManagerAbi,
      snapshot.validatorManagerArtifact.abi,
    ),
    /already initialized with different settings/,
  );
  assert.equal(publicClient.calls.simulate.length, 0);
});
