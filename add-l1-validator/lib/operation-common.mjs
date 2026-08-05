import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { utils as avalancheJsUtils } from "@avalabs/avalanchejs";
import { createAvalancheWalletClient } from "@avalanche-sdk/client";
import { privateKeyToAvalancheAccount } from "@avalanche-sdk/client/accounts";
import { signXPTransaction } from "@avalanche-sdk/client/methods/wallet";
import { avaxToNanoAvax, hexToCB58 } from "@avalanche-sdk/client/utils";
import {
  extractL1ValidatorWeightMessageFromPChainTx,
  extractRegisterL1ValidatorMessageFromPChainTx,
} from "@avalanche-sdk/interchain/validator-manager";
import {
  P_CHAIN_BLOCKCHAIN_ID,
  extractWarpMessageFromReceipt,
  getRegistrationJustification,
  newL1ValidatorRegistrationMessage,
  newL1ValidatorWeightMessage,
  newWarpMessage,
  packWarpIntoAccessList,
} from "@avalanche-sdk/interchain/warp";
import dotenv from "dotenv";
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  formatEther,
  fromBytes,
  getAddress,
  hexToBytes,
  http,
  isAddress,
  isHex,
  parseEventLogs,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  aggregateLocalSignatures,
  ensureSignatureAggregatorBinary,
  resolveLatestSignatureAggregatorRelease,
  resolveSignatureAggregatorReleaseTag,
  startLocalSignatureAggregator,
} from "./signature-aggregator.mjs";
import {
  ledgerEvmBackend,
  sendLedgerEvmTransaction,
} from "../../shared-resources/lib/ledger-evm-signer.mjs";
import {
  loadPChainPrivateKeyFromEnvOrFile,
  loadPrivateKeyFromEnvOrFile,
} from "../../shared-resources/lib/private-key-loader.mjs";

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000";
export const MAX_UINT64 = (1n << 64n) - 1n;

const avalancheMainnetChain = defineChain({
  id: 43114,
  name: "Avalanche",
  nativeCurrency: { decimals: 18, name: "Avalanche", symbol: "AVAX" },
  rpcUrls: { default: { http: ["https://api.avax.network/ext/bc/C/rpc"] } },
});

const avalancheFujiChain = defineChain({
  id: 43113,
  name: "Avalanche Fuji",
  nativeCurrency: { decimals: 18, name: "Avalanche Fuji", symbol: "AVAX" },
  rpcUrls: { default: { http: ["https://api.avax-test.network/ext/bc/C/rpc"] } },
  testnet: true,
});

function defaultPChainApiBaseUrl(network) {
  return network === "mainnet" ? "https://api.avax.network" : "https://api.avax-test.network";
}

function defaultPChainRpcUrl(network) {
  return `${defaultPChainApiBaseUrl(network)}/ext/bc/P`;
}

const WELL_KNOWN_AVALANCHE_CONTEXT = Object.freeze({
  1: Object.freeze({
    networkID: 1,
    hrp: "avax",
    xBlockchainID: "2oYMBNV4eNHyqk2fjjV5nVQLDbtmNJzq5s3qs3Lo6ftnC6FByM",
    pBlockchainID: "11111111111111111111111111111111LpoYY",
    cBlockchainID: "2q9e4r6Mu3U68nU1fYjgbR6JvwrRx36CohpAX5UQxse55x1Q5",
    avaxAssetID: "FvwEAhmxKfeiG8SnEvq42hc6whRyY3EFYAvebMqDNDGCgxN5Z",
    baseTxFee: 1_000_000n,
    createAssetTxFee: 10_000_000n,
  }),
  5: Object.freeze({
    networkID: 5,
    hrp: "fuji",
    xBlockchainID: "2JVSBoinj9C2J33VntvzYtVJNZdN2NKiwwKjcumHUWEb5DbBrm",
    pBlockchainID: "11111111111111111111111111111111LpoYY",
    cBlockchainID: "yH8D7ThNJkxmtkuv2jgBa4P1Rn3Qpr4pPr7QYNfcdoS6k6HWp",
    avaxAssetID: "U8iRqJoiJm8xZHAacmvYyZVwqQx6uDNtQeP3CQ6fcgQk3JqnK",
    baseTxFee: 1_000_000n,
    createAssetTxFee: 10_000_000n,
  }),
});

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { _: [], flags: new Set() };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) {
      args._.push(item);
      continue;
    }
    const eqIndex = item.indexOf("=");
    if (eqIndex !== -1) {
      args[item.slice(2, eqIndex)] = item.slice(eqIndex + 1);
      continue;
    }
    const key = item.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
    } else {
      args.flags.add(key);
      args[key] = true;
    }
  }
  return args;
}

export async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export async function loadOperationEnv(operationRoot) {
  const localEnvPath = join(operationRoot, ".env");

  if (await pathExists(localEnvPath)) dotenv.config({ path: localEnvPath, override: false });

  return process.env;
}

export function boolEnv(env, name, defaultValue = false) {
  const raw = env[name];
  if (raw === undefined || raw === "") return defaultValue;
  return ["1", "true", "yes", "y"].includes(String(raw).trim().toLowerCase());
}

export function requiredEnv(env, names, description = "required value") {
  const candidates = Array.isArray(names) ? names : [names];
  for (const name of candidates) {
    const value = env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  throw new Error(`Missing ${description}: set ${candidates.join(" or ")} in .env.`);
}

export function optionalEnv(env, names, defaultValue = "") {
  const candidates = Array.isArray(names) ? names : [names];
  for (const name of candidates) {
    const value = env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return defaultValue;
}

export function enumEnv(env, names, defaultValue, allowedValues, description) {
  const value = optionalEnv(env, names, defaultValue).toLowerCase();
  if (!allowedValues.includes(value)) {
    throw new Error(`${description} must be one of: ${allowedValues.join(", ")}.`);
  }
  return value;
}

export function evmSignerMode(env) {
  return enumEnv(
    env,
    ["EVM_SIGNER_MODE", "SIGNER_MODE"],
    "private-key",
    ["private-key", "ledger"],
    "EVM signer mode",
  );
}

export function pChainSignerMode(env) {
  return enumEnv(
    env,
    ["P_CHAIN_SIGNER_MODE", "PCHAIN_SIGNER_MODE", "SIGNER_MODE"],
    "private-key",
    ["private-key", "ledger"],
    "P-Chain signer mode",
  );
}

export function ledgerEvmAddress(env) {
  return requiredAddress(
    requiredEnv(env, ["LEDGER_EVM_ADDRESS", "EVM_SIGNER_ADDRESS", "SIGNER_ADDRESS"], "Ledger EVM signer address"),
    "Ledger EVM signer address",
  );
}

export function ledgerPChainAddress(env) {
  return requiredEnv(
    env,
    ["LEDGER_P_CHAIN_ADDRESS", "P_CHAIN_SIGNER_ADDRESS", "PCHAIN_SIGNER_ADDRESS"],
    "Ledger P-Chain signer address",
  );
}

export function castBinary(env) {
  return optionalEnv(env, ["CAST_BINARY", "FOUNDRY_CAST_BINARY"], "cast");
}

export function avalancheCliBinary(env) {
  return optionalEnv(env, ["AVALANCHE_CLI_BINARY", "AVALANCHE_BINARY"], "avalanche");
}

function quoteShell(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function parseTransactionHash(output) {
  const match = String(output).match(/0x[0-9a-fA-F]{64}/);
  if (!match) throw new Error(`Could not find transaction hash in command output: ${String(output).slice(0, 500)}`);
  return match[0];
}

function formatCastSendError(error) {
  const stdout = String(error?.stdout || "").trim();
  const stderr = String(error?.stderr || "").trim();
  const message = String(error?.message || "").trim();
  const combined = [stderr, stdout, message].filter(Boolean).join("\n");
  const lines = ["Foundry cast failed while requesting a Ledger-backed EVM transaction signature."];

  if (/APDU Response error|APDU_CODE|0x6a80|data invalid|6984/i.test(combined)) {
    lines.push(
      "Ledger returned an APDU data-invalid response. Public-key reads may still work, but the app rejected this contract transaction payload.",
      "On the physical Ledger, open the Avalanche app settings and enable Blind signing / Contract data if that option is available, then retry.",
      "If the Avalanche app/firmware still rejects the payload, use the Ethereum app/another Ledger or switch the EVM signer to private-key mode for this EVM transaction.",
    );
  } else if (/empty response|could not connect|ledger device/i.test(combined)) {
    lines.push("Check that the Ledger is connected, unlocked, and that no other wallet application is using it.");
  }

  if (stderr) lines.push(`cast stderr: ${stderr.slice(0, 1200)}`);
  else if (stdout) lines.push(`cast stdout: ${stdout.slice(0, 1200)}`);
  else if (message) lines.push(`cast error: ${message.split("\n")[0]}`);
  return lines.join("\n");
}

function ledgerCastArgs(env, fromAddress) {
  const args = ["--ledger", "--from", fromAddress];
  const derivationPath = optionalEnv(env, ["LEDGER_DERIVATION_PATH", "LEDGER_EVM_DERIVATION_PATH"], "");
  if (derivationPath) args.push("--mnemonic-derivation-path", derivationPath);
  return args;
}

export async function sendEvmWithCast({
  env,
  publicClient,
  to,
  calldata,
  accessList,
  gasLimit,
  rpcUrl,
  chainId,
  from,
}) {
  const backend = ledgerEvmBackend(env);
  if (backend === "core") {
    const result = await sendLedgerEvmTransaction({
      env,
      packageRoot: PACKAGE_ROOT,
      publicClient,
      rpcUrl,
      chainId,
      from,
      to,
      calldata,
      accessList,
      gasLimit,
      warn: (message) => console.warn(`  ${message}`),
    });
    const receipt = await waitForEvmReceipt(publicClient, result.hash, env);
    return { hash: result.hash, receipt, ledger: result };
  }

  const args = [
    "send",
    "--rpc-url",
    rpcUrl,
    "--chain",
    String(chainId),
    ...ledgerCastArgs(env, from),
    "--async",
  ];
  if (accessList) args.push("--access-list", JSON.stringify(accessList));
  if (gasLimit) args.push("--gas-limit", String(gasLimit));
  if (boolEnv(env, "CAST_LEGACY", false)) args.push("--legacy");
  args.push(to, calldata);

  let stdout;
  let stderr;
  try {
    ({ stdout, stderr } = await execFileAsync(castBinary(env), args, { maxBuffer: 8 * 1024 * 1024 }));
  } catch (error) {
    throw new Error(formatCastSendError(error), { cause: error });
  }
  const hash = parseTransactionHash(`${stdout}\n${stderr}`);
  const receipt = await waitForEvmReceipt(publicClient, hash, env);
  return { hash, receipt, commandArgs: args, stdout, stderr };
}

export function resolveSharedResourcesRoot(operationRoot, env = process.env) {
  return resolve(operationRoot, optionalEnv(env, "SHARED_RESOURCES_DIR", "../shared-resources"));
}

export function resolveSharedArtifactPath(operationRoot, env, fileName) {
  return join(resolveSharedResourcesRoot(operationRoot, env), "artifacts", fileName);
}

export function requiredHex(value, name, { bytes } = {}) {
  const withPrefix = value.startsWith("0x") ? value : `0x${value}`;
  if (!isHex(withPrefix)) throw new Error(`${name} must be hex.`);
  if (bytes !== undefined && withPrefix.length !== 2 + bytes * 2) {
    throw new Error(`${name} must be ${bytes} bytes. Got ${(withPrefix.length - 2) / 2} bytes.`);
  }
  return withPrefix;
}

export function requiredAddress(value, name) {
  if (!isAddress(value)) throw new Error(`${name} must be a valid EVM address.`);
  return getAddress(value);
}

export function parsePositiveBigInt(value, name, { allowZero = false } = {}) {
  if (!/^\d+$/.test(String(value))) throw new Error(`${name} must be an integer.`);
  const parsed = BigInt(value);
  if (parsed === 0n && !allowZero) throw new Error(`${name} must be greater than zero.`);
  return parsed;
}

export function parseUint64(value, name, { allowZero = false } = {}) {
  const parsed = parsePositiveBigInt(value, name, { allowZero });
  if (parsed > MAX_UINT64) throw new Error(`${name} must fit uint64.`);
  return parsed;
}

export function parseNodeID(nodeID) {
  if (!nodeID) throw new Error("NodeID is required.");
  const nodeIDWithoutPrefix = nodeID.replace(/^NodeID-/, "");
  const decodedID = avalancheJsUtils.base58.decode(nodeIDWithoutPrefix);
  const nodeIDHex = fromBytes(decodedID, "hex");
  return nodeIDHex.slice(0, -8);
}

export function parsePChainAddress(address) {
  if (!address) throw new Error("P-Chain owner address is required.");
  if (address.startsWith("0x")) return requiredAddress(address, "P-Chain owner hex address");
  try {
    const addressBytes = avalancheJsUtils.bech32ToBytes(address);
    return requiredAddress(fromBytes(addressBytes, "hex"), `P-Chain owner address ${address}`);
  } catch (error) {
    throw new Error(
      `Invalid P-Chain owner address ${address}. Expected P-fuji..., P-avax..., or 0x address.`,
      { cause: error },
    );
  }
}

export function splitCsv(value) {
  if (!value) return [];
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parsePChainOwner({ addressesCsv, threshold, defaultAddress, label }) {
  const addresses = splitCsv(addressesCsv || defaultAddress).map(parsePChainAddress);
  const parsedThreshold = Number(threshold || (addresses.length > 0 ? 1 : 0));
  if (!Number.isInteger(parsedThreshold) || parsedThreshold < 0) {
    throw new Error(`${label} threshold must be a non-negative integer.`);
  }
  if (parsedThreshold > addresses.length) {
    throw new Error(`${label} threshold cannot exceed address count.`);
  }
  if (addresses.length === 0 || parsedThreshold === 0) {
    throw new Error(`${label} must include at least one owner address with threshold >= 1.`);
  }
  return { threshold: parsedThreshold, addresses };
}

export function networkSettings(env) {
  const network = optionalEnv(env, ["AVALANCHE_NETWORK", "NETWORK"], "fuji").toLowerCase();
  if (!["fuji", "mainnet"].includes(network)) {
    throw new Error("AVALANCHE_NETWORK must be fuji or mainnet.");
  }
  const avalancheNetworkID =
    Number(optionalEnv(env, "AVALANCHE_NETWORK_ID", network === "mainnet" ? "1" : "5"));
  const pChainRpcUrl = optionalEnv(
    env,
    ["P_CHAIN_RPC_URL", "PCHAIN_RPC_URL"],
    defaultPChainRpcUrl(network),
  );
  const avalancheApiBaseUrl = optionalEnv(
    env,
    ["AVALANCHE_API_BASE_URL", "AGGREGATOR_API_BASE_URL"],
    network === "mainnet" ? "https://api.avax.network" : "https://api.avax-test.network",
  );
  const pChainApiBaseUrl = optionalEnv(
    env,
    ["P_CHAIN_API_BASE_URL", "PCHAIN_API_BASE_URL", "AVALANCHE_WALLET_API_BASE_URL"],
    defaultPChainApiBaseUrl(network),
  );
  const pChainContextApiBaseUrl = optionalEnv(
    env,
    ["P_CHAIN_CONTEXT_API_BASE_URL", "PCHAIN_CONTEXT_API_BASE_URL", "AVALANCHE_CONTEXT_API_BASE_URL"],
    pChainApiBaseUrl,
  );
  return {
    network,
    avalancheNetworkID,
    pChainRpcUrl,
    avalancheApiBaseUrl,
    pChainApiBaseUrl,
    pChainContextApiBaseUrl,
    sdkChain: network === "mainnet" ? avalancheMainnetChain : avalancheFujiChain,
  };
}

export function createL1Clients(env) {
  const rpcUrl = requiredEnv(env, "L1_RPC_URL", "L1 RPC URL");
  const chainId = Number(requiredEnv(env, "L1_CHAIN_ID", "L1 EVM chain ID"));
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("L1_CHAIN_ID must be a positive number.");
  const signerMode = evmSignerMode(env);
  const account =
    signerMode === "ledger"
      ? { address: ledgerEvmAddress(env), type: "ledger" }
      : privateKeyToAccount(loadPrivateKeyFromEnvOrFile({ env, baseDir: PACKAGE_ROOT }));
  const chain = defineChain({
    id: chainId,
    name: optionalEnv(env, "L1_CHAIN_NAME", `Avalanche L1 ${chainId}`),
    nativeCurrency: {
      name: optionalEnv(env, "NATIVE_TOKEN_NAME", "COIN"),
      symbol: optionalEnv(env, "NATIVE_TOKEN_SYMBOL", "COIN"),
      decimals: 18,
    },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const transport = http(rpcUrl);
  return {
    signerMode,
    rpcUrl,
    chainId,
    chain,
    account,
    publicClient: createPublicClient({ chain, transport }),
    walletClient: signerMode === "ledger" ? null : createWalletClient({ account, chain, transport }),
  };
}

export function createPChainWallet(env) {
  const signerMode = pChainSignerMode(env);
  const settings = networkSettings(env);
  if (signerMode === "ledger") {
    return {
      ...settings,
      signerMode,
      account: null,
      client: null,
      pChainAddress: ledgerPChainAddress(env),
    };
  }
  const privateKey = loadPChainPrivateKeyFromEnvOrFile({ env, baseDir: PACKAGE_ROOT });
  const account = privateKeyToAvalancheAccount(privateKey);
  const client = createAvalancheWalletClient({
    account,
    chain: settings.sdkChain,
    transport: { type: "http", url: settings.pChainApiBaseUrl },
  });
  return {
    ...settings,
    signerMode,
    account,
    client,
    pChainAddress: account.getXPAddress("P", settings.network === "mainnet" ? "avax" : "fuji"),
  };
}

export async function loadValidatorManagerAbi(operationRoot, env) {
  const configuredArtifactPath = optionalEnv(env, "VALIDATOR_MANAGER_ARTIFACT_PATH", "");
  const artifactPath = configuredArtifactPath
    ? resolve(operationRoot, configuredArtifactPath)
    : resolveSharedArtifactPath(operationRoot, env, "ValidatorManager.json");
  let artifact;
  try {
    artifact = JSON.parse(await readFile(artifactPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(
        `Missing ValidatorManager artifact at ${artifactPath}. Run npm run sync:ui-artifact in ` +
          "builder-hub-ui-initialization to refresh the shared Builder Hub artifacts.",
        { cause: error },
      );
    }
    throw error;
  }
  if (!Array.isArray(artifact.abi)) throw new Error(`No abi array in ${artifactPath}.`);
  return { artifactPath, abi: artifact.abi };
}

export async function readValidator(publicClient, abi, managerAddress, validationID) {
  const validator = await publicClient.readContract({
    address: managerAddress,
    abi,
    functionName: "getValidator",
    args: [validationID],
  });
  return {
    status: validator.status ?? validator[0],
    nodeID: validator.nodeID ?? validator[1],
    startingWeight: validator.startingWeight ?? validator[2],
    sentNonce: validator.sentNonce ?? validator[3],
    receivedNonce: validator.receivedNonce ?? validator[4],
    weight: validator.weight ?? validator[5],
    startTime: validator.startTime ?? validator[6],
    endTime: validator.endTime ?? validator[7],
  };
}

export async function readValidationIdByNodeId(publicClient, abi, managerAddress, nodeIDHex) {
  const validationID = await publicClient.readContract({
    address: managerAddress,
    abi,
    functionName: "getNodeValidationID",
    args: [nodeIDHex],
  });
  return validationID;
}

export async function assertManagerOwnerIfConfigured({ env, publicClient, abi, managerAddress, signer }) {
  if (boolEnv(env, "SKIP_OWNER_CHECK", false)) return { skipped: true };
  const owner = await publicClient.readContract({
    address: managerAddress,
    abi,
    functionName: "owner",
  });
  const normalizedOwner = getAddress(owner);
  const normalizedSigner = getAddress(signer);
  if (normalizedOwner !== normalizedSigner) {
    throw new Error(
      `Signer ${normalizedSigner} is not ValidatorManager owner ${normalizedOwner}. ` +
        "For PoAManager/multisig-owned flows, use Builders Hub or set SKIP_OWNER_CHECK=true only if the target contract/function is intentionally different.",
    );
  }
  return { owner: normalizedOwner, signer: normalizedSigner };
}

export async function waitForEvmReceipt(publicClient, hash, env) {
  const receipt = await publicClient.waitForTransactionReceipt({
    hash,
    confirmations: Number(optionalEnv(env, "CONFIRMATIONS", "1")),
    timeout: Number(optionalEnv(env, "RECEIPT_TIMEOUT_MS", "180000")),
  });
  if (receipt.status !== "success") throw new Error(`Transaction ${hash} finished with status ${receipt.status}.`);
  return receipt;
}

export async function getSignerBalance(publicClient, address) {
  try {
    return await publicClient.getBalance({ address });
  } catch {
    return null;
  }
}

export async function simulateAndMaybeWrite({
  env,
  execute,
  publicClient,
  walletClient,
  account,
  address,
  abi,
  functionName,
  args,
  accessList,
  gasEnvNames = ["EVM_GAS_LIMIT", "GAS_LIMIT"],
}) {
  const gasLimitRaw = optionalEnv(env, gasEnvNames, "");
  const gasLimit = gasLimitRaw ? BigInt(gasLimitRaw) : undefined;
  const transactionOverrides = {
    ...(accessList ? { accessList } : {}),
    ...(gasLimit ? { gas: gasLimit } : {}),
  };
  const signerAddress = account?.address ?? account;
  const signerMode = evmSignerMode(env);
  const simulationAccount = signerMode === "ledger" ? signerAddress : account;

  const simulation = await publicClient.simulateContract({
    address,
    abi,
    functionName,
    args,
    account: simulationAccount,
    ...transactionOverrides,
  });

  if (!execute) return { simulation, hash: null, receipt: null };

  if (signerMode === "ledger") {
    const calldata = encodeFunctionData({ abi, functionName, args });
    const castResult = await sendEvmWithCast({
      env,
      publicClient,
      to: address,
      calldata,
      accessList,
      gasLimit: gasLimit ? gasLimit.toString() : undefined,
      rpcUrl: publicClient.chain.rpcUrls.default.http[0],
      chainId: publicClient.chain.id,
      from: signerAddress,
    });
    return { simulation, hash: castResult.hash, receipt: castResult.receipt, cast: castResult };
  }

  if (!walletClient) throw new Error("Missing wallet client for private-key EVM signing.");

  const hash = await walletClient.writeContract({
    ...simulation.request,
    ...transactionOverrides,
    account,
  });
  const receipt = await waitForEvmReceipt(publicClient, hash, env);
  return { simulation, hash, receipt };
}

export function extractInitiatedEvent(abi, receipt, eventName) {
  const parsed = parseEventLogs({
    abi,
    eventName,
    logs: receipt.logs,
    strict: false,
  });
  if (!parsed.length) throw new Error(`Could not find ${eventName} in transaction receipt.`);
  return parsed[0].args;
}

export function extractWarpFromReceipt(receipt) {
  const message = extractWarpMessageFromReceipt(receipt);
  if (!message || message === "0x") throw new Error("Could not extract Warp message from EVM receipt.");
  return message.startsWith("0x") ? message : `0x${message}`;
}

export function buildPlatformCliRegisterCommand({ signedWarpMessage, blsProofOfPossession, balanceAvax, network, keyName }) {
  return [
    "platform-cli l1 register-validator \\",
    `  --message "${signedWarpMessage}" \\`,
    `  --pop "${blsProofOfPossession}" \\`,
    `  --balance ${balanceAvax} \\`,
    `  --network ${network}${keyName ? " \\" : ""}`,
    ...(keyName ? [`  --key-name ${keyName}`] : []),
  ].join("\n");
}

export function buildPlatformCliSetWeightCommand({ signedWarpMessage, network, keyName }) {
  return [
    "platform-cli l1 set-validator-weight \\",
    `  --message "${signedWarpMessage}" \\`,
    `  --network ${network}${keyName ? " \\" : ""}`,
    ...(keyName ? [`  --key-name ${keyName}`] : []),
  ].join("\n");
}

function avalancheNetworkFlag(network) {
  return network === "mainnet" ? "--mainnet" : "--fuji";
}

function avalancheLedgerCommandSuffix(env) {
  const lines = ["  --ledger"];
  const ledgerAddrs = optionalEnv(env, ["LEDGER_P_CHAIN_ADDRESSES", "LEDGER_ADDRESSES"], "");
  if (ledgerAddrs) lines.splice(0, 0, `  --ledger-addrs ${quoteShell(ledgerAddrs)} \\`);
  return lines;
}

function signatureAggregatorCliFlags(env) {
  const flags = [];
  const endpoint = optionalEnv(env, "SIGNATURE_AGGREGATOR_BASE_URL", "");
  const version = optionalEnv(env, "SIGNATURE_AGGREGATOR_RELEASE_TAG", "");
  if (endpoint) flags.push(`  --signature-aggregator-endpoint ${quoteShell(endpoint)} \\`);
  if (version) flags.push(`  --signature-aggregator-version ${quoteShell(version.replace(/^signature-aggregator-v/, ""))} \\`);
  return flags;
}

export function buildAvalancheCliAddValidatorLedgerCommand({
  env,
  rpcUrl,
  subnet,
  evmTxHash,
  nodeID,
  blsPublicKey,
  blsProofOfPossession,
  weight,
  balanceAvax,
  remainingBalanceOwner,
  disableOwner,
  validatorManagerOwner,
}) {
  const settings = networkSettings(env);
  return [
    `${avalancheCliBinary(env)} blockchain addValidator \\`,
    `  ${avalancheNetworkFlag(settings.network)} \\`,
    `  --rpc ${quoteShell(rpcUrl)} \\`,
    `  --subnet-id ${quoteShell(subnet)} \\`,
    "  --external-evm-signature \\",
    `  --initiate-tx-hash ${quoteShell(evmTxHash)} \\`,
    `  --node-id ${quoteShell(nodeID)} \\`,
    `  --bls-public-key ${quoteShell(blsPublicKey)} \\`,
    `  --bls-proof-of-possession ${quoteShell(blsProofOfPossession)} \\`,
    `  --weight ${weight.toString()} \\`,
    `  --balance ${balanceAvax} \\`,
    `  --remaining-balance-owner ${quoteShell(remainingBalanceOwner)} \\`,
    `  --disable-owner ${quoteShell(disableOwner)} \\`,
    ...(validatorManagerOwner ? [`  --validator-manager-owner ${quoteShell(validatorManagerOwner)} \\`] : []),
    ...signatureAggregatorCliFlags(env),
    ...avalancheLedgerCommandSuffix(env),
  ].join("\n");
}

export function buildAvalancheCliRemoveValidatorLedgerCommand({
  env,
  evmTxHash,
  nodeID,
  validatorManagerOwner,
}) {
  const settings = networkSettings(env);
  const blockchainName = optionalEnv(env, ["BLOCKCHAIN_NAME", "AVALANCHE_CLI_BLOCKCHAIN_NAME"], "");
  return [
    `${avalancheCliBinary(env)} blockchain removeValidator${blockchainName ? ` ${quoteShell(blockchainName)}` : ""} \\`,
    `  ${avalancheNetworkFlag(settings.network)} \\`,
    "  --external-evm-signature \\",
    `  --initiate-tx-hash ${quoteShell(evmTxHash)} \\`,
    `  --node-id ${quoteShell(nodeID)} \\`,
    ...(validatorManagerOwner ? [`  --validator-manager-owner ${quoteShell(validatorManagerOwner)} \\`] : []),
    ...signatureAggregatorCliFlags(env),
    ...avalancheLedgerCommandSuffix(env),
  ].join("\n");
}

export function buildAvalancheCliChangeWeightLedgerCommand({
  env,
  evmTxHash,
  nodeID,
  newWeight,
  validatorManagerOwner,
}) {
  const settings = networkSettings(env);
  const blockchainName = optionalEnv(env, ["BLOCKCHAIN_NAME", "AVALANCHE_CLI_BLOCKCHAIN_NAME"], "");
  return [
    `${avalancheCliBinary(env)} blockchain changeWeight${blockchainName ? ` ${quoteShell(blockchainName)}` : ""} \\`,
    `  ${avalancheNetworkFlag(settings.network)} \\`,
    "  --external-evm-signature \\",
    `  --initiate-tx-hash ${quoteShell(evmTxHash)} \\`,
    `  --node-id ${quoteShell(nodeID)} \\`,
    `  --weight ${newWeight.toString()} \\`,
    ...(validatorManagerOwner ? [`  --validator-manager-owner ${quoteShell(validatorManagerOwner)} \\`] : []),
    ...signatureAggregatorCliFlags(env),
    ...avalancheLedgerCommandSuffix(env),
  ].join("\n");
}

export function buildCastSendCommand({
  address,
  calldata,
  accessList,
  rpcUrl,
  gasLimit = 2_000_000,
  chainId,
  signerMode = "private-key",
  from,
  ledgerDerivationPath = "",
}) {
  const accessListArg = accessList ? `  --access-list '${JSON.stringify(accessList)}' \\` : null;
  const chainArg = chainId ? [`  --chain ${chainId} \\`] : [];
  const signerArgs =
    signerMode === "ledger"
      ? [
          `  --from ${from} \\`,
          "  --ledger" + (ledgerDerivationPath ? " \\" : ""),
          ...(ledgerDerivationPath ? [`  --mnemonic-derivation-path ${quoteShell(ledgerDerivationPath)}`] : []),
        ]
      : ["  --private-key \"$PRIVATE_KEY\""];
  return [
    `cast send ${address} \\`,
    `  ${calldata} \\`,
    ...(accessListArg ? [accessListArg] : []),
    `  --gas-limit ${gasLimit} \\`,
    `  --rpc-url "${rpcUrl}" \\`,
    ...chainArg,
    ...signerArgs,
  ].join("\n");
}

export async function writeTextFile(path, text, { executable = false } = {}) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, text.endsWith("\n") ? text : `${text}\n`, { mode: executable ? 0o700 : 0o600 });
  if (executable) await chmod(path, 0o700);
}

export function jsonReplacer(_key, value) {
  return typeof value === "bigint" ? value.toString() : value;
}

export async function writeRecord(operationRoot, prefix, data) {
  const recordsDir = join(operationRoot, "records");
  await mkdir(recordsDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(recordsDir, `${prefix}-${stamp}.json`);
  await writeFile(path, `${JSON.stringify(data, jsonReplacer, 2)}\n`, { mode: 0o600 });
  return path;
}

export async function writeCommandRecord(operationRoot, prefix, command) {
  const recordsDir = join(operationRoot, "records");
  await mkdir(recordsDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(recordsDir, `${prefix}-${stamp}.sh`);
  await writeTextFile(path, command, { executable: true });
  return path;
}

export function parseManualPeers(value) {
  return splitCsv(value).map((entry) => {
    const [id, ip] = entry.split("@");
    if (!id || !ip) throw new Error(`Invalid AGGREGATOR_MANUAL_PEERS entry ${entry}. Use NodeID-...@host:port.`);
    return { id, ip };
  });
}

function normalizeAvalancheApiBaseUrl(value) {
  const trimmed = String(value || "").trim().replace(/\/+$/, "");
  const extIndex = trimmed.indexOf("/ext/");
  return extIndex === -1 ? trimmed : trimmed.slice(0, extIndex);
}

async function jsonRpc(url, method, params = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`${method} returned non-JSON HTTP ${response.status}: ${text.slice(0, 200)}`);
    }
    if (!response.ok || payload.error) {
      throw new Error(`${method} failed at ${url}: HTTP ${response.status} ${JSON.stringify(payload.error ?? payload)}`);
    }
    return payload.result;
  } finally {
    clearTimeout(timeout);
  }
}

function hrpFromNetworkID(networkID) {
  const id = Number(networkID);
  if (id === 1) return "avax";
  if (id === 2) return "cascade";
  if (id === 3) return "denali";
  if (id === 4) return "everest";
  if (id === 5) return "fuji";
  if (id === 10) return "testing";
  if (id === 12345) return "local";
  return "custom";
}

function bigintFeeConfig(raw) {
  return {
    ...raw,
    maxCapacity: BigInt(raw.maxCapacity),
    maxPerSecond: BigInt(raw.maxPerSecond),
    minPrice: BigInt(raw.minPrice),
    targetPerSecond: BigInt(raw.targetPerSecond),
    excessConversionConstant: BigInt(raw.excessConversionConstant),
  };
}

export async function fetchPChainWalletContext(apiBaseUrl, timeoutMs = 15_000) {
  const base = normalizeAvalancheApiBaseUrl(apiBaseUrl);
  const [asset, txFee, xChain, pChain, cChain, network, feeConfig] = await Promise.all([
    jsonRpc(`${base}/ext/bc/X`, "avm.getAssetDescription", { assetID: "AVAX" }, timeoutMs),
    jsonRpc(`${base}/ext/bc/X`, "avm.getTxFee", {}, timeoutMs),
    jsonRpc(`${base}/ext/info`, "info.getBlockchainID", { alias: "X" }, timeoutMs),
    jsonRpc(`${base}/ext/info`, "info.getBlockchainID", { alias: "P" }, timeoutMs),
    jsonRpc(`${base}/ext/info`, "info.getBlockchainID", { alias: "C" }, timeoutMs),
    jsonRpc(`${base}/ext/info`, "info.getNetworkID", {}, timeoutMs),
    jsonRpc(`${base}/ext/bc/P`, "platform.getFeeConfig", {}, timeoutMs),
  ]);
  const networkID = Number(network.networkID);
  if (!Number.isSafeInteger(networkID) || networkID <= 0) {
    throw new Error(`Invalid network ID from ${base}/ext/info: ${network.networkID}`);
  }
  return Object.freeze({
    xBlockchainID: xChain.blockchainID,
    pBlockchainID: pChain.blockchainID,
    cBlockchainID: cChain.blockchainID,
    avaxAssetID: asset.assetID,
    baseTxFee: BigInt(txFee.txFee),
    createAssetTxFee: BigInt(txFee.createAssetTxFee),
    networkID,
    hrp: hrpFromNetworkID(networkID),
    platformFeeConfig: bigintFeeConfig(feeConfig),
  });
}

export async function maybeFetchPChainWalletContext(env) {
  const settings = networkSettings(env);
  const timeoutMs = Number(optionalEnv(env, "P_CHAIN_CONTEXT_TIMEOUT_MS", "15000"));
  const wellKnownContext = WELL_KNOWN_AVALANCHE_CONTEXT[settings.avalancheNetworkID];
  if (wellKnownContext) {
    const feeConfig = await jsonRpc(settings.pChainRpcUrl, "platform.getFeeConfig", {}, timeoutMs);
    return Object.freeze({
      ...wellKnownContext,
      platformFeeConfig: bigintFeeConfig(feeConfig),
    });
  }
  const walletBase = normalizeAvalancheApiBaseUrl(settings.pChainApiBaseUrl);
  const contextBase = normalizeAvalancheApiBaseUrl(settings.pChainContextApiBaseUrl);
  if (contextBase === walletBase) return undefined;
  return fetchPChainWalletContext(contextBase, timeoutMs);
}

async function issueSignedPChainTransaction(env, signedTxHex) {
  const settings = networkSettings(env);
  const timeoutMs = Number(optionalEnv(env, "P_CHAIN_SUBMISSION_TIMEOUT_MS", "30000"));
  const submit = async (rpcUrl) => {
    const result = await jsonRpc(
      rpcUrl,
      "platform.issueTx",
      { tx: signedTxHex, encoding: "hex" },
      timeoutMs,
    );
    if (!result?.txID) throw new Error(`platform.issueTx returned an unexpected response: ${JSON.stringify(result)}`);
    return { txId: result.txID, rpcUrl };
  };

  try {
    return await submit(settings.pChainRpcUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const shouldFallback =
      !boolEnv(env, "P_CHAIN_SUBMISSION_DISABLE_FALLBACK", false) &&
      /unknown validator|failed verifying warp messages|NumFilteredValidators/i.test(message);
    if (!shouldFallback) throw error;

    const fallbackUrls = splitCsv(
      optionalEnv(
        env,
        ["P_CHAIN_SUBMISSION_FALLBACK_RPC_URLS", "P_CHAIN_SUBMISSION_FALLBACK_RPC_URL"],
        defaultPChainRpcUrl(settings.network),
      ),
    )
      .map((url) => url.replace(/\/+$/, ""))
      .filter((url) => url && url !== settings.pChainRpcUrl.replace(/\/+$/, ""));

    if (fallbackUrls.length === 0) throw error;

    const fallbackErrors = [];
    for (const fallbackRpcUrl of fallbackUrls) {
      console.warn(
        `  Warning: primary P-Chain submission endpoint rejected Warp verification; retrying platform.issueTx via ${fallbackRpcUrl}`,
      );
      try {
        return { ...(await submit(fallbackRpcUrl)), fallbackFrom: settings.pChainRpcUrl };
      } catch (fallbackError) {
        fallbackErrors.push(fallbackError instanceof Error ? fallbackError.message : String(fallbackError));
      }
    }

    throw new Error(
      `${message}\nP-Chain fallback submission also failed:\n${fallbackErrors.map((e) => `- ${e}`).join("\n")}`,
      { cause: error },
    );
  }
}

async function waitForPChainAccepted(env, txId) {
  const settings = networkSettings(env);
  const sleepMs = Number(optionalEnv(env, "PCHAIN_CONFIRMATION_POLL_MS", "1000"));
  const maxRetries = Number(optionalEnv(env, "PCHAIN_CONFIRMATION_MAX_RETRIES", "120"));
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const status = await jsonRpc(settings.pChainRpcUrl, "platform.getTxStatus", { txID: txId }, 15_000);
    if (["Accepted", "Committed"].includes(status?.status)) return status;
    if (["Rejected", "Dropped"].includes(status?.status)) {
      throw new Error(`P-Chain transaction ${txId} ended with status ${status.status}.`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, sleepMs));
  }
  throw new Error(`Timed out waiting for P-Chain transaction ${txId} to be accepted.`);
}

function peerNodeID(peer) {
  return peer?.nodeID || peer?.id || peer?.ID || peer?.nodeId || "";
}

function peerPublicIP(peer) {
  return peer?.publicIP || peer?.ip || peer?.PublicIP || "";
}

export async function discoverAggregatorPeers(env, signingSubnetId) {
  if (!boolEnv(env, "AGGREGATOR_AUTO_DISCOVER_PEERS", true)) return [];

  const settings = networkSettings(env);
  const timeoutMs = Number(optionalEnv(env, "AGGREGATOR_DISCOVERY_TIMEOUT_MS", "15000"));
  const infoUrl = `${normalizeAvalancheApiBaseUrl(settings.avalancheApiBaseUrl)}/ext/info`;
  const validatorsResult = await jsonRpc(settings.pChainRpcUrl, "platform.getCurrentValidators", {
    subnetID: signingSubnetId,
  }, timeoutMs);
  const validatorNodeIDs = new Set(
    (validatorsResult?.validators || [])
      .map((validator) => validator?.nodeID)
      .filter(Boolean),
  );
  if (validatorNodeIDs.size === 0) return [];

  const discovered = new Map();
  const addPeer = (nodeID, ip) => {
    if (!nodeID || !ip || !validatorNodeIDs.has(nodeID) || discovered.has(nodeID)) return;
    discovered.set(nodeID, { id: nodeID, ip });
  };

  const [nodeIDResult, nodeIPResult, peersResult] = await Promise.allSettled([
    jsonRpc(infoUrl, "info.getNodeID", {}, timeoutMs),
    jsonRpc(infoUrl, "info.getNodeIP", {}, timeoutMs),
    jsonRpc(infoUrl, "info.peers", {}, timeoutMs),
  ]);

  if (nodeIDResult.status === "fulfilled" && nodeIPResult.status === "fulfilled") {
    addPeer(nodeIDResult.value?.nodeID, nodeIPResult.value?.ip);
  }
  if (peersResult.status === "fulfilled") {
    for (const peer of peersResult.value?.peers || []) {
      addPeer(peerNodeID(peer), peerPublicIP(peer));
    }
  }

  return [...discovered.values()];
}

export async function aggregateSignaturesForMessage({
  env,
  operationRoot,
  chainId,
  unsignedMessageHex,
  justificationHex,
  signingSubnetId,
}) {
  const normalizedMessage = requiredHex(unsignedMessageHex, "unsigned Warp message");
  const normalizedJustification = justificationHex ? requiredHex(justificationHex, "Warp justification") : undefined;
  const settings = networkSettings(env);
  const configuredPChainHeight = optionalEnv(env, "AGGREGATOR_P_CHAIN_HEIGHT", "");
  const pChainHeight = configuredPChainHeight
    ? Number(configuredPChainHeight)
    : Number(
        (await jsonRpc(
          settings.pChainRpcUrl,
          "platform.getHeight",
          {},
          Number(optionalEnv(env, "P_CHAIN_CONTEXT_TIMEOUT_MS", "15000")),
        ))?.height,
      );
  if (!Number.isSafeInteger(pChainHeight) || pChainHeight <= 0) {
    throw new Error(`Invalid P-chain height for signature aggregation: ${configuredPChainHeight || pChainHeight}`);
  }
  console.log(`  P-Chain height for Warp signature verification: ${pChainHeight}`);
  const remoteAggregatorUrl = optionalEnv(env, "SIGNATURE_AGGREGATOR_BASE_URL", "");
  if (remoteAggregatorUrl) {
    const signedMessage = await aggregateLocalSignatures({
      baseUrl: remoteAggregatorUrl.replace(/\/$/, ""),
      unsignedMessageHex: normalizedMessage,
      justificationHex: normalizedJustification,
      signingSubnetId,
      pChainHeight,
      timeoutMs: Number(optionalEnv(env, "AGGREGATION_TIMEOUT_MS", "180000")),
      onRetry: ({ attempt, detail }) => console.log(`  Aggregation retry ${attempt}: ${detail}`),
    });
    return {
      signedMessage,
      aggregator: { mode: "remote", baseUrl: remoteAggregatorUrl.replace(/\/$/, "") },
    };
  }

  const sharedResourcesRoot = resolveSharedResourcesRoot(operationRoot, env);
  const configuredBinaryPath = optionalEnv(env, "SIGNATURE_AGGREGATOR_BINARY_PATH", "");
  const binary = configuredBinaryPath
    ? {
        binaryPath: resolve(operationRoot, configuredBinaryPath),
        metadata: {
          source: "SIGNATURE_AGGREGATOR_BINARY_PATH",
          path: resolve(operationRoot, configuredBinaryPath),
        },
      }
    : await (async () => {
        const configuredReleaseTag = optionalEnv(env, "SIGNATURE_AGGREGATOR_RELEASE_TAG", "");
        const release = configuredReleaseTag
          ? await resolveSignatureAggregatorReleaseTag({
              tagName: configuredReleaseTag,
              githubToken: optionalEnv(env, "GITHUB_TOKEN", undefined),
            })
          : await resolveLatestSignatureAggregatorRelease({
              githubToken: optionalEnv(env, "GITHUB_TOKEN", undefined),
              network: settings.network,
            });
        return ensureSignatureAggregatorBinary(sharedResourcesRoot, release, {
          githubToken: optionalEnv(env, "GITHUB_TOKEN", undefined),
          forceDownload: boolEnv(env, "AGGREGATOR_FORCE_DOWNLOAD", false),
        });
      })();
  const binaryStats = await stat(binary.binaryPath);
  if (!binaryStats.isFile()) throw new Error(`SIGNATURE_AGGREGATOR_BINARY_PATH is not a file: ${binary.binaryPath}`);
  await chmod(binary.binaryPath, 0o755);
  const configuredManualPeers = parseManualPeers(optionalEnv(env, "AGGREGATOR_MANUAL_PEERS", ""));
  let aggregatorPeers = configuredManualPeers;
  if (aggregatorPeers.length === 0) {
    try {
      aggregatorPeers = await discoverAggregatorPeers(env, signingSubnetId);
      if (aggregatorPeers.length > 0) {
        console.log(`  Auto-discovered ${aggregatorPeers.length} validator peer(s) for signature aggregation`);
      }
    } catch (error) {
      console.warn(
        `  Warning: automatic aggregator peer discovery failed; continuing without manual peers. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    console.log(`  Using ${aggregatorPeers.length} manually configured validator peer(s) for signature aggregation`);
  }

  const service = await startLocalSignatureAggregator({
    projectRoot: sharedResourcesRoot,
    binaryPath: binary.binaryPath,
    chainId,
    avalancheApiBaseUrl: settings.avalancheApiBaseUrl,
    signingSubnetId,
    apiPort: optionalEnv(env, "AGGREGATOR_PORT", "") ? Number(optionalEnv(env, "AGGREGATOR_PORT")) : undefined,
    metricsPort: optionalEnv(env, "AGGREGATOR_METRICS_PORT", "")
      ? Number(optionalEnv(env, "AGGREGATOR_METRICS_PORT"))
      : undefined,
    allowPrivateIPs: boolEnv(env, "AGGREGATOR_ALLOW_PRIVATE_IPS", false),
    manuallyTrackedPeers: aggregatorPeers,
    logLevel: optionalEnv(env, "AGGREGATOR_LOG_LEVEL", "info"),
    startupTimeoutMs: Number(optionalEnv(env, "AGGREGATOR_STARTUP_TIMEOUT_MS", "120000")),
  });

  try {
    const signedMessage = await aggregateLocalSignatures({
      baseUrl: service.baseUrl,
      unsignedMessageHex: normalizedMessage,
      justificationHex: normalizedJustification,
      signingSubnetId,
      pChainHeight,
      timeoutMs: Number(optionalEnv(env, "AGGREGATION_TIMEOUT_MS", "180000")),
      onRetry: ({ attempt, detail }) => console.log(`  Aggregation retry ${attempt}: ${detail}`),
    });
    return {
      signedMessage,
      aggregator: {
        mode: "local",
        release: binary.metadata,
        sharedResourcesRoot,
        baseUrl: service.baseUrl,
        configPath: service.configPath,
        logPath: service.logPath,
        manuallyTrackedPeers: aggregatorPeers,
        pChainHeight,
      },
    };
  } finally {
    await service.stop();
  }
}

export async function submitRegisterL1ValidatorToPChain({ env, signedWarpMessage, blsProofOfPossession, balanceAvax }) {
  const pchain = createPChainWallet(env);
  if (pchain.signerMode === "ledger") {
    throw new Error(
      "P_CHAIN_SIGNER_MODE=ledger cannot be signed by the current JS SDK path. " +
      "Run the recorded Platform CLI command with a Ledger-backed key, or switch P_CHAIN_SIGNER_MODE=private-key for automated P-Chain submission.",
    );
  }
  const context = await maybeFetchPChainWalletContext(env);
  const txRequest = await pchain.client.pChain.prepareRegisterL1ValidatorTxn({
    initialBalanceInNanoAvax: avaxToNanoAvax(Number(balanceAvax)),
    blsSignature: requiredHex(blsProofOfPossession, "BLS proof of possession"),
    message: requiredHex(signedWarpMessage, "signed Warp message"),
    ...(context ? { context } : {}),
  });
  const signed = await signXPTransaction(pchain.client, { ...txRequest, ...(context ? { context } : {}) });
  const issued = await issueSignedPChainTransaction(env, signed.signedTxHex);
  if (boolEnv(env, "WAIT_FOR_PCHAIN_CONFIRMATION", true)) {
    await waitForPChainAccepted({ ...env, P_CHAIN_RPC_URL: issued.rpcUrl }, issued.txId);
  }
  return {
    txId: issued.txId,
    pChainAddress: pchain.pChainAddress,
    network: pchain.network,
    pChainSubmissionRpcUrl: issued.rpcUrl,
    pChainSubmissionFallbackFrom: issued.fallbackFrom || "",
  };
}

export async function submitSetL1ValidatorWeightToPChain({ env, signedWarpMessage }) {
  const pchain = createPChainWallet(env);
  if (pchain.signerMode === "ledger") {
    throw new Error(
      "P_CHAIN_SIGNER_MODE=ledger cannot be signed by the current JS SDK path. " +
      "Run the recorded Platform CLI command with a Ledger-backed key, then resume the script with --phase complete --pchain-tx <txID>.",
    );
  }
  const context = await maybeFetchPChainWalletContext(env);
  const txRequest = await pchain.client.pChain.prepareSetL1ValidatorWeightTxn({
    message: requiredHex(signedWarpMessage, "signed Warp message"),
    ...(context ? { context } : {}),
  });
  const signed = await signXPTransaction(pchain.client, { ...txRequest, ...(context ? { context } : {}) });
  const issued = await issueSignedPChainTransaction(env, signed.signedTxHex);
  if (boolEnv(env, "WAIT_FOR_PCHAIN_CONFIRMATION", true)) {
    await waitForPChainAccepted({ ...env, P_CHAIN_RPC_URL: issued.rpcUrl }, issued.txId);
  }
  return {
    txId: issued.txId,
    pChainAddress: pchain.pChainAddress,
    network: pchain.network,
    pChainSubmissionRpcUrl: issued.rpcUrl,
    pChainSubmissionFallbackFrom: issued.fallbackFrom || "",
  };
}

export async function runPlatformCli(commandArgs, env) {
  const binary = optionalEnv(env, "PLATFORM_CLI_BIN", "platform-cli");
  const { stdout, stderr } = await execFileAsync(binary, commandArgs, { maxBuffer: 8 * 1024 * 1024 });
  return { stdout, stderr };
}

export async function extractRegisterMessageFromPChainTx(env, txId) {
  const { pChainRpcUrl } = networkSettings(env);
  return extractRegisterL1ValidatorMessageFromPChainTx({ txId, pChainRpcUrl });
}

export async function extractWeightMessageFromPChainTx(env, txId) {
  const { pChainRpcUrl } = networkSettings(env);
  return extractL1ValidatorWeightMessageFromPChainTx({ txId, pChainRpcUrl });
}

export async function buildSignedRegistrationCompletionWarp({
  env,
  operationRoot,
  publicClient,
  chainId,
  validationID,
  subnetId,
  signingSubnetId,
}) {
  const { avalancheNetworkID } = networkSettings(env);
  const inner = newL1ValidatorRegistrationMessage(hexToCB58(validationID), true);
  const unsignedWarp = newWarpMessage(avalancheNetworkID, P_CHAIN_BLOCKCHAIN_ID, "", inner.toHex());
  const justification = await getRegistrationJustification(validationID, subnetId, publicClient);
  if (!justification) throw new Error(`No registration justification found for ${validationID}.`);
  return aggregateSignaturesForMessage({
    env,
    operationRoot,
    chainId,
    unsignedMessageHex: unsignedWarp.toHex(),
    justificationHex: bytesToHex(justification),
    signingSubnetId,
  });
}

export async function buildSignedRemovalCompletionWarp({
  env,
  operationRoot,
  publicClient,
  chainId,
  validationID,
  subnetId,
  signingSubnetId,
}) {
  const { avalancheNetworkID } = networkSettings(env);
  const inner = newL1ValidatorRegistrationMessage(hexToCB58(validationID), false);
  const unsignedWarp = newWarpMessage(avalancheNetworkID, P_CHAIN_BLOCKCHAIN_ID, "", inner.toHex());
  const justification = await getRegistrationJustification(validationID, subnetId, publicClient);
  if (!justification) throw new Error(`No registration justification found for ${validationID}.`);
  return aggregateSignaturesForMessage({
    env,
    operationRoot,
    chainId,
    unsignedMessageHex: unsignedWarp.toHex(),
    justificationHex: bytesToHex(justification),
    signingSubnetId,
  });
}

export async function buildSignedWeightCompletionWarp({
  env,
  operationRoot,
  publicClient,
  chainId,
  validationID,
  nonce,
  weight,
  subnetId,
  signingSubnetId,
}) {
  const { avalancheNetworkID } = networkSettings(env);
  const inner = newL1ValidatorWeightMessage(hexToCB58(validationID), nonce, weight);
  const unsignedWarp = newWarpMessage(avalancheNetworkID, P_CHAIN_BLOCKCHAIN_ID, "", inner.toHex());
  const justification = await getRegistrationJustification(validationID, subnetId, publicClient);
  if (!justification) throw new Error(`No registration justification found for ${validationID}.`);
  return aggregateSignaturesForMessage({
    env,
    operationRoot,
    chainId,
    unsignedMessageHex: unsignedWarp.toHex(),
    justificationHex: bytesToHex(justification),
    signingSubnetId,
  });
}

export function buildAccessListFromSignedWarp(signedMessage) {
  return packWarpIntoAccessList(hexToBytes(requiredHex(signedMessage, "signed Warp message")));
}

export function encodeCompletionCalldata(abi, functionName) {
  return encodeFunctionData({ abi, functionName, args: [0] });
}

export function validatorManagerAddress(env) {
  return requiredAddress(requiredEnv(env, "VALIDATOR_MANAGER_ADDRESS", "ValidatorManager proxy address"), "VALIDATOR_MANAGER_ADDRESS");
}

export function subnetId(env) {
  return requiredEnv(env, "SUBNET_ID", "L1 Subnet ID");
}

export function signingSubnetId(env) {
  return optionalEnv(env, "SIGNING_SUBNET_ID", subnetId(env));
}

export function shortBalance(balance) {
  return balance === null ? "unknown" : `${formatEther(balance)} COIN`;
}
