#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  BUILDER_GENESIS_PROXY_ADDRESS,
  EIP1967_ADMIN_SLOT,
  resolveAndPersistLatestProductionUi,
} from "../lib/builder-hub-ui.mjs";
import { loadPrivateKeyFromEnvOrFile } from "../../shared-resources/lib/private-key-loader.mjs";
import { sendCoreEvmTransaction } from "../../shared-resources/lib/core-wallet-bridge.mjs";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ZERO_STORAGE_VALUE = `0x${"0".repeat(64)}`;
export const EIP1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

loadDotenv({ path: join(PROJECT_ROOT, ".env"), quiet: true });
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);

function printHelp() {
  console.log(`
Avalanche Builder Hub step 6: upgrade the existing ValidatorManager proxy
Strict UI path: OpenZeppelin 4.9 ProxyAdmin.upgrade(proxy, implementation)

Usage:
  npm run check:step6       Resolve inputs and simulate the upgrade without sending it
  npm run deploy:step6      Sign locally, broadcast one upgrade transaction, and verify it

Direct invocation:
  node scripts/upgrade-proxy-step-6.mjs --check
  node scripts/upgrade-proxy-step-6.mjs --execute

Required .env values:
  L1_RPC_URL, L1_CHAIN_ID

Signer values:
  SIGNER_MODE=private-key (default) or core-wallet.
  For Core Wallet mode set CORE_WALLET_ADDRESS and approve the upgrade in the local browser UI.
  PRIVATE_KEY_FILE can be used instead of PRIVATE_KEY to read the key from a local file.
  PRIVATE_KEY can also be set directly in .env.

Optional Step 6 values:
  STEP6_PROXY_ADDRESS            Explicit proxy; defaults to Glacier or 0xfacade...0000
  STEP6_IMPLEMENTATION_ADDRESS   Explicit implementation; defaults to the Step 5 record
  STEP6_SUBNET_ID                Resolve/verify the conversion-registered proxy via Glacier
  STEP6_AVALANCHE_NETWORK        Glacier lookup preference: testnet (default) or mainnet

The latest successful Builder Hub Production commit and exact ProxyAdmin artifact
are resolved from GitHub on every run. Check mode never signs or broadcasts a transaction.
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

function signerMode() {
  const value = (process.env.EVM_SIGNER_MODE || process.env.SIGNER_MODE || "private-key").trim().toLowerCase();
  if (!["private-key", "core-wallet"].includes(value)) throw new Error("SIGNER_MODE must be private-key or core-wallet.");
  return value;
}

function normalizeAddress(name, value) {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new Error(`${name} must be a valid EVM address; received ${String(value)}.`);
  }
  return getAddress(value);
}

export function addressFromStorageSlot(value, label = "EIP-1967 slot") {
  if (!value || value.toLowerCase() === ZERO_STORAGE_VALUE) {
    throw new Error(`${label} is zero.`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${label} did not return a 32-byte storage value.`);
  }
  return normalizeAddress(label, `0x${value.slice(-40)}`);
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

  const glacierNetwork = process.env.STEP6_AVALANCHE_NETWORK?.trim() || "testnet";
  if (!["testnet", "mainnet"].includes(glacierNetwork)) {
    throw new Error("STEP6_AVALANCHE_NETWORK must be testnet or mainnet.");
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
    explicitProxyAddress: process.env.STEP6_PROXY_ADDRESS?.trim() || undefined,
    explicitImplementationAddress:
      process.env.STEP6_IMPLEMENTATION_ADDRESS?.trim() || undefined,
    subnetId: process.env.STEP6_SUBNET_ID?.trim() || undefined,
    glacierNetwork,
  };
}

export function resolveStep5Implementation(
  chainId,
  explicitAddress,
  projectRoot = PROJECT_ROOT,
) {
  if (explicitAddress) {
    return {
      address: normalizeAddress("STEP6_IMPLEMENTATION_ADDRESS", explicitAddress),
      source: "STEP6_IMPLEMENTATION_ADDRESS",
      recordPath: null,
    };
  }

  const recordPath = join(projectRoot, "deployments", `step-5-chain-${chainId}.json`);
  let record;
  try {
    record = JSON.parse(readFileSync(recordPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read the Step 5 deployment record ${recordPath}. ` +
        "Complete Step 5 or set STEP6_IMPLEMENTATION_ADDRESS explicitly.",
      { cause: error },
    );
  }
  if (
    record.builderHubStep !== 5 ||
    record.status !== "complete" ||
    record.strictUiParity !== true ||
    record.network?.chainId !== chainId
  ) {
    throw new Error(
      `Step 5 record ${recordPath} is not a complete strict-UI deployment for chain ${chainId}.`,
    );
  }

  return {
    address: normalizeAddress(
      "Step 5 ValidatorManager implementation",
      record.contracts?.validatorManager?.address,
    ),
    source: "step-5-deployment-record",
    recordPath,
  };
}

async function fetchSubnetInfo(network, subnetId) {
  const url = `https://glacier-api.avax.network/v1/networks/${network}/subnets/${encodeURIComponent(subnetId)}`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "Cache-Control": "no-cache, no-store, must-revalidate",
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`Glacier returned HTTP ${response.status} for ${network}.`);
  }
  return response.json();
}

export async function resolveProxyAddress({
  explicitAddress,
  subnetId,
  preferredNetwork = "testnet",
}) {
  const explicit = explicitAddress
    ? normalizeAddress("STEP6_PROXY_ADDRESS", explicitAddress)
    : undefined;

  if (!subnetId) {
    return {
      address: explicit ?? normalizeAddress("Builder genesis proxy", BUILDER_GENESIS_PROXY_ADDRESS),
      source: explicit ? "STEP6_PROXY_ADDRESS" : "builder-genesis-default",
      glacier: null,
    };
  }

  const networks = [preferredNetwork, preferredNetwork === "testnet" ? "mainnet" : "testnet"];
  let subnetInfo;
  let resolvedNetwork;
  let lastError;
  for (const network of networks) {
    try {
      subnetInfo = await fetchSubnetInfo(network, subnetId);
      resolvedNetwork = network;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!subnetInfo) {
    throw new Error(`Glacier could not resolve subnet ${subnetId} on testnet or mainnet.`, {
      cause: lastError,
    });
  }

  const metadataAddress = normalizeAddress(
    "Glacier l1ValidatorManagerDetails.contractAddress",
    subnetInfo.l1ValidatorManagerDetails?.contractAddress,
  );
  if (explicit && explicit.toLowerCase() !== metadataAddress.toLowerCase()) {
    throw new Error(
      `STEP6_PROXY_ADDRESS ${explicit} conflicts with Glacier's conversion-registered address ${metadataAddress}.`,
    );
  }

  return {
    address: metadataAddress,
    source: "glacier-l1-validator-manager-details",
    glacier: { network: resolvedNetwork, subnetId },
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

function assertCode(label, address, bytecode) {
  if (!bytecode || bytecode === "0x") {
    throw new Error(`${label} has no runtime bytecode at ${address}.`);
  }
}

export async function buildStep6Preflight(
  publicClient,
  account,
  config,
  proxyAdminAbi,
) {
  const proxyAddress = normalizeAddress("proxy address", config.proxyAddress);
  const implementationAddress = normalizeAddress(
    "ValidatorManager implementation address",
    config.implementationAddress,
  );
  if (proxyAddress.toLowerCase() === implementationAddress.toLowerCase()) {
    throw new Error("Proxy and implementation addresses must be different.");
  }

  const [proxyCode, implementationCode, adminSlotValue, implementationSlotValue, balance] =
    await Promise.all([
      publicClient.getBytecode({ address: proxyAddress }),
      publicClient.getBytecode({ address: implementationAddress }),
      publicClient.getStorageAt({ address: proxyAddress, slot: EIP1967_ADMIN_SLOT }),
      publicClient.getStorageAt({ address: proxyAddress, slot: EIP1967_IMPLEMENTATION_SLOT }),
      publicClient.getBalance({ address: account.address }),
    ]);
  assertCode("Proxy", proxyAddress, proxyCode);
  assertCode("Desired implementation", implementationAddress, implementationCode);

  const proxyAdminAddress = addressFromStorageSlot(adminSlotValue, "EIP-1967 admin slot");
  const implementationFromSlot = addressFromStorageSlot(
    implementationSlotValue,
    "EIP-1967 implementation slot",
  );
  const proxyAdminCode = await publicClient.getBytecode({ address: proxyAdminAddress });
  assertCode("ProxyAdmin", proxyAdminAddress, proxyAdminCode);

  const [proxyAdminOwner, proxyAdminReportedAdmin, currentImplementation] = await Promise.all([
    publicClient.readContract({
      address: proxyAdminAddress,
      abi: proxyAdminAbi,
      functionName: "owner",
    }),
    publicClient.readContract({
      address: proxyAdminAddress,
      abi: proxyAdminAbi,
      functionName: "getProxyAdmin",
      args: [proxyAddress],
    }),
    publicClient.readContract({
      address: proxyAdminAddress,
      abi: proxyAdminAbi,
      functionName: "getProxyImplementation",
      args: [proxyAddress],
    }),
  ]);

  const normalizedOwner = normalizeAddress("ProxyAdmin owner", proxyAdminOwner);
  const normalizedReportedAdmin = normalizeAddress(
    "ProxyAdmin.getProxyAdmin result",
    proxyAdminReportedAdmin,
  );
  const normalizedCurrentImplementation = normalizeAddress(
    "ProxyAdmin.getProxyImplementation result",
    currentImplementation,
  );
  if (normalizedReportedAdmin.toLowerCase() !== proxyAdminAddress.toLowerCase()) {
    throw new Error(
      `ProxyAdmin reports proxy admin ${normalizedReportedAdmin}, but the EIP-1967 slot contains ${proxyAdminAddress}.`,
    );
  }
  if (normalizedCurrentImplementation.toLowerCase() !== implementationFromSlot.toLowerCase()) {
    throw new Error(
      `ProxyAdmin reports implementation ${normalizedCurrentImplementation}, but the EIP-1967 slot contains ${implementationFromSlot}.`,
    );
  }

  const alreadyAtDesiredImplementation =
    normalizedCurrentImplementation.toLowerCase() === implementationAddress.toLowerCase();
  const result = {
    proxyAddress,
    proxyCodeBytes: (proxyCode.length - 2) / 2,
    implementationAddress,
    implementationCodeBytes: (implementationCode.length - 2) / 2,
    proxyAdminAddress,
    proxyAdminCodeBytes: (proxyAdminCode.length - 2) / 2,
    proxyAdminOwner: normalizedOwner,
    currentImplementation: normalizedCurrentImplementation,
    balance,
    alreadyAtDesiredImplementation,
    gasPrice: null,
    gasEstimate: null,
    costWithBuffer: null,
  };
  if (alreadyAtDesiredImplementation) return result;

  if (normalizedOwner.toLowerCase() !== account.address.toLowerCase()) {
    throw new Error(
      `Configured signer ${account.address} is not ProxyAdmin owner ${normalizedOwner}; the upgrade is not authorized.`,
    );
  }

  await publicClient.simulateContract({
    address: proxyAdminAddress,
    abi: proxyAdminAbi,
    functionName: "upgrade",
    args: [proxyAddress, implementationAddress],
    account: account.address,
  });
  const [gasEstimate, gasPrice] = await Promise.all([
    publicClient.estimateContractGas({
      address: proxyAdminAddress,
      abi: proxyAdminAbi,
      functionName: "upgrade",
      args: [proxyAddress, implementationAddress],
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

  return { ...result, gasPrice, gasEstimate, costWithBuffer };
}

function printUiSnapshot(snapshot) {
  const { selection, proxyAdmin, uiFlow } = snapshot.provenance;
  console.log("Resolved latest successful Builders Hub Production deployment");
  console.log(`  Commit: ${selection.commit}`);
  console.log(`  Deployment ID: ${selection.deploymentId}`);
  console.log(`  Deployment time: ${selection.deploymentCreatedAt}`);
  console.log(`  ProxySetup source SHA-256: ${uiFlow.proxySetupComponentSha256}`);
  console.log(`  ProxyAdmin artifact SHA-256: ${proxyAdmin.fileSha256}`);
}

function printPreflight(config, account, blockNumber, preflight) {
  console.log("Step 6 preflight passed");
  console.log(`  Chain: ${config.chainName} (${config.chainId})`);
  console.log(`  Latest block: ${blockNumber}`);
  console.log(`  Signer (${config.signerMode}): ${account.address}`);
  console.log(`  Proxy: ${preflight.proxyAddress} (${config.proxyResolution.source})`);
  console.log(`  ProxyAdmin: ${preflight.proxyAdminAddress}`);
  console.log(`  ProxyAdmin owner: ${preflight.proxyAdminOwner}`);
  console.log(`  Current implementation: ${preflight.currentImplementation}`);
  console.log(
    `  Desired implementation: ${preflight.implementationAddress} (${config.implementationResolution.source})`,
  );
  console.log(`  Signer balance: ${formatEther(preflight.balance)} ${config.nativeSymbol}`);
  if (preflight.alreadyAtDesiredImplementation) {
    console.log("  State: already upgraded; no transaction is necessary");
  } else {
    console.log(`  Upgrade gas estimate: ${preflight.gasEstimate}`);
    console.log(
      `  Estimated cost + 20% buffer: ${formatEther(preflight.costWithBuffer)} ${config.nativeSymbol}`,
    );
    console.log("  Simulation: ProxyAdmin.upgrade(...) succeeded");
  }
}

async function saveRecord(record) {
  const outputDirectory = join(PROJECT_ROOT, "deployments");
  const outputPath = join(outputDirectory, `step-6-chain-${record.network.chainId}.json`);
  const temporaryPath = `${outputPath}.tmp`;
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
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

async function executeUpgrade(config, clients, preflight, uiSnapshot) {
  const { account, chain, publicClient, walletClient } = clients;
  const proxyAdminAbi = uiSnapshot.proxyAdminArtifact.abi;
  const record = {
    schemaVersion: 1,
    builderHubStep: 6,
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
    inputResolution: {
      proxy: config.proxyResolution,
      implementation: config.implementationResolution,
    },
    contracts: {
      proxy: preflight.proxyAddress,
      proxyAdmin: preflight.proxyAdminAddress,
      proxyAdminOwner: preflight.proxyAdminOwner,
      previousImplementation: preflight.currentImplementation,
      desiredImplementation: preflight.implementationAddress,
    },
    preflight: {
      proxyCodeBytes: preflight.proxyCodeBytes,
      proxyAdminCodeBytes: preflight.proxyAdminCodeBytes,
      implementationCodeBytes: preflight.implementationCodeBytes,
      alreadyAtDesiredImplementation: preflight.alreadyAtDesiredImplementation,
      gasEstimate: preflight.gasEstimate?.toString() ?? null,
    },
  };

  try {
    if (preflight.alreadyAtDesiredImplementation) {
      record.status = "complete";
      record.completedAt = new Date().toISOString();
      record.upgrade = { transactionBroadcast: false, reason: "already-at-desired-implementation" };
      record.postcheck = { implementation: preflight.currentImplementation, matchesDesired: true };
      const outputPath = await saveRecord(record);
      console.log("\nStep 6 was already complete; no transaction was signed or broadcast.");
      console.log(`Step 6 record: ${outputPath}`);
      return;
    }

    await saveRecord(record);
    console.log("\nBroadcasting ProxyAdmin.upgrade(proxy, implementation)...");
    const transactionHash =
      config.signerMode === "core-wallet"
        ? (await sendCoreEvmTransaction({
            env: process.env,
            chain,
            rpcUrl: config.rpcUrl,
            chainId: config.chainId,
            label: "Step 6 ProxyAdmin.upgrade",
            tx: {
              from: account.address,
              to: preflight.proxyAdminAddress,
              data: encodeFunctionData({
                abi: proxyAdminAbi,
                functionName: "upgrade",
                args: [preflight.proxyAddress, preflight.implementationAddress],
              }),
              ...(preflight.gasEstimate ? { gas: preflight.gasEstimate } : {}),
            },
          })).hash
        : await walletClient.writeContract({
            address: preflight.proxyAdminAddress,
            abi: proxyAdminAbi,
            functionName: "upgrade",
            args: [preflight.proxyAddress, preflight.implementationAddress],
            chain,
            account,
          });
    record.upgrade = { transactionBroadcast: true, transactionHash, status: "broadcast" };
    await saveRecord(record);
    console.log(`  Transaction: ${transactionHash}`);

    const receipt = await publicClient.waitForTransactionReceipt({
      hash: transactionHash,
      confirmations: config.confirmations,
      timeout: config.receiptTimeoutMs,
    });
    if (receipt.status !== "success") {
      throw new Error(`Proxy upgrade reverted (transaction ${transactionHash}).`);
    }

    const postcheck = await buildStep6Preflight(
      publicClient,
      account,
      config,
      proxyAdminAbi,
    );
    if (!postcheck.alreadyAtDesiredImplementation) {
      throw new Error(
        `Post-upgrade implementation is ${postcheck.currentImplementation}; expected ${postcheck.implementationAddress}.`,
      );
    }
    record.upgrade = {
      transactionBroadcast: true,
      transactionHash,
      status: "confirmed",
      blockNumber: receipt.blockNumber.toString(),
    };
    record.postcheck = {
      proxy: postcheck.proxyAddress,
      proxyAdmin: postcheck.proxyAdminAddress,
      implementation: postcheck.currentImplementation,
      matchesDesired: true,
      proxyCodePresent: true,
      implementationCodePresent: true,
    };
    record.status = "complete";
    record.completedAt = new Date().toISOString();
    const outputPath = await saveRecord(record);

    console.log(`  Confirmed in block: ${receipt.blockNumber}`);
    console.log(`  Proxy now delegates to: ${postcheck.currentImplementation}`);
    console.log("\nBuilder Hub step 6 completed successfully.");
    console.log(`Step 6 record: ${outputPath}`);
  } catch (error) {
    record.status = record.upgrade?.transactionHash ? "confirmation_unknown_or_failed" : "failed";
    record.failedAt = new Date().toISOString();
    record.error = redactError(error, config);
    const outputPath = await saveRecord(record);
    console.error(`Step 6 failure record: ${outputPath}`);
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
  printUiSnapshot(uiSnapshot);

  const baseConfig = loadBaseConfig();
  const [proxyResolution, implementationResolution] = await Promise.all([
    resolveProxyAddress({
      explicitAddress: baseConfig.explicitProxyAddress,
      subnetId: baseConfig.subnetId,
      preferredNetwork: baseConfig.glacierNetwork,
    }),
    Promise.resolve(
      resolveStep5Implementation(
        baseConfig.chainId,
        baseConfig.explicitImplementationAddress,
      ),
    ),
  ]);
  const config = {
    ...baseConfig,
    proxyAddress: proxyResolution.address,
    implementationAddress: implementationResolution.address,
    proxyResolution,
    implementationResolution,
  };
  const clients = makeClients(config);
  const blockNumber = await assertTargetChain(
    clients.publicClient,
    config.chainId,
    config.rpcUrl,
  );
  const preflight = await buildStep6Preflight(
    clients.publicClient,
    clients.account,
    config,
    uiSnapshot.proxyAdminArtifact.abi,
  );
  printPreflight(config, clients.account, blockNumber, preflight);

  if (!execute) {
    console.log("\nCheck mode only: no transaction was signed or broadcast.");
    if (preflight.alreadyAtDesiredImplementation) {
      console.log("The proxy already points to the requested implementation.");
    } else {
      console.log("Run `npm run deploy:step6` when the values above are correct.");
    }
    return;
  }

  console.log(
    preflight.alreadyAtDesiredImplementation
      ? "\nEXECUTE mode selected, but the verified state is already complete."
      : "\nEXECUTE mode selected: one proxy-upgrade transaction will be broadcast.",
  );
  await executeUpgrade(config, clients, preflight, uiSnapshot);
}

const isEntryPoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  main().catch((error) => {
    console.error(`\nStep 6 failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
