import { createRequire } from "node:module";
import { resolve } from "node:path";

function optionalEnv(env, names, defaultValue = "") {
  const candidates = Array.isArray(names) ? names : [names];
  for (const name of candidates) {
    const value = env?.[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return defaultValue;
}

function boolEnv(env, names, defaultValue = false) {
  const value = optionalEnv(env, names, "");
  if (!value) return defaultValue;
  return ["1", "true", "yes", "y"].includes(value.toLowerCase());
}

function requireFromPackageRoot(packageRoot = process.cwd()) {
  return createRequire(resolve(packageRoot, "package.json"));
}

function loadLedgerDependencies(packageRoot) {
  const require = requireFromPackageRoot(packageRoot);
  const viem = require("viem");
  const AvalancheApp = require("@avalabs/hw-app-avalanche").default;
  const EthApp = require("@ledgerhq/hw-app-eth").default;
  const TransportNodeHid = require("@ledgerhq/hw-transport-node-hid").default;
  let ledgerService = null;
  try {
    ledgerService = require("@ledgerhq/hw-app-eth/lib/services/ledger/index.js").default;
  } catch {
    ledgerService = null;
  }
  return { viem, AvalancheApp, EthApp, TransportNodeHid, ledgerService };
}

export function ledgerEvmBackend(env = process.env) {
  const backend = optionalEnv(env, ["EVM_LEDGER_BACKEND", "LEDGER_EVM_BACKEND"], "core").toLowerCase();
  if (!["core", "cast"].includes(backend)) {
    throw new Error("EVM_LEDGER_BACKEND must be core or cast.");
  }
  return backend;
}

export function ledgerEvmApp(env = process.env) {
  const app = optionalEnv(env, ["EVM_LEDGER_APP", "LEDGER_EVM_APP"], "avalanche").toLowerCase();
  if (!["avalanche", "ethereum"].includes(app)) {
    throw new Error("EVM_LEDGER_APP must be avalanche or ethereum.");
  }
  return app;
}

export function ledgerEvmTxType(env = process.env) {
  const type = optionalEnv(env, ["EVM_LEDGER_TX_TYPE", "LEDGER_EVM_TX_TYPE"], "eip1559").toLowerCase();
  if (!["eip1559", "legacy"].includes(type)) {
    throw new Error("EVM_LEDGER_TX_TYPE must be eip1559 or legacy.");
  }
  return type;
}

export function ledgerEvmDerivationPath(env = process.env) {
  const explicitPath = optionalEnv(env, ["LEDGER_DERIVATION_PATH", "LEDGER_EVM_DERIVATION_PATH"], "");
  if (explicitPath) return explicitPath;

  const derivationPathType = optionalEnv(
    env,
    ["LEDGER_DERIVATION_PATH_TYPE", "LEDGER_EVM_DERIVATION_PATH_TYPE"],
    "bip44",
  ).toLowerCase();
  const accountIndex = Number(optionalEnv(env, ["LEDGER_ACCOUNT_INDEX", "LEDGER_EVM_ACCOUNT_INDEX"], "0"));
  const addressIndex = Number(optionalEnv(env, ["LEDGER_ADDRESS_INDEX", "LEDGER_EVM_ADDRESS_INDEX"], "0"));
  if (!Number.isInteger(accountIndex) || accountIndex < 0) {
    throw new Error("LEDGER_ACCOUNT_INDEX must be a non-negative integer.");
  }
  if (!Number.isInteger(addressIndex) || addressIndex < 0) {
    throw new Error("LEDGER_ADDRESS_INDEX must be a non-negative integer.");
  }

  if (["ledger-live", "ledgerlive", "live"].includes(derivationPathType)) {
    return `m/44'/60'/${accountIndex}'/0/${addressIndex}`;
  }
  if (derivationPathType !== "bip44") {
    throw new Error("LEDGER_DERIVATION_PATH_TYPE must be bip44 or ledger-live.");
  }
  return `m/44'/60'/0'/0/${addressIndex || accountIndex}`;
}

function normalizeBigInt(value, defaultValue = 0n) {
  if (value === undefined || value === null || value === "") return defaultValue;
  return BigInt(value);
}

function normalizeHexSignatureValue(value, label) {
  const text = String(value || "").replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]+$/.test(text)) throw new Error(`Ledger returned invalid ${label} signature component.`);
  return `0x${text.padStart(64, "0").slice(-64)}`;
}

function normalizeLedgerSignature(signature) {
  const rawV = signature?.v;
  if (rawV === undefined || rawV === null || rawV === "") {
    throw new Error("Ledger signature did not include v.");
  }
  const parsedV = typeof rawV === "number" ? BigInt(rawV) : BigInt(`0x${String(rawV).replace(/^0x/i, "")}`);
  let yParity;
  if (parsedV === 0n || parsedV === 1n) yParity = Number(parsedV);
  else if (parsedV === 27n || parsedV === 28n) yParity = Number(parsedV - 27n);
  else yParity = Number(parsedV % 2n);
  if (yParity !== 0 && yParity !== 1) {
    throw new Error(`Ledger returned unsupported v value ${String(rawV)}.`);
  }
  return {
    r: normalizeHexSignatureValue(signature.r, "r"),
    s: normalizeHexSignatureValue(signature.s, "s"),
    yParity,
  };
}

function expectedLedgerAppName(app) {
  return app === "avalanche" ? "Avalanche" : "Ethereum";
}

function isExpectedLedgerApp(appInfo, app) {
  const appName = String(appInfo?.appName || appInfo?.applicationName || "").toLowerCase();
  if (app === "avalanche") return appName === "avalanche" || appName === "avax";
  return appName === "ethereum";
}

function formatActiveLedgerApp(appInfo) {
  const name = appInfo?.appName || appInfo?.applicationName || "unknown";
  const version = appInfo?.appVersion || appInfo?.version || "";
  return version ? `${name} ${version}` : String(name);
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function readActiveLedgerApp({ transport, AvalancheApp }) {
  const appInfoReader = new AvalancheApp(transport);
  return appInfoReader.getAppInfo();
}

async function waitForExpectedLedgerApp({ env, transport, AvalancheApp, app, warn }) {
  const timeoutMs = Number(optionalEnv(env, "LEDGER_APP_WAIT_TIMEOUT_MS", "120000"));
  const pollMs = Number(optionalEnv(env, "LEDGER_APP_POLL_INTERVAL_MS", "1000"));
  const expected = expectedLedgerAppName(app);
  const deadline = Date.now() + timeoutMs;
  let lastAppInfo = null;
  let lastMessageAt = 0;

  while (Date.now() <= deadline) {
    try {
      lastAppInfo = await readActiveLedgerApp({ transport, AvalancheApp });
      if (isExpectedLedgerApp(lastAppInfo, app)) return lastAppInfo;
      const now = Date.now();
      if (warn && now - lastMessageAt > 10_000) {
        warn(`Waiting for the ${expected} app on Ledger; active app is ${formatActiveLedgerApp(lastAppInfo)}.`);
        lastMessageAt = now;
      }
    } catch (error) {
      const now = Date.now();
      if (warn && now - lastMessageAt > 10_000) {
        warn(
          `Waiting for the ${expected} app on Ledger; app check failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        lastMessageAt = now;
      }
    }
    await delay(pollMs);
  }

  const active = lastAppInfo ? formatActiveLedgerApp(lastAppInfo) : "unknown";
  throw new Error(
    `Timeout waiting for the ${expected} app on Ledger. Active app was ${active}. ` +
      `Unlock the device, open the ${expected} app, wait until it is ready, and retry.`,
  );
}

async function readEvmSigningConfig({ ledgerApp, app, warn }) {
  if (typeof ledgerApp.getAppConfiguration !== "function") return null;
  try {
    const config = await ledgerApp.getAppConfiguration();
    if (warn) {
      warn(
        `Ledger ${expectedLedgerAppName(app)} EVM config: blindSigning/arbitraryDataEnabled=${config.arbitraryDataEnabled}, version=${config.version}.`,
      );
    }
    return config;
  } catch (error) {
    if (warn) {
      warn(
        `Could not read Ledger ${expectedLedgerAppName(app)} EVM signing config: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return null;
  }
}

function assertBlindSigningForContractPayload({ config, app, to, calldata }) {
  const hasContractPayload = !to || (typeof calldata === "string" && calldata !== "0x");
  if (!hasContractPayload || !config) return;
  if (Number(config.arbitraryDataEnabled) !== 0) return;
  throw new Error(
    `Ledger ${expectedLedgerAppName(app)} app has blind signing / arbitrary contract data disabled ` +
      `(arbitraryDataEnabled=${config.arbitraryDataEnabled}). This transaction is a contract ${
        to ? "call" : "deployment"
      }, so the Ledger app will reject it with APDU 0x6984. ` +
      `Enable Blind signing / Contract data in the ${expectedLedgerAppName(app)} app settings, then retry.`,
  );
}

function shouldPrecheckBlindSigning(env = process.env) {
  return boolEnv(env, ["EVM_LEDGER_PRECHECK_BLIND_SIGNING", "LEDGER_EVM_PRECHECK_BLIND_SIGNING"], false);
}

function hasContractPayload({ to, calldata }) {
  return !to || (typeof calldata === "string" && calldata !== "0x");
}

function formatLedgerError(error, { app, derivationPath, expectedAddress }) {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  const lines = [`Core-style Ledger EVM signing failed while using the ${app} app.`];

  if (lower.includes("0x6984") || lower.includes("6984") || lower.includes("data_invalid") || lower.includes("data is invalid")) {
    lines.push(
      "The Ledger app rejected this contract transaction payload with APDU 0x6984.",
      "Core Mobile maps this same response to: blind signing is likely required for Avalanche-app EVM/L1 transactions.",
      "Open the Avalanche app on the Ledger, go to Settings, enable Blind signing / Contract data if available, then retry.",
    );
  } else if (lower.includes("0x6985") || lower.includes("user rejected") || lower.includes("denied")) {
    lines.push("The transaction was rejected on the Ledger device.");
  } else if (lower.includes("0x6511") || lower.includes("6511")) {
    lines.push(
      "The Ledger app was not ready for this request, or the device was on the BOLOS dashboard instead of inside the requested app.",
      `Unlock the Ledger, open the ${expectedLedgerAppName(app)} app, wait until the app is ready, and retry.`,
      "Close Ledger Live, Core, MetaMask, or any other wallet that may be holding the HID connection.",
    );
  } else if (lower.includes("cannot open device") || lower.includes("access denied") || lower.includes("no device") || lower.includes("could not")) {
    lines.push(
      "Check that the Ledger is connected, unlocked, and not in use by Ledger Live, Core, MetaMask, or another wallet.",
      "On Linux, also check the Ledger udev rules if HID access is denied.",
    );
  }

  lines.push(`Derivation path used: ${derivationPath}`);
  if (expectedAddress) lines.push(`Expected EVM signer address: ${expectedAddress}`);
  lines.push(`Original Ledger error: ${message}`);
  return lines.join("\n");
}

async function resolveTransactionForLedger({ ledgerService, unsignedTx, enabled, warn }) {
  if (!enabled || !ledgerService?.resolveTransaction) return null;
  try {
    return await ledgerService.resolveTransaction(
      unsignedTx,
      {},
      { nft: true, erc20: true, externalPlugins: true },
    );
  } catch (error) {
    if (warn) {
      warn(
        `Ledger transaction-resolution metadata was unavailable; continuing with blind-signing fallback: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return null;
  }
}

async function buildLedgerTransaction({
  env,
  publicClient,
  from,
  to,
  calldata,
  value = 0n,
  gasLimit,
  accessList,
  nonce,
  gasPrice,
  maxFeePerGas,
  maxPriorityFeePerGas,
}) {
  const chainId = publicClient.chain.id;
  const txType = ledgerEvmTxType(env);
  const resolvedNonce =
    nonce === undefined || nonce === null
      ? await publicClient.getTransactionCount({ address: from, blockTag: "pending" })
      : Number(nonce);
  const resolvedGas =
    gasLimit === undefined || gasLimit === null || gasLimit === ""
      ? await publicClient.estimateGas({
          account: from,
          ...(to ? { to } : {}),
          data: calldata,
          value: normalizeBigInt(value),
          ...(accessList ? { accessList } : {}),
        })
      : BigInt(gasLimit);

  const baseTx = {
    chainId,
    nonce: resolvedNonce,
    gas: resolvedGas,
    value: normalizeBigInt(value),
    data: calldata || "0x",
    ...(to ? { to } : {}),
    ...(accessList ? { accessList } : {}),
  };

  if (txType === "legacy") {
    if (Array.isArray(accessList) && accessList.length > 0) {
      throw new Error("EVM_LEDGER_TX_TYPE=legacy cannot be used with an access list. Use EVM_LEDGER_TX_TYPE=eip1559 for Warp-predicate transactions.");
    }
    const resolvedGasPrice = gasPrice
      ? BigInt(gasPrice)
      : optionalEnv(env, ["EVM_LEDGER_GAS_PRICE_WEI", "LEDGER_EVM_GAS_PRICE_WEI"], "")
      ? BigInt(optionalEnv(env, ["EVM_LEDGER_GAS_PRICE_WEI", "LEDGER_EVM_GAS_PRICE_WEI"]))
      : await publicClient.getGasPrice();
    return { transaction: { ...baseTx, type: "legacy", gasPrice: resolvedGasPrice }, nonce: resolvedNonce, gas: resolvedGas };
  }

  const explicitMaxFee = optionalEnv(env, ["EVM_LEDGER_MAX_FEE_PER_GAS_WEI", "LEDGER_EVM_MAX_FEE_PER_GAS_WEI"], "");
  const explicitPriority = optionalEnv(
    env,
    ["EVM_LEDGER_MAX_PRIORITY_FEE_PER_GAS_WEI", "LEDGER_EVM_MAX_PRIORITY_FEE_PER_GAS_WEI"],
    "",
  );
  let resolvedMaxFeePerGas;
  let resolvedMaxPriorityFeePerGas;
  if (maxFeePerGas !== undefined || maxPriorityFeePerGas !== undefined) {
    if (maxFeePerGas === undefined || maxPriorityFeePerGas === undefined) {
      throw new Error("Provide both maxFeePerGas and maxPriorityFeePerGas, or neither.");
    }
    resolvedMaxFeePerGas = BigInt(maxFeePerGas);
    resolvedMaxPriorityFeePerGas = BigInt(maxPriorityFeePerGas);
  } else if (explicitMaxFee || explicitPriority) {
    if (!explicitMaxFee || !explicitPriority) {
      throw new Error("Set both EVM_LEDGER_MAX_FEE_PER_GAS_WEI and EVM_LEDGER_MAX_PRIORITY_FEE_PER_GAS_WEI, or neither.");
    }
    resolvedMaxFeePerGas = BigInt(explicitMaxFee);
    resolvedMaxPriorityFeePerGas = BigInt(explicitPriority);
  } else {
    const fees = await publicClient.estimateFeesPerGas({ type: "eip1559" });
    resolvedMaxFeePerGas = fees.maxFeePerGas;
    resolvedMaxPriorityFeePerGas = fees.maxPriorityFeePerGas;
  }
  return {
    transaction: {
      ...baseTx,
      type: "eip1559",
      maxFeePerGas: resolvedMaxFeePerGas,
      maxPriorityFeePerGas: resolvedMaxPriorityFeePerGas,
      accessList: accessList ?? [],
    },
    nonce: resolvedNonce,
    gas: resolvedGas,
  };
}

export async function sendLedgerEvmTransaction({
  env = process.env,
  packageRoot = process.cwd(),
  publicClient: providedPublicClient,
  rpcUrl,
  chainId,
  chainName = "Avalanche L1",
  from,
  to,
  calldata,
  value = 0n,
  gasLimit,
  accessList,
  nonce,
  gasPrice,
  maxFeePerGas,
  maxPriorityFeePerGas,
  warn,
} = {}) {
  const { viem, AvalancheApp, EthApp, TransportNodeHid, ledgerService } = loadLedgerDependencies(packageRoot);
  const { createPublicClient, defineChain, getAddress, http, serializeTransaction } = viem;
  const expectedAddress = from ? getAddress(from) : "";
  const app = ledgerEvmApp(env);
  const derivationPath = ledgerEvmDerivationPath(env);
  const publicClient =
    providedPublicClient ||
    createPublicClient({
      chain: defineChain({
        id: Number(chainId),
        name: chainName,
        nativeCurrency: { decimals: 18, name: "COIN", symbol: "COIN" },
        rpcUrls: { default: { http: [rpcUrl] } },
      }),
      transport: http(rpcUrl, { retryCount: 2, timeout: 30_000 }),
    });

  const { transaction, nonce: resolvedNonce, gas: resolvedGas } = await buildLedgerTransaction({
    env,
    publicClient,
    from: expectedAddress,
    to,
    calldata,
    value,
    gasLimit,
    accessList,
    nonce,
    gasPrice,
    maxFeePerGas,
    maxPriorityFeePerGas,
  });
  const unsignedTxHex = serializeTransaction(transaction).slice(2);
  const useResolution = boolEnv(env, ["EVM_LEDGER_RESOLVE_TRANSACTION", "LEDGER_EVM_RESOLVE_TRANSACTION"], true);
  const resolution = await resolveTransactionForLedger({
    ledgerService,
    unsignedTx: unsignedTxHex,
    enabled: useResolution,
    warn,
  });

  let transport;
  try {
    transport = await TransportNodeHid.create(
      Number(optionalEnv(env, "LEDGER_OPEN_TIMEOUT_MS", "30000")),
      Number(optionalEnv(env, "LEDGER_LISTEN_TIMEOUT_MS", "120000")),
    );
    const activeAppInfo = await waitForExpectedLedgerApp({
      env,
      transport,
      AvalancheApp,
      app,
      warn,
    });
    if (warn) warn(`Ledger ${formatActiveLedgerApp(activeAppInfo)} app is ready.`);
    const ledgerApp = app === "avalanche" ? new AvalancheApp(transport) : new EthApp(transport);
    const evmSigningConfig = await readEvmSigningConfig({ ledgerApp, app, warn });
    if (shouldPrecheckBlindSigning(env)) {
      assertBlindSigningForContractPayload({
        config: evmSigningConfig,
        app,
        to,
        calldata,
      });
    } else if (
      evmSigningConfig &&
      Number(evmSigningConfig.arbitraryDataEnabled) === 0 &&
      hasContractPayload({ to, calldata }) &&
      warn
    ) {
      warn(
        `Ledger ${expectedLedgerAppName(app)} app has blind signing disabled; attempting Core-style clear signing with resolved transaction metadata first.`,
      );
    }
    const addressResult =
      app === "avalanche"
        ? await ledgerApp.getETHAddress(derivationPath, false)
        : await ledgerApp.getAddress(derivationPath, false);
    const ledgerAddress = getAddress(addressResult.address);
    if (expectedAddress && ledgerAddress !== expectedAddress) {
      throw new Error(
        `Ledger address mismatch. The ${app} app returned ${ledgerAddress}, but .env expects ${expectedAddress}. ` +
          "Set LEDGER_DERIVATION_PATH, LEDGER_DERIVATION_PATH_TYPE, LEDGER_ACCOUNT_INDEX, or LEDGER_ADDRESS_INDEX to the path that owns the configured address.",
      );
    }

    const signature =
      app === "avalanche"
        ? await ledgerApp.signEVMTransaction(derivationPath, unsignedTxHex, resolution)
        : await ledgerApp.signTransaction(derivationPath, unsignedTxHex, resolution ?? null);
    const signedRawTransaction = serializeTransaction(transaction, normalizeLedgerSignature(signature));
    const hash = await publicClient.sendRawTransaction({ serializedTransaction: signedRawTransaction });
    return {
      hash,
      backend: "core-ledger-sdk-raw-transaction",
      ledgerApp: app,
      derivationPath,
      transactionType: transaction.type,
      nonce: resolvedNonce,
      gasLimit: resolvedGas.toString(),
      signedRawTransaction,
    };
  } catch (error) {
    throw new Error(formatLedgerError(error, { app, derivationPath, expectedAddress }), { cause: error });
  } finally {
    if (transport) {
      try {
        await transport.close();
      } catch {
        // Ignore close errors; the signing/broadcast result above is authoritative.
      }
    }
  }
}
