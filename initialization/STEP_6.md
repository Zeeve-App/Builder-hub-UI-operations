# Builder Hub Step 6 — Existing Proxy Upgrade

## Purpose

[`scripts/upgrade-proxy-step-6.mjs`](./scripts/upgrade-proxy-step-6.mjs) recreates the normal Builder Hub Step 6 path without a browser wallet. It makes the existing conversion-registered `TransparentUpgradeableProxy` delegate to the strict-UI `ValidatorManager` implementation deployed in Step 5.

The script never deploys a new proxy and never writes to the P-Chain. It signs locally with `PRIVATE_KEY` and submits one L1 EVM transaction only when `--execute` is selected and the proxy is not already upgraded.

## Input resolution

Required existing `.env` values:

```dotenv
L1_RPC_URL=https://your-l1-rpc/ext/bc/.../rpc
L1_CHAIN_ID=12345
PRIVATE_KEY_FILE=/absolute/path/to/private-key.txt
# Or PRIVATE_KEY=0xYOUR_64_HEX_CHARACTER_PRIVATE_KEY
```

No new value is required for the normal flow:

- The proxy defaults to `0xfacade0000000000000000000000000000000000`.
- The desired implementation is read from `deployments/step-5-chain-<CHAIN_ID>.json`.

Optional values:

```dotenv
# Override the genesis default only when conversion metadata says another address.
STEP6_PROXY_ADDRESS=

# Override automatic loading from the completed strict-UI Step 5 record.
STEP6_IMPLEMENTATION_ADDRESS=

# Optional Glacier conversion-metadata resolution/verification.
STEP6_SUBNET_ID=
STEP6_AVALANCHE_NETWORK=testnet
```

When `STEP6_SUBNET_ID` is set, Glacier's `l1ValidatorManagerDetails.contractAddress` is authoritative. If an explicit proxy disagrees with it, the script stops.

## Safe operating sequence

Install exact dependencies if needed:

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-step-5
npm ci
```

Run the non-writing preflight:

```bash
npm run check:step6
```

This command dynamically resolves the newest successful Builder Hub `Production` deployment, logs its immutable commit, downloads and hashes that commit's exact `ProxyAdmin.json`, validates `ProxySetup.tsx`, and then checks the L1. It does not sign or broadcast.

The preflight requires all of the following:

- RPC chain ID equals `L1_CHAIN_ID`;
- proxy, `ProxyAdmin`, and desired implementation contain bytecode;
- EIP-1967 admin slot is nonzero;
- `ProxyAdmin.getProxyAdmin(proxy)` matches that slot;
- `ProxyAdmin.getProxyImplementation(proxy)` matches the EIP-1967 implementation slot;
- the local signer equals `ProxyAdmin.owner()` when an upgrade is needed;
- `ProxyAdmin.upgrade(proxy, implementation)` succeeds under `eth_call` simulation;
- balance covers estimated gas plus a 20% buffer.

After reviewing every address, broadcast the upgrade:

```bash
npm run deploy:step6
```

That command calls the UI's exact OpenZeppelin 4.9 method:

```solidity
ProxyAdmin.upgrade(proxyAddress, desiredImplementation)
```

It waits for the configured confirmations and then verifies the new implementation again. The resulting record is:

```text
deployments/step-6-chain-<CHAIN_ID>.json
```

The private key, GitHub token, and credential-bearing RPC path are never written to the record.

## Current read-only verification

On chain ID `81826`, the completed preflight found:

| Item | Value |
|---|---|
| Existing proxy | `0xfacade0000000000000000000000000000000000` |
| ProxyAdmin | `0xDAD0000000000000000000000000000000000000` |
| Current implementation | `0x1212121212121212121212121212121212121212` |
| Desired Step 5 implementation | `0x56da6fb85c6a47c7703baf2baf1196b539c5e93e` |
| Gas estimate | `40108` |
| Upgrade simulation | Passed |

The configured signer matched `ProxyAdmin.owner()`. This was a read-only verification; no Step 6 transaction was broadcast.

## Step 7 handoff

Once the Step 6 record has status `complete`, use its `contracts.proxy` as the Validator Manager address for Steps 7 and 8. Do not call those steps against `contracts.desiredImplementation`, because live manager state belongs to proxy storage.
