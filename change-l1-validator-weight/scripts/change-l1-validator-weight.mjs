#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import {
  aggregateSignaturesForMessage,
  assertManagerOwnerIfConfigured,
  boolEnv,
  buildAccessListFromSignedWarp,
  buildAvalancheCliChangeWeightLedgerCommand,
  buildCastSendCommand,
  buildPlatformCliSetWeightCommand,
  buildSignedWeightCompletionWarp,
  createL1Clients,
  encodeCompletionCalldata,
  evmSignerMode,
  extractInitiatedEvent,
  extractWarpFromReceipt,
  extractWeightMessageFromPChainTx,
  getSignerBalance,
  loadOperationEnv,
  loadValidatorManagerAbi,
  networkSettings,
  optionalEnv,
  parseArgs,
  parseUint64,
  pChainSignerMode,
  readValidator,
  requiredEnv,
  requiredHex,
  shortBalance,
  signingSubnetId,
  simulateAndMaybeWrite,
  submitSetL1ValidatorWeightToPChain,
  subnetId,
  validatorManagerAddress,
  waitForEvmReceipt,
  writeCommandRecord,
  writeRecord,
} from "../lib/operation-common.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const OPERATION_ROOT = resolve(SCRIPT_DIR, "..");

function help() {
  console.log(`
Change an L1 validator's weight using the same three-leg flow as Avalanche Builders Hub.

Usage:
  node scripts/change-l1-validator-weight.mjs --phase initiate --check
  node scripts/change-l1-validator-weight.mjs --phase initiate --execute
  node scripts/change-l1-validator-weight.mjs --phase pchain --execute --evm-tx 0x...
  node scripts/change-l1-validator-weight.mjs --phase complete --execute --pchain-tx <txID>
  node scripts/change-l1-validator-weight.mjs --phase all --execute

Phases:
  initiate   Calls ValidatorManager.initiateValidatorWeightUpdate(validationID, newWeight) on the L1.
  pchain     Extracts the Warp message, aggregates validator signatures, and submits SetL1ValidatorWeightTx to P-Chain.
  complete   Extracts the P-Chain weight tx, aggregates the P-Chain weight acknowledgement, and calls completeValidatorWeightUpdate(0).
  all        Runs initiate -> pchain -> complete in one process.

Required .env values:
  L1_RPC_URL, L1_CHAIN_ID, VALIDATOR_MANAGER_ADDRESS, SUBNET_ID, VALIDATION_ID, NEW_WEIGHT
  SHARED_RESOURCES_DIR defaults to ../shared-resources for UI artifacts and aggregator cache.

Signer values:
  SIGNER_MODE=private-key (default) uses PRIVATE_KEY for EVM and P-Chain signing.
  PRIVATE_KEY_FILE can be used instead of PRIVATE_KEY; P_CHAIN_PRIVATE_KEY_FILE can override only the P-Chain key.
  SIGNER_MODE=ledger uses LEDGER_EVM_ADDRESS for Core-style direct Ledger EVM signing.
  Set EVM_LEDGER_BACKEND=cast only to force the older Foundry cast fallback for EVM phases.
  EVM_SIGNER_MODE and P_CHAIN_SIGNER_MODE can override SIGNER_MODE independently.
  For P_CHAIN_SIGNER_MODE=ledger, set NODE_ID or VALIDATOR_NODE_ID so the recorded Avalanche CLI changeWeight command can identify the validator.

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

function validationIdInput(env) {
  return requiredHex(requiredEnv(env, "VALIDATION_ID", "validation ID"), "VALIDATION_ID", { bytes: 32 });
}

function newWeightInput(env) {
  return parseUint64(requiredEnv(env, "NEW_WEIGHT", "new validator weight"), "NEW_WEIGHT");
}

async function enforceChangeWeightChurnGuard({ env, publicClient, abi, managerAddress, validationID, newWeight }) {
  if (boolEnv(env, "SKIP_CHURN_CHECK", false)) return { skipped: true };
  const [validator, totalWeight] = await Promise.all([
    readValidator(publicClient, abi, managerAddress, validationID),
    publicClient.readContract({
      address: managerAddress,
      abi,
      functionName: "l1TotalWeight",
    }),
  ]);
  const currentWeight = BigInt(validator.weight ?? 0);
  if (totalWeight === 0n) return { validator, totalWeight, percentageChange: 0, exceedsMaximum: false };
  const adjustment = newWeight > currentWeight ? newWeight - currentWeight : currentWeight - newWeight;
  const percentageChange = Number((adjustment * 10000n) / totalWeight) / 100;
  const maximum = Number(optionalEnv(env, "MAXIMUM_CHURN_PERCENTAGE", "20"));
  const exceedsMaximum = percentageChange >= maximum;
  if (exceedsMaximum) {
    throw new Error(
      `Changing weight from ${currentWeight} to ${newWeight} changes ${percentageChange.toFixed(2)}% of current total L1 weight ${totalWeight}; UI limit is < ${maximum}%.`,
    );
  }
  return { validator, totalWeight, currentWeight, newWeight, percentageChange, exceedsMaximum };
}

async function phaseInitiate({ env, execute }) {
  const { publicClient, walletClient, account, chainId } = createL1Clients(env);
  const managerAddress = validatorManagerAddress(env);
  const { abi, artifactPath } = await loadValidatorManagerAbi(OPERATION_ROOT, env);
  const validationID = validationIdInput(env);
  const newWeight = newWeightInput(env);
  const signerBalance = await getSignerBalance(publicClient, account.address);

  await assertManagerOwnerIfConfigured({ env, publicClient, abi, managerAddress, signer: account.address });
  const churn = await enforceChangeWeightChurnGuard({
    env,
    publicClient,
    abi,
    managerAddress,
    validationID,
    newWeight,
  });

  console.log(`${execute ? "Executing" : "Checking"} validator-weight update initiation...`);
  console.log(`  Signer: ${account.address}`);
  console.log(`  Signer balance: ${shortBalance(signerBalance)}`);
  console.log(`  ValidatorManager: ${managerAddress}`);
  console.log(`  Validation ID: ${validationID}`);
  console.log(`  New weight: ${newWeight.toString()}`);
  if (!churn.skipped) {
    console.log(`  Current total L1 weight: ${churn.totalWeight}`);
    console.log(`  Churn percentage: ${Number(churn.percentageChange).toFixed(2)}%`);
  }
  console.log(`  Artifact: ${artifactPath}`);

  const result = await simulateAndMaybeWrite({
    env,
    execute,
    publicClient,
    walletClient,
    account,
    address: managerAddress,
    abi,
    functionName: "initiateValidatorWeightUpdate",
    args: [validationID, newWeight],
  });

  const data = {
    operation: "change-l1-validator-weight",
    phase: "initiate",
    mode: execute ? "execute" : "check",
    evmSignerMode: evmSignerMode(env),
    chainId,
    managerAddress,
    signer: account.address,
    validationID,
    newWeight,
    churn,
    simulationReturn: result.simulation.result,
  };

  if (execute) {
    data.txHash = result.hash;
    data.unsignedWarpMessage = extractWarpFromReceipt(result.receipt);
    data.event = extractInitiatedEvent(abi, result.receipt, "InitiatedValidatorWeightUpdate");
    console.log(`  Transaction: ${result.hash}`);
    console.log(`  Nonce: ${data.event.nonce}`);
    console.log(`  Weight update message ID: ${data.event.weightUpdateMessageID}`);
  }

  const recordPath = await writeRecord(OPERATION_ROOT, "change-weight-initiate", data);
  console.log(`  Record: ${recordPath}`);
  return data;
}

async function phasePChain({ env, args, execute, evmTxHashFromPrevious }) {
  const { publicClient, account, chainId } = createL1Clients(env);
  const evmTxHash =
    evmTxHashFromPrevious ||
    args["evm-tx"] ||
    optionalEnv(env, ["CHANGE_WEIGHT_INITIATE_TX_HASH", "EVM_TX_HASH"], "");
  if (!evmTxHash) {
    throw new Error("Missing initiate tx hash. Pass --evm-tx 0x... or set CHANGE_WEIGHT_INITIATE_TX_HASH.");
  }

  const receipt = await waitForEvmReceipt(publicClient, evmTxHash, env);
  const unsignedWarpMessage = extractWarpFromReceipt(receipt);
  const settings = networkSettings(env);
  const signingSubnet = signingSubnetId(env);

  console.log("Aggregating the L1 weight-update Warp message...");
  console.log(`  Signing subnet: ${signingSubnet}`);
  const aggregation = await aggregateSignaturesForMessage({
    env,
    operationRoot: OPERATION_ROOT,
    chainId,
    unsignedMessageHex: unsignedWarpMessage,
    signingSubnetId: signingSubnet,
  });

  const command = buildPlatformCliSetWeightCommand({
    signedWarpMessage: aggregation.signedMessage,
    network: settings.network,
    keyName: optionalEnv(env, "PLATFORM_CLI_KEY_NAME", ""),
  });
  const commandPath = await writeCommandRecord(OPERATION_ROOT, "change-weight-pchain-platform-cli", command);
  const ledgerNodeID = optionalEnv(env, ["NODE_ID", "VALIDATOR_NODE_ID"], "");
  if (pChainSignerMode(env) === "ledger" && !ledgerNodeID) {
    throw new Error("P_CHAIN_SIGNER_MODE=ledger requires NODE_ID or VALIDATOR_NODE_ID for the recorded Avalanche CLI changeWeight command.");
  }
  const ledgerCommand =
    pChainSignerMode(env) === "ledger"
      ? buildAvalancheCliChangeWeightLedgerCommand({
          env,
          evmTxHash,
          nodeID: ledgerNodeID,
          newWeight: newWeightInput(env),
          validatorManagerOwner: account.address,
        })
      : "";
  const ledgerCommandPath = ledgerCommand
    ? await writeCommandRecord(OPERATION_ROOT, "change-weight-pchain-avalanche-cli-ledger", ledgerCommand)
    : "";

  const data = {
    operation: "change-l1-validator-weight",
    phase: "pchain",
    mode: execute ? "execute" : "check",
    pChainSignerMode: pChainSignerMode(env),
    evmTxHash,
    unsignedWarpMessage,
    signedWarpMessage: aggregation.signedMessage,
    aggregator: aggregation.aggregator,
    platformCliCommandPath: commandPath,
    platformCliCommand: command,
    avalancheCliLedgerCommandPath: ledgerCommandPath,
    avalancheCliLedgerCommand: ledgerCommand,
    network: settings.network,
  };

  let ledgerResumeMessage = "";
  if (execute) {
    if (pChainSignerMode(env) === "ledger") {
      data.requiresManualLedgerPChainSubmission = true;
      ledgerResumeMessage =
        `P_CHAIN_SIGNER_MODE=ledger selected. Run the recorded Avalanche CLI Ledger command at ${ledgerCommandPath}, ` +
        "then resume with: npm run execute:complete -- --pchain-tx <P_CHAIN_TX_ID>";
      console.log(`  Ledger P-Chain command: ${ledgerCommandPath}`);
    } else {
      console.log("Submitting SetL1ValidatorWeightTx to the P-Chain using the private key...");
      const pchainResult = await submitSetL1ValidatorWeightToPChain({
        env,
        signedWarpMessage: aggregation.signedMessage,
      });
      data.pChainTxId = pchainResult.txId;
      data.pChainAddress = pchainResult.pChainAddress;
      console.log(`  P-Chain tx ID: ${pchainResult.txId}`);
    }
  } else {
    console.log("  Check mode: P-Chain transaction was not submitted.");
    console.log(`  Platform CLI command: ${commandPath}`);
    if (ledgerCommandPath) console.log(`  Avalanche CLI Ledger command: ${ledgerCommandPath}`);
  }

  const recordPath = await writeRecord(OPERATION_ROOT, "change-weight-pchain", data);
  console.log(`  Record: ${recordPath}`);
  if (ledgerResumeMessage) throw new Error(ledgerResumeMessage);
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
    optionalEnv(env, ["CHANGE_WEIGHT_P_CHAIN_TX_ID", "P_CHAIN_TX_ID"], "");
  if (!pChainTxId) {
    throw new Error("Missing P-Chain tx ID. Pass --pchain-tx <txID> or set CHANGE_WEIGHT_P_CHAIN_TX_ID.");
  }

  await assertManagerOwnerIfConfigured({ env, publicClient, abi, managerAddress, signer: account.address });

  console.log("Extracting SetL1ValidatorWeightTx from the P-Chain...");
  const weightMessageData = await extractWeightMessageFromPChainTx(env, pChainTxId);
  console.log(`  Validation ID: ${weightMessageData.validationIdHex}`);
  console.log(`  P-Chain nonce: ${weightMessageData.nonce.toString()}`);
  console.log(`  P-Chain weight: ${weightMessageData.weight.toString()}`);

  const aggregation = await buildSignedWeightCompletionWarp({
    env,
    operationRoot: OPERATION_ROOT,
    publicClient,
    chainId,
    validationID: weightMessageData.validationIdHex,
    nonce: weightMessageData.nonce,
    weight: weightMessageData.weight,
    subnetId: subnet,
    signingSubnetId: signingSubnet,
  });
  const accessList = buildAccessListFromSignedWarp(aggregation.signedMessage);
  const calldata = encodeCompletionCalldata(abi, "completeValidatorWeightUpdate");
  const castCommand = buildCastSendCommand({
    address: managerAddress,
    calldata,
    accessList,
    rpcUrl,
    gasLimit: Number(optionalEnv(env, "COMPLETE_GAS_LIMIT", "2000000")),
    chainId,
    signerMode: evmSignerMode(env),
    from: account.address,
    ledgerDerivationPath: optionalEnv(env, ["LEDGER_DERIVATION_PATH", "LEDGER_EVM_DERIVATION_PATH"], ""),
  });
  const castPath = await writeCommandRecord(OPERATION_ROOT, "change-weight-complete-cast", castCommand);

  const result = await simulateAndMaybeWrite({
    env,
    execute,
    publicClient,
    walletClient,
    account,
    address: managerAddress,
    abi,
    functionName: "completeValidatorWeightUpdate",
    args: [0],
    accessList,
    gasEnvNames: ["COMPLETE_GAS_LIMIT", "EVM_GAS_LIMIT", "GAS_LIMIT"],
  });

  const data = {
    operation: "change-l1-validator-weight",
    phase: "complete",
    mode: execute ? "execute" : "check",
    evmSignerMode: evmSignerMode(env),
    pChainTxId,
    managerAddress,
    subnetId: subnet,
    signingSubnetId: signingSubnet,
    weightMessageData,
    signedWarpMessage: aggregation.signedMessage,
    aggregator: aggregation.aggregator,
    accessList,
    castCommandPath: castPath,
    castCommand,
    simulationReturn: result.simulation.result,
  };

  if (execute) {
    data.txHash = result.hash;
    console.log(`  Completion tx: ${result.hash}`);
  } else {
    console.log("  Check mode: completion transaction was not submitted.");
    console.log(`  Cast command: ${castPath}`);
  }
  const recordPath = await writeRecord(OPERATION_ROOT, "change-weight-complete", data);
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
    const pchain = await phasePChain({ env, args, execute: true, evmTxHashFromPrevious: init.txHash });
    await phaseComplete({ env, args, execute: true, pChainTxIdFromPrevious: pchain.pChainTxId });
  }
}

main().catch((error) => {
  console.error(`Change L1 validator weight failed: ${error instanceof Error ? error.message : String(error)}`);
  if (process.env.DEBUG) console.error(error);
  process.exitCode = 1;
});
