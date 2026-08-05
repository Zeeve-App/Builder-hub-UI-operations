#!/usr/bin/env node

/*
 * Local-validator Step 8 variant.
 *
 * Why this copy exists:
 * The generic Step 8 script intentionally mirrors Builder Hub's normal local
 * signature-aggregator flow. On this machine, the Fuji validator is running
 * locally and listens on 127.0.0.1:9670, but it advertises a public/NAT address
 * that the local signature-aggregator could not route back to. The aggregator
 * therefore saw the L1 validator set weight but connected to 0 stake.
 *
 * This variant leaves the official signature-aggregator binary untouched and
 * only changes the runtime config passed to it: it can add a
 * manually-tracked-peers entry such as NodeID-...@127.0.0.1:9670. If no manual
 * peer is supplied, it derives one from STEP8_VALIDATOR_API_URL by reading
 * info.getNodeID and info.getNodeIP, then replacing the advertised host with
 * the local validator API host when that API host is localhost/127.0.0.1.
 *
 * Use this variant only for local/NAT validator signature collection. Keep
 * scripts/initialize-validator-set-step-8.mjs as the generic Step 8 path.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CB58ToHex } from "@avalanche-sdk/client/utils";
import {
  extractSubnetToL1ConversionDataFromPChainTx,
  ValidatorManagerAbi,
} from "@avalanche-sdk/interchain/validator-manager";
import {
  newConversionData,
  packWarpIntoAccessList,
  parseWarpMessage,
  WarpUnsignedMessage,
} from "@avalanche-sdk/interchain/warp";
import { config as loadDotenv } from "dotenv";
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  formatEther,
  getAddress,
  hexToBytes,
  http,
  isAddress,
  isHex,
  parseEventLogs,
  parseGwei,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  aggregatorPeerSelectionLogLines,
  selectAggregatorPeersForSubnet,
} from "../lib/aggregator-peer-discovery.mjs";
import { resolveAndPersistLatestProductionUi } from "../lib/builder-hub-ui.mjs";
import {
  buildCastSignerCommandLines,
  ledgerDerivationPath,
  requireLedgerEvmAddress,
  signerModeFromEnv,
} from "../lib/signer-mode.mjs";
import { sendLedgerEvmTransaction } from "../../shared-resources/lib/ledger-evm-signer.mjs";
import { loadPrivateKeyFromEnvOrFile } from "../../shared-resources/lib/private-key-loader.mjs";
import {
  aggregateLocalSignatures,
  ensureSignatureAggregatorBinary,
  resolveSignatureAggregatorReleaseTag,
  startLocalSignatureAggregator,
} from "../lib/signature-aggregator.mjs";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ZERO_BYTES32 = `0x${"0".repeat(64)}`;
const UINT64_MAX = (1n << 64n) - 1n;
const ACTIVE_VALIDATOR_STATUS = 2;
export const BUILDER_PRIVATE_KEY_GAS_LIMIT = 2_000_000n;
export const MARCH_2026_KNOWN_GOOD = Object.freeze({
  firstVerifiedCommit: "8d6d71e095944fffc5a3a0c5424b9c71c7d0a6f7",
  lastVerifiedCommit: "52c52c8143249c46308a63a06919ffb60d79285c",
  period: "2026-03-03 through 2026-03-12",
  initValidatorSetSourceSha256:
    "94d9d61ec92449d182f1522a38ec09f4cadbb23400a5b50a75357066585a8572",
  validatorManagerArtifactSha256:
    "baede60d3c5a21274ac383138b3cc835564ad0cd84f362ed8c0acf8787e3e7af",
  validatorMessagesArtifactSha256:
    "a6f1ff78eb0c08bc05364607d8f4151beb50bc09fc06cd3b7269fe0449f948f7",
  submissionPath: "direct-walletClient-writeContract",
  gasLimit: BUILDER_PRIVATE_KEY_GAS_LIMIT,
});
const NETWORKS = {
  fuji: {
    avalancheNetworkId: 5,
    avalancheApiBaseUrl: "https://api.avax-test.network",
    pChainRpcUrl: "https://api.avax-test.network/ext/bc/P",
    glacierSubnetNetwork: "testnet",
    glacierBlockchainNetwork: "fuji",
  },
  mainnet: {
    avalancheNetworkId: 1,
    avalancheApiBaseUrl: "https://api.avax.network",
    pChainRpcUrl: "https://api.avax.network/ext/bc/P",
    glacierSubnetNetwork: "mainnet",
    glacierBlockchainNetwork: "mainnet",
  },
};

loadDotenv({ path: join(PROJECT_ROOT, ".env"), quiet: true });
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);
const DEFAULT_SIGNATURE_AGGREGATOR_RELEASE_TAG = "signature-aggregator-v0.5.4";

function signatureAggregatorReleaseTagFromEnv() {
  // Default remains pinned to the Builder Hub/UI-compatible 0.5.4 release.
  // Some Fuji validator deployments require the Fuji-targeted 0.6.0 aggregator
  // prerelease to establish the validator AppRequest connection; allow an
  // explicit .env override for that case instead of hard-coding a network peer.
  return process.env.STEP8_SIGNATURE_AGGREGATOR_RELEASE_TAG?.trim() || DEFAULT_SIGNATURE_AGGREGATOR_RELEASE_TAG;
}

function printHelp() {
  console.log(`
Avalanche Builder Hub step 8: local-validator/NAT aggregator variant
Strict UI transaction path: initializeValidatorSet(conversionData, 0) with Warp access list

Usage:
  npm run check:step8:local-validator
                            Download/verify the latest local aggregator, collect signatures,
                            and simulate Step 8; sends no EVM transaction
  npm run generate:step8:local-validator
                            Perform the same check and print Builder Hub's exact cast command
  npm run deploy:step8:local-validator
                            Repeat all checks, then sign and broadcast the one-time L1 call

Direct invocation:
  node scripts/initialize-validator-set-step-8-local-validator.mjs --check
  node scripts/initialize-validator-set-step-8-local-validator.mjs --print-cast
  node scripts/initialize-validator-set-step-8-local-validator.mjs --execute

Required existing .env values:
  L1_RPC_URL, L1_CHAIN_ID

Signer values:
  SIGNER_MODE=private-key (default) uses PRIVATE_KEY.
  PRIVATE_KEY_FILE can be used instead of PRIVATE_KEY to read the key from a local file.
  SIGNER_MODE=ledger uses LEDGER_EVM_ADDRESS and defaults to STEP8_SUBMISSION_BACKEND=ledger-direct.

Normally required for Step 8:
  STEP8_AVALANCHE_NETWORK        fuji (default) or mainnet

Optional Step 8 overrides/checks:
  STEP8_SUBNET_ID                defaults to completed Step 7 record
  STEP8_PROXY_ADDRESS            defaults to completed Step 7 record
  STEP8_CONVERSION_TX_ID         defaults to Glacier L1 metadata
  STEP8_P_CHAIN_RPC_URL          defaults to the selected network's public P-Chain RPC
  STEP8_AGGREGATOR_API_BASE_URL  defaults to the selected Avalanche public API base URL
  STEP8_AGGREGATOR_PORT          otherwise chooses a free local port
  STEP8_AGGREGATOR_METRICS_PORT  otherwise chooses a free local port
  STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS=false
  STEP8_AGGREGATOR_MANUAL_PEERS=  comma-separated NodeID@host:port entries
  STEP8_AGGREGATOR_AUTO_DISCOVER_PEERS=true
  STEP8_AGGREGATOR_DISCOVERY_TIMEOUT_MS=15000
  STEP8_AGGREGATOR_REQUIRE_DISCOVERED_QUORUM=false
  STEP8_AGGREGATOR_FORCE_DOWNLOAD=false
  STEP8_SIGNATURE_AGGREGATOR_RELEASE_TAG optional override; default is signature-aggregator-v0.5.4
  STEP8_AGGREGATOR_STARTUP_TIMEOUT_MS=120000
  STEP8_AGGREGATION_TIMEOUT_MS=180000
  STEP8_GAS_LIMIT=2000000          Builder Hub's generated private-key transaction limit
  STEP8_SUBMISSION_BACKEND=viem     viem (private-key default), ledger-direct (Ledger default), or cast
  STEP8_MAX_FEE_PER_GAS_GWEI=       optional paired EIP-1559 fee override
  STEP8_MAX_PRIORITY_FEE_PER_GAS_GWEI=
  STEP8_VALIDATOR_API_URL=           optional actual validator API, e.g. http://host:9650
  STEP8_CAST_BINARY=               defaults to cast on PATH, then ~/.foundry/bin/cast

The script resolves the latest successful Builder Hub Production commit on every run and
uses the selected ava-labs/icm-services signature-aggregator release. It verifies
the published archive checksum before starting the short-lived local service. Check mode does contact
validators for BLS signatures, but never signs or broadcasts an EVM transaction.
This local-validator variant additionally supports STEP8_AGGREGATOR_MANUAL_PEERS and
auto-derives a manual local peer from STEP8_VALIDATOR_API_URL when possible.
`);
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}. Set it in ${join(PROJECT_ROOT, ".env")}.`);
  return value;
}

function positiveInteger(name, value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const raw = value?.trim() || fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive base-10 integer.`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maximum) {
    throw new Error(`${name} must be between 1 and ${maximum}.`);
  }
  return parsed;
}

function optionalPort(name, value) {
  return value?.trim() ? positiveInteger(name, value, undefined, 65_535) : undefined;
}

function booleanValue(name, value, fallback = false) {
  if (value === undefined || value.trim() === "") return fallback;
  if (value.trim().toLowerCase() === "true") return true;
  if (value.trim().toLowerCase() === "false") return false;
  throw new Error(`${name} must be true or false.`);
}

function parseManualAggregatorPeers(value) {
  const raw = value?.trim();
  if (!raw) return [];
  return raw.split(",").map((entry) => {
    const trimmed = entry.trim();
    const separatorIndex = trimmed.indexOf("@");
    if (separatorIndex <= 0 || separatorIndex === trimmed.length - 1) {
      throw new Error(
        "STEP8_AGGREGATOR_MANUAL_PEERS entries must use NodeID@host:port format.",
      );
    }
    const id = trimmed.slice(0, separatorIndex);
    const ip = trimmed.slice(separatorIndex + 1);
    validateNodeId("STEP8_AGGREGATOR_MANUAL_PEERS NodeID", id);
    validateHostPort("STEP8_AGGREGATOR_MANUAL_PEERS host:port", ip);
    return { id, ip };
  });
}

function enumValue(name, value, allowedValues, fallback) {
  const normalized = value?.trim().toLowerCase() || fallback;
  if (!allowedValues.includes(normalized)) {
    throw new Error(`${name} must be one of: ${allowedValues.join(", ")}.`);
  }
  return normalized;
}

function optionalGwei(name, value) {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  if (!/^\d+(?:\.\d{1,9})?$/.test(normalized)) {
    throw new Error(`${name} must be a positive Gwei amount with at most 9 decimals.`);
  }
  const parsed = parseGwei(normalized);
  if (parsed <= 0n) throw new Error(`${name} must be greater than zero.`);
  return parsed;
}

function runProcess(binary, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binary, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      rejectPromise(new Error(`Could not start ${binary}: ${error.message}`));
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
      const signalDetail = signal ? ` (signal ${signal})` : "";
      rejectPromise(new Error(`Foundry cast failed${signalDetail}: ${detail}`));
    });
  });
}

export function parseCastTransactionHash(output) {
  const hashes = output.match(/0x[0-9a-fA-F]{64}/g) ?? [];
  const uniqueHashes = [...new Set(hashes.map((hash) => hash.toLowerCase()))];
  if (uniqueHashes.length !== 1) {
    throw new Error(
      `Expected cast --async to return exactly one transaction hash; found ${uniqueHashes.length}.`,
    );
  }
  return uniqueHashes[0];
}

export function buildCastSendArgs({
  proxyAddress,
  calldata,
  accessList,
  gasLimit,
  nonce,
  chainId,
  rpcUrl,
  privateKey,
  signerMode = "private-key",
  signerAddress,
  derivationPath = "",
}) {
  const signerArgs =
    signerMode === "ledger"
      ? [
          "--from",
          signerAddress,
          "--ledger",
          ...(derivationPath ? ["--mnemonic-derivation-path", derivationPath] : []),
        ]
      : ["--private-key", privateKey];
  return [
    "send",
    proxyAddress,
    calldata,
    "--access-list",
    JSON.stringify(accessList),
    "--gas-limit",
    gasLimit.toString(),
    "--value",
    "0",
    "--nonce",
    nonce.toString(),
    "--chain",
    chainId.toString(),
    "--rpc-url",
    rpcUrl,
    ...signerArgs,
    "--async",
  ];
}

export function renderBuilderUiCastCommand({
  proxyAddress,
  calldata,
  accessList,
  gasLimit,
  rpcUrl,
  signerMode = "private-key",
  signerAddress,
  derivationPath = "",
}) {
  return [
    "# Requires Foundry >= 2024-09-16 (run foundryup to update)",
    `cast send ${proxyAddress} \\`,
    `  ${calldata} \\`,
    `  --access-list '${JSON.stringify(accessList)}' \\`,
    `  --gas-limit ${gasLimit} \\`,
    `  --rpc-url ${rpcUrl} \\`,
    ...buildCastSignerCommandLines({
      signerMode,
      privateKeyVariable: "$PRIVATE_KEY",
      from: signerAddress,
      derivationPath,
    }),
  ].join("\n");
}

async function saveBuilderUiCastCommand(config, preflight) {
  const outputDirectory = join(PROJECT_ROOT, "deployments");
  const outputPath = join(outputDirectory, `step-8-ui-cast-chain-${config.chainId}.sh`);
  const temporaryPath = `${outputPath}.tmp`;
  const command = renderBuilderUiCastCommand({
    proxyAddress: config.proxyAddress,
    calldata: preflight.calldata,
    accessList: preflight.accessList,
    gasLimit: preflight.submissionGasLimit,
    rpcUrl: config.rpcUrl,
    signerMode: config.signerMode,
    signerAddress: config.signerAddress || undefined,
    derivationPath: ledgerDerivationPath(process.env),
  });
  const contents = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "",
    ...(config.signerMode === "ledger"
      ? ["# Ledger mode: connect/unlock Ledger, open the Avalanche/Ethereum app, and confirm on-device."]
      : [': "${PRIVATE_KEY:?Export PRIVATE_KEY before running this command}"']),
    "",
    command,
    "",
  ].join("\n");
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(temporaryPath, contents, { mode: 0o600 });
  await rename(temporaryPath, outputPath);
  return {
    command,
    outputPath,
    sha256: createHash("sha256").update(command).digest("hex"),
  };
}

async function resolveCastInstallation(explicitBinary) {
  const candidates = explicitBinary
    ? [explicitBinary]
    : ["cast", join(homedir(), ".foundry", "bin", "cast")];
  const failures = [];
  for (const binary of candidates) {
    try {
      const { stdout } = await runProcess(binary, ["--version"]);
      const version = stdout.trim().split(/\r?\n/, 1)[0];
      if (!version) throw new Error("version output was empty");
      return { binary, version };
    } catch (error) {
      failures.push(`${binary}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    "Foundry cast is required for Step 8 execute mode. Install Foundry or set " +
      `STEP8_CAST_BINARY. Tried: ${failures.join("; ")}`,
  );
}

async function submitWithCast(config, castInstallation, preflight, nonce) {
  const args = buildCastSendArgs({
    proxyAddress: config.proxyAddress,
    calldata: preflight.calldata,
    accessList: preflight.accessList,
    gasLimit: preflight.submissionGasLimit,
    nonce,
    chainId: config.chainId,
    rpcUrl: config.rpcUrl,
    privateKey: config.privateKey,
    signerMode: config.signerMode,
    signerAddress: config.signerAddress,
    derivationPath: ledgerDerivationPath(process.env),
  });
  try {
    const { stdout } = await runProcess(castInstallation.binary, args);
    return parseCastTransactionHash(stdout);
  } catch (error) {
    throw new Error(redactError(error, config));
  }
}

async function submitWithLedgerDirect(config, clients, preflight, nonce) {
  try {
    const result = await sendLedgerEvmTransaction({
      env: process.env,
      packageRoot: PROJECT_ROOT,
      publicClient: clients.publicClient,
      rpcUrl: config.rpcUrl,
      chainId: config.chainId,
      chainName: config.chainName,
      from: clients.account.address,
      to: config.proxyAddress,
      calldata: preflight.calldata,
      accessList: preflight.accessList,
      gasLimit: preflight.submissionGasLimit,
      nonce,
      maxFeePerGas: config.maxFeePerGas,
      maxPriorityFeePerGas: config.maxPriorityFeePerGas,
      warn: (message) => console.warn(`  ${message}`),
    });
    return result.hash;
  } catch (error) {
    throw new Error(redactError(error, config), { cause: error });
  }
}

async function verifySubmittedTransaction(publicClient, expected) {
  let transaction = null;
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    transaction = await publicClient.request({
      method: "eth_getTransactionByHash",
      params: [expected.hash],
    });
    if (transaction) break;
    if (attempt < 10) await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  }
  if (!transaction) {
    throw new Error(
      `Submission returned ${expected.hash}, but the same RPC did not return that transaction.`,
    );
  }
  const normalizedActualAccessList = (transaction.accessList ?? []).map((entry) => ({
    address: entry.address.toLowerCase(),
    storageKeys: entry.storageKeys.map((key) => key.toLowerCase()),
  }));
  const normalizedExpectedAccessList = expected.accessList.map((entry) => ({
    address: entry.address.toLowerCase(),
    storageKeys: entry.storageKeys.map((key) => key.toLowerCase()),
  }));
  if (
    transaction.from?.toLowerCase() !== expected.from.toLowerCase() ||
    transaction.to?.toLowerCase() !== expected.to.toLowerCase() ||
    transaction.input?.toLowerCase() !== expected.calldata.toLowerCase() ||
    BigInt(transaction.nonce) !== expected.nonce ||
    BigInt(transaction.gas) !== expected.gasLimit ||
    JSON.stringify(normalizedActualAccessList) !== JSON.stringify(normalizedExpectedAccessList)
  ) {
    throw new Error(`RPC returned unexpected transaction fields for ${expected.hash}.`);
  }
  return transaction;
}

export function buildMarchParityWriteContractParameters({
  proxyAddress,
  conversionStruct,
  accessList,
  gasLimit,
  chain,
  account,
  managerAbi,
  maxFeePerGas,
  maxPriorityFeePerGas,
}) {
  return {
    address: proxyAddress,
    abi: managerAbi,
    functionName: "initializeValidatorSet",
    args: [conversionStruct, 0],
    accessList,
    gas: gasLimit,
    chain,
    account,
    ...(maxFeePerGas === undefined ? {} : { maxFeePerGas }),
    ...(maxPriorityFeePerGas === undefined ? {} : { maxPriorityFeePerGas }),
  };
}

function normalizeAddress(name, value) {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new Error(`${name} must be a valid EVM address; received ${String(value)}.`);
  }
  const address = getAddress(value);
  if (address.toLowerCase() === zeroAddress) throw new Error(`${name} must not be zero.`);
  return address;
}

function validateUrl(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid http:// or https:// URL.`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`${name} must use http:// or https://.`);
  }
  return value.replace(/\/$/, "");
}

function validateNodeId(name, value) {
  if (typeof value !== "string" || !/^NodeID-[1-9A-HJ-NP-Za-km-z]+$/.test(value)) {
    throw new Error(`${name} must be an Avalanche NodeID.`);
  }
}

function validateHostPort(name, value) {
  try {
    // netip-style host:port parses cleanly with URL when a scheme is supplied.
    const parsed = new URL(`http://${value}`);
    if (!parsed.hostname || !parsed.port) throw new Error("missing host or port");
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      throw new Error("invalid port");
    }
  } catch {
    throw new Error(`${name} must be in host:port format.`);
  }
}

function hostPortFromApiAndAdvertisedIp(validatorApiUrl, advertisedIp) {
  const apiUrl = new URL(validateUrl("STEP8_VALIDATOR_API_URL", validatorApiUrl));
  const advertised = new URL(`http://${advertisedIp}`);
  const isLocalApiHost = ["127.0.0.1", "localhost", "::1"].includes(apiUrl.hostname);
  const host = isLocalApiHost ? apiUrl.hostname : advertised.hostname;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${formattedHost}:${advertised.port}`;
}

function validateCb58Id(name, value) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required.`);
  let hex;
  try {
    hex = CB58ToHex(value.trim());
  } catch (error) {
    throw new Error(`${name} is not valid CB58 with a valid checksum.`, { cause: error });
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`${name} must decode to exactly 32 bytes.`);
  }
  return { cb58: value.trim(), hex: hex.toLowerCase() };
}

function loadBaseConfig() {
  const rpcUrl = validateUrl("L1_RPC_URL", requiredEnv("L1_RPC_URL"));
  const chainId = positiveInteger("L1_CHAIN_ID", requiredEnv("L1_CHAIN_ID"));
  const signerMode = signerModeFromEnv();
  let privateKey = "";
  let signerAddress = "";
  if (signerMode === "ledger") {
    signerAddress = requireLedgerEvmAddress();
  } else {
    privateKey = loadPrivateKeyFromEnvOrFile({ baseDir: PROJECT_ROOT });
  }

  let networkName = process.env.STEP8_AVALANCHE_NETWORK?.trim().toLowerCase();
  if (!networkName) {
    const legacy = process.env.STEP6_AVALANCHE_NETWORK?.trim().toLowerCase();
    networkName = legacy === "mainnet" ? "mainnet" : "fuji";
  }
  if (networkName === "testnet") networkName = "fuji";
  if (!NETWORKS[networkName]) {
    throw new Error("STEP8_AVALANCHE_NETWORK must be fuji or mainnet.");
  }
  const network = NETWORKS[networkName];
  const maxFeePerGas = optionalGwei(
    "STEP8_MAX_FEE_PER_GAS_GWEI",
    process.env.STEP8_MAX_FEE_PER_GAS_GWEI,
  );
  const maxPriorityFeePerGas = optionalGwei(
    "STEP8_MAX_PRIORITY_FEE_PER_GAS_GWEI",
    process.env.STEP8_MAX_PRIORITY_FEE_PER_GAS_GWEI,
  );
  if ((maxFeePerGas === undefined) !== (maxPriorityFeePerGas === undefined)) {
    throw new Error(
      "STEP8_MAX_FEE_PER_GAS_GWEI and STEP8_MAX_PRIORITY_FEE_PER_GAS_GWEI must be set together.",
    );
  }
  if (
    maxFeePerGas !== undefined &&
    maxPriorityFeePerGas !== undefined &&
    maxPriorityFeePerGas > maxFeePerGas
  ) {
    throw new Error("STEP8_MAX_PRIORITY_FEE_PER_GAS_GWEI must not exceed the max fee.");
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
    networkName,
    ...network,
    pChainRpcUrl: validateUrl(
      "STEP8_P_CHAIN_RPC_URL",
      process.env.STEP8_P_CHAIN_RPC_URL?.trim() || network.pChainRpcUrl,
    ),
    aggregatorApiBaseUrl: validateUrl(
      "STEP8_AGGREGATOR_API_BASE_URL",
      process.env.STEP8_AGGREGATOR_API_BASE_URL?.trim() || network.avalancheApiBaseUrl,
    ),
    explicitSubnetId: process.env.STEP8_SUBNET_ID?.trim() || undefined,
    explicitProxyAddress: process.env.STEP8_PROXY_ADDRESS?.trim() || undefined,
    explicitConversionTxId: process.env.STEP8_CONVERSION_TX_ID?.trim() || undefined,
    aggregatorPort: optionalPort("STEP8_AGGREGATOR_PORT", process.env.STEP8_AGGREGATOR_PORT),
    aggregatorMetricsPort: optionalPort(
      "STEP8_AGGREGATOR_METRICS_PORT",
      process.env.STEP8_AGGREGATOR_METRICS_PORT,
    ),
    aggregatorAllowPrivateIPs: booleanValue(
      "STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS",
      process.env.STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS,
    ),
    aggregatorManualPeers: parseManualAggregatorPeers(process.env.STEP8_AGGREGATOR_MANUAL_PEERS),
    aggregatorAutoDiscoverPeers: booleanValue(
      "STEP8_AGGREGATOR_AUTO_DISCOVER_PEERS",
      process.env.STEP8_AGGREGATOR_AUTO_DISCOVER_PEERS,
      true,
    ),
    aggregatorDiscoveryTimeoutMs: positiveInteger(
      "STEP8_AGGREGATOR_DISCOVERY_TIMEOUT_MS",
      process.env.STEP8_AGGREGATOR_DISCOVERY_TIMEOUT_MS,
      "15000",
    ),
    aggregatorRequireDiscoveredQuorum: booleanValue(
      "STEP8_AGGREGATOR_REQUIRE_DISCOVERED_QUORUM",
      process.env.STEP8_AGGREGATOR_REQUIRE_DISCOVERED_QUORUM,
      false,
    ),
    aggregatorForceDownload: booleanValue(
      "STEP8_AGGREGATOR_FORCE_DOWNLOAD",
      process.env.STEP8_AGGREGATOR_FORCE_DOWNLOAD,
    ),
    aggregatorStartupTimeoutMs: positiveInteger(
      "STEP8_AGGREGATOR_STARTUP_TIMEOUT_MS",
      process.env.STEP8_AGGREGATOR_STARTUP_TIMEOUT_MS,
      "120000",
    ),
    aggregationTimeoutMs: positiveInteger(
      "STEP8_AGGREGATION_TIMEOUT_MS",
      process.env.STEP8_AGGREGATION_TIMEOUT_MS,
      "180000",
    ),
    submissionGasLimit: BigInt(
      positiveInteger(
        "STEP8_GAS_LIMIT",
        process.env.STEP8_GAS_LIMIT,
        BUILDER_PRIVATE_KEY_GAS_LIMIT.toString(),
      ),
    ),
    submissionBackend: (() => {
      const submissionBackend = enumValue(
        "STEP8_SUBMISSION_BACKEND",
        process.env.STEP8_SUBMISSION_BACKEND,
        ["viem", "cast", "ledger-direct"],
        signerMode === "ledger" ? "ledger-direct" : "viem",
      );
      if (signerMode === "ledger" && submissionBackend === "viem") {
        throw new Error("STEP8_SUBMISSION_BACKEND=viem requires SIGNER_MODE=private-key. Use ledger-direct or cast for Ledger.");
      }
      if (signerMode !== "ledger" && submissionBackend === "ledger-direct") {
        throw new Error("STEP8_SUBMISSION_BACKEND=ledger-direct requires SIGNER_MODE=ledger.");
      }
      return submissionBackend;
    })(),
    maxFeePerGas,
    maxPriorityFeePerGas,
    validatorApiUrl: process.env.STEP8_VALIDATOR_API_URL?.trim()
      ? validateUrl("STEP8_VALIDATOR_API_URL", process.env.STEP8_VALIDATOR_API_URL.trim())
      : undefined,
    explicitCastBinary: process.env.STEP8_CAST_BINARY?.trim() || undefined,
  };
}

export function resolveStep7Handoff(
  chainId,
  explicitSubnetId,
  explicitProxyAddress,
  projectRoot = PROJECT_ROOT,
) {
  const recordPath = join(projectRoot, "deployments", `step-7-chain-${chainId}.json`);
  let record;
  try {
    record = JSON.parse(readFileSync(recordPath, "utf8"));
  } catch (error) {
    const envSubnetId = explicitSubnetId || process.env.STEP7_SUBNET_ID?.trim() || process.env.STEP8_SUBNET_ID?.trim();
    const envProxy = explicitProxyAddress || process.env.STEP8_PROXY_ADDRESS?.trim() || process.env.STEP7_PROXY_ADDRESS?.trim() || process.env.STEP6_PROXY_ADDRESS?.trim() || "0xfacade0000000000000000000000000000000000";
    if (envSubnetId) {
      const subnet = validateCb58Id("STEP8_SUBNET_ID / STEP7_SUBNET_ID", envSubnetId);
      const proxy = normalizeAddress("STEP8_PROXY_ADDRESS", envProxy);
      return {
        subnetId: subnet.cb58,
        subnetIdHex: subnet.hex,
        proxyAddress: proxy,
        expectedImplementation: null,
        recordPath: null,
        step7TransactionHash: null,
        fallbackFromEnv: true,
      };
    }
    throw new Error(`Could not read completed Step 7 record ${recordPath}.`, { cause: error });
  }
  if (
    record.builderHubStep !== 7 ||
    record.status !== "complete" ||
    record.strictUiParity !== true ||
    record.network?.chainId !== chainId ||
    record.postcheck?.settingsMatch !== true
  ) {
    throw new Error(`Step 7 record ${recordPath} is not a completed strict-UI initialization.`);
  }

  const recordedSubnet = validateCb58Id("Step 7 Subnet ID", record.settings?.subnetIdCb58);
  const subnet = explicitSubnetId
    ? validateCb58Id("STEP8_SUBNET_ID", explicitSubnetId)
    : recordedSubnet;
  if (subnet.hex !== recordedSubnet.hex) {
    throw new Error(`STEP8_SUBNET_ID conflicts with the completed Step 7 record.`);
  }
  const recordedProxy = normalizeAddress("Step 7 proxy", record.contracts?.proxy);
  const proxy = explicitProxyAddress
    ? normalizeAddress("STEP8_PROXY_ADDRESS", explicitProxyAddress)
    : recordedProxy;
  if (proxy.toLowerCase() !== recordedProxy.toLowerCase()) {
    throw new Error(`STEP8_PROXY_ADDRESS conflicts with the completed Step 7 record.`);
  }
  return {
    subnetId: subnet.cb58,
    subnetIdHex: subnet.hex,
    proxyAddress: proxy,
    expectedImplementation: normalizeAddress(
      "Step 7 implementation",
      record.contracts?.implementation,
    ),
    recordPath,
    step7TransactionHash: record.initialization?.transactionHash ?? null,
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
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
  const transport = http(config.rpcUrl, { retryCount: 2, timeout: 30_000 });
  return {
    account,
    chain,
    publicClient: createPublicClient({ chain, transport }),
    walletClient: config.signerMode === "ledger" ? null : createWalletClient({ account, chain, transport }),
  };
}

function loadPreviousStep8Broadcast(chainId, projectRoot = PROJECT_ROOT) {
  const recordPath = join(projectRoot, "deployments", `step-8-chain-${chainId}.json`);
  try {
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    const transactionHash = record.initialization?.transactionHash;
    if (
      record.builderHubStep === 8 &&
      record.network?.chainId === chainId &&
      typeof transactionHash === "string" &&
      /^0x[0-9a-fA-F]{64}$/.test(transactionHash)
    ) {
      return { recordPath, transactionHash, signer: record.signer ?? null };
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return null;
}

export async function inspectSignerPendingState(publicClient, signer, previousHash) {
  const [latestNonceValue, pendingNonceValue, previousTransaction, previousReceipt] =
    await Promise.all([
      publicClient.getTransactionCount({ address: signer, blockTag: "latest" }),
      publicClient.getTransactionCount({ address: signer, blockTag: "pending" }),
      previousHash
        ? publicClient.request({ method: "eth_getTransactionByHash", params: [previousHash] })
        : null,
      previousHash
        ? publicClient.request({ method: "eth_getTransactionReceipt", params: [previousHash] })
        : null,
    ]);
  const latestNonce = BigInt(latestNonceValue);
  const pendingNonce = BigInt(pendingNonceValue);
  let previousStatus = "not-checked";
  if (previousHash) {
    if (previousReceipt) {
      previousStatus = ["0x1", "success"].includes(previousReceipt.status)
        ? "confirmed-success"
        : "confirmed-reverted";
    } else if (previousTransaction?.blockNumber) {
      previousStatus = "mined-receipt-unavailable";
    } else if (previousTransaction) {
      previousStatus = "pending";
    } else {
      previousStatus = "not-found";
    }
  }
  return {
    latestNonce,
    pendingNonce,
    hasPendingNonce: pendingNonce > latestNonce,
    previousHash: previousHash ?? null,
    previousStatus,
  };
}

async function assertSignerHasNoPendingTransaction(publicClient, signer, previousAttempt) {
  const state = await inspectSignerPendingState(
    publicClient,
    signer,
    previousAttempt?.transactionHash,
  );
  if (state.previousStatus === "pending") {
    throw new Error(
      `Previous Step 8 transaction ${state.previousHash} is still pending at nonce ` +
        `${state.latestNonce}. Refusing to replace or queue another irreversible initialization. ` +
        "Inspect the validator node and transaction before retrying.",
    );
  } else if (state.previousStatus === "confirmed-success") {
    throw new Error(
      `Previous Step 8 transaction ${state.previousHash} succeeded, but the manager still reports ` +
        "an uninitialized validator set. Stop and inspect the receipt/RPC state.",
    );
  } else if (state.hasPendingNonce) {
    throw new Error(
      `Signer latest nonce is ${state.latestNonce}, but pending nonce is ${state.pendingNonce}. ` +
        "Step 8 will not queue behind an unidentified transaction.",
    );
  }
  return state;
}

function assertInstalledDependenciesMatchUi(snapshot) {
  // Keep strict parity for the Interchain SDK that constructs the ValidatorManager/Warp flow.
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
          `but this project has ${installed.version}. Update and validate before Step 8.`,
      );
    }
  }
}

async function checkedJson(url, options = {}) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(30_000),
        ...options,
      });
      if (response.ok) return response.json();
      const error = new Error(`HTTP ${response.status} from ${url}.`);
      if (response.status < 500 && response.status !== 429) throw error;
      lastError = error;
    } catch (error) {
      lastError = error;
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
  }
  throw new Error(`Failed to fetch ${url} after 3 attempts.`, { cause: lastError });
}

export async function inspectValidatorHealth(validatorApiUrl, fetchImpl = fetch) {
  const endpoint = `${validateUrl("STEP8_VALIDATOR_API_URL", validatorApiUrl)}/ext/health`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "health.health",
      params: {},
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Validator health endpoint returned HTTP ${response.status}.`);
  }
  const payload = await response.json();
  if (payload.error) {
    throw new Error(
      `Validator health RPC failed: ${payload.error.message || JSON.stringify(payload.error)}.`,
    );
  }
  if (
    typeof payload.result?.healthy !== "boolean" ||
    typeof payload.result?.checks !== "object" ||
    payload.result.checks === null
  ) {
    throw new Error("Validator health RPC returned an unexpected response.");
  }
  return payload.result;
}

async function callValidatorInfoRpc(validatorApiUrl, method, fetchImpl = fetch) {
  const endpoint = `${validateUrl("STEP8_VALIDATOR_API_URL", validatorApiUrl)}/ext/info`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {},
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Validator info endpoint returned HTTP ${response.status}.`);
  }
  const payload = await response.json();
  if (payload.error) {
    throw new Error(`Validator info RPC failed: ${payload.error.message || JSON.stringify(payload.error)}.`);
  }
  return payload.result;
}

export async function resolveManualAggregatorPeerFromValidatorApi(validatorApiUrl, fetchImpl = fetch) {
  const [nodeIdResult, nodeIpResult] = await Promise.all([
    callValidatorInfoRpc(validatorApiUrl, "info.getNodeID", fetchImpl),
    callValidatorInfoRpc(validatorApiUrl, "info.getNodeIP", fetchImpl),
  ]);
  const nodeID = nodeIdResult?.nodeID;
  const advertisedIp = nodeIpResult?.ip;
  validateNodeId("validator API NodeID", nodeID);
  validateHostPort("validator API advertised staking IP", advertisedIp);
  return {
    id: nodeID,
    ip: hostPortFromApiAndAdvertisedIp(validatorApiUrl, advertisedIp),
  };
}

export function collectValidatorHealthWarnings(health) {
  if (health.healthy) return [];
  const failures = Object.entries(health.checks)
    .filter(([, check]) => check?.error)
    .map(([name, check]) => `${name}: ${check.error}`);
  return failures.length > 0 ? failures : ["validator reported unhealthy without error details"];
}

export async function resolveConversionMetadata(config) {
  const subnetUrl =
    `https://glacier-api.avax.network/v1/networks/${config.glacierSubnetNetwork}` +
    `/subnets/${encodeURIComponent(config.subnetId)}`;
  const subnetInfo = await checkedJson(subnetUrl);
  if (subnetInfo.subnetId !== config.subnetId || subnetInfo.isL1 !== true) {
    throw new Error(`Glacier does not identify ${config.subnetId} as the selected converted L1.`);
  }
  const metadataTxId = subnetInfo.l1ConversionTransactionHash;
  if (typeof metadataTxId !== "string" || !metadataTxId) {
    throw new Error("Glacier returned no L1 conversion transaction ID.");
  }
  if (config.explicitConversionTxId && config.explicitConversionTxId !== metadataTxId) {
    throw new Error(
      `STEP8_CONVERSION_TX_ID ${config.explicitConversionTxId} conflicts with Glacier ${metadataTxId}.`,
    );
  }
  const metadataManager = normalizeAddress(
    "Glacier validator-manager address",
    subnetInfo.l1ValidatorManagerDetails?.contractAddress,
  );
  if (metadataManager.toLowerCase() !== config.proxyAddress.toLowerCase()) {
    throw new Error(
      `Conversion registered manager ${metadataManager}, but Step 7 used ${config.proxyAddress}.`,
    );
  }
  const metadataBlockchainId = validateCb58Id(
    "Glacier L1 blockchain ID",
    subnetInfo.l1ValidatorManagerDetails?.blockchainId,
  ).cb58;
  return {
    conversionTxId: config.explicitConversionTxId ?? metadataTxId,
    subnetInfo,
    metadataManager,
    metadataBlockchainId,
    subnetUrl,
  };
}

export function canonicalizeConversion(extracted) {
  const managerAddress = normalizeAddress("Conversion validator-manager address", extracted.managerAddress);
  const validators = extracted.validators.map((validator, index) => {
    const nodeID = validator.nodeID?.startsWith("0x")
      ? validator.nodeID
      : `0x${validator.nodeID ?? ""}`;
    const publicKey = validator.signer?.publicKey;
    const blsPublicKey = publicKey?.startsWith("0x") ? publicKey : `0x${publicKey ?? ""}`;
    const weight = BigInt(validator.weight);
    if (!/^0x[0-9a-fA-F]{40}$/.test(nodeID)) {
      throw new Error(`Conversion validator ${index} node ID must be exactly 20 bytes.`);
    }
    if (!/^0x[0-9a-fA-F]{96}$/.test(blsPublicKey)) {
      throw new Error(`Conversion validator ${index} BLS public key must be exactly 48 bytes.`);
    }
    if (weight <= 0n || weight > UINT64_MAX) {
      throw new Error(`Conversion validator ${index} weight must be a positive uint64.`);
    }
    return { nodeId: nodeID.toLowerCase(), blsPublicKey: blsPublicKey.toLowerCase(), weight };
  });
  if (validators.length === 0) throw new Error("Conversion transaction contains no validators.");

  const canonical = newConversionData(
    extracted.subnetId,
    extracted.blockchainId,
    managerAddress,
    validators,
  );
  if (canonical.toHex().toLowerCase() !== extracted.conversionDataHex.toLowerCase()) {
    throw new Error("SDK-rebuilt canonical ConversionData differs from the P-Chain extractor output.");
  }
  if (canonical.getConversionId().toLowerCase() !== extracted.conversionIdHex.toLowerCase()) {
    throw new Error("SDK-rebuilt conversion ID differs from the P-Chain extractor output.");
  }
  const canonicalValidators = canonical.validators.map((validator) => ({
    nodeID: bytesToHex(validator.nodeId.toBytes()),
    blsPublicKey: bytesToHex(validator.blsPublicKey.toBytes()),
    weight: validator.weight.value(),
  }));
  const conversionStruct = {
    subnetID: validateCb58Id("Conversion Subnet ID", extracted.subnetId).hex,
    validatorManagerBlockchainID: validateCb58Id(
      "Conversion L1 blockchain ID",
      extracted.blockchainId,
    ).hex,
    validatorManagerAddress: managerAddress,
    initialValidators: canonicalValidators,
  };
  const totalWeight = canonicalValidators.reduce((sum, validator) => sum + validator.weight, 0n);
  if (totalWeight > UINT64_MAX) throw new Error("Conversion total validator weight exceeds uint64.");
  return { managerAddress, validators, canonicalValidators, conversionStruct, totalWeight };
}

export async function validateConversionAgainstGlacier(config, metadata, extracted) {
  if (extracted.subnetId !== config.subnetId) {
    throw new Error(`Conversion transaction Subnet ID ${extracted.subnetId} does not match Step 7.`);
  }
  if (extracted.blockchainId !== metadata.metadataBlockchainId) {
    throw new Error(
      `Conversion blockchain ID ${extracted.blockchainId} conflicts with Glacier ${metadata.metadataBlockchainId}.`,
    );
  }
  if (getAddress(extracted.managerAddress).toLowerCase() !== config.proxyAddress.toLowerCase()) {
    throw new Error(`Conversion transaction manager does not match the Step 7 proxy.`);
  }
  if (extracted.justificationHex.toLowerCase() !== config.subnetIdHex.toLowerCase()) {
    throw new Error(`Conversion signing justification is not the exact 32-byte Subnet ID.`);
  }
  const blockchainUrl =
    `https://glacier-api.avax.network/v1/networks/${config.glacierBlockchainNetwork}` +
    `/blockchains/${encodeURIComponent(extracted.blockchainId)}`;
  const blockchainInfo = await checkedJson(blockchainUrl);
  if (blockchainInfo.blockchainId !== extracted.blockchainId) {
    throw new Error("Glacier blockchain lookup returned a different blockchain ID.");
  }
  if (blockchainInfo.subnetId !== extracted.subnetId) {
    throw new Error(
      `Glacier signing Subnet ID ${blockchainInfo.subnetId} differs from ${extracted.subnetId}.`,
    );
  }
  if (Number(blockchainInfo.evmChainId) !== config.chainId) {
    throw new Error(
      `Glacier reports EVM chain ID ${blockchainInfo.evmChainId}; configured L1_CHAIN_ID is ${config.chainId}.`,
    );
  }
  return { signingSubnetId: blockchainInfo.subnetId, blockchainInfo, blockchainUrl };
}

export function validateSignedWarpMessage(signedMessageHex, expectedUnsignedMessageHex) {
  if (!isHex(signedMessageHex) || signedMessageHex.length <= 2 || signedMessageHex.length % 2 !== 0) {
    throw new Error("Signature aggregator output is not valid non-empty hex.");
  }
  let parsed;
  try {
    parsed = parseWarpMessage(signedMessageHex);
  } catch (error) {
    throw new Error("Signature aggregator output is not a valid signed Warp message.", {
      cause: error,
    });
  }
  const embeddedUnsigned = new WarpUnsignedMessage(
    parsed.unsignedMessage.networkId,
    parsed.unsignedMessage.sourceChainId,
    parsed.unsignedMessage.payload,
  ).toHex();
  if (embeddedUnsigned.toLowerCase() !== expectedUnsignedMessageHex.toLowerCase()) {
    throw new Error("Signed Warp message does not contain the exact extracted unsigned message.");
  }
  return {
    signedMessageHex,
    signedMessageBytes: hexToBytes(signedMessageHex).length,
    unsignedMessageHex: embeddedUnsigned,
    sha256: createHash("sha256").update(hexToBytes(signedMessageHex)).digest("hex"),
  };
}

async function inspectManagerState(publicClient, account, config, managerAbi) {
  const [actualChainId, latestBlock, proxyCode, owner, subnetID, rawChurn, initialized, totalWeight, balance] =
    await Promise.all([
      publicClient.getChainId(),
      publicClient.getBlockNumber(),
      publicClient.getBytecode({ address: config.proxyAddress }),
      publicClient.readContract({ address: config.proxyAddress, abi: managerAbi, functionName: "owner" }),
      publicClient.readContract({ address: config.proxyAddress, abi: managerAbi, functionName: "subnetID" }),
      publicClient.readContract({
        address: config.proxyAddress,
        abi: managerAbi,
        functionName: "getChurnTracker",
      }),
      publicClient.readContract({
        address: config.proxyAddress,
        abi: managerAbi,
        functionName: "isValidatorSetInitialized",
      }),
      publicClient.readContract({
        address: config.proxyAddress,
        abi: managerAbi,
        functionName: "l1TotalWeight",
      }),
      publicClient.getBalance({ address: account.address }),
    ]);
  if (actualChainId !== config.chainId) {
    throw new Error(`L1 RPC returned chain ID ${actualChainId}; expected ${config.chainId}.`);
  }
  if (!proxyCode || proxyCode === "0x") {
    throw new Error(`ValidatorManager proxy has no code at ${config.proxyAddress}.`);
  }
  if (getAddress(owner).toLowerCase() === zeroAddress) {
    throw new Error("ValidatorManager owner is zero; Step 7 is not initialized.");
  }
  if (subnetID.toLowerCase() !== config.subnetIdHex.toLowerCase()) {
    throw new Error(`Proxy stores Subnet ID ${subnetID}; expected ${config.subnetIdHex}.`);
  }
  return {
    latestBlock,
    proxyCodeBytes: (proxyCode.length - 2) / 2,
    owner: getAddress(owner),
    subnetID,
    churnPeriodSeconds: BigInt(rawChurn[0]),
    maximumChurnPercentage: Number(rawChurn[1]),
    initialized,
    totalWeight: BigInt(totalWeight),
    balance,
  };
}

export async function auditInitializedValidatorSet(publicClient, proxyAddress, canonical, managerAbi) {
  const totalWeight = BigInt(
    await publicClient.readContract({
      address: proxyAddress,
      abi: managerAbi,
      functionName: "l1TotalWeight",
    }),
  );
  const validators = [];
  for (const expected of canonical.canonicalValidators) {
    const validationID = await publicClient.readContract({
      address: proxyAddress,
      abi: managerAbi,
      functionName: "getNodeValidationID",
      args: [expected.nodeID],
    });
    if (validationID.toLowerCase() === ZERO_BYTES32) {
      throw new Error(`No validation ID is stored for initial node ${expected.nodeID}.`);
    }
    const validator = await publicClient.readContract({
      address: proxyAddress,
      abi: managerAbi,
      functionName: "getValidator",
      args: [validationID],
    });
    if (
      Number(validator.status) !== ACTIVE_VALIDATOR_STATUS ||
      validator.nodeID.toLowerCase() !== expected.nodeID.toLowerCase() ||
      BigInt(validator.startingWeight) !== expected.weight ||
      BigInt(validator.weight) !== expected.weight ||
      BigInt(validator.endTime) !== 0n
    ) {
      throw new Error(`Stored validator ${validationID} does not match conversion data.`);
    }
    validators.push({
      validationID,
      nodeID: validator.nodeID,
      status: Number(validator.status),
      startingWeight: BigInt(validator.startingWeight),
      weight: BigInt(validator.weight),
      startTime: BigInt(validator.startTime),
      endTime: BigInt(validator.endTime),
    });
  }
  if (totalWeight !== canonical.totalWeight) {
    throw new Error(`Stored total weight ${totalWeight} differs from expected ${canonical.totalWeight}.`);
  }
  return { totalWeight, validators };
}

export async function buildStep8Preflight(
  publicClient,
  account,
  config,
  extracted,
  signedMessageHex,
  managerAbi = ValidatorManagerAbi,
  uiManagerAbi = managerAbi,
) {
  const canonical = canonicalizeConversion(extracted);
  const state = await inspectManagerState(publicClient, account, config, managerAbi);
  if (canonical.managerAddress.toLowerCase() !== config.proxyAddress.toLowerCase()) {
    throw new Error("Canonical conversion manager differs from the Step 7 proxy.");
  }
  if (canonical.totalWeight * BigInt(state.maximumChurnPercentage) < 100n) {
    throw new Error(
      `Initial weight ${canonical.totalWeight} with churn ${state.maximumChurnPercentage}% fails the contract minimum.`,
    );
  }

  const sdkCalldata = encodeFunctionData({
    abi: managerAbi,
    functionName: "initializeValidatorSet",
    args: [canonical.conversionStruct, 0],
  });
  const uiCalldata = encodeFunctionData({
    abi: uiManagerAbi,
    functionName: "initializeValidatorSet",
    args: [canonical.conversionStruct, 0],
  });
  if (sdkCalldata !== uiCalldata) {
    throw new Error("Installed SDK Step 8 calldata differs from the production UI artifact.");
  }

  if (state.initialized) {
    const audit = await auditInitializedValidatorSet(
      publicClient,
      config.proxyAddress,
      canonical,
      managerAbi,
    );
    return {
      canonical,
      state,
      alreadyInitialized: true,
      audit,
      calldata: sdkCalldata,
      signedMessage: null,
      accessList: null,
      gasEstimate: null,
      submissionGasLimit: null,
      gasPrice: null,
      costWithBuffer: null,
    };
  }
  if (!signedMessageHex) throw new Error("A signed conversion Warp message is required.");
  const signedMessage = validateSignedWarpMessage(
    signedMessageHex,
    extracted.unsignedMessageHex,
  );
  const accessList = packWarpIntoAccessList(hexToBytes(signedMessageHex));

  await publicClient.simulateContract({
    address: config.proxyAddress,
    abi: managerAbi,
    functionName: "initializeValidatorSet",
    args: [canonical.conversionStruct, 0],
    accessList,
    account: account.address,
  });
  const [gasEstimate, gasPrice] = await Promise.all([
    publicClient.estimateContractGas({
      address: config.proxyAddress,
      abi: managerAbi,
      functionName: "initializeValidatorSet",
      args: [canonical.conversionStruct, 0],
      accessList,
      account: account.address,
    }),
    publicClient.getGasPrice(),
  ]);
  if (config.submissionGasLimit < gasEstimate) {
    throw new Error(
      `STEP8_GAS_LIMIT ${config.submissionGasLimit} is below the RPC estimate ${gasEstimate}.`,
    );
  }
  const submissionFeePerGas = config.maxFeePerGas ?? gasPrice;
  const costWithBuffer = (config.submissionGasLimit * submissionFeePerGas * 120n) / 100n;
  if (state.balance < costWithBuffer) {
    throw new Error(
      `Insufficient signer balance: ${formatEther(state.balance)} ${config.nativeSymbol}; ` +
        `buffered requirement ${formatEther(costWithBuffer)} ${config.nativeSymbol}.`,
    );
  }
  return {
    canonical,
    state,
    alreadyInitialized: false,
    audit: null,
    calldata: sdkCalldata,
    signedMessage,
    accessList,
    gasEstimate,
    submissionGasLimit: config.submissionGasLimit,
    gasPrice,
    submissionFeePerGas,
    costWithBuffer,
  };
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
  console.log(`  InitValidatorSet source SHA-256: ${uiFlow.initializeValidatorSetComponentSha256}`);
  console.log(`  ChainKit hook SHA-256: ${uiFlow.chainkitHookSha256}`);
  console.log(`  ValidatorManager artifact SHA-256: ${validatorManager.fileSha256}`);
  console.log(`  Interchain SDK: ${sdk.package}@${sdk.resolvedVersion}`);
  console.log(`  Builder Hub Client SDK: ${clientSdk.package}@${clientSdk.resolvedVersion}`);
  console.log(`  Installed Client SDK: ${clientSdk.package}@${installedClientSdk.version} (client parity check disabled)`);
  if (selection.freshnessVerified === false) {
    console.log("  Warning: GitHub API was unavailable; using the last API-verified Production deployment commit");
    console.log("  Set GITHUB_TOKEN to force a fresh deployment-status verification.");
  }
}

function printAggregatorRelease(release, installation) {
  console.log("Resolved preferred local signature aggregator");
  console.log(`  Release: ${release.tagName}`);
  console.log(`  Commit: ${release.commit}`);
  console.log(`  Resolution: ${release.resolutionSource}`);
  if (release.releaseId !== null) console.log(`  Release ID: ${release.releaseId}`);
  if (release.publishedAt) console.log(`  Published: ${release.publishedAt}`);
  console.log(`  Asset: ${release.asset.name}`);
  console.log(`  Archive SHA-256: ${installation.metadata.archiveSha256}`);
  console.log(`  Binary SHA-256: ${installation.metadata.binarySha256}`);
  console.log(`  Cache: ${installation.metadata.cacheHit ? "verified cached archive" : "downloaded and verified"}`);
}

function printPreflight(config, account, metadata, extracted, signingMetadata, preflight) {
  console.log("Step 8 preflight passed");
  console.log(`  Chain: ${config.chainName} (${config.chainId})`);
  console.log(`  Latest block: ${preflight.state.latestBlock}`);
  console.log(`  Signer (${config.signerMode}): ${account.address}`);
  console.log(`  Signer balance: ${formatEther(preflight.state.balance)} ${config.nativeSymbol}`);
  console.log(`  Avalanche network: ${config.networkName} (${config.avalancheNetworkId})`);
  console.log(`  Subnet ID: ${config.subnetId}`);
  console.log(`  L1 blockchain ID: ${extracted.blockchainId}`);
  console.log(`  Manager proxy: ${config.proxyAddress}`);
  console.log(`  Conversion transaction: ${metadata.conversionTxId}`);
  console.log(`  Conversion ID: ${extracted.conversionIdHex}`);
  console.log(`  Signing subnet: ${signingMetadata.signingSubnetId}`);
  console.log(`  Initial validators: ${preflight.canonical.canonicalValidators.length}`);
  console.log(`  Expected total weight: ${preflight.canonical.totalWeight}`);
  console.log(`  Stored owner: ${preflight.state.owner}`);
  console.log(`  Stored churn: ${preflight.state.churnPeriodSeconds}s/${preflight.state.maximumChurnPercentage}%`);
  if (preflight.alreadyInitialized) {
    console.log("  State: validator set is already initialized and matches conversion data");
  } else {
    console.log(`  Signed Warp message: ${preflight.signedMessage.signedMessageBytes} bytes`);
    console.log(`  Signed message SHA-256: ${preflight.signedMessage.sha256}`);
    console.log(`  Warp access-list keys: ${preflight.accessList[0].storageKeys.length}`);
    console.log(`  RPC gas estimate: ${preflight.gasEstimate}`);
    console.log(`  Submission gas limit: ${preflight.submissionGasLimit} (Builder private-key path)`);
    if (config.maxFeePerGas !== undefined) {
      console.log(`  Explicit max fee per gas: ${config.maxFeePerGas} wei`);
      console.log(`  Explicit priority fee per gas: ${config.maxPriorityFeePerGas} wei`);
    }
    console.log(
      `  Estimated cost + 20% buffer: ${formatEther(preflight.costWithBuffer)} ${config.nativeSymbol}`,
    );
    console.log("  Simulation: initializeValidatorSet(conversionData, 0) succeeded");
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
  const outputPath = join(outputDirectory, `step-8-chain-${record.network.chainId}.json`);
  const temporaryPath = `${outputPath}.tmp`;
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(temporaryPath, `${stringifyRecord(record)}\n`, { mode: 0o600 });
  await rename(temporaryPath, outputPath);
  return outputPath;
}

function redactError(error, config) {
  let message = error instanceof Error ? error.message : String(error);
  for (const sensitive of [config.privateKey, config.rpcUrl, config.pChainRpcUrl]) {
    if (sensitive) message = message.split(sensitive).join("[REDACTED]");
  }
  return message;
}

function serializeCanonical(canonical) {
  return {
    conversionStruct: canonical.conversionStruct,
    totalWeight: canonical.totalWeight,
  };
}

async function executeStep8(
  config,
  clients,
  metadata,
  extracted,
  signingMetadata,
  preflight,
  uiSnapshot,
  aggregatorRelease,
  aggregatorInstallation,
  castInstallation,
  generatedCastCommand,
) {
  const { account, chain, publicClient, walletClient } = clients;
  const useCast = config.submissionBackend === "cast";
  const useLedgerDirect = config.submissionBackend === "ledger-direct";
  const submissionBackend = useCast
    ? "foundry-cast-send"
    : useLedgerDirect
    ? "core-ledger-sdk-raw-transaction"
    : "viem-wallet-client-march-2026-parity";
  const marchArtifactParity = {
    validatorManager:
      uiSnapshot.provenance.validatorManager.fileSha256 ===
      MARCH_2026_KNOWN_GOOD.validatorManagerArtifactSha256,
    validatorMessages:
      uiSnapshot.provenance.validatorMessages.fileSha256 ===
      MARCH_2026_KNOWN_GOOD.validatorMessagesArtifactSha256,
  };
  const record = {
    schemaVersion: 3,
    builderHubStep: 8,
    strictUiTransactionParity: true,
    knownGoodReference: {
      ...MARCH_2026_KNOWN_GOOD,
      currentArtifactParity: marchArtifactParity,
    },
    transactionSubmission: {
      backend: submissionBackend,
      castBinary: castInstallation?.binary ?? null,
      castVersion: castInstallation?.version ?? null,
      mode: useCast
        ? "async-then-rpc-receipt"
        : useLedgerDirect
        ? "direct-ledger-sign-raw-transaction-then-rpc-receipt"
        : "direct-writeContract-then-rpc-receipt",
      feeSelection:
        config.maxFeePerGas === undefined
          ? useCast
            ? "cast-rpc-auto"
            : useLedgerDirect
            ? "ledger-sdk-rpc-auto"
            : "viem-rpc-auto"
          : "explicit-eip1559-override",
      requestedMaxFeePerGas: config.maxFeePerGas ?? null,
      requestedMaxPriorityFeePerGas: config.maxPriorityFeePerGas ?? null,
      builderHubManualCommand: generatedCastCommand
        ? {
            path: generatedCastCommand.outputPath,
            sha256: generatedCastCommand.sha256,
            privateKeyStored: false,
          }
        : null,
    },
    signatureAggregationTransport: "local-icm-services-signature-aggregator",
    status: "in_progress",
    createdAt: new Date().toISOString(),
    network: {
      name: config.chainName,
      chainId: config.chainId,
      rpcHost: new URL(config.rpcUrl).host,
      avalancheNetwork: config.networkName,
      avalancheNetworkId: config.avalancheNetworkId,
    },
    signer: account.address,
    signerMode: config.signerMode,
    artifactSource: { builderHubUi: uiSnapshot.provenance },
    aggregator: {
      ...aggregatorRelease,
      archiveSha256: aggregatorInstallation.metadata.archiveSha256,
      binarySha256: aggregatorInstallation.metadata.binarySha256,
    },
    inputResolution: {
      step7: config.handoff,
      glacierSubnetUrl: metadata.subnetUrl,
      glacierBlockchainUrl: signingMetadata.blockchainUrl,
    },
    contracts: { proxy: config.proxyAddress },
    conversion: {
      transactionId: metadata.conversionTxId,
      subnetId: extracted.subnetId,
      blockchainId: extracted.blockchainId,
      conversionId: extracted.conversionIdHex,
      unsignedMessageHex: extracted.unsignedMessageHex,
      justificationHex: extracted.justificationHex,
      conversionDataHex: extracted.conversionDataHex,
      signingSubnetId: signingMetadata.signingSubnetId,
      ...serializeCanonical(preflight.canonical),
    },
    preflight: {
      alreadyInitialized: preflight.alreadyInitialized,
      calldata: preflight.calldata,
      signedMessageHex: preflight.signedMessage?.signedMessageHex ?? null,
      signedMessageSha256: preflight.signedMessage?.sha256 ?? null,
      accessList: preflight.accessList,
      gasEstimate: preflight.gasEstimate,
      submissionGasLimit: preflight.submissionGasLimit,
      gasLimitSource: preflight.alreadyInitialized
        ? null
        : "builder-hub-march-ui-and-generated-private-key-command",
    },
  };

  try {
    if (preflight.alreadyInitialized) {
      record.status = "complete";
      record.completedAt = new Date().toISOString();
      record.initialization = {
        transactionBroadcast: false,
        reason: "already-initialized-and-verified",
      };
      record.postcheck = preflight.audit;
      const outputPath = await saveRecord(record);
      console.log("\nStep 8 was already complete; no transaction was signed or broadcast.");
      console.log(`Step 8 record: ${outputPath}`);
      return;
    }

    const nonceState = await assertSignerHasNoPendingTransaction(
      publicClient,
      account.address,
      null,
    );
    record.preflight.signerNonce = nonceState.latestNonce;
    await saveRecord(record);

    console.log("\nCalling initializeValidatorSet through the Step 7 proxy...");
    console.log(
      useCast
        ? `  Submission: ${castInstallation.version} (${castInstallation.binary})`
        : useLedgerDirect
        ? "  Submission: Core-style direct Ledger SDK raw transaction"
        : "  Submission: direct Viem walletClient.writeContract (March 2026 UI path)",
    );
    console.log(`  Gas limit: ${preflight.submissionGasLimit} (Builder private-key path)`);
    const writeParameters = buildMarchParityWriteContractParameters({
      proxyAddress: config.proxyAddress,
      conversionStruct: preflight.canonical.conversionStruct,
      accessList: preflight.accessList,
      gasLimit: preflight.submissionGasLimit,
      chain,
      account,
      managerAbi: uiSnapshot.validatorManagerArtifact.abi,
      maxFeePerGas: config.maxFeePerGas,
      maxPriorityFeePerGas: config.maxPriorityFeePerGas,
    });
    const directCalldata = encodeFunctionData({
      abi: writeParameters.abi,
      functionName: writeParameters.functionName,
      args: writeParameters.args,
    });
    if (
      directCalldata !== preflight.calldata ||
      JSON.stringify(writeParameters.accessList) !== JSON.stringify(preflight.accessList)
    ) {
      throw new Error("March-parity submission produced an unexpected Step 8 payload.");
    }

    let broadcastHash;
    if (useCast) {
      broadcastHash = await submitWithCast(config, castInstallation, preflight, nonceState.latestNonce);
    } else if (useLedgerDirect) {
      broadcastHash = await submitWithLedgerDirect(config, clients, preflight, nonceState.latestNonce);
    } else {
      broadcastHash = await walletClient.writeContract(writeParameters);
    }
    record.initialization = {
      transactionBroadcast: true,
      transactionHash: broadcastHash,
      status: "broadcast",
      submissionBackend,
      rpcAccepted: true,
      nonce: nonceState.latestNonce,
      gasLimit: preflight.submissionGasLimit,
    };
    await saveRecord(record);
    console.log(`  Transaction: ${broadcastHash}`);

    const submittedTransaction = await verifySubmittedTransaction(publicClient, {
      hash: broadcastHash,
      from: account.address,
      to: config.proxyAddress,
      calldata: preflight.calldata,
      nonce: nonceState.latestNonce,
      gasLimit: preflight.submissionGasLimit,
      accessList: preflight.accessList,
    });
    record.initialization.rpcLookupVerified = true;
    record.initialization.minedAtSubmissionCheck = submittedTransaction.blockNumber !== null;
    record.initialization.transactionType = submittedTransaction.type ?? null;
    record.initialization.gasPrice = submittedTransaction.gasPrice
      ? BigInt(submittedTransaction.gasPrice)
      : null;
    record.initialization.maxFeePerGas = submittedTransaction.maxFeePerGas
      ? BigInt(submittedTransaction.maxFeePerGas)
      : null;
    record.initialization.maxPriorityFeePerGas = submittedTransaction.maxPriorityFeePerGas
      ? BigInt(submittedTransaction.maxPriorityFeePerGas)
      : null;
    await saveRecord(record);
    console.log(
      submittedTransaction.blockNumber === null
        ? "  RPC acceptance: transaction is present in the pending pool"
        : `  RPC acceptance: transaction is already in block ${BigInt(submittedTransaction.blockNumber)}`,
    );

    const receipt = await publicClient.waitForTransactionReceipt({
      hash: broadcastHash,
      confirmations: config.confirmations,
      timeout: config.receiptTimeoutMs,
    });
    if (receipt.status !== "success") {
      throw new Error(`Step 8 transaction reverted: ${broadcastHash}.`);
    }

    const audit = await auditInitializedValidatorSet(
      publicClient,
      config.proxyAddress,
      preflight.canonical,
      uiSnapshot.validatorManagerArtifact.abi,
    );
    const initialized = await publicClient.readContract({
      address: config.proxyAddress,
      abi: uiSnapshot.validatorManagerArtifact.abi,
      functionName: "isValidatorSetInitialized",
    });
    if (!initialized) throw new Error("Postcheck says validator set is still uninitialized.");
    const events = parseEventLogs({
      abi: uiSnapshot.validatorManagerArtifact.abi,
      logs: receipt.logs,
      eventName: "RegisteredInitialValidator",
      strict: false,
    });
    if (events.length !== preflight.canonical.canonicalValidators.length) {
      throw new Error(
        `Receipt emitted ${events.length} RegisteredInitialValidator events; ` +
          `expected ${preflight.canonical.canonicalValidators.length}.`,
      );
    }
    record.initialization = {
      ...record.initialization,
      transactionBroadcast: true,
      transactionHash: broadcastHash,
      status: "confirmed",
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
    };
    record.postcheck = {
      initialized: true,
      totalWeight: audit.totalWeight,
      registeredInitialValidatorEvents: events.length,
      validators: audit.validators,
    };
    record.status = "complete";
    record.completedAt = new Date().toISOString();
    const outputPath = await saveRecord(record);
    console.log(`  Confirmed in block: ${receipt.blockNumber}`);
    console.log(`  Total validator weight: ${audit.totalWeight}`);
    console.log(`  Active initial validators: ${audit.validators.length}`);
    console.log("\nBuilder Hub step 8 completed successfully.");
    console.log(`Step 8 record: ${outputPath}`);
  } catch (error) {
    if (record.initialization?.transactionHash) {
      try {
        const pendingState = await inspectSignerPendingState(
          publicClient,
          account.address,
          record.initialization.transactionHash,
        );
        record.initialization.status = pendingState.previousStatus;
        record.initialization.latestNonce = pendingState.latestNonce;
        record.initialization.pendingNonce = pendingState.pendingNonce;
        record.status = pendingState.previousStatus === "pending"
          ? "pending_confirmation"
          : "confirmation_unknown_or_failed";
      } catch (inspectionError) {
        record.status = "confirmation_unknown_or_failed";
        record.pendingInspectionError = redactError(inspectionError, config);
      }
    } else {
      record.status = "failed";
    }
    record.failedAt = new Date().toISOString();
    record.error = redactError(error, config);
    const outputPath = await saveRecord(record);
    console.error(`Step 8 failure record: ${outputPath}`);
    throw error;
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    printHelp();
    return;
  }
  const unknownArgs = [...args].filter(
    (arg) => !["--check", "--print-cast", "--execute"].includes(arg),
  );
  const selectedModes = ["--check", "--print-cast", "--execute"].filter((arg) => args.has(arg));
  if (unknownArgs.length > 0 || selectedModes.length > 1) {
    printHelp();
    throw new Error(`Invalid arguments: ${[...args].join(" ")}`);
  }
  const execute = args.has("--execute");
  const printCast = args.has("--print-cast");

  console.log("Resolving the latest successful Builders Hub Production deployment...");
  const uiSnapshot = await resolveAndPersistLatestProductionUi(SHARED_RESOURCES_ROOT, {
    githubToken: process.env.GITHUB_TOKEN?.trim() || undefined,
  });
  printUiSnapshot(uiSnapshot);
  assertInstalledDependenciesMatchUi(uiSnapshot);

  const baseConfig = loadBaseConfig();
  const handoff = resolveStep7Handoff(
    baseConfig.chainId,
    baseConfig.explicitSubnetId,
    baseConfig.explicitProxyAddress,
  );
  const config = { ...baseConfig, ...handoff, handoff };
  const clients = makeClients(config);

  const [metadata, aggregatorRelease] = await Promise.all([
    resolveConversionMetadata(config),
    resolveSignatureAggregatorReleaseTag({
      tagName: signatureAggregatorReleaseTagFromEnv(),
      githubToken: process.env.GITHUB_TOKEN?.trim() || undefined,
    }),
  ]);
  const extracted = await extractSubnetToL1ConversionDataFromPChainTx({
    txId: metadata.conversionTxId,
    pChainRpcUrl: config.pChainRpcUrl,
    networkId: config.avalancheNetworkId,
  });
  const signingMetadata = await validateConversionAgainstGlacier(
    config,
    metadata,
    extracted,
  );
  const initialState = await inspectManagerState(
    clients.publicClient,
    clients.account,
    config,
    uiSnapshot.validatorManagerArtifact.abi,
  );
  let castInstallation = null;
  if (
    execute &&
    !initialState.initialized &&
    baseConfig.submissionBackend === "cast"
  ) {
    castInstallation = await resolveCastInstallation(baseConfig.explicitCastBinary);
    console.log(`Foundry submission backend ready: ${castInstallation.version}`);
    console.log(`  Binary: ${castInstallation.binary}`);
  }
  if (!initialState.initialized) {
    const managerMatchesMarch =
      uiSnapshot.provenance.validatorManager.fileSha256 ===
      MARCH_2026_KNOWN_GOOD.validatorManagerArtifactSha256;
    const messagesMatchMarch =
      uiSnapshot.provenance.validatorMessages.fileSha256 ===
      MARCH_2026_KNOWN_GOOD.validatorMessagesArtifactSha256;
    console.log(
      `March 3–12, 2026 contract parity: ValidatorManager=${managerMatchesMarch ? "match" : "changed"}, ` +
        `ValidatorMessages=${messagesMatchMarch ? "match" : "changed"}`,
    );
    console.log(
      `Step 8 submission backend: ${
        baseConfig.submissionBackend === "ledger-direct"
          ? "Core-style direct Ledger SDK raw transaction"
          : baseConfig.submissionBackend === "viem"
          ? "direct Viem writeContract (March UI parity)"
          : "Foundry cast (explicit override)"
      }`,
    );
  }
  if (!initialState.initialized) {
    const previousAttempt = loadPreviousStep8Broadcast(config.chainId);
    const nonceState = await assertSignerHasNoPendingTransaction(
      clients.publicClient,
      clients.account.address,
      previousAttempt,
    );
    console.log(
      `Signer nonce check passed: latest=${nonceState.latestNonce}, pending=${nonceState.pendingNonce}`,
    );
    if (previousAttempt) {
      console.log(
        `  Previous Step 8 transaction ${previousAttempt.transactionHash}: ${nonceState.previousStatus}`,
      );
    }
  }
  if (!initialState.initialized && config.validatorApiUrl) {
    console.log(`Checking actual validator health: ${config.validatorApiUrl}`);
    const validatorHealth = await inspectValidatorHealth(config.validatorApiUrl);
    const healthWarnings = collectValidatorHealthWarnings(validatorHealth);
    if (healthWarnings.length > 0) {
      console.log("Actual validator health reported non-blocking warnings; continuing:");
      for (const warning of healthWarnings) console.log(`  ${warning}`);
    } else {
      console.log("Actual validator health check passed");
    }
  }

  let aggregatorInstallation = {
    metadata: {
      archiveSha256: null,
      binarySha256: null,
      cacheHit: null,
    },
  };
  let signedMessageHex;
  if (!initialState.initialized) {
    aggregatorInstallation = await ensureSignatureAggregatorBinary(
      SHARED_RESOURCES_ROOT,
      aggregatorRelease,
      {
        githubToken: process.env.GITHUB_TOKEN?.trim() || undefined,
        forceDownload: config.aggregatorForceDownload,
      },
    );
    printAggregatorRelease(aggregatorRelease, aggregatorInstallation);
    console.log("Resolving validator peers for local signature aggregation...");
    const aggregatorPeerSelection = await selectAggregatorPeersForSubnet({
      pChainRpcUrl: config.pChainRpcUrl,
      avalancheApiBaseUrl: config.aggregatorApiBaseUrl,
      signingSubnetId: signingMetadata.signingSubnetId,
      manualPeers: config.aggregatorManualPeers,
      validatorApiUrl: config.validatorApiUrl,
      autoDiscover: config.aggregatorAutoDiscoverPeers,
      timeoutMs: config.aggregatorDiscoveryTimeoutMs,
    });
    for (const line of aggregatorPeerSelectionLogLines(aggregatorPeerSelection)) {
      console.log(`  ${line}`);
    }
    if (
      config.aggregatorRequireDiscoveredQuorum &&
      !aggregatorPeerSelection.coverage.hasDiscoveredQuorum
    ) {
      throw new Error(
        "Configured/discovered aggregator peers do not cover the 67% signing quorum. " +
          "Add missing validators to STEP8_AGGREGATOR_MANUAL_PEERS or make them visible via info.peers.",
      );
    }
    console.log("Starting the verified local signature aggregator...");
    const service = await startLocalSignatureAggregator({
      projectRoot: SHARED_RESOURCES_ROOT,
      binaryPath: aggregatorInstallation.binaryPath,
      chainId: config.chainId,
      avalancheApiBaseUrl: config.aggregatorApiBaseUrl,
      signingSubnetId: signingMetadata.signingSubnetId,
      apiPort: config.aggregatorPort,
      metricsPort: config.aggregatorMetricsPort,
      allowPrivateIPs: config.aggregatorAllowPrivateIPs,
      manuallyTrackedPeers: aggregatorPeerSelection.peers,
      startupTimeoutMs: config.aggregatorStartupTimeoutMs,
    });
    try {
      console.log(`  Local API: ${service.baseUrl}`);
      console.log(`  Service log: ${service.logPath}`);
      console.log("Collecting validator BLS signatures at 67% quorum...");
      signedMessageHex = await aggregateLocalSignatures({
        baseUrl: service.baseUrl,
        unsignedMessageHex: extracted.unsignedMessageHex,
        justificationHex: extracted.justificationHex,
        signingSubnetId: signingMetadata.signingSubnetId,
        timeoutMs: config.aggregationTimeoutMs,
        onRetry: ({ attempt, delayMs }) => {
          console.log(
            `  Validator stake connection not ready after attempt ${attempt}; retrying in ${delayMs} ms`,
          );
        },
      });
      validateSignedWarpMessage(signedMessageHex, extracted.unsignedMessageHex);
      console.log("  Aggregate signature collected and matched to the conversion message");
    } finally {
      await service.stop();
      console.log("  Local signature aggregator stopped");
    }
  } else {
    console.log("Validator set is already initialized; signature aggregation is unnecessary.");
  }

  const preflight = await buildStep8Preflight(
    clients.publicClient,
    clients.account,
    config,
    extracted,
    signedMessageHex,
    ValidatorManagerAbi,
    uiSnapshot.validatorManagerArtifact.abi,
  );
  printPreflight(config, clients.account, metadata, extracted, signingMetadata, preflight);

  let generatedCastCommand = null;
  if (!preflight.alreadyInitialized) {
    generatedCastCommand = await saveBuilderUiCastCommand(config, preflight);
    console.log(`  Builder Hub cast command: ${generatedCastCommand.outputPath}`);
    console.log(`  Builder Hub cast command SHA-256: ${generatedCastCommand.sha256}`);
    if (printCast) {
      console.log("\nExact Builder Hub manual command:\n");
      console.log(generatedCastCommand.command);
    }
  }

  if (!execute) {
    console.log(
      printCast
        ? "\nGenerate mode only: no EVM transaction was signed or broadcast."
        : "\nCheck mode only: no EVM transaction was signed or broadcast.",
    );
    if (preflight.alreadyInitialized) console.log("Step 8 is already complete and verified.");
    else console.log("Run `npm run deploy:step8:local-validator` when every value above is correct.");
    return;
  }

  console.log(
    preflight.alreadyInitialized
      ? "\nEXECUTE mode selected, but the verified validator set is already initialized."
      : "\nEXECUTE mode selected: one irreversible initializeValidatorSet transaction will be broadcast.",
  );
  await executeStep8(
    config,
    clients,
    metadata,
    extracted,
    signingMetadata,
    preflight,
    uiSnapshot,
    aggregatorRelease,
    aggregatorInstallation,
    castInstallation,
    generatedCastCommand,
  );
}

const isEntryPoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  main().catch((error) => {
    console.error(`\nStep 8 failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
