#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadPrivateKeyFromEnvOrFile } from "../lib/private-key-loader.mjs";

const SHARED_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_PACKAGE_ROOT = resolve(SHARED_ROOT, "../initialization");

function parseArgs(argv = process.argv.slice(2)) {
  const args = { _: [], flags: new Set() };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) {
      args._.push(item);
      continue;
    }
    const eq = item.indexOf("=");
    if (eq !== -1) {
      args[item.slice(2, eq)] = item.slice(eq + 1);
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

function findPackageRoot(start = process.cwd()) {
  let current = resolve(start);
  while (true) {
    if (existsSync(join(current, "package.json"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return DEFAULT_PACKAGE_ROOT;
}

function loadDotenvIfPresent(packageRoot, args, requireFromPackageRoot) {
  const dotenvPath = args.env
    ? resolve(process.cwd(), String(args.env))
    : join(packageRoot, ".env");
  if (!existsSync(dotenvPath)) return null;
  const dotenv = requireFromPackageRoot("dotenv");
  dotenv.config({ path: dotenvPath, quiet: true, override: false });
  return dotenvPath;
}

function envValue(names, fallback = "") {
  const candidates = Array.isArray(names) ? names : [names];
  for (const name of candidates) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return fallback;
}

function resolveNetworkAndHrp(args) {
  const explicitHrp = args.hrp ? String(args.hrp).trim() : "";
  if (explicitHrp) {
    if (!/^[a-z0-9]+$/i.test(explicitHrp)) throw new Error("--hrp must be alphanumeric.");
    return {
      network: args.network ? String(args.network).trim().toLowerCase() : "custom",
      hrp: explicitHrp,
      source: "--hrp",
    };
  }

  let network = String(
    args.network ||
      envValue(["AVALANCHE_NETWORK", "STEP8_AVALANCHE_NETWORK", "STEP6_AVALANCHE_NETWORK", "NETWORK"], "fuji"),
  )
    .trim()
    .toLowerCase();
  if (network === "testnet") network = "fuji";
  if (network === "main") network = "mainnet";

  if (network === "fuji") return { network, hrp: "fuji", source: "network" };
  if (network === "mainnet") return { network, hrp: "avax", source: "network" };
  if (network === "local") return { network, hrp: "local", source: "network" };

  throw new Error(`Unsupported network "${network}". Use --network fuji|mainnet|local, or pass --hrp <custom-hrp>.`);
}

function loadPrivateKey(args, packageRoot) {
  const env = { ...process.env };
  if (args["private-key-file"]) env.PRIVATE_KEY_FILE = String(args["private-key-file"]);
  if (args["private-key"]) env.PRIVATE_KEY = String(args["private-key"]);
  return loadPrivateKeyFromEnvOrFile({
    env,
    baseDir: packageRoot,
    valueNames: "PRIVATE_KEY",
    fileNames: "PRIVATE_KEY_FILE",
    label: "PRIVATE_KEY",
  });
}

function stripPrefix(address) {
  const text = String(address || "");
  const dash = text.indexOf("-");
  return dash === -1 ? text : text.slice(dash + 1);
}

export function deriveAvalancheAddressesFromPrivateKey({ privateKey, hrp, requireFromPackageRoot }) {
  const { privateKeyToAvalancheAccount } = requireFromPackageRoot("@avalanche-sdk/client/accounts");
  const { privateKeyToAccount } = requireFromPackageRoot("viem/accounts");

  const avalancheAccount = privateKeyToAvalancheAccount(privateKey);
  const evmAccount = privateKeyToAccount(privateKey);

  const xChainAddress = avalancheAccount.getXPAddress("X", hrp);
  const pChainAddress = avalancheAccount.getXPAddress("P", hrp);
  const coreEthAddress = avalancheAccount.getXPAddress("C", hrp);
  const evmAddress = evmAccount.address;

  return {
    xChainAddress,
    pChainAddress,
    cChainAddress: evmAddress,
    cChainHexAddress: evmAddress,
    coreEthAddress,
    unprefixedXPAddress: stripPrefix(xChainAddress),
    evmPublicKey: evmAccount.publicKey,
  };
}

function printHelp() {
  console.log(`
Derive Avalanche X/P/C addresses from a raw private key

Usage:
  npm run derive:addresses
  npm run derive:addresses -- --network mainnet
  npm run derive:addresses -- --private-key-file /absolute/path/to/key.txt
  node ../shared-resources/scripts/derive-private-key-addresses.mjs --network fuji --json

Inputs:
  PRIVATE_KEY_FILE=/absolute/path/to/key.txt   preferred
  PRIVATE_KEY=0x...                            supported, but less safe

Options:
  --network fuji|mainnet|local     Select HRP; defaults to .env network or fuji
  --hrp <custom-hrp>               Override bech32 HRP for custom networks
  --private-key-file <path>        Override PRIVATE_KEY_FILE
  --private-key 0x...              Test directly from a key argument; avoid shell history
  --env <path>                     Load a specific .env file instead of package .env
  --json                          Print machine-readable JSON

Notes:
  - P/X addresses use the Avalanche SDK account path used by avalanche-cli-style private-key signing.
  - C-Chain address is the EVM 0x address shown by avalanche-cli.
  - coreEthAddress is the Core-style C-prefixed bech32 address used for Avalanche atomic/CCT flows.
  - The private key is never printed.
`);
}

function main() {
  const args = parseArgs();
  if (args.help || args.h) {
    printHelp();
    return;
  }

  const packageRoot = args["package-root"]
    ? resolve(process.cwd(), String(args["package-root"]))
    : findPackageRoot(process.cwd());
  const requireFromPackageRoot = createRequire(join(packageRoot, "package.json"));
  const dotenvPath = loadDotenvIfPresent(packageRoot, args, requireFromPackageRoot);
  const { network, hrp, source: hrpSource } = resolveNetworkAndHrp(args);
  const privateKey = loadPrivateKey(args, packageRoot);
  const addresses = deriveAvalancheAddressesFromPrivateKey({
    privateKey,
    hrp,
    requireFromPackageRoot,
  });

  const result = {
    network,
    hrp,
    hrpSource,
    packageRoot,
    dotenvPath,
    ...addresses,
    privateKeyPrinted: false,
  };

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log("Derived Avalanche addresses");
  console.log(`  Network: ${network}`);
  console.log(`  HRP: ${hrp}`);
  if (dotenvPath) console.log(`  Env file: ${dotenvPath}`);
  console.log(`  X-Chain: ${addresses.xChainAddress}`);
  console.log(`  P-Chain: ${addresses.pChainAddress}`);
  console.log(`  C-Chain (EVM / avalanche-cli): ${addresses.cChainAddress}`);
  console.log(`  C-Chain bech32 (Core coreEth): ${addresses.coreEthAddress}`);
  console.log(`  Shared X/P payload: ${addresses.unprefixedXPAddress}`);
  console.log("  Private key printed: false");
}

try {
  main();
} catch (error) {
  console.error(`Address derivation failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
