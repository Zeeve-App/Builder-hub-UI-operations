import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { platform } from "node:os";
import { randomBytes } from "node:crypto";

let selectedBridgePort = null;

function boolEnv(env, name, defaultValue = false) {
  const raw = env?.[name];
  if (raw === undefined || raw === "") return defaultValue;
  return ["1", "true", "yes", "y"].includes(String(raw).trim().toLowerCase());
}

function optionalEnv(env, name, defaultValue = "") {
  const raw = env?.[name];
  return raw === undefined || String(raw).trim() === "" ? defaultValue : String(raw).trim();
}

function isAddress(address) {
  return /^0x[0-9a-fA-F]{40}$/.test(String(address || ""));
}

function normalizeAddress(address) {
  if (!isAddress(address)) throw new Error(`Invalid EVM address: ${address}`);
  return String(address);
}

function toHex(value) {
  const bigint = typeof value === "bigint" ? value : BigInt(value);
  return `0x${bigint.toString(16)}`;
}

function requiredCoreAddress(env) {
  const address = optionalEnv(env, "CORE_WALLET_ADDRESS", "");
  if (!isAddress(address)) {
    throw new Error("SIGNER_MODE=core-wallet requires CORE_WALLET_ADDRESS to be set to the selected Core EVM account.");
  }
  return normalizeAddress(address);
}

function normalizeHexQuantity(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "bigint") return toHex(value);
  if (typeof value === "number") return toHex(BigInt(value));
  const text = String(value);
  if (text.startsWith("0x")) return text;
  if (/^\d+$/.test(text)) return toHex(BigInt(text));
  return text;
}

function normalizeHexData(value) {
  if (value === undefined || value === null || value === "") return undefined;
  return String(value).startsWith("0x") ? String(value) : `0x${String(value)}`;
}

export function normalizeCoreEvmTx(tx) {
  const normalized = {
    from: normalizeAddress(tx.from),
    ...(tx.to ? { to: normalizeAddress(tx.to) } : {}),
    ...(tx.data ? { data: normalizeHexData(tx.data) } : {}),
    ...(tx.value !== undefined ? { value: normalizeHexQuantity(tx.value) } : {}),
    ...(tx.gas !== undefined ? { gas: normalizeHexQuantity(tx.gas) } : {}),
    ...(tx.gasLimit !== undefined ? { gas: normalizeHexQuantity(tx.gasLimit) } : {}),
    ...(tx.maxFeePerGas !== undefined ? { maxFeePerGas: normalizeHexQuantity(tx.maxFeePerGas) } : {}),
    ...(tx.maxPriorityFeePerGas !== undefined
      ? { maxPriorityFeePerGas: normalizeHexQuantity(tx.maxPriorityFeePerGas) }
      : {}),
    ...(tx.gasPrice !== undefined ? { gasPrice: normalizeHexQuantity(tx.gasPrice) } : {}),
    ...(tx.nonce !== undefined ? { nonce: normalizeHexQuantity(tx.nonce) } : {}),
    ...(tx.type !== undefined ? { type: normalizeHexQuantity(tx.type) } : {}),
    ...(tx.chainId !== undefined ? { chainId: normalizeHexQuantity(tx.chainId) } : {}),
    ...(tx.accessList ? { accessList: tx.accessList } : {}),
  };
  return Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== undefined));
}

function htmlEscape(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildApprovalPage({ requestPayload, expectedAddress, token }) {
  const payloadJson = JSON.stringify(requestPayload);
  const expectedJson = JSON.stringify(expectedAddress);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Builder Hub Core Wallet Approval</title>
  <style>
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 760px; margin: 48px auto; padding: 0 20px; line-height: 1.45; color: #121826; }
    .card { border: 1px solid #d7dce5; border-radius: 14px; padding: 20px; background: #fbfcff; box-shadow: 0 8px 30px rgba(20, 30, 50, 0.08); }
    code { background: #eef2f7; border-radius: 6px; padding: 2px 5px; }
    pre { white-space: pre-wrap; background: #111827; color: #d1fae5; padding: 14px; border-radius: 10px; overflow: auto; }
    .status { font-weight: 700; margin-top: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Core Wallet approval is ready</h1>
    <p>This local page is asking Core Wallet to approve one Builder Hub operation.</p>
    <p>Expected account: <code>${htmlEscape(expectedAddress)}</code></p>
    <p class="status" id="status">Waiting for Core Wallet...</p>
    <pre id="detail">${htmlEscape(requestPayload.method)}</pre>
  </div>
  <script>
    const requestPayload = ${payloadJson};
    const expectedAddress = ${expectedJson};
    const token = ${JSON.stringify(token)};
    const statusEl = document.getElementById("status");
    const detailEl = document.getElementById("detail");

    async function postResult(payload) {
      await fetch("/result?token=" + encodeURIComponent(token), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    }

    async function run() {
      try {
        const evmProvider = window.ethereum;
        const avalancheProvider = window.avalanche || window.ethereum;
        if (!evmProvider || typeof evmProvider.request !== "function") {
          throw new Error("Core Wallet EVM provider was not found. Open this page in the browser profile where Core Extension is installed and unlocked.");
        }

        statusEl.textContent = "Requesting Core account access...";
        const accounts = await evmProvider.request({ method: "eth_requestAccounts" });
        const selected = (accounts && accounts[0] ? accounts[0] : "").toLowerCase();
        if (!selected || selected !== expectedAddress.toLowerCase()) {
          throw new Error("Core selected account " + (accounts && accounts[0] ? accounts[0] : "<none>") + " does not match CORE_WALLET_ADDRESS " + expectedAddress + ".");
        }

        if (requestPayload.chainConfig) {
          const chainId = requestPayload.chainConfig.chainId;
          statusEl.textContent = "Switching Core Wallet to target L1...";
          try {
            await evmProvider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
          } catch (switchError) {
            if (switchError && (switchError.code === 4902 || String(switchError.message || "").includes("Unrecognized chain"))) {
              statusEl.textContent = "Adding target L1 to Core Wallet...";
              await evmProvider.request({ method: "wallet_addEthereumChain", params: [requestPayload.chainConfig] });
              await evmProvider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
            } else {
              throw switchError;
            }
          }
        }

        const isAvalancheMethod = requestPayload.method && requestPayload.method.startsWith("avalanche_");
        const provider = isAvalancheMethod ? avalancheProvider : evmProvider;
        if (!provider || typeof provider.request !== "function") {
          throw new Error("Core Wallet Avalanche provider was not found. Make sure the Core Extension is installed and unlocked.");
        }

        let restoreChainId = null;
        if (requestPayload.coreNetworkMode && isAvalancheMethod) {
          statusEl.textContent = "Checking Core Wallet Fuji/Mainnet mode...";
          const chain = await provider.request({ method: "wallet_getEthereumChain", params: [] });
          if (chain && typeof chain.isTestnet === "boolean" && chain.isTestnet !== requestPayload.coreNetworkMode.expectedTestnet) {
            restoreChainId = chain.chainId || null;
            const targetChainId = requestPayload.coreNetworkMode.expectedTestnet ? "0xa869" : "0xa86a";
            statusEl.textContent = "Switching Core Wallet to the matching P-Chain network mode...";
            await evmProvider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: targetChainId }] });
          }
        }

        let result;
        try {
          statusEl.textContent = "Please approve the transaction in Core Wallet...";
          result = await provider.request({
            method: requestPayload.method,
            params: requestPayload.params,
          });
        } finally {
          if (restoreChainId && requestPayload.coreNetworkMode.restorePreviousChain !== false) {
            try {
              await evmProvider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: restoreChainId }] });
            } catch {
              // Best effort only; the terminal flow already has the transaction result.
            }
          }
        }
        statusEl.textContent = "Approved. You can return to the terminal.";
        detailEl.textContent = JSON.stringify(result, null, 2);
        await postResult({ ok: true, result, accounts });
      } catch (error) {
        statusEl.textContent = "Core approval failed.";
        detailEl.textContent = error && error.stack ? error.stack : String(error && error.message ? error.message : error);
        await postResult({
          ok: false,
          error: {
            message: error && error.message ? error.message : String(error),
            code: error && error.code,
          },
        });
      }
    }

    run();
  </script>
</body>
</html>`;
}

async function notifyUiReady(env, title, message) {
  if (!boolEnv(env, "CORE_BRIDGE_OS_NOTIFICATION", true)) return;
  const system = platform();
  const candidates =
    system === "darwin"
      ? [["osascript", ["-e", `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`]]]
      : system === "linux"
        ? [["notify-send", [title, message]]]
        : [];
  for (const [command, args] of candidates) {
    try {
      await new Promise((resolve) => {
        execFile(command, args, { timeout: 5000 }, () => resolve());
      });
      return;
    } catch {
      // Best-effort only. A missing notification daemon must never break a signing flow.
    }
  }
}

async function openUrl(url) {
  const system = platform();
  const command = system === "darwin" ? "open" : system === "win32" ? "cmd" : "xdg-open";
  const args = system === "win32" ? ["/c", "start", "", url] : [url];
  await new Promise((resolve) => {
    execFile(command, args, { timeout: 5000 }, () => resolve());
  });
}

export async function requestCoreWallet({ env, requestPayload, label = "Core Wallet approval" }) {
  const expectedAddress = requiredCoreAddress(env);
  const timeoutMs = Number(optionalEnv(env, "CORE_BRIDGE_TIMEOUT_MS", "300000"));
  const configuredPort = Number(optionalEnv(env, "CORE_BRIDGE_PORT", "0"));
  const listenPort = configuredPort || selectedBridgePort || 0;
  const token = randomBytes(24).toString("hex");

  let settled = false;
  let timeout;
  let server;

  const resultPromise = new Promise((resolve, reject) => {
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (url.searchParams.get("token") !== token) {
          res.writeHead(403, { "content-type": "text/plain" });
          res.end("Forbidden");
          return;
        }

        if (req.method === "GET" && url.pathname === "/") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(buildApprovalPage({ requestPayload, expectedAddress, token }));
          return;
        }

        if (req.method === "POST" && url.pathname === "/result") {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          settled = true;
          clearTimeout(timeout);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          if (payload.ok) {
            resolve(payload);
          } else {
            const error = new Error(payload.error?.message || "Core Wallet approval failed.");
            error.code = payload.error?.code;
            reject(error);
          }
          return;
        }

        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
      } catch (error) {
        settled = true;
        clearTimeout(timeout);
        reject(error);
      }
    });

    timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out waiting for Core Wallet approval after ${timeoutMs}ms.`));
    }, timeoutMs);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: listenPort }, resolve);
  });

  const address = server.address();
  if (!configuredPort && !selectedBridgePort) {
    selectedBridgePort = address.port;
    console.log(`  Core Wallet approval UI port for this run: ${selectedBridgePort}`);
  }
  const url = `http://127.0.0.1:${address.port}/?token=${token}`;
  console.log(`  Core Wallet approval UI: ${url}`);
  await notifyUiReady(env, "Core Wallet approval ready", `${label} is ready for signature approval.`);
  if (boolEnv(env, "CORE_BRIDGE_AUTO_OPEN", true)) await openUrl(url);

  try {
    return await resultPromise;
  } finally {
    clearTimeout(timeout);
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

export function buildCoreChainConfig({ chain, rpcUrl, chainId }) {
  return {
    chainId: toHex(BigInt(chainId)),
    chainName: chain?.name || `Avalanche L1 ${chainId}`,
    rpcUrls: [rpcUrl],
    nativeCurrency: {
      name: chain?.nativeCurrency?.name || "COIN",
      symbol: chain?.nativeCurrency?.symbol || "COIN",
      decimals: Number(chain?.nativeCurrency?.decimals ?? 18),
    },
  };
}

export async function sendCoreEvmTransaction({ env, chain, rpcUrl, chainId, tx, label }) {
  const normalizedTx = normalizeCoreEvmTx({
    ...tx,
    from: requiredCoreAddress(env),
    chainId,
  });
  const response = await requestCoreWallet({
    env,
    label,
    requestPayload: {
      method: "eth_sendTransaction",
      params: [normalizedTx],
      chainConfig: buildCoreChainConfig({ chain, rpcUrl, chainId }),
    },
  });
  const hash = response.result;
  if (!hash || typeof hash !== "string" || !hash.startsWith("0x")) {
    throw new Error(`Core Wallet returned an unexpected EVM transaction result: ${JSON.stringify(response.result)}`);
  }
  return { hash, coreWallet: { evmAddress: requiredCoreAddress(env), method: "eth_sendTransaction", txHash: hash } };
}

export async function getCoreAccountPubKey(env) {
  const response = await requestCoreWallet({
    env,
    label: "Core Wallet public key request",
    requestPayload: {
      method: "avalanche_getAccountPubKey",
      params: [],
    },
  });
  if (!response.result?.xp) throw new Error(`Core Wallet did not return an XP public key: ${JSON.stringify(response.result)}`);
  return response.result;
}

function normalizePAddress(address) {
  if (!address) return "";
  const text = String(address).trim();
  if (!text) return "";
  return text.startsWith("P-") ? text : `P-${text}`;
}

function normalizeAddressList(result, kind, start) {
  const raw = result?.[kind] || result?.[`${kind}Addresses`] || [];
  return raw.map((entry, offset) => {
    if (typeof entry === "string") return { address: normalizePAddress(entry), index: start + offset };
    return {
      address: normalizePAddress(entry.address),
      index: Number(entry.index ?? start + offset),
    };
  }).filter((entry) => entry.address);
}

export async function getCorePChainAddresses(env) {
  const externalStart = Number(optionalEnv(env, "CORE_PCHAIN_EXTERNAL_START", "0"));
  const internalStart = Number(optionalEnv(env, "CORE_PCHAIN_INTERNAL_START", "0"));
  const externalLimit = Number(optionalEnv(env, "CORE_PCHAIN_EXTERNAL_SCAN_LIMIT", "100"));
  const internalLimit = Number(optionalEnv(env, "CORE_PCHAIN_INTERNAL_SCAN_LIMIT", "100"));
  const response = await requestCoreWallet({
    env,
    label: "Core Wallet P-Chain address discovery",
    requestPayload: {
      method: "avalanche_getAddressesInRange",
      params: [externalStart, internalStart, externalLimit, internalLimit],
    },
  });
  return {
    externalAddresses: normalizeAddressList(response.result, "external", externalStart),
    internalAddresses: normalizeAddressList(response.result, "internal", internalStart),
  };
}

export async function resolveCorePChainAddress(env) {
  const configured = normalizePAddress(optionalEnv(env, "CORE_P_CHAIN_ADDRESS", ""));
  if (configured) return configured;
  const addresses = await getCorePChainAddresses(env);
  const first = addresses.externalAddresses[0]?.address || addresses.internalAddresses[0]?.address;
  if (!first) throw new Error("Core Wallet did not expose a P-Chain address. Set CORE_P_CHAIN_ADDRESS or increase CORE_PCHAIN_*_SCAN_LIMIT.");
  return first;
}

function stripPAddress(address) {
  return String(address || "").replace(/^P-/, "");
}

export function corePChainSigningIndices({ coreAddresses, unsignedTx }) {
  const utxoAddresses = new Set(
    (unsignedTx.utxos || []).flatMap((utxo) =>
      (utxo.getOutputOwners?.().addrs || []).map((address) => stripPAddress(String(address))),
    ),
  );
  const externalIndices = coreAddresses.externalAddresses
    .filter(({ address }) => utxoAddresses.has(stripPAddress(address)))
    .map(({ index }) => index);
  const internalIndices = coreAddresses.internalAddresses
    .filter(({ address }) => utxoAddresses.has(stripPAddress(address)))
    .map(({ index }) => index);
  return { externalIndices, internalIndices };
}
