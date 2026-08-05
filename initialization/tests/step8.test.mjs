import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ValidatorManagerAbi } from "@avalanche-sdk/interchain/validator-manager";
import { getAddress } from "viem";

import {
  auditInitializedValidatorSet,
  BUILDER_PRIVATE_KEY_GAS_LIMIT,
  buildCastSendArgs,
  buildMarchParityWriteContractParameters,
  buildStep8Preflight,
  canonicalizeConversion,
  collectValidatorHealthWarnings,
  inspectValidatorHealth,
  inspectSignerPendingState,
  MARCH_2026_KNOWN_GOOD,
  parseCastTransactionHash,
  renderBuilderUiCastCommand,
  resolveStep7Handoff,
  stringifyRecord,
  validateSignedWarpMessage,
} from "../scripts/initialize-validator-set-step-8.mjs";

const PROXY = getAddress("0xfacade0000000000000000000000000000000000");
const IMPLEMENTATION = getAddress("0x2222222222222222222222222222222222222222");
const OWNER = getAddress("0x1111111111111111111111111111111111111111");
const SUBNET_ID = "mo8LMm8Ey3HwPGGZg98eJ1E1UVNUx5gLnRPT8aj5WxhZMMjHc";
const SUBNET_HEX = "0x65b69262d0072c2dbbabde3d570c91cda450915515bc526ecdec6ff999756ebf";
const BLOCKCHAIN_ID = "2owK2Xem5PXXhCg8DGMu3hKBAR6LaY6kohZAF7eyPMdvqXCaU2";
const NODE_ID = "0x68dd3f7abb28c4f377b5e627f5d99273064ab369";
const BLS_KEY =
  "0x9968cb3d7f823d1f7648bbc4f1c64df87aaf34987cb001d3fcfd06560d2ad07a2228c2cff20eb5965cf8d24ec60e6b7c";
const VALIDATION_ID = "0x24a051d8fa659cba33b5189e47e2b36fa44ecdc2a7abffd12c915892c66268f6";

function extractedFixture() {
  return {
    unsignedMessageHex:
      "0x000000000005000000000000000000000000000000000000000000000000000000000000000000000034000000000001000000000000002600000000000089a7093af6eb0c07ba92b53127e0166949d8d1486f162971784d2d6a2a1709d5",
    justificationHex: SUBNET_HEX,
    conversionDataHex:
      "0x000065b69262d0072c2dbbabde3d570c91cda450915515bc526ecdec6ff999756ebfee455adcba7c84912aa24c247eb155fbf4df1c3e36ad6066de4922e40fbaed3d00000014facade0000000000000000000000000000000000000000010000001468dd3f7abb28c4f377b5e627f5d99273064ab3699968cb3d7f823d1f7648bbc4f1c64df87aaf34987cb001d3fcfd06560d2ad07a2228c2cff20eb5965cf8d24ec60e6b7c0000000000000064",
    conversionIdHex: "0x89a7093af6eb0c07ba92b53127e0166949d8d1486f162971784d2d6a2a1709d5",
    subnetId: SUBNET_ID,
    blockchainId: BLOCKCHAIN_ID,
    managerAddress: PROXY,
    validators: [
      {
        nodeID: NODE_ID,
        weight: 100,
        signer: { publicKey: BLS_KEY },
      },
    ],
  };
}

function initializedPublicClient() {
  return {
    getChainId: async () => 81826,
    getBlockNumber: async () => 14n,
    getBytecode: async () => "0x60006000",
    getBalance: async () => 10n ** 18n,
    readContract: async ({ functionName }) => {
      if (functionName === "owner") return OWNER;
      if (functionName === "subnetID") return SUBNET_HEX;
      if (functionName === "getChurnTracker") {
        return [0n, 20, { startTime: 0n, initialWeight: 0n, totalWeight: 0n, churnAmount: 0n }];
      }
      if (functionName === "isValidatorSetInitialized") return true;
      if (functionName === "l1TotalWeight") return 100n;
      if (functionName === "getNodeValidationID") return VALIDATION_ID;
      if (functionName === "getValidator") {
        return {
          status: 2,
          nodeID: NODE_ID,
          startingWeight: 100n,
          sentNonce: 0n,
          receivedNonce: 0n,
          weight: 100n,
          startTime: 1n,
          endTime: 0n,
        };
      }
      throw new Error(`Unexpected function ${functionName}`);
    },
  };
}

test("Step 7 handoff requires a completed matching record", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "step8-handoff-"));
  await mkdir(join(projectRoot, "deployments"));
  await writeFile(
    join(projectRoot, "deployments", "step-7-chain-81826.json"),
    JSON.stringify({
      builderHubStep: 7,
      status: "complete",
      strictUiParity: true,
      network: { chainId: 81826 },
      contracts: { proxy: PROXY, implementation: IMPLEMENTATION },
      settings: { subnetIdCb58: SUBNET_ID },
      initialization: { transactionHash: "0x1234" },
      postcheck: { settingsMatch: true },
    }),
  );
  const handoff = resolveStep7Handoff(81826, undefined, undefined, projectRoot);
  assert.equal(handoff.proxyAddress, PROXY);
  assert.equal(handoff.subnetId, SUBNET_ID);
  assert.throws(
    () =>
      resolveStep7Handoff(
        81826,
        "26xSC4wFgZaXFFyhrATeQ5GJV1gfsbhgSiDQ4Tb7pkUDBoZXR4",
        undefined,
        projectRoot,
      ),
    /conflicts/,
  );
});

test("conversion reconstruction exactly matches the known P-Chain conversion", () => {
  const canonical = canonicalizeConversion(extractedFixture());
  assert.equal(canonical.managerAddress, PROXY);
  assert.equal(canonical.totalWeight, 100n);
  assert.equal(canonical.canonicalValidators.length, 1);
  assert.equal(canonical.canonicalValidators[0].nodeID, NODE_ID);
  assert.equal(canonical.conversionStruct.subnetID, SUBNET_HEX);
});

test("malformed signed Warp messages fail before access-list construction", () => {
  assert.throws(
    () => validateSignedWarpMessage("0x1234", extractedFixture().unsignedMessageHex),
    /not a valid signed Warp message/,
  );
});

test("private-key submission uses Builder Hub's generated Step 8 gas limit", () => {
  assert.equal(BUILDER_PRIVATE_KEY_GAS_LIMIT, 2_000_000n);
});

test("validator health diagnostics are non-blocking", () => {
  const warnings = collectValidatorHealthWarnings({
    healthy: false,
    checks: {
      validation: {
        error: "example validator health warning",
      },
    },
  });
  assert.deepEqual(warnings, ["validation: example validator health warning"]);
});

test("validator health check uses the actual validator JSON-RPC endpoint", async () => {
  let request;
  const health = await inspectValidatorHealth("http://validator.example:9650/", async (url, init) => {
    request = { url, init };
    return {
      ok: true,
      json: async () => ({ result: { healthy: true, checks: {} } }),
    };
  });
  assert.equal(request.url, "http://validator.example:9650/ext/health");
  assert.equal(JSON.parse(request.init.body).method, "health.health");
  assert.equal(health.healthy, true);
});

test("current Production contract artifacts match the known-good March window", () => {
  const managerBytes = readFileSync(
    new URL("../../shared-resources/artifacts/ValidatorManager.json", import.meta.url),
  );
  const messagesBytes = readFileSync(
    new URL("../../shared-resources/artifacts/ValidatorMessages.json", import.meta.url),
  );
  assert.equal(
    createHash("sha256").update(managerBytes).digest("hex"),
    MARCH_2026_KNOWN_GOOD.validatorManagerArtifactSha256,
  );
  assert.equal(
    createHash("sha256").update(messagesBytes).digest("hex"),
    MARCH_2026_KNOWN_GOOD.validatorMessagesArtifactSha256,
  );
});

test("default March-parity submission is a direct writeContract request without fee or nonce overrides", () => {
  const account = { address: OWNER };
  const chain = { id: 81826 };
  const accessList = [{ address: PROXY, storageKeys: [SUBNET_HEX] }];
  const conversionStruct = canonicalizeConversion(extractedFixture()).conversionStruct;
  const parameters = buildMarchParityWriteContractParameters({
    proxyAddress: PROXY,
    conversionStruct,
    accessList,
    gasLimit: BUILDER_PRIVATE_KEY_GAS_LIMIT,
    chain,
    account,
    managerAbi: ValidatorManagerAbi,
  });
  assert.equal(parameters.functionName, "initializeValidatorSet");
  assert.deepEqual(parameters.args, [conversionStruct, 0]);
  assert.deepEqual(parameters.accessList, accessList);
  assert.equal(parameters.gas, 2_000_000n);
  assert.equal(parameters.chain, chain);
  assert.equal(parameters.account, account);
  assert.equal("nonce" in parameters, false);
  assert.equal("gasPrice" in parameters, false);
  assert.equal("maxFeePerGas" in parameters, false);
  assert.equal(
    MARCH_2026_KNOWN_GOOD.lastVerifiedCommit,
    "52c52c8143249c46308a63a06919ffb60d79285c",
  );
});

test("March-parity submission can add paired EIP-1559 fees without changing the call", () => {
  const conversionStruct = canonicalizeConversion(extractedFixture()).conversionStruct;
  const parameters = buildMarchParityWriteContractParameters({
    proxyAddress: PROXY,
    conversionStruct,
    accessList: [{ address: PROXY, storageKeys: [SUBNET_HEX] }],
    gasLimit: BUILDER_PRIVATE_KEY_GAS_LIMIT,
    chain: { id: 81826 },
    account: { address: OWNER },
    managerAbi: ValidatorManagerAbi,
    maxFeePerGas: 250_000_000_000n,
    maxPriorityFeePerGas: 200_000_000_000n,
  });
  assert.equal(parameters.maxFeePerGas, 250_000_000_000n);
  assert.equal(parameters.maxPriorityFeePerGas, 200_000_000_000n);
  assert.equal(parameters.functionName, "initializeValidatorSet");
  assert.deepEqual(parameters.args, [conversionStruct, 0]);
});

test("Step 8 builds Builder Hub's cast-send transaction with nonce and chain guards", () => {
  const accessList = [{ address: PROXY, storageKeys: [SUBNET_HEX] }];
  const privateKey = `0x${"1".repeat(64)}`;
  const args = buildCastSendArgs({
    proxyAddress: PROXY,
    calldata: "0x20d91b7a",
    accessList,
    gasLimit: BUILDER_PRIVATE_KEY_GAS_LIMIT,
    nonce: 19n,
    chainId: 81826,
    rpcUrl: "https://rpc.example/rpc",
    privateKey,
  });
  assert.deepEqual(args.slice(0, 7), [
    "send",
    PROXY,
    "0x20d91b7a",
    "--access-list",
    JSON.stringify(accessList),
    "--gas-limit",
    "2000000",
  ]);
  assert.equal(args[args.indexOf("--nonce") + 1], "19");
  assert.equal(args[args.indexOf("--chain") + 1], "81826");
  assert.equal(args[args.indexOf("--private-key") + 1], privateKey);
  assert.equal(args.at(-1), "--async");
});

test("Step 8 accepts exactly one transaction hash from cast async output", () => {
  const hash = `0x${"a".repeat(64)}`;
  assert.equal(parseCastTransactionHash(`\n${hash}\n`), hash);
  assert.throws(() => parseCastTransactionHash("no hash"), /exactly one transaction hash/);
});

test("Step 8 renders Builder Hub's exact manual cast command", () => {
  const accessList = [{ address: PROXY, storageKeys: [SUBNET_HEX] }];
  const command = renderBuilderUiCastCommand({
    proxyAddress: PROXY,
    calldata: "0x20d91b7a",
    accessList,
    gasLimit: BUILDER_PRIVATE_KEY_GAS_LIMIT,
    rpcUrl: "https://rpc.example/rpc",
  });
  assert.equal(
    command,
    [
      "# Requires Foundry >= 2024-09-16 (run foundryup to update)",
      `cast send ${PROXY} \\`,
      "  0x20d91b7a \\",
      `  --access-list '${JSON.stringify(accessList)}' \\`,
      "  --gas-limit 2000000 \\",
      "  --rpc-url https://rpc.example/rpc \\",
      "  --private-key $PRIVATE_KEY",
    ].join("\n"),
  );
});

test("pending signer state identifies an unconfirmed previous Step 8 transaction", async () => {
  const previousHash = `0x${"a".repeat(64)}`;
  const client = {
    getTransactionCount: async ({ blockTag }) => (blockTag === "latest" ? 18 : 19),
    request: async ({ method }) => {
      if (method === "eth_getTransactionByHash") {
        return { hash: previousHash, blockNumber: null };
      }
      if (method === "eth_getTransactionReceipt") return null;
      throw new Error(`Unexpected method ${method}`);
    },
  };
  const result = await inspectSignerPendingState(client, OWNER, previousHash);
  assert.equal(result.latestNonce, 18n);
  assert.equal(result.pendingNonce, 19n);
  assert.equal(result.hasPendingNonce, true);
  assert.equal(result.previousStatus, "pending");
});

test("already-initialized Step 8 state is audited without another signature or transaction", async () => {
  const client = initializedPublicClient();
  const config = {
    chainId: 81826,
    proxyAddress: PROXY,
    subnetIdHex: SUBNET_HEX,
    nativeSymbol: "COIN",
  };
  const result = await buildStep8Preflight(
    client,
    { address: OWNER },
    config,
    extractedFixture(),
    undefined,
    ValidatorManagerAbi,
    ValidatorManagerAbi,
  );
  assert.equal(result.alreadyInitialized, true);
  assert.equal(result.audit.totalWeight, 100n);
  assert.equal(result.audit.validators[0].status, 2);
  assert.equal(result.gasEstimate, null);
});

test("initialized-set audit rejects an empty node-to-validation mapping", async () => {
  const client = initializedPublicClient();
  const original = client.readContract;
  client.readContract = async (parameters) =>
    parameters.functionName === "getNodeValidationID"
      ? `0x${"0".repeat(64)}`
      : original(parameters);
  await assert.rejects(
    auditInitializedValidatorSet(
      client,
      PROXY,
      canonicalizeConversion(extractedFixture()),
      ValidatorManagerAbi,
    ),
    /No validation ID/,
  );
});

test("Step 8 records serialize all BigInt handoff and receipt values", () => {
  assert.deepEqual(JSON.parse(stringifyRecord({ weight: 100n, nested: { gas: 5n } })), {
    weight: "100",
    nested: { gas: "5" },
  });
});
