#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import {
  aggregateSignaturesForMessage,
  assertManagerOwnerIfConfigured,
  boolEnv,
  buildAccessListFromSignedWarp,
  buildCastSendCommand,
  buildPlatformCliRegisterCommand,
  buildSignedRegistrationCompletionWarp,
  createL1Clients,
  encodeCompletionCalldata,
  evmSignerMode,
  extractInitiatedEvent,
  extractRegisterMessageFromPChainTx,
  extractWarpFromReceipt,
  getSignerBalance,
  loadOperationEnv,
  loadValidatorManagerAbi,
  networkSettings,
  optionalEnv,
  parseArgs,
  parseNodeID,
  parsePChainOwner,
  parseUint64,
  pChainSignerMode,
  readValidationIdByNodeId,
  resolvePChainSignerAddress,
  requiredEnv,
  requiredHex,
  shortBalance,
  signingSubnetId,
  simulateAndMaybeWrite,
  splitCsv,
  submitRegisterL1ValidatorToPChain,
  subnetId,
  validatorManagerAddress,
  waitForEvmReceipt,
  writeCommandRecord,
  writeRecord,
  ZERO_BYTES32,
} from "../lib/operation-common.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const OPERATION_ROOT = resolve(SCRIPT_DIR, "..");
const FINAL_COMPLETION_INITIAL_DELAY_MS = 60_000;
const FINAL_COMPLETION_RETRY_DELAY_MS = 120_000;
const FINAL_COMPLETION_MAX_ATTEMPTS = 3;

function help() {
  console.log(`
Add an L1 validator using the same three-leg flow as Avalanche Builders Hub.

Usage:
  node scripts/add-l1-validator.mjs --phase initiate --check
  node scripts/add-l1-validator.mjs --phase initiate --execute
  node scripts/add-l1-validator.mjs --phase pchain --execute --evm-tx 0x...
  node scripts/add-l1-validator.mjs --phase complete --execute --pchain-tx <txID>
  node scripts/add-l1-validator.mjs --phase all --execute

Phases:
  initiate   Calls ValidatorManager.initiateValidatorRegistration(...) on the L1.
  pchain     Extracts the Warp message, aggregates validator signatures, and submits RegisterL1ValidatorTx.
  complete   Extracts the P-Chain registration tx, aggregates the P-Chain acknowledgement Warp, and calls completeValidatorRegistration(0).
  all        Runs initiate -> pchain -> complete in one process.

Required .env values:
  L1_RPC_URL, L1_CHAIN_ID, VALIDATOR_MANAGER_ADDRESS, SUBNET_ID
  NODE_ID, BLS_PUBLIC_KEY, BLS_PROOF_OF_POSSESSION, VALIDATOR_WEIGHT, VALIDATOR_BALANCE_AVAX
  SHARED_RESOURCES_DIR defaults to ../shared-resources for UI artifacts and aggregator cache.

Signer values:
  SIGNER_MODE=private-key (default) or core-wallet.
  For Core Wallet mode set CORE_WALLET_ADDRESS and approve each requested signature in the local browser UI.
  PRIVATE_KEY_FILE can be used instead of PRIVATE_KEY.
  P_CHAIN_PRIVATE_KEY_FILE can override only the P-Chain key; otherwise the same private key signs EVM and P-Chain transactions.
  EVM_SIGNER_MODE and P_CHAIN_SIGNER_MODE can override SIGNER_MODE per leg.

Owner values:
  REMAINING_BALANCE_OWNER_ADDRESSES and DISABLE_OWNER_ADDRESSES default to the active P-Chain signer address.

Endpoint values:
  AVALANCHE_API_BASE_URL points the signature aggregator at the validator node/API.
  P_CHAIN_API_BASE_URL points the SDK wallet and final platform.issueTx at the P-chain API base.
  Fuji/Mainnet P-chain submissions use known AVAX/X/P/C constants, so the server API does not need /ext/bc/X.
  P_CHAIN_CONTEXT_API_BASE_URL is only used for custom networks that need metadata discovery.
  AGGREGATOR_AUTO_DISCOVER_PEERS=true discovers validator peers dynamically when AGGREGATOR_MANUAL_PEERS is empty.
`);
}

function modeFromArgs(args) {
  if (args.help || args.h) return "help";
  if (args.execute && args.check) throw new Error("Use only one of --execute or --check.");
  return args.execute ? "execute" : "check";
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function formatDelay(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

async function phaseCompleteAfterPChainWithRetries({ env, args, pChainTxId }) {
  console.log(
    `P-Chain transaction submitted successfully. Waiting ${formatDelay(FINAL_COMPLETION_INITIAL_DELAY_MS)} before final L1 completion...`,
  );
  await sleep(FINAL_COMPLETION_INITIAL_DELAY_MS);

  let lastError;
  for (let attempt = 1; attempt <= FINAL_COMPLETION_MAX_ATTEMPTS; attempt += 1) {
    try {
      console.log(`Starting final L1 completion attempt ${attempt}/${FINAL_COMPLETION_MAX_ATTEMPTS}...`);
      return await phaseComplete({
        env,
        args,
        execute: true,
        pChainTxIdFromPrevious: pChainTxId,
      });
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Final L1 completion attempt ${attempt}/${FINAL_COMPLETION_MAX_ATTEMPTS} failed: ${message}`);

      if (attempt < FINAL_COMPLETION_MAX_ATTEMPTS) {
        console.log(
          `Waiting ${formatDelay(FINAL_COMPLETION_RETRY_DELAY_MS)} before retrying final L1 completion...`,
        );
        await sleep(FINAL_COMPLETION_RETRY_DELAY_MS);
      }
    }
  }

  const lastMessage = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Third/final L1 completion step failed after ${FINAL_COMPLETION_MAX_ATTEMPTS} attempts. Last error: ${lastMessage}`);
}

async function phasePChainAfterInitiateWithRetries({ env, args, evmTxHash }) {
  console.log(
    `L1 initiation transaction submitted successfully. Waiting ${formatDelay(FINAL_COMPLETION_INITIAL_DELAY_MS)} before P-Chain submission...`,
  );
  await sleep(FINAL_COMPLETION_INITIAL_DELAY_MS);

  let lastError;
  for (let attempt = 1; attempt <= FINAL_COMPLETION_MAX_ATTEMPTS; attempt += 1) {
    try {
      console.log(`Starting P-Chain submission attempt ${attempt}/${FINAL_COMPLETION_MAX_ATTEMPTS}...`);
      return await phasePChain({
        env,
        args,
        execute: true,
        evmTxHashFromPrevious: evmTxHash,
      });
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`P-Chain submission attempt ${attempt}/${FINAL_COMPLETION_MAX_ATTEMPTS} failed: ${message}`);

      if (attempt < FINAL_COMPLETION_MAX_ATTEMPTS) {
        console.log(
          `Waiting ${formatDelay(FINAL_COMPLETION_RETRY_DELAY_MS)} before retrying P-Chain submission...`,
        );
        await sleep(FINAL_COMPLETION_RETRY_DELAY_MS);
      }
    }
  }

  const lastMessage = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Second/P-Chain step failed after ${FINAL_COMPLETION_MAX_ATTEMPTS} attempts. Last error: ${lastMessage}`);
}

async function addValidatorInput(env) {
  const pChainAddress = await resolvePChainSignerAddress(env);
  const nodeID = requiredEnv(env, "NODE_ID", "validator NodeID");
  const blsPublicKey = requiredHex(requiredEnv(env, "BLS_PUBLIC_KEY", "BLS public key"), "BLS_PUBLIC_KEY", {
    bytes: 48,
  });
  const blsProofOfPossession = requiredHex(
    requiredEnv(env, "BLS_PROOF_OF_POSSESSION", "BLS proof of possession"),
    "BLS_PROOF_OF_POSSESSION",
    { bytes: 96 },
  );
  const weight = parseUint64(requiredEnv(env, "VALIDATOR_WEIGHT", "validator weight"), "VALIDATOR_WEIGHT");
  const balanceAvax = requiredEnv(env, "VALIDATOR_BALANCE_AVAX", "P-Chain validator initial balance in AVAX");
  if (!/^\d+(\.\d{1,9})?$/.test(balanceAvax)) {
    throw new Error("VALIDATOR_BALANCE_AVAX must be an AVAX decimal with at most 9 decimal places.");
  }
  const remainingBalanceOwnerCsv = optionalEnv(env, "REMAINING_BALANCE_OWNER_ADDRESSES", pChainAddress);
  const disableOwnerCsv = optionalEnv(env, "DISABLE_OWNER_ADDRESSES", pChainAddress);
  const remainingBalanceOwner = parsePChainOwner({
    addressesCsv: remainingBalanceOwnerCsv,
    threshold: optionalEnv(env, "REMAINING_BALANCE_OWNER_THRESHOLD", ""),
    defaultAddress: "",
    label: "remainingBalanceOwner",
  });
  const disableOwner = parsePChainOwner({
    addressesCsv: disableOwnerCsv,
    threshold: optionalEnv(env, "DISABLE_OWNER_THRESHOLD", ""),
    defaultAddress: "",
    label: "disableOwner",
  });

  return {
    pChainAddress,
    nodeID,
    nodeIDHex: parseNodeID(nodeID),
    blsPublicKey,
    blsProofOfPossession,
    weight,
    balanceAvax,
    remainingBalanceOwner,
    remainingBalanceOwnerCli: splitCsv(remainingBalanceOwnerCsv)[0] || pChainAddress,
    disableOwner,
    disableOwnerCli: splitCsv(disableOwnerCsv)[0] || pChainAddress,
  };
}

async function enforceAddChurnGuard({ env, publicClient, abi, managerAddress, proposedWeight }) {
  if (boolEnv(env, "SKIP_CHURN_CHECK", false)) return { skipped: true };
  const totalWeight = await publicClient.readContract({
    address: managerAddress,
    abi,
    functionName: "l1TotalWeight",
  });
  if (totalWeight === 0n) return { totalWeight, percentageChange: 100, exceedsMaximum: false };
  const percentageChange = Number((proposedWeight * 10000n) / totalWeight) / 100;
  const exceedsMaximum = percentageChange >= Number(optionalEnv(env, "MAXIMUM_CHURN_PERCENTAGE", "20"));
  if (exceedsMaximum) {
    throw new Error(
      `Adding weight ${proposedWeight} changes ${percentageChange.toFixed(2)}% of current total L1 weight ${totalWeight}; UI limit is < ${optionalEnv(env, "MAXIMUM_CHURN_PERCENTAGE", "20")}%.`,
    );
  }
  return { totalWeight, percentageChange, exceedsMaximum };
}

async function phaseInitiate({ env, execute }) {
  const { publicClient, walletClient, account, chainId } = createL1Clients(env);
  const managerAddress = validatorManagerAddress(env);
  const { abi, artifactPath } = await loadValidatorManagerAbi(OPERATION_ROOT, env);
  const input = await addValidatorInput(env);
  const signerBalance = await getSignerBalance(publicClient, account.address);

  await assertManagerOwnerIfConfigured({ env, publicClient, abi, managerAddress, signer: account.address });
  const churn = await enforceAddChurnGuard({
    env,
    publicClient,
    abi,
    managerAddress,
    proposedWeight: input.weight,
  });

  console.log(`${execute ? "Executing" : "Checking"} add-validator initiation...`);
  console.log(`  Signer: ${account.address}`);
  console.log(`  Signer balance: ${shortBalance(signerBalance)}`);
  console.log(`  ValidatorManager: ${managerAddress}`);
  console.log(`  NodeID: ${input.nodeID}`);
  console.log(`  NodeID bytes: ${input.nodeIDHex}`);
  console.log(`  Weight: ${input.weight.toString()}`);
  console.log(`  Validator balance: ${input.balanceAvax} AVAX`);
  console.log(`  Artifact: ${artifactPath}`);

  const result = await simulateAndMaybeWrite({
    env,
    execute,
    publicClient,
    walletClient,
    account,
    address: managerAddress,
    abi,
    functionName: "initiateValidatorRegistration",
    args: [
      input.nodeIDHex,
      input.blsPublicKey,
      input.remainingBalanceOwner,
      input.disableOwner,
      input.weight,
    ],
  });

  const data = {
    operation: "add-l1-validator",
    phase: "initiate",
    mode: execute ? "execute" : "check",
    evmSignerMode: evmSignerMode(env),
    chainId,
    managerAddress,
    signer: account.address,
    nodeID: input.nodeID,
    nodeIDHex: input.nodeIDHex,
    weight: input.weight,
    balanceAvax: input.balanceAvax,
    churn,
    simulationReturn: result.simulation.result,
  };
  if (result.coreWallet) data.coreWallet = result.coreWallet;

  if (execute) {
    const event = extractInitiatedEvent(abi, result.receipt, "InitiatedValidatorRegistration");
    data.txHash = result.hash;
    data.validationID = event.validationID;
    data.registrationMessageID = event.registrationMessageID;
    data.registrationExpiry = event.registrationExpiry;
    data.unsignedWarpMessage = extractWarpFromReceipt(result.receipt);
    console.log(`  Transaction: ${result.hash}`);
    console.log(`  Validation ID: ${event.validationID}`);
  }

  const recordPath = await writeRecord(OPERATION_ROOT, "add-initiate", data);
  console.log(`  Record: ${recordPath}`);
  return data;
}

async function phasePChain({ env, args, execute, evmTxHashFromPrevious }) {
  const { publicClient, account, rpcUrl, chainId } = createL1Clients(env);
  const input = await addValidatorInput(env);
  const evmTxHash =
    evmTxHashFromPrevious ||
    args["evm-tx"] ||
    optionalEnv(env, ["ADD_INITIATE_TX_HASH", "EVM_TX_HASH"], "");
  if (!evmTxHash) throw new Error("Missing initiate tx hash. Pass --evm-tx 0x... or set ADD_INITIATE_TX_HASH.");

  const receipt = await waitForEvmReceipt(publicClient, evmTxHash, env);
  const unsignedWarpMessage = extractWarpFromReceipt(receipt);
  const settings = networkSettings(env);
  const signingSubnet = signingSubnetId(env);

  console.log("Aggregating the L1 initiation Warp message...");
  console.log(`  Signing subnet: ${signingSubnet}`);
  const aggregation = await aggregateSignaturesForMessage({
    env,
    operationRoot: OPERATION_ROOT,
    chainId,
    unsignedMessageHex: unsignedWarpMessage,
    signingSubnetId: signingSubnet,
  });

  const command = buildPlatformCliRegisterCommand({
    signedWarpMessage: aggregation.signedMessage,
    blsProofOfPossession: input.blsProofOfPossession,
    balanceAvax: input.balanceAvax,
    network: settings.network,
    keyName: optionalEnv(env, "PLATFORM_CLI_KEY_NAME", ""),
  });
  const commandPath = await writeCommandRecord(OPERATION_ROOT, "add-pchain-platform-cli", command);
  const data = {
    operation: "add-l1-validator",
    phase: "pchain",
    mode: execute ? "execute" : "check",
    pChainSignerMode: pChainSignerMode(env),
    evmTxHash,
    unsignedWarpMessage,
    signedWarpMessage: aggregation.signedMessage,
    aggregator: aggregation.aggregator,
    platformCliCommandPath: commandPath,
    platformCliCommand: command,
    network: settings.network,
  };

  if (execute) {
    console.log(`Submitting RegisterL1ValidatorTx to the P-Chain using ${pChainSignerMode(env)} signing...`);
    const pchainResult = await submitRegisterL1ValidatorToPChain({
      env,
      signedWarpMessage: aggregation.signedMessage,
      blsProofOfPossession: input.blsProofOfPossession,
      balanceAvax: input.balanceAvax,
    });
    data.pChainTxId = pchainResult.txId;
    data.pChainAddress = pchainResult.pChainAddress;
    data.pChainSubmissionRpcUrl = pchainResult.pChainSubmissionRpcUrl;
    data.pChainSubmissionFallbackFrom = pchainResult.pChainSubmissionFallbackFrom;
    if (pchainResult.coreWallet) data.coreWallet = pchainResult.coreWallet;
    console.log(`  P-Chain tx ID: ${pchainResult.txId}`);
    if (pchainResult.pChainSubmissionFallbackFrom) {
      console.log(`  P-Chain submission fallback used: ${pchainResult.pChainSubmissionFallbackFrom} -> ${pchainResult.pChainSubmissionRpcUrl}`);
    }
  } else {
    console.log("  Check mode: P-Chain transaction was not submitted.");
    console.log(`  Platform CLI command: ${commandPath}`);
  }

  const recordPath = await writeRecord(OPERATION_ROOT, "add-pchain", data);
  console.log(`  Record: ${recordPath}`);
  return data;
}

async function phaseComplete({ env, args, execute, pChainTxIdFromPrevious }) {
  const { publicClient, walletClient, account, rpcUrl, chainId } = createL1Clients(env);
  const managerAddress = validatorManagerAddress(env);
  const subnet = subnetId(env);
  const signingSubnet = signingSubnetId(env);
  const { abi } = await loadValidatorManagerAbi(OPERATION_ROOT, env);
  const pChainTxId =
    pChainTxIdFromPrevious ||
    args["pchain-tx"] ||
    optionalEnv(env, ["ADD_P_CHAIN_TX_ID", "P_CHAIN_TX_ID"], "");
  if (!pChainTxId) throw new Error("Missing P-Chain tx ID. Pass --pchain-tx <txID> or set ADD_P_CHAIN_TX_ID.");

  await assertManagerOwnerIfConfigured({ env, publicClient, abi, managerAddress, signer: account.address });

  console.log("Extracting RegisterL1ValidatorTx from the P-Chain...");
  const registrationMessageData = await extractRegisterMessageFromPChainTx(env, pChainTxId);
  const validationID = await readValidationIdByNodeId(
    publicClient,
    abi,
    managerAddress,
    registrationMessageData.nodeIdHex,
  );
  if (!validationID || validationID === ZERO_BYTES32) {
    throw new Error(`No validation ID found on the L1 for node ${registrationMessageData.nodeIdHex}.`);
  }

  console.log("Aggregating the P-Chain registration acknowledgement Warp message...");
  const aggregation = await buildSignedRegistrationCompletionWarp({
    env,
    operationRoot: OPERATION_ROOT,
    publicClient,
    chainId,
    validationID,
    subnetId: subnet,
    signingSubnetId: signingSubnet,
  });
  const accessList = buildAccessListFromSignedWarp(aggregation.signedMessage);
  const calldata = encodeCompletionCalldata(abi, "completeValidatorRegistration");
  const castCommand = buildCastSendCommand({
    address: managerAddress,
    calldata,
    accessList,
    rpcUrl,
    gasLimit: Number(optionalEnv(env, "COMPLETE_GAS_LIMIT", "2000000")),
    chainId
  });
  const castPath = await writeCommandRecord(OPERATION_ROOT, "add-complete-cast", castCommand);

  const result = await simulateAndMaybeWrite({
    env,
    execute,
    publicClient,
    walletClient,
    account,
    address: managerAddress,
    abi,
    functionName: "completeValidatorRegistration",
    args: [0],
    accessList,
    gasEnvNames: ["COMPLETE_GAS_LIMIT", "EVM_GAS_LIMIT", "GAS_LIMIT"],
  });

  const data = {
    operation: "add-l1-validator",
    phase: "complete",
    mode: execute ? "execute" : "check",
    evmSignerMode: evmSignerMode(env),
    pChainTxId,
    managerAddress,
    subnetId: subnet,
    signingSubnetId: signingSubnet,
    validationID,
    registrationMessageData,
    signedWarpMessage: aggregation.signedMessage,
    aggregator: aggregation.aggregator,
    accessList,
    castCommandPath: castPath,
    castCommand,
    simulationReturn: result.simulation.result,
  };
  if (result.coreWallet) data.coreWallet = result.coreWallet;
  if (execute) {
    data.txHash = result.hash;
    console.log(`  Completion tx: ${result.hash}`);
  } else {
    console.log("  Check mode: completion transaction was not submitted.");
    console.log(`  Cast command: ${castPath}`);
  }
  const recordPath = await writeRecord(OPERATION_ROOT, "add-complete", data);
  console.log(`  Record: ${recordPath}`);
  return data;
}

async function main() {
  const args = parseArgs();
  const mode = modeFromArgs(args);
  if (mode === "help") {
    help();
    return;
  }
  const phase = optionalEnv(args, "phase", "initiate");
  const execute = mode === "execute";
  const env = await loadOperationEnv(OPERATION_ROOT);

  if (!["initiate", "pchain", "complete", "all"].includes(phase)) {
    throw new Error(`Unknown phase "${phase}". Use initiate, pchain, complete, or all.`);
  }

  if (phase === "initiate") await phaseInitiate({ env, execute });
  if (phase === "pchain") await phasePChain({ env, args, execute });
  if (phase === "complete") await phaseComplete({ env, args, execute });
  if (phase === "all") {
    if (!execute) throw new Error("--phase all requires --execute because it submits multiple irreversible transactions.");
    const init = await phaseInitiate({ env, execute: true });
    const pchain = await phasePChainAfterInitiateWithRetries({ env, args, evmTxHash: init.txHash });
    await phaseCompleteAfterPChainWithRetries({ env, args, pChainTxId: pchain.pChainTxId });
  }
}

main().catch((error) => {
  console.error(`Add L1 validator failed: ${error instanceof Error ? error.message : String(error)}`);
  if (process.env.DEBUG) console.error(error);
  process.exitCode = 1;
});
