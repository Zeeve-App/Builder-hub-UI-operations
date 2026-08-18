#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CB58ToHex } from "@avalanche-sdk/client/utils";
import {
  initializeValidatorManager,
  ValidatorManagerAbi,
} from "@avalanche-sdk/interchain/validator-manager";
import { config as loadDotenv } from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  formatEther,
  getAddress,
  http,
  isAddress,
  isHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { resolveAndPersistLatestProductionUi } from "../lib/builder-hub-ui.mjs";
import { loadPrivateKeyFromEnvOrFile } from "../../shared-resources/lib/private-key-loader.mjs";
import { sendCoreEvmTransaction } from "../../shared-resources/lib/core-wallet-bridge.mjs";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ZERO_BYTES32 = `0x${"0".repeat(64)}`;
const EIP1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const INITIALIZED_LOG_CHUNK_SIZE = 2_000n;

loadDotenv({ path: join(PROJECT_ROOT, ".env"), quiet: true });
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);

function printHelp() {
  console.log(`
Avalanche Builder Hub step 7: initialize ValidatorManager through the Step 6 proxy
Strict UI path: initializeValidatorManager(...).initialize(settings)

Usage:
  npm run check:step7       Validate settings and simulate initialization; sends nothing
  npm run deploy:step7      Sign locally, broadcast initialization, and verify proxy state

Direct invocation:
  node scripts/initialize-manager-step-7.mjs --check
  node scripts/initialize-manager-step-7.mjs --execute

Required .env value for Step 7:
  STEP7_SUBNET_ID                    Converted L1's Subnet ID in CB58 form

Existing required values:
  L1_RPC_URL, L1_CHAIN_ID

Signer values:
  SIGNER_MODE=private-key (default) or core-wallet.
  For Core Wallet mode set CORE_WALLET_ADDRESS and approve initialization in the local browser UI.
  PRIVATE_KEY_FILE can be used instead of PRIVATE_KEY to read the key from a local file.
  PRIVATE_KEY can also be set directly in .env.

Optional Step 7 values (current Builder UI defaults shown):
  STEP7_ADMIN_ADDRESS               local signer address
  STEP7_CHURN_PERIOD_SECONDS         0
  STEP7_MAXIMUM_CHURN_PERCENTAGE     20
  STEP7_PROXY_ADDRESS               proxy from the completed Step 6 record

The Subnet ID cannot be inferred safely from the EVM chain ID. Initialization is
one-time, so check every printed setting before running the execute command.
`);
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing ${name}. Set it in ${join(PROJECT_ROOT, ".env")}.`);
  }
  return value;
}

function positiveInteger(name, value, fallback) {
  const raw = value?.trim() || fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a positive base-10 integer.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return parsed;
}

function nonnegativeInteger(name, value, fallback, maximum) {
  const raw = value?.trim() || fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a non-negative base-10 integer.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum) {
    throw new Error(`${name} must be between 0 and ${maximum}.`);
  }
  return parsed;
}

function boundedPositiveInteger(name, value, fallback, maximum) {
  const parsed = nonnegativeInteger(name, value, fallback, maximum);
  if (parsed === 0) {
    throw new Error(`${name} must be between 1 and ${maximum}.`);
  }
  return parsed;
}

function signerMode() {
  const value = (process.env.EVM_SIGNER_MODE || process.env.SIGNER_MODE || "private-key").trim().toLowerCase();
  if (!["private-key", "core-wallet"].includes(value)) throw new Error("SIGNER_MODE must be private-key or core-wallet.");
  return value;
}

function normalizeAddress(name, value) {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new Error(`${name} must be a valid EVM address; received ${String(value)}.`);
  }
  const address = getAddress(value);
  if (address.toLowerCase() === zeroAddress) {
    throw new Error(`${name} must not be the zero address.`);
  }
  return address;
}

function addressFromStorage(value, label) {
  if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${label} did not return a 32-byte storage value.`);
  }
  if (value.toLowerCase() === ZERO_BYTES32) {
    throw new Error(`${label} is zero.`);
  }
  return normalizeAddress(label, `0x${value.slice(-40)}`);
}

export function encodeSubnetId(subnetId) {
  if (typeof subnetId !== "string" || !subnetId.trim()) {
    throw new Error("STEP7_SUBNET_ID is required in CB58 form.");
  }
  let encoded;
  try {
    encoded = CB58ToHex(subnetId.trim());
  } catch (error) {
    throw new Error("STEP7_SUBNET_ID is not valid CB58 with a valid checksum.", {
      cause: error,
    });
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(encoded)) {
    throw new Error("STEP7_SUBNET_ID must decode to exactly 32 bytes.");
  }
  if (encoded.toLowerCase() === ZERO_BYTES32) {
    throw new Error("STEP7_SUBNET_ID must identify an L1 Subnet, not the Primary Network.");
  }
  return encoded.toLowerCase();
}

function loadBaseConfig() {
  const rpcUrl = requiredEnv("L1_RPC_URL");
  let parsedRpcUrl;
  try {
    parsedRpcUrl = new URL(rpcUrl);
  } catch {
    throw new Error("L1_RPC_URL must be a valid http:// or https:// URL.");
  }
  if (!["http:", "https:"].includes(parsedRpcUrl.protocol)) {
    throw new Error("L1_RPC_URL must use http:// or https://.");
  }

  const chainId = positiveInteger("L1_CHAIN_ID", requiredEnv("L1_CHAIN_ID"));
  const mode = signerMode();
  const privateKey = mode === "private-key" ? loadPrivateKeyFromEnvOrFile({ baseDir: PROJECT_ROOT }) : null;
  const coreWalletAddress = process.env.CORE_WALLET_ADDRESS?.trim() || "";
  if (mode === "core-wallet" && !isAddress(coreWalletAddress)) {
    throw new Error("SIGNER_MODE=core-wallet requires CORE_WALLET_ADDRESS in .env.");
  }

  return {
    rpcUrl,
    chainId,
    privateKey,
    signerMode: mode,
    coreWalletAddress: mode === "core-wallet" ? getAddress(coreWalletAddress) : null,
    chainName: process.env.L1_CHAIN_NAME?.trim() || `Avalanche L1 ${chainId}`,
    nativeSymbol: process.env.NATIVE_TOKEN_SYMBOL?.trim() || "L1TOKEN",
    confirmations: positiveInteger("CONFIRMATIONS", process.env.CONFIRMATIONS, "1"),
    receiptTimeoutMs: positiveInteger(
      "RECEIPT_TIMEOUT_MS",
      process.env.RECEIPT_TIMEOUT_MS,
      "180000",
    ),
    subnetId: process.env.STEP7_SUBNET_ID?.trim() || process.env.STEP6_SUBNET_ID?.trim(),
    explicitAdminAddress: process.env.STEP7_ADMIN_ADDRESS?.trim() || undefined,
    explicitProxyAddress: process.env.STEP7_PROXY_ADDRESS?.trim() || undefined,
    churnPeriodSeconds: nonnegativeInteger(
      "STEP7_CHURN_PERIOD_SECONDS",
      process.env.STEP7_CHURN_PERIOD_SECONDS,
      "0",
      86_400,
    ),
    maximumChurnPercentage: boundedPositiveInteger(
      "STEP7_MAXIMUM_CHURN_PERCENTAGE",
      process.env.STEP7_MAXIMUM_CHURN_PERCENTAGE,
      "20",
      20,
    ),
  };
}

export function resolveStep6Proxy(chainId, explicitAddress, projectRoot = PROJECT_ROOT) {
  const explicit = explicitAddress
    ? normalizeAddress("STEP7_PROXY_ADDRESS", explicitAddress)
    : undefined;
  const recordPath = join(projectRoot, "deployments", `step-6-chain-${chainId}.json`);
  let record;
  try {
    record = JSON.parse(readFileSync(recordPath, "utf8"));
  } catch (error) {
    if (explicit) {
      return {
        address: explicit,
        expectedImplementation: null,
        initializedLogStartBlock: 0n,
        source: "STEP7_PROXY_ADDRESS",
        recordPath: null,
      };
    }
    throw new Error(
      `Could not read the Step 6 deployment record ${recordPath}. ` +
        "Complete Step 6 or set STEP7_PROXY_ADDRESS explicitly.",
      { cause: error },
    );
  }

  if (
    record.builderHubStep !== 6 ||
    record.status !== "complete" ||
    record.strictUiParity !== true ||
    record.network?.chainId !== chainId ||
    record.postcheck?.matchesDesired !== true
  ) {
    throw new Error(
      `Step 6 record ${recordPath} is not a complete strict-UI upgrade for chain ${chainId}.`,
    );
  }
  const recordedProxy = normalizeAddress("Step 6 proxy", record.contracts?.proxy);
  if (explicit && explicit.toLowerCase() !== recordedProxy.toLowerCase()) {
    throw new Error(
      `STEP7_PROXY_ADDRESS ${explicit} conflicts with Step 6 proxy ${recordedProxy}.`,
    );
  }
  const expectedImplementation = normalizeAddress(
    "Step 6 desired implementation",
    record.contracts?.desiredImplementation,
  );
  const blockValue = record.upgrade?.blockNumber;
  const initializedLogStartBlock = /^\d+$/.test(String(blockValue))
    ? BigInt(blockValue)
    : 0n;
  return {
    address: recordedProxy,
    expectedImplementation,
    initializedLogStartBlock,
    source: "step-6-deployment-record",
    recordPath,
  };
}

function makeClients(config) {
  const account = config.signerMode === "core-wallet" ? { address: config.coreWalletAddress } : privateKeyToAccount(config.privateKey);
  const chain = defineChain({
    id: config.chainId,
    name: config.chainName,
    nativeCurrency: {
      name: config.nativeSymbol,
      symbol: config.nativeSymbol,
      decimals: 18,
    },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
  const transport = http(config.rpcUrl, { retryCount: 2, timeout: 30_000 });
  return {
    account,
    chain,
    publicClient: createPublicClient({ chain, transport }),
    walletClient: config.signerMode === "private-key" ? createWalletClient({ account, chain, transport }) : null,
  };
}

function assertInstalledDependenciesMatchUi(snapshot) {
  // Keep strict parity for the Interchain SDK that constructs the ValidatorManager call.
  // Do not require Builder Hub's current @avalanche-sdk/client version here: this
  // initialization package intentionally uses the previously committed client SDK
  // for CB58/bytes32 utilities.
  for (const [metadataKey, packageParts] of [
    ["sdk", ["@avalanche-sdk", "interchain"]],
    // ["clientSdk", ["@avalanche-sdk", "client"]],
  ]) {
    const installed = JSON.parse(
      readFileSync(join(PROJECT_ROOT, "node_modules", ...packageParts, "package.json"), "utf8"),
    );
    const expected = snapshot.provenance[metadataKey].resolvedVersion;
    if (installed.version !== expected) {
      throw new Error(
        `Latest production Builder Hub uses ${snapshot.provenance[metadataKey].package}@${expected}, ` +
          `but this project has ${installed.version}. Update and validate before initializing.`,
      );
    }
  }
}

async function assertTargetChain(publicClient, expectedChainId, rpcUrl) {
  const [actualChainId, blockNumber] = await Promise.all([
    publicClient.getChainId(),
    publicClient.getBlockNumber(),
  ]);
  if (actualChainId !== expectedChainId) {
    throw new Error(
      `RPC chain-ID mismatch: .env says ${expectedChainId}, but ${new URL(rpcUrl).host} returned ${actualChainId}.`,
    );
  }
  return blockNumber;
}

async function findInitializedEvents(publicClient, proxyAddress, initializedEvent, fromBlock, toBlock) {
  const events = [];
  let start = fromBlock;
  while (start <= toBlock) {
    const end = start + INITIALIZED_LOG_CHUNK_SIZE - 1n;
    const logs = await publicClient.getLogs({
      address: proxyAddress,
      event: initializedEvent,
      fromBlock: start,
      toBlock: end < toBlock ? end : toBlock,
    });
    events.push(...logs);
    start = end + 1n;
  }
  return events;
}

function normalizeChurnTracker(raw) {
  if (!Array.isArray(raw) || raw.length < 3) {
    throw new Error("ValidatorManager.getChurnTracker() returned an unexpected value.");
  }
  return {
    churnPeriodSeconds: Number(raw[0]),
    maximumChurnPercentage: Number(raw[1]),
    period: {
      startTime: raw[2].startTime.toString(),
      initialWeight: raw[2].initialWeight.toString(),
      totalWeight: raw[2].totalWeight.toString(),
      churnAmount: raw[2].churnAmount.toString(),
    },
  };
}

export async function buildStep7Preflight(
  publicClient,
  account,
  config,
  managerAbi = ValidatorManagerAbi,
  uiManagerAbi = managerAbi,
) {
  const proxyAddress = normalizeAddress("ValidatorManager proxy", config.proxyAddress);
  const adminAddress = normalizeAddress("Step 7 admin", config.adminAddress);
  const subnetID = encodeSubnetId(config.subnetId);
  const settings = {
    admin: adminAddress,
    subnetID,
    churnPeriodSeconds: BigInt(config.churnPeriodSeconds),
    maximumChurnPercentage: config.maximumChurnPercentage,
  };

  const sdkCalldata = encodeFunctionData({
    abi: managerAbi,
    functionName: "initialize",
    args: [settings],
  });
  const uiCalldata = encodeFunctionData({
    abi: uiManagerAbi,
    functionName: "initialize",
    args: [settings],
  });
  if (sdkCalldata !== uiCalldata) {
    throw new Error("Installed SDK initialize calldata differs from the production UI artifact.");
  }

  const [latestBlock, proxyCode, implementationSlot, balance, owner, storedSubnetID, rawChurn, validatorSetInitialized] =
    await Promise.all([
      publicClient.getBlockNumber(),
      publicClient.getBytecode({ address: proxyAddress }),
      publicClient.getStorageAt({ address: proxyAddress, slot: EIP1967_IMPLEMENTATION_SLOT }),
      publicClient.getBalance({ address: account.address }),
      publicClient.readContract({ address: proxyAddress, abi: managerAbi, functionName: "owner" }),
      publicClient.readContract({ address: proxyAddress, abi: managerAbi, functionName: "subnetID" }),
      publicClient.readContract({
        address: proxyAddress,
        abi: managerAbi,
        functionName: "getChurnTracker",
      }),
      publicClient.readContract({
        address: proxyAddress,
        abi: managerAbi,
        functionName: "isValidatorSetInitialized",
      }),
    ]);
  if (!proxyCode || proxyCode === "0x") {
    throw new Error(`ValidatorManager proxy has no runtime bytecode at ${proxyAddress}.`);
  }
  const implementationAddress = addressFromStorage(
    implementationSlot,
    "EIP-1967 implementation slot",
  );
  if (
    config.expectedImplementation &&
    implementationAddress.toLowerCase() !== config.expectedImplementation.toLowerCase()
  ) {
    throw new Error(
      `Proxy currently delegates to ${implementationAddress}; Step 6 recorded ${config.expectedImplementation}.`,
    );
  }
  const implementationCode = await publicClient.getBytecode({ address: implementationAddress });
  if (!implementationCode || implementationCode === "0x") {
    throw new Error(`ValidatorManager implementation has no bytecode at ${implementationAddress}.`);
  }

  const normalizedOwner = getAddress(owner);
  const churn = normalizeChurnTracker(rawChurn);
  const initializedEvent = uiManagerAbi.find(
    (item) => item.type === "event" && item.name === "Initialized",
  );
  if (!initializedEvent) {
    throw new Error("Production UI ValidatorManager ABI has no Initialized event.");
  }
  const initializedEvents = await findInitializedEvents(
    publicClient,
    proxyAddress,
    initializedEvent,
    config.initializedLogStartBlock,
    latestBlock,
  );

  const hasInitializedState =
    normalizedOwner.toLowerCase() !== zeroAddress ||
    storedSubnetID.toLowerCase() !== ZERO_BYTES32 ||
    churn.churnPeriodSeconds !== 0 ||
    churn.maximumChurnPercentage !== 0;
  const initialized = hasInitializedState || initializedEvents.length > 0;
  const settingsMatch =
    normalizedOwner.toLowerCase() === adminAddress.toLowerCase() &&
    storedSubnetID.toLowerCase() === subnetID.toLowerCase() &&
    churn.churnPeriodSeconds === config.churnPeriodSeconds &&
    churn.maximumChurnPercentage === config.maximumChurnPercentage;

  const baseResult = {
    proxyAddress,
    implementationAddress,
    proxyCodeBytes: (proxyCode.length - 2) / 2,
    implementationCodeBytes: (implementationCode.length - 2) / 2,
    settings,
    sdkCalldata,
    currentState: {
      owner: normalizedOwner,
      subnetID: storedSubnetID,
      churn,
      validatorSetInitialized,
      initializedEventCount: initializedEvents.length,
    },
    initialized,
    alreadyAtDesiredSettings: initialized && settingsMatch,
    balance,
    gasEstimate: null,
    gasPrice: null,
    costWithBuffer: null,
  };

  if (initialized) {
    if (settingsMatch) return baseResult;
    throw new Error(
      "ValidatorManager proxy is already initialized with different settings: " +
        `owner ${normalizedOwner}, subnetID ${storedSubnetID}, ` +
        `churn ${churn.churnPeriodSeconds}s/${churn.maximumChurnPercentage}%. ` +
        "The initializer cannot be called twice.",
    );
  }

  await publicClient.simulateContract({
    address: proxyAddress,
    abi: managerAbi,
    functionName: "initialize",
    args: [settings],
    account: account.address,
  });
  const [gasEstimate, gasPrice] = await Promise.all([
    publicClient.estimateContractGas({
      address: proxyAddress,
      abi: managerAbi,
      functionName: "initialize",
      args: [settings],
      account: account.address,
    }),
    publicClient.getGasPrice(),
  ]);
  const costWithBuffer = (gasEstimate * gasPrice * 120n) / 100n;
  if (balance < costWithBuffer) {
    throw new Error(
      `Insufficient native balance. Have ${formatEther(balance)} ${config.nativeSymbol}; ` +
        `estimated buffered requirement is ${formatEther(costWithBuffer)} ${config.nativeSymbol}.`,
    );
  }
  return { ...baseResult, gasEstimate, gasPrice, costWithBuffer };
}

function printUiSnapshot(snapshot) {
  const { selection, validatorManager, uiFlow, sdk, clientSdk } = snapshot.provenance;
  const installedClientSdk = JSON.parse(
    readFileSync(join(PROJECT_ROOT, "node_modules", "@avalanche-sdk", "client", "package.json"), "utf8"),
  );
  console.log("Resolved latest successful Builders Hub Production deployment");
  console.log(`  Commit: ${selection.commit}`);
  console.log(`  Deployment ID: ${selection.deploymentId}`);
  console.log(`  Deployment time: ${selection.deploymentCreatedAt}`);
  console.log(`  Initialize source SHA-256: ${uiFlow.initializeComponentSha256}`);
  console.log(`  ValidatorManager artifact SHA-256: ${validatorManager.fileSha256}`);
  console.log(`  Interchain SDK: ${sdk.package}@${sdk.resolvedVersion}`);
  console.log(`  Builder Hub Client SDK: ${clientSdk.package}@${clientSdk.resolvedVersion}`);
  console.log(`  Installed Client SDK: ${clientSdk.package}@${installedClientSdk.version} (client parity check disabled)`);
}

function printPreflight(config, account, chainBlock, preflight) {
  console.log("Step 7 preflight passed");
  console.log(`  Chain: ${config.chainName} (${config.chainId})`);
  console.log(`  Latest block: ${chainBlock}`);
  console.log(`  Signer (${config.signerMode}): ${account.address}`);
  console.log(`  Manager proxy: ${preflight.proxyAddress} (${config.proxyResolution.source})`);
  console.log(`  Current implementation: ${preflight.implementationAddress}`);
  console.log(`  Subnet ID (CB58): ${config.subnetId}`);
  console.log(`  Subnet ID (bytes32): ${preflight.settings.subnetID}`);
  console.log(`  New owner/admin: ${preflight.settings.admin}`);
  console.log(`  Churn period: ${preflight.settings.churnPeriodSeconds} seconds`);
  console.log(`  Maximum churn: ${preflight.settings.maximumChurnPercentage}%`);
  console.log(`  Signer balance: ${formatEther(preflight.balance)} ${config.nativeSymbol}`);
  if (preflight.alreadyAtDesiredSettings) {
    console.log("  State: already initialized with these exact settings; no transaction is necessary");
  } else {
    console.log(`  Initialization gas estimate: ${preflight.gasEstimate}`);
    console.log(
      `  Estimated cost + 20% buffer: ${formatEther(preflight.costWithBuffer)} ${config.nativeSymbol}`,
    );
    console.log("  Simulation: ValidatorManager.initialize(settings) succeeded through the proxy");
  }
}

export function stringifyRecord(record) {
  return JSON.stringify(
    record,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}

async function saveRecord(record) {
  const outputDirectory = join(PROJECT_ROOT, "deployments");
  const outputPath = join(outputDirectory, `step-7-chain-${record.network.chainId}.json`);
  const temporaryPath = `${outputPath}.tmp`;
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(temporaryPath, `${stringifyRecord(record)}\n`, { mode: 0o600 });
  await rename(temporaryPath, outputPath);
  return outputPath;
}

function redactError(error, config) {
  let message = error instanceof Error ? error.message : String(error);
  if (config.privateKey) message = message.split(config.privateKey).join("[REDACTED_PRIVATE_KEY]");
  message = message
    .split(config.rpcUrl)
    .join(`${new URL(config.rpcUrl).protocol}//${new URL(config.rpcUrl).host}/[REDACTED_RPC_PATH]`);
  return message;
}

function serializeSettings(settings) {
  return {
    admin: settings.admin,
    subnetID: settings.subnetID,
    churnPeriodSeconds: settings.churnPeriodSeconds.toString(),
    maximumChurnPercentage: settings.maximumChurnPercentage,
  };
}

async function executeInitialization(config, clients, preflight, uiSnapshot) {
  const { account, publicClient, walletClient } = clients;
  const record = {
    schemaVersion: 1,
    builderHubStep: 7,
    strictUiParity: true,
    status: "in_progress",
    createdAt: new Date().toISOString(),
    network: {
      name: config.chainName,
      chainId: config.chainId,
      rpcHost: new URL(config.rpcUrl).host,
    },
    signer: account.address,
    signerMode: config.signerMode,
    artifactSource: { builderHubUi: uiSnapshot.provenance },
    inputResolution: { proxy: config.proxyResolution },
    contracts: {
      proxy: preflight.proxyAddress,
      implementation: preflight.implementationAddress,
    },
    settings: {
      subnetIdCb58: config.subnetId,
      ...serializeSettings(preflight.settings),
    },
    preflight: {
      proxyCodeBytes: preflight.proxyCodeBytes,
      implementationCodeBytes: preflight.implementationCodeBytes,
      initializedBefore: preflight.initialized,
      alreadyAtDesiredSettings: preflight.alreadyAtDesiredSettings,
      initializedEventCount: preflight.currentState.initializedEventCount,
      calldata: preflight.sdkCalldata,
      gasEstimate: preflight.gasEstimate?.toString() ?? null,
    },
  };

  try {
    if (preflight.alreadyAtDesiredSettings) {
      record.status = "complete";
      record.completedAt = new Date().toISOString();
      record.initialization = {
        transactionBroadcast: false,
        reason: "already-initialized-with-desired-settings",
      };
      record.postcheck = {
        owner: preflight.currentState.owner,
        subnetID: preflight.currentState.subnetID,
        churn: preflight.currentState.churn,
        settingsMatch: true,
      };
      const outputPath = await saveRecord(record);
      console.log("\nStep 7 was already complete; no transaction was signed or broadcast.");
      console.log(`Step 7 record: ${outputPath}`);
      return;
    }

    await saveRecord(record);
    let txHash;
    console.log("\nCalling initializeValidatorManager through the Step 6 proxy...");
    let broadcastHash;
    const sdkWalletClient = {
      account,
      chain: clients.chain,
      writeContract: async (parameters) => {
        if (
          parameters.address.toLowerCase() !== preflight.proxyAddress.toLowerCase() ||
          parameters.functionName !== "initialize"
        ) {
          throw new Error("Interchain SDK produced an unexpected Step 7 contract call.");
        }
        broadcastHash =
          config.signerMode === "core-wallet"
            ? (await sendCoreEvmTransaction({
                env: process.env,
                chain: clients.chain,
                rpcUrl: config.rpcUrl,
                chainId: config.chainId,
                label: "Step 7 ValidatorManager.initialize",
                tx: {
                  from: account.address,
                  to: parameters.address,
                  data: encodeFunctionData({
                    abi: parameters.abi,
                    functionName: parameters.functionName,
                    args: parameters.args,
                  }),
                  ...(parameters.gas ? { gas: parameters.gas } : {}),
                  ...(parameters.accessList ? { accessList: parameters.accessList } : {}),
                },
              })).hash
            : await walletClient.writeContract(parameters);
        record.initialization = {
          transactionBroadcast: true,
          transactionHash: broadcastHash,
          status: "broadcast",
        };
        await saveRecord(record);
        console.log(`  Transaction: ${broadcastHash}`);
        return broadcastHash;
      },
    };
    const sdkPublicClient = {
      waitForTransactionReceipt: ({ hash }) =>
        publicClient.waitForTransactionReceipt({
          hash,
          confirmations: config.confirmations,
          timeout: config.receiptTimeoutMs,
        }),
    };
    const sdkResult = await initializeValidatorManager(sdkWalletClient, sdkPublicClient, {
      address: preflight.proxyAddress,
      settings: preflight.settings,
    });
    txHash = sdkResult.txHash;
    if (broadcastHash && txHash.toLowerCase() !== broadcastHash.toLowerCase()) {
      throw new Error(`SDK returned ${txHash}, but the wallet broadcast ${broadcastHash}.`);
    }
    const receipt = await publicClient.getTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") {
      throw new Error(`ValidatorManager initialization reverted (transaction ${txHash}).`);
    }

    const postcheck = await buildStep7Preflight(
      publicClient,
      account,
      config,
      ValidatorManagerAbi,
      uiSnapshot.validatorManagerArtifact.abi,
    );
    if (!postcheck.alreadyAtDesiredSettings) {
      throw new Error("Post-initialization proxy state does not match the submitted settings.");
    }
    record.initialization = {
      transactionBroadcast: true,
      transactionHash: txHash,
      status: "confirmed",
      blockNumber: receipt.blockNumber.toString(),
    };
    record.postcheck = {
      owner: postcheck.currentState.owner,
      subnetID: postcheck.currentState.subnetID,
      churn: postcheck.currentState.churn,
      validatorSetInitialized: postcheck.currentState.validatorSetInitialized,
      initializedEventCount: postcheck.currentState.initializedEventCount,
      settingsMatch: true,
    };
    record.status = "complete";
    record.completedAt = new Date().toISOString();
    const outputPath = await saveRecord(record);

    console.log(`  Confirmed in block: ${receipt.blockNumber}`);
    console.log(`  Owner/admin: ${postcheck.currentState.owner}`);
    console.log(`  Stored Subnet ID: ${postcheck.currentState.subnetID}`);
    console.log("\nBuilder Hub step 7 completed successfully.");
    console.log(`Step 7 record: ${outputPath}`);
  } catch (error) {
    record.status = record.initialization?.transactionHash
      ? "confirmation_unknown_or_failed"
      : "failed";
    record.failedAt = new Date().toISOString();
    record.error = redactError(error, config);
    const outputPath = await saveRecord(record);
    console.error(`Step 7 failure record: ${outputPath}`);
    throw error;
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    printHelp();
    return;
  }
  const unknownArgs = [...args].filter((arg) => !["--check", "--execute"].includes(arg));
  if (unknownArgs.length > 0 || (args.has("--check") && args.has("--execute"))) {
    printHelp();
    throw new Error(`Invalid arguments: ${[...args].join(" ")}`);
  }
  const execute = args.has("--execute");

  console.log("Resolving the latest successful Builders Hub Production deployment...");
  const uiSnapshot = await resolveAndPersistLatestProductionUi(SHARED_RESOURCES_ROOT, {
    githubToken: process.env.GITHUB_TOKEN?.trim() || undefined,
  });
  assertInstalledDependenciesMatchUi(uiSnapshot);
  printUiSnapshot(uiSnapshot);

  const baseConfig = loadBaseConfig();
  if (!baseConfig.subnetId) {
    throw new Error(
      `Missing STEP7_SUBNET_ID. Set the converted L1's CB58 Subnet ID in ${join(PROJECT_ROOT, ".env")}.`,
    );
  }
  const proxyResolution = resolveStep6Proxy(
    baseConfig.chainId,
    baseConfig.explicitProxyAddress,
  );
  const clients = makeClients(baseConfig);
  const config = {
    ...baseConfig,
    proxyAddress: proxyResolution.address,
    expectedImplementation: proxyResolution.expectedImplementation,
    initializedLogStartBlock: proxyResolution.initializedLogStartBlock,
    adminAddress: baseConfig.explicitAdminAddress
      ? normalizeAddress("STEP7_ADMIN_ADDRESS", baseConfig.explicitAdminAddress)
      : clients.account.address,
    proxyResolution,
  };
  const blockNumber = await assertTargetChain(
    clients.publicClient,
    config.chainId,
    config.rpcUrl,
  );
  const preflight = await buildStep7Preflight(
    clients.publicClient,
    clients.account,
    config,
    ValidatorManagerAbi,
    uiSnapshot.validatorManagerArtifact.abi,
  );
  printPreflight(config, clients.account, blockNumber, preflight);

  if (!execute) {
    console.log("\nCheck mode only: no transaction was signed or broadcast.");
    if (preflight.alreadyAtDesiredSettings) {
      console.log("The manager proxy already contains the requested initialization settings.");
    } else {
      console.log("Run `npm run deploy:step7` only after reviewing every one-time setting above.");
    }
    return;
  }

  console.log(
    preflight.alreadyAtDesiredSettings
      ? "\nEXECUTE mode selected, but the verified state is already complete."
      : "\nEXECUTE mode selected: one irreversible initialization transaction will be broadcast.",
  );
  await executeInitialization(config, clients, preflight, uiSnapshot);
}

const isEntryPoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  main().catch((error) => {
    console.error(`\nStep 7 failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
