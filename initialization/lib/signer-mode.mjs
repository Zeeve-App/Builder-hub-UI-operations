import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { getAddress, isAddress } from "viem";
import {
  ledgerEvmBackend,
  sendLedgerEvmTransaction,
} from "../../shared-resources/lib/ledger-evm-signer.mjs";

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export function optionalEnv(env, names, defaultValue = "") {
  const candidates = Array.isArray(names) ? names : [names];
  for (const name of candidates) {
    const value = env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return defaultValue;
}

export function signerModeFromEnv(env = process.env, names = ["EVM_SIGNER_MODE", "SIGNER_MODE"]) {
  const signerMode = optionalEnv(env, names, "private-key").toLowerCase();
  if (!["private-key", "ledger"].includes(signerMode)) {
    throw new Error(`${Array.isArray(names) ? names[0] : names} must be private-key or ledger.`);
  }
  return signerMode;
}

export function requireLedgerEvmAddress(env = process.env) {
  const address = optionalEnv(env, ["LEDGER_EVM_ADDRESS", "EVM_SIGNER_ADDRESS", "SIGNER_ADDRESS"], "");
  if (!isAddress(address)) {
    throw new Error("Ledger EVM signing requires LEDGER_EVM_ADDRESS, EVM_SIGNER_ADDRESS, or SIGNER_ADDRESS in .env.");
  }
  return getAddress(address);
}

export function castBinary(env = process.env) {
  return optionalEnv(env, ["CAST_BINARY", "FOUNDRY_CAST_BINARY"], "cast");
}

export function ledgerDerivationPath(env = process.env) {
  return optionalEnv(env, ["LEDGER_DERIVATION_PATH", "LEDGER_EVM_DERIVATION_PATH"], "");
}

export function ledgerCastArgs(env = process.env, fromAddress = requireLedgerEvmAddress(env)) {
  const args = ["--ledger", "--from", fromAddress];
  const derivationPath = ledgerDerivationPath(env);
  if (derivationPath) args.push("--mnemonic-derivation-path", derivationPath);
  return args;
}

export function parseTransactionHash(output) {
  const match = String(output).match(/0x[0-9a-fA-F]{64}/);
  if (!match) throw new Error(`Could not find transaction hash in cast output: ${String(output).slice(0, 500)}`);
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
      "If the Avalanche app/firmware still rejects the payload, use the Ethereum app/another Ledger or switch the EVM deployment signer to private-key mode for this EVM-only step.",
    );
  } else if (/empty response|could not connect|ledger device/i.test(combined)) {
    lines.push("Check that the Ledger is connected, unlocked, and that no other wallet application is using it.");
  }

  if (stderr) lines.push(`cast stderr: ${stderr.slice(0, 1200)}`);
  else if (stdout) lines.push(`cast stdout: ${stdout.slice(0, 1200)}`);
  else if (message) lines.push(`cast error: ${message.split("\n")[0]}`);
  return lines.join("\n");
}

export async function castSend({
  env = process.env,
  rpcUrl,
  chainId,
  chainName,
  from,
  to,
  calldata,
  value,
  gasLimit,
  accessList,
  create = false,
}) {
  const backend = ledgerEvmBackend(env);
  if (backend === "core") {
    const result = await sendLedgerEvmTransaction({
      env,
      packageRoot: PACKAGE_ROOT,
      rpcUrl,
      chainId,
      chainName,
      from,
      to: create ? undefined : to,
      calldata,
      value: value ?? 0n,
      gasLimit,
      accessList,
      warn: (message) => console.warn(`  ${message}`),
    });
    return {
      hash: result.hash,
      stdout: "",
      stderr: "",
      args: [],
      ledger: result,
    };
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
  if (value !== undefined) args.push("--value", String(value));
  if (gasLimit !== undefined) args.push("--gas-limit", String(gasLimit));
  if (accessList) args.push("--access-list", JSON.stringify(accessList));
  if (optionalEnv(env, "CAST_LEGACY", "").toLowerCase() === "true") args.push("--legacy");
  args.push(...(create ? ["--create", calldata] : [to, calldata]));

  let stdout;
  let stderr;
  try {
    ({ stdout, stderr } = await execFileAsync(castBinary(env), args, { maxBuffer: 8 * 1024 * 1024 }));
  } catch (error) {
    throw new Error(formatCastSendError(error), { cause: error });
  }
  return {
    hash: parseTransactionHash(`${stdout}\n${stderr}`),
    stdout,
    stderr,
    args,
  };
}

export function buildCastSignerCommandLines({
  signerMode,
  privateKeyVariable = "$PRIVATE_KEY",
  from,
  derivationPath = "",
}) {
  if (signerMode === "ledger") {
    return [
      `  --from ${from} \\`,
      "  --ledger" + (derivationPath ? " \\" : ""),
      ...(derivationPath ? [`  --mnemonic-derivation-path '${derivationPath.replaceAll("'", "'\"'\"'")}'`] : []),
    ];
  }
  return [`  --private-key ${privateKeyVariable}`];
}
