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
  encodeDeployData,
  formatEther,
  getContractAddress,
  http,
  isHex,
  keccak256,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  deployValidatorManager,
  ICMInitializable,
  linkBytecode,
  listUnlinkedLibraries,
  ValidatorManagerAbi,
  ValidatorManagerBytecode,
} from "@avalanche-sdk/interchain/validator-manager";
import {
  loadPersistedUiSnapshot,
  resolveAndPersistLatestProductionUi,
} from "../lib/builder-hub-ui.mjs";
import {
  castSend,
  requireLedgerEvmAddress,
  signerModeFromEnv,
} from "../lib/signer-mode.mjs";
import { loadPrivateKeyFromEnvOrFile } from "../../shared-resources/lib/private-key-loader.mjs";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

loadDotenv({ path: join(PROJECT_ROOT, ".env"), quiet: true });
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);

export function loadUiValidatorMessagesArtifact() {
  return loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT).artifact;
}

function assertInstalledSdkMatchesUi(uiSnapshot) {
  const installedPackage = JSON.parse(
    readFileSync(
      join(PROJECT_ROOT, "node_modules", "@avalanche-sdk", "interchain", "package.json"),
      "utf8",
    ),
  );
  const expectedVersion = uiSnapshot.provenance.sdk.resolvedVersion;
  if (installedPackage.version !== expectedVersion) {
    throw new Error(
      `Latest production Builder Hub uses @avalanche-sdk/interchain@${expectedVersion}, ` +
        `but this project has ${installedPackage.version}. Update the dependency and revalidate before deploying.`,
    );
  }
}

function printUiSnapshot(uiSnapshot) {
  const { selection, validatorMessages, sdk, versions } = uiSnapshot.provenance;
  console.log("Resolved latest successful Builders Hub Production deployment");
  console.log(`  Commit: ${selection.commit}`);
  console.log(`  Deployment ID: ${selection.deploymentId}`);
  console.log(`  Deployment time: ${selection.deploymentCreatedAt}`);
  console.log(`  ValidatorMessages artifact SHA-256: ${validatorMessages.fileSha256}`);
  console.log(`  ValidatorMessages creation hash: ${validatorMessages.creationBytecodeKeccak256}`);
  console.log(`  Interchain SDK: ${sdk.package}@${sdk.resolvedVersion}`);
  console.log(`  ICM source commit: ${versions.icmServicesCommit}`);
}

function printHelp() {
  console.log(`
Avalanche Builder Hub step 5: deploy ValidatorMessages + ValidatorManager
Strict artifact parity: latest successful Builder Hub Production deployment

Usage:
  npm run check       Validate config and simulate gas without sending transactions
  npm run deploy      Sign locally and broadcast both L1 deployment transactions

Direct invocation:
  node scripts/deploy-step-5.mjs --check
  node scripts/deploy-step-5.mjs --execute

Set SIGNER_MODE=private-key (default) to sign from PRIVATE_KEY.
Use PRIVATE_KEY_FILE instead of PRIVATE_KEY to read the signer key from a local file.
Set SIGNER_MODE=ledger plus LEDGER_EVM_ADDRESS to sign EVM deployment transactions on a Ledger.
Ledger EVM signing defaults to the Core-style direct SDK backend; set EVM_LEDGER_BACKEND=cast to force the older Foundry cast fallback.
The production UI commit and artifacts are resolved from GitHub on every check/deploy run.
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

function loadConfig() {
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
  const signerMode = signerModeFromEnv();
  let privateKey = "";
  let signerAddress = "";
  if (signerMode === "ledger") {
    signerAddress = requireLedgerEvmAddress();
  } else {
    privateKey = loadPrivateKeyFromEnvOrFile({ baseDir: PROJECT_ROOT });
  }

  return {
    rpcUrl,
    chainId,
    signerMode,
    signerAddress,
    privateKey,
    chainName: process.env.L1_CHAIN_NAME?.trim() || `Avalanche L1 ${chainId}`,
    nativeSymbol: process.env.NATIVE_TOKEN_SYMBOL?.trim() || "L1TOKEN",
    confirmations: positiveInteger("CONFIRMATIONS", process.env.CONFIRMATIONS, "1"),
    receiptTimeoutMs: positiveInteger(
      "RECEIPT_TIMEOUT_MS",
      process.env.RECEIPT_TIMEOUT_MS,
      "180000",
    ),
  };
}

function makeClients(config) {
  const account =
    config.signerMode === "ledger"
      ? { address: config.signerAddress, type: "ledger" }
      : privateKeyToAccount(config.privateKey);
  const chain = defineChain({
    id: config.chainId,
    name: config.chainName,
    nativeCurrency: {
      name: config.nativeSymbol,
      symbol: config.nativeSymbol,
      decimals: 18,
    },
    rpcUrls: {
      default: { http: [config.rpcUrl] },
    },
  });
  const transport = http(config.rpcUrl, { retryCount: 2, timeout: 30_000 });

  return {
    account,
    chain,
    publicClient: createPublicClient({ chain, transport }),
    walletClient: config.signerMode === "ledger" ? null : createWalletClient({ account, chain, transport }),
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

export async function buildPreflight(
  publicClient,
  account,
  config,
  uiSnapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT),
) {
  const validatorMessagesAbi = uiSnapshot.artifact.abi;
  const validatorMessagesBytecode = uiSnapshot.artifact.bytecode.object;
  const [balance, nonce, gasPrice] = await Promise.all([
    publicClient.getBalance({ address: account.address }),
    publicClient.getTransactionCount({ address: account.address, blockTag: "pending" }),
    publicClient.getGasPrice(),
  ]);

  const predictedLibraryAddress = getContractAddress({
    from: account.address,
    nonce: BigInt(nonce),
  });
  const predictedManagerAddress = getContractAddress({
    from: account.address,
    nonce: BigInt(nonce + 1),
  });
  const linkedManagerBytecode = linkBytecode(
    ValidatorManagerBytecode,
    predictedLibraryAddress,
  );
  const unresolvedLibraries = listUnlinkedLibraries(linkedManagerBytecode);
  if (unresolvedLibraries.length > 0) {
    throw new Error(
      `ValidatorManager still has unresolved library links: ${unresolvedLibraries.join(", ")}`,
    );
  }

  const libraryDeployData = encodeDeployData({
    abi: validatorMessagesAbi,
    bytecode: validatorMessagesBytecode,
  });
  const managerDeployData = encodeDeployData({
    abi: ValidatorManagerAbi,
    bytecode: linkedManagerBytecode,
    args: [ICMInitializable.Allowed],
  });
  const [libraryGas, managerGas] = await Promise.all([
    publicClient.estimateGas({ account: account.address, data: libraryDeployData }),
    publicClient.estimateGas({ account: account.address, data: managerDeployData }),
  ]);

  const estimatedCost = (libraryGas + managerGas) * gasPrice;
  const costWithBuffer = (estimatedCost * 120n) / 100n;
  if (balance < costWithBuffer) {
    throw new Error(
      `Insufficient native balance. Have ${formatEther(balance)} ${config.nativeSymbol}; ` +
        `estimated buffered requirement is ${formatEther(costWithBuffer)} ${config.nativeSymbol}.`,
    );
  }

  return {
    balance,
    nonce,
    gasPrice,
    libraryGas,
    managerGas,
    estimatedCost,
    costWithBuffer,
    predictedLibraryAddress,
    predictedManagerAddress,
  };
}

function printPreflight(config, account, blockNumber, preflight) {
  console.log("Step 5 preflight passed");
  console.log(`  Chain: ${config.chainName} (${config.chainId})`);
  console.log(`  Latest block: ${blockNumber}`);
  console.log(`  Signer (${config.signerMode}): ${account.address}`);
  console.log(`  Balance: ${formatEther(preflight.balance)} ${config.nativeSymbol}`);
  console.log(`  Pending nonce: ${preflight.nonce}`);
  console.log(`  ValidatorMessages gas estimate: ${preflight.libraryGas}`);
  console.log(`  ValidatorManager gas estimate: ${preflight.managerGas}`);
  console.log(
    `  Estimated cost + 20% buffer: ${formatEther(preflight.costWithBuffer)} ${config.nativeSymbol}`,
  );
  console.log(`  Predicted ValidatorMessages: ${preflight.predictedLibraryAddress}`);
  console.log(`  Predicted ValidatorManager: ${preflight.predictedManagerAddress}`);
}

function expectedUiValidatorMessagesRuntime(artifact, address) {
  const runtimeTemplate = artifact.deployedBytecode.object;
  const expectedPrefix = `0x73${"0".repeat(40)}`;
  if (!runtimeTemplate.startsWith(expectedPrefix)) {
    throw new Error("Pinned Builder Hub library runtime template has an unexpected prefix.");
  }
  return `0x73${address.slice(2).toLowerCase()}${runtimeTemplate.slice(44)}`;
}

async function assertSuccessfulDeployment(
  publicClient,
  receipt,
  label,
  expectedRuntimeForAddress,
) {
  if (receipt.status !== "success") {
    throw new Error(`${label} deployment reverted (transaction ${receipt.transactionHash}).`);
  }
  if (!receipt.contractAddress) {
    throw new Error(`${label} deployment receipt did not contain a contract address.`);
  }
  const bytecode = await publicClient.getBytecode({ address: receipt.contractAddress });
  if (!bytecode || bytecode === "0x") {
    throw new Error(`${label} has no runtime bytecode at ${receipt.contractAddress}.`);
  }
  if (expectedRuntimeForAddress) {
    const expectedRuntime = expectedRuntimeForAddress(receipt.contractAddress);
    if (bytecode.toLowerCase() !== expectedRuntime.toLowerCase()) {
      throw new Error(
        `${label} runtime does not match the pinned Builder Hub UI artifact: ` +
          `actual ${keccak256(bytecode)}, expected ${keccak256(expectedRuntime)}.`,
      );
    }
  }
  return receipt.contractAddress;
}

async function saveRecord(record) {
  const outputDirectory = join(PROJECT_ROOT, "deployments");
  const outputPath = join(outputDirectory, `step-5-chain-${record.network.chainId}.json`);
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

async function executeDeployment(config, clients, preflight, uiSnapshot) {
  const { account, chain, publicClient, walletClient } = clients;
  const validatorMessagesAbi = uiSnapshot.artifact.abi;
  const validatorMessagesBytecode = uiSnapshot.artifact.bytecode.object;
  const validatorMessagesProvenance = uiSnapshot.provenance.validatorMessages;
  const expectedLibraryRuntime = (address) =>
    expectedUiValidatorMessagesRuntime(uiSnapshot.artifact, address);
  const record = {
    schemaVersion: 3,
    builderHubStep: 5,
    strictUiParity: true,
    status: "in_progress",
    createdAt: new Date().toISOString(),
    network: {
      name: config.chainName,
      chainId: config.chainId,
      rpcHost: new URL(config.rpcUrl).host,
    },
    deployer: account.address,
    signerMode: config.signerMode,
    artifactSource: {
      builderHubUi: uiSnapshot.provenance,
      validatorManager: {
        package: `${uiSnapshot.provenance.sdk.package}@${uiSnapshot.provenance.sdk.resolvedVersion}`,
        deploymentHelper: "deployValidatorManager",
        icmInitializable: "Allowed (0)",
      },
    },
    preflight: {
      startingNonce: preflight.nonce,
      validatorMessagesGasEstimate: preflight.libraryGas.toString(),
      validatorManagerGasEstimate: preflight.managerGas.toString(),
      predictedValidatorMessagesAddress: preflight.predictedLibraryAddress,
      predictedValidatorManagerAddress: preflight.predictedManagerAddress,
    },
    contracts: {},
  };
  let managerDeploymentDataHash;

  try {
    console.log("\n[1/2] Deploying ValidatorMessages library...");
    const libraryDeployData = encodeDeployData({
      abi: validatorMessagesAbi,
      bytecode: validatorMessagesBytecode,
    });
    const libraryTxHash =
      config.signerMode === "ledger"
        ? (
            await castSend({
              rpcUrl: config.rpcUrl,
              chainId: config.chainId,
              from: account.address,
              calldata: libraryDeployData,
              create: true,
              gasLimit: ((preflight.libraryGas * 120n) / 100n).toString(),
            })
          ).hash
        : await walletClient.deployContract({
            abi: validatorMessagesAbi,
            bytecode: validatorMessagesBytecode,
            account,
            chain,
          });
    console.log(`  Transaction: ${libraryTxHash}`);
    const libraryReceipt = await publicClient.waitForTransactionReceipt({
      hash: libraryTxHash,
      confirmations: config.confirmations,
      timeout: config.receiptTimeoutMs,
    });
    const libraryAddress = await assertSuccessfulDeployment(
      publicClient,
      libraryReceipt,
      "ValidatorMessages",
      expectedLibraryRuntime,
    );
    record.contracts.validatorMessages = {
      address: libraryAddress,
      transactionHash: libraryTxHash,
      blockNumber: libraryReceipt.blockNumber.toString(),
      creationBytecodeKeccak256: validatorMessagesProvenance.creationBytecodeKeccak256,
      runtimeBytecodeKeccak256: keccak256(expectedLibraryRuntime(libraryAddress)),
      strictUiArtifactMatch: true,
    };
    await saveRecord(record);
    console.log(`  Deployed: ${libraryAddress}`);

    console.log("\n[2/2] Linking and deploying ValidatorManager(Allowed)...");
    let managerTxHash;
    let managerResult = null;
    if (config.signerMode === "ledger") {
      const linkedManagerBytecode = linkBytecode(ValidatorManagerBytecode, libraryAddress);
      const managerDeployData = encodeDeployData({
        abi: ValidatorManagerAbi,
        bytecode: linkedManagerBytecode,
        args: [ICMInitializable.Allowed],
      });
      managerDeploymentDataHash = keccak256(managerDeployData);
      managerTxHash = (
        await castSend({
          rpcUrl: config.rpcUrl,
          chainId: config.chainId,
          from: account.address,
          calldata: managerDeployData,
          create: true,
          gasLimit: ((preflight.managerGas * 120n) / 100n).toString(),
        })
      ).hash;
      record.contracts.validatorManager = {
        transactionHash: managerTxHash,
        linkedValidatorMessagesAddress: libraryAddress,
        constructorArgument: 0,
        deploymentDataKeccak256: managerDeploymentDataHash,
        submissionBackend: "foundry-cast-ledger",
        status: "broadcast",
      };
      await saveRecord(record);
      console.log(`  Transaction: ${managerTxHash}`);
    } else {
      const sdkReceiptClient = {
        waitForTransactionReceipt: ({ hash }) =>
          publicClient.waitForTransactionReceipt({
            hash,
            confirmations: config.confirmations,
            timeout: config.receiptTimeoutMs,
          }),
      };
      const sdkWalletClient = {
        account: walletClient.account,
        chain: walletClient.chain,
        deployContract: async (parameters) => {
          const deploymentData = encodeDeployData({
            abi: parameters.abi,
            bytecode: parameters.bytecode,
            args: parameters.args,
          });
          managerDeploymentDataHash = keccak256(deploymentData);
          const transactionHash = await walletClient.deployContract(parameters);
          record.contracts.validatorManager = {
            transactionHash,
            linkedValidatorMessagesAddress: libraryAddress,
            constructorArgument: 0,
            deploymentDataKeccak256: managerDeploymentDataHash,
            status: "broadcast",
          };
          await saveRecord(record);
          console.log(`  Transaction: ${transactionHash}`);
          return transactionHash;
        },
      };
      managerResult = await deployValidatorManager(sdkWalletClient, sdkReceiptClient, {
        icmInitializable: ICMInitializable.Allowed,
        validatorMessagesAddress: libraryAddress,
      });
      managerTxHash = managerResult.deployTxHash;
    }
    const managerReceipt = await publicClient.getTransactionReceipt({ hash: managerTxHash });
    const managerAddress = await assertSuccessfulDeployment(
      publicClient,
      managerReceipt,
      "ValidatorManager",
    );
    if (managerResult && managerAddress.toLowerCase() !== managerResult.address.toLowerCase()) {
      throw new Error(
        `SDK returned ${managerResult.address}, but the receipt returned ${managerAddress}.`,
      );
    }
    if (managerResult && managerResult.libraryAddress.toLowerCase() !== libraryAddress.toLowerCase()) {
      throw new Error(
        `SDK linked unexpected library ${managerResult.libraryAddress}; expected ${libraryAddress}.`,
      );
    }
    record.contracts.validatorManager = {
      address: managerAddress,
      transactionHash: managerTxHash,
      blockNumber: managerReceipt.blockNumber.toString(),
      linkedValidatorMessagesAddress: libraryAddress,
      constructorArgument: 0,
      deploymentDataKeccak256: managerDeploymentDataHash,
      strictUiSdkPath: config.signerMode !== "ledger",
      submissionBackend: config.signerMode === "ledger" ? "foundry-cast-ledger" : "viem-sdk-helper",
    };
    record.status = "complete";
    record.completedAt = new Date().toISOString();
    const outputPath = await saveRecord(record);

    console.log(`  Deployed: ${managerAddress}`);
    console.log("\nBuilder Hub step 5 completed successfully.");
    console.log(`Deployment record: ${outputPath}`);
  } catch (error) {
    record.status = "failed";
    record.failedAt = new Date().toISOString();
    record.error = redactError(error, config);
    const outputPath = await saveRecord(record);
    console.error(`Partial/failure record: ${outputPath}`);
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
  assertInstalledSdkMatchesUi(uiSnapshot);
  printUiSnapshot(uiSnapshot);

  const config = loadConfig();
  const clients = makeClients(config);
  const blockNumber = await assertTargetChain(
    clients.publicClient,
    config.chainId,
    config.rpcUrl,
  );
  const preflight = await buildPreflight(
    clients.publicClient,
    clients.account,
    config,
    uiSnapshot,
  );
  printPreflight(config, clients.account, blockNumber, preflight);

  if (!execute) {
    console.log("\nCheck mode only: no transaction was signed or broadcast.");
    console.log("Run `npm run deploy` when the values above are correct.");
    return;
  }

  console.log("\nEXECUTE mode selected: two deployment transactions will be broadcast.");
  await executeDeployment(config, clients, preflight, uiSnapshot);
}

const isEntryPoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  main().catch((error) => {
    console.error(`\nStep 5 failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
