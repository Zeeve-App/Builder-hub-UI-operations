# Avalanche Builder Hub Steps 5–8 — Standalone Deployment and L1 Initialization

This folder recreates **steps 5 through 8** of the Avalanche Builder Hub permissioned-L1 flow. Step 5 deploys the following contracts on the target L1 EVM:

1. `ValidatorMessages` library
2. `ValidatorManager` implementation linked to that library, with constructor argument `ICMInitializable.Allowed` (`0`)

It does not use a browser wallet. By default, a Viem local account signs transactions from the private key in `.env`. If `SIGNER_MODE=ledger` is selected, the EVM transactions are signed with a Core-style direct Ledger SDK backend and broadcast as raw transactions. Foundry `cast --ledger` remains available only as an explicit fallback.

Step 6 upgrades the existing conversion-registered proxy to the Step 5 implementation. Step 7 initializes that proxy's owner, Subnet ID, and churn settings exactly once. Step 8 reconstructs the existing P-Chain conversion, collects validator BLS signatures with a short-lived local signature aggregator, and imports the initial validator set through the proxy. None of these scripts deploys a replacement proxy or sends a P-Chain transaction.

## Strict Builder Hub UI parity

The deployment flow mirrors Builder Hub's `DeployValidatorManager.tsx`:

- On every check/deploy run, the script queries GitHub for the newest successful Builder Hub `Production` deployment and selects its immutable commit SHA.
- The library is deployed from that production commit's exact Builder Hub `ValidatorMessages.json` artifact, not the SDK's similar library artifact.
- The confirmed library address is passed to the Avalanche Interchain SDK.
- The SDK substitutes the library placeholders in `ValidatorManager` creation bytecode and verifies that no placeholder remains.
- The SDK deploys `ValidatorManager(0)` and waits for its receipt.
- The script reconstructs the expected UI library runtime using the new deployment address and requires an exact byte-for-byte on-chain match.
- The script verifies successful receipts and non-empty runtime bytecode at both resulting addresses.
- Step 6 downloads the exact UI-imported OpenZeppelin 4.9 `ProxyAdmin.json` from the same production commit.
- It validates that `ProxySetup.tsx` still reads the EIP-1967 admin slot and calls `ProxyAdmin.upgrade(proxy, implementation)`.
- It derives the admin from proxy storage, verifies `ProxyAdmin.owner()`, checks both EIP-1967 slots, simulates the exact upgrade, and re-reads the implementation after confirmation.
- Step 7 downloads the UI's exact `ValidatorManager.json`, validates `Initialize.tsx`, and requires the installed Interchain and Client SDK versions to match production.
- It converts the CB58 Subnet ID through the UI's `CB58ToHex`, calls the UI's `initializeValidatorManager` helper through the proxy, and verifies `owner()`, `subnetID()`, and `getChurnTracker()` afterward.
- Step 8 validates the production `InitValidatorSet.tsx` and `useAvalancheSDKChainkit.ts`, including the P-Chain extractor, 67% quorum, `messageIndex = 0`, Interchain SDK call, and Warp access-list transport.
- It verifies Glacier metadata against the completed Step 7 handoff, rebuilds canonical `ConversionData`, obtains the exact signed conversion message, and requires both simulation and post-transaction validator audits.
- The UI uses Avalanche's hosted ChainKit aggregation endpoint. This script deliberately replaces only that transport with the official open-source local `icm-services/signature-aggregator`; the signed message, calldata, access list, and contract call remain UI-equivalent.

Builder Hub currently has no GitHub releases or tags. For this script, “latest stable UI” therefore means the newest GitHub deployment whose environment is `Production` and whose latest status is `success`. The commit is resolved first, and all source files are then fetched from that immutable SHA.

The following values are resolved and logged on every run:

| Component | Resolution |
|---|---|
| Builder Hub commit | Latest successful Production deployment SHA |
| `ValidatorMessages.json` | Exact artifact from that SHA; SHA-256 and bytecode hashes computed locally |
| `@avalanche-sdk/interchain` | Exact version from that SHA's `yarn.lock`; must match the locally installed package |
| ICM contract source | Commit from that SHA's `scripts/versions.json` |
| Step-5 behavior | Validated from that SHA's `DeployValidatorManager.tsx` |
| `ProxyAdmin.json` | Exact OpenZeppelin 4.9 artifact imported by that SHA's Step 6 UI |
| Step-6 behavior | Validated from that SHA's `ProxySetup.tsx` |
| `ValidatorManager.json` | Exact artifact used by that SHA's Step 7 UI |
| Step-7 behavior | Validated from that SHA's `Initialize.tsx` |
| Step-8 behavior | Validated from that SHA's `InitValidatorSet.tsx` and `useAvalancheSDKChainkit.ts` |
| Local signature aggregator | Highest stable `signature-aggregator-vX.Y.Z` tag, immutable tag commit, published checksum, and OS/architecture release asset |
| Viem | `2.55.4` (compatible `2.x` security update) |

If the production UI changes a tracked SDK version or any Step 5–8 flow, the scripts stop before signing. Step 8 downloads executable code only from the official `ava-labs/icm-services` stable release, verifies its published SHA-256 checksum, and records the release tag and commit.

Sources:

- [Builder Hub step-5 component](https://github.com/ava-labs/builders-hub/blob/master/components/toolbox/console/permissioned-l1s/validator-manager-setup/DeployValidatorManager.tsx)
- [Builder Hub step-6 component](https://github.com/ava-labs/builders-hub/blob/master/components/toolbox/console/permissioned-l1s/validator-manager-setup/ProxySetup.tsx)
- [Builder Hub step-7 component](https://github.com/ava-labs/builders-hub/blob/master/components/toolbox/console/permissioned-l1s/validator-manager-setup/Initialize.tsx)
- [Builder Hub step-8 component](https://github.com/ava-labs/builders-hub/blob/master/components/toolbox/console/permissioned-l1s/validator-manager-setup/InitValidatorSet.tsx)
- [Builder Hub ChainKit aggregation hook](https://github.com/ava-labs/builders-hub/blob/master/components/toolbox/stores/useAvalancheSDKChainkit.ts)
- [Official signature aggregator](https://github.com/ava-labs/icm-services/tree/main/signature-aggregator)
- [Builder Hub GitHub deployments](https://github.com/ava-labs/builders-hub/deployments)
- [Avalanche Interchain SDK](https://www.npmjs.com/package/@avalanche-sdk/interchain)
- [Validator Manager v2.1.0 release](https://github.com/ava-labs/icm-contracts/releases/tag/validator-manager-v2.1.0)

## Prerequisites

- Node.js 20 or newer
- A working EVM RPC URL for the target Avalanche L1
- The target L1 EVM chain ID
- A signing account, either as `PRIVATE_KEY` or a Ledger account configured with `SIGNER_MODE=ledger` and `LEDGER_EVM_ADDRESS`, that:
  - has enough L1 native token for two contract deployments;
  - is permitted by the transaction/deployer allowlist, if the L1 enables one.
- The L1 must be producing blocks and accepting contract deployments.
- For Step 6, the existing proxy must be EIP-1967 compatible and the configured private-key account must own its `ProxyAdmin`.
- For Step 7, the converted L1's exact CB58 Subnet ID must be available. The chosen admin must be a nonzero EVM address.
- For Step 8, the converted L1 must be indexed by Glacier, its conversion transaction must remain available from the selected P-Chain RPC, and validators must be online and reachable on Avalanche validator networking port `9651`.
- Linux `amd64`/`arm64` or macOS `amd64`/`arm64`, plus `git` and `tar`, are required for the official local signature-aggregator release path.

The P-Chain, Subnet ID, conversion transaction, genesis proxy, and `ProxyAdmin` are not required for Step 5. Steps 6 and 7 perform no P-Chain write. Step 8 reads the P-Chain conversion transaction but still submits only one L1 EVM transaction.

## Setup

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-step-5
npm ci
```

The most recently resolved production snapshot is cached under
`../shared-resources/artifacts/` by default. It contains `ValidatorMessages.json`,
`ValidatorManager.json`, `ProxyAdmin.json`, and their production provenance. To
refresh it without performing L1 preflight, run:

```bash
npm run sync:ui-artifact
```

The sync command selects the latest successful Production commit, downloads
immutable files from `raw.githubusercontent.com`, validates the UI flow and
artifact structure, computes all integrity hashes, and writes
`../shared-resources/artifacts/BuilderHubSnapshot.json`. If the GitHub deployments
API is unavailable, it refreshes files from the last API-verified successful
Production commit and prints a warning; set `GITHUB_TOKEN` when freshness must be
reverified immediately. Override the shared root with `SHARED_RESOURCES_DIR`.

Edit `.env` and set:

```dotenv
L1_RPC_URL=https://your-l1-rpc.example/ext/bc/your-blockchain-id/rpc
L1_CHAIN_ID=12345
PRIVATE_KEY_FILE=/absolute/path/to/private-key.txt
# Or, less preferred:
# PRIVATE_KEY=0xYOUR_64_HEX_CHARACTER_PRIVATE_KEY

# Signer selection
# private-key keeps the previous behavior. ledger signs EVM transactions with the Core-style Ledger SDK backend.
SIGNER_MODE=private-key
# LEDGER_EVM_ADDRESS=0xYourLedgerEvmAddress
# LEDGER_DERIVATION_PATH=m/44'/60'/0'/0/0
# EVM_LEDGER_BACKEND=core
# EVM_LEDGER_APP=avalanche
# EVM_LEDGER_TX_TYPE=eip1559
# LEDGER_DERIVATION_PATH_TYPE=bip44
# LEDGER_ACCOUNT_INDEX=0
# LEDGER_ADDRESS_INDEX=0
# CAST_BINARY=cast

# Optional, read-only GitHub API token for a higher rate limit
GITHUB_TOKEN=

# Optional Step 6 overrides/metadata verification
STEP6_PROXY_ADDRESS=
STEP6_IMPLEMENTATION_ADDRESS=
STEP6_SUBNET_ID=
STEP6_AVALANCHE_NETWORK=testnet

# Required for Step 7
STEP7_SUBNET_ID=your-converted-l1-subnet-id-in-cb58

# Optional Step 7 settings (Builder UI defaults)
STEP7_ADMIN_ADDRESS=
STEP7_CHURN_PERIOD_SECONDS=0
STEP7_MAXIMUM_CHURN_PERCENTAGE=20
STEP7_PROXY_ADDRESS=

# Step 8 defaults to the completed Step 7 record and Glacier metadata
STEP8_AVALANCHE_NETWORK=fuji
STEP8_SUBNET_ID=
STEP8_PROXY_ADDRESS=
STEP8_CONVERSION_TX_ID=
STEP8_P_CHAIN_RPC_URL=
STEP8_AGGREGATOR_API_BASE_URL=
STEP8_AGGREGATOR_PORT=
STEP8_AGGREGATOR_METRICS_PORT=
STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS=false
# Used only by the local-validator Step 8 variant.
STEP8_AGGREGATOR_MANUAL_PEERS=
STEP8_AGGREGATOR_FORCE_DOWNLOAD=false
STEP8_AGGREGATOR_STARTUP_TIMEOUT_MS=120000
STEP8_AGGREGATION_TIMEOUT_MS=180000
STEP8_GAS_LIMIT=2000000
STEP8_SUBMISSION_BACKEND=viem
STEP8_CAST_BINARY=
```

`.env` is already ignored by Git. Do not put the key in `README.md`, the script, terminal history, screenshots, or a deployment record. Use a dedicated funded deployment key rather than a high-value wallet key.

## Signer mode

Private-key mode is the default:

```dotenv
SIGNER_MODE=private-key
PRIVATE_KEY_FILE=/absolute/path/to/private-key.txt
# Or PRIVATE_KEY=0x...
```

Ledger mode uses the same preflight checks but signs EVM transactions directly through the Ledger SDK path used by Ava Labs Core:

```dotenv
SIGNER_MODE=ledger
LEDGER_EVM_ADDRESS=0xYourLedgerEvmAddress
EVM_LEDGER_BACKEND=core
EVM_LEDGER_APP=avalanche
EVM_LEDGER_TX_TYPE=eip1559
LEDGER_DERIVATION_PATH_TYPE=bip44
LEDGER_ACCOUNT_INDEX=0
LEDGER_ADDRESS_INDEX=0
# Optional if you do not use the default EVM account path:
LEDGER_DERIVATION_PATH=m/44'/60'/0'/0/0
```

In Ledger mode, steps 5, 6, 7, and 8 still read the same UI-resolved artifacts and construct the same calldata/access lists. Set `EVM_LEDGER_BACKEND=cast` or `STEP8_SUBMISSION_BACKEND=cast` only when you intentionally want the older Foundry fallback.

## Preflight without transactions

```bash
npm run check
```

This first resolves and logs the current production UI snapshot. It then performs read-only RPC calls and `eth_estimateGas` for both creations. It checks:

- latest successful Production deployment and immutable commit SHA;
- step-5 UI flow, artifact hashes, resolved SDK version, and ICM source commit;
- RPC reachability and block production;
- configured chain ID against `eth_chainId`;
- private-key shape and derived signer address;
- account balance with a 20% cost buffer;
- transaction/deployer allowlist behavior insofar as `eth_estimateGas` exposes it;
- complete `ValidatorManager` library linking;
- integrity of the exact Builder Hub library artifact before any RPC request.

It prints predicted contract addresses based on the account's pending nonce. They remain predictions until deployment and can change if another transaction from the same account consumes a nonce.

## Deploy step 5

Review the preflight output, then run:

```bash
npm run deploy
```

This is the state-changing command. It automatically signs and broadcasts two transactions without a wallet prompt. The second transaction is sent only after the first is confirmed and its deployed address has runtime bytecode. `CONFIRMATIONS` and `RECEIPT_TIMEOUT_MS` apply to both receipts.

On success, the script writes:

```text
deployments/step-5-chain-<CHAIN_ID>.json
```

The schema-v3 record contains `strictUiParity: true`, the exact production deployment ID and commit, resolution timestamp, UI-flow hash, artifact hashes, resolved SDK/ICM versions, chain, deployer, addresses, transactions, blocks, and constructor argument. It never contains the private key, GitHub token, or a possibly credential-bearing RPC path. If the second transaction fails after the library succeeds, the same file retains the successful library information and the failure message, making recovery or rerun decisions explicit.

## Check and execute Step 6

Step 6 normally needs no additional `.env` values. It uses:

- proxy: Builder genesis address `0xfacade0000000000000000000000000000000000`;
- implementation: `contracts.validatorManager.address` from `deployments/step-5-chain-<CHAIN_ID>.json`;
- signer/RPC/chain: the existing `PRIVATE_KEY`, `L1_RPC_URL`, and `L1_CHAIN_ID`.

Run the read-only check first:

```bash
npm run check:step6
```

It verifies proxy, desired implementation, and `ProxyAdmin` bytecode; extracts and cross-checks the EIP-1967 admin and implementation slots; verifies that the local signer owns `ProxyAdmin`; executes a non-persistent `eth_call` simulation; estimates gas; and checks the native-token balance. No transaction is signed or broadcast.

When every printed address is correct, execute the upgrade:

```bash
npm run deploy:step6
```

This signs and broadcasts exactly one UI-equivalent call:

```solidity
ProxyAdmin.upgrade(proxyAddress, validatorManagerImplementation)
```

The script waits for a successful receipt, re-reads the implementation through `ProxyAdmin`, and writes `deployments/step-6-chain-<CHAIN_ID>.json`. If the proxy already points to the desired implementation, the command is idempotent: it broadcasts nothing and records that Step 6 was already complete.

Set `STEP6_PROXY_ADDRESS` only when the conversion-registered address is not the Builder genesis default. Set `STEP6_IMPLEMENTATION_ADDRESS` only to bypass automatic Step 5 record loading. If `STEP6_SUBNET_ID` is supplied, the script queries Glacier on `STEP6_AVALANCHE_NETWORK` and then the other Avalanche network; its `l1ValidatorManagerDetails.contractAddress` becomes authoritative. An explicit proxy that conflicts with Glacier is rejected.

See [STEP_6.md](./STEP_6.md) for the focused Step 6 handoff and current verified chain state.

## Check and execute Step 7

Step 7 reads the proxy from the completed `deployments/step-6-chain-<CHAIN_ID>.json` record. Add the converted L1's actual Subnet ID to `.env`:

```dotenv
STEP7_SUBNET_ID=your-cb58-subnet-id
```

The remaining settings default exactly like the current UI:

- `STEP7_ADMIN_ADDRESS`: local signer address;
- `STEP7_CHURN_PERIOD_SECONDS`: `0`;
- `STEP7_MAXIMUM_CHURN_PERCENTAGE`: `20`;
- `STEP7_PROXY_ADDRESS`: proxy from the Step 6 record.

Run the non-writing preflight:

```bash
npm run check:step7
```

It verifies the Step 6 handoff and current implementation, validates the CB58 checksum and 32-byte conversion, reads current initialization state, scans `Initialized` events from the Step 6 upgrade block, compares SDK/UI calldata, simulates `initialize(settings)`, estimates gas, and checks balance. It refuses a second initialization with conflicting settings.

After checking the printed Subnet ID, bytes32 value, owner, and churn settings, execute:

```bash
npm run deploy:step7
```

This sends exactly one L1 EVM initialization transaction through the proxy, verifies the stored settings, and writes `deployments/step-7-chain-<CHAIN_ID>.json`. Initialization is one-time. If the exact desired settings are already stored, the command sends nothing and records the existing state.

See [STEP_7.md](./STEP_7.md) for the focused operating and Step 8 handoff guide.

## Check and execute Step 8

Step 8 normally needs only `STEP8_AVALANCHE_NETWORK=fuji` or `mainnet`. It reads the Subnet ID and proxy from `deployments/step-7-chain-<CHAIN_ID>.json`, then resolves the conversion transaction and L1 blockchain ID through Glacier. Private-key execute mode defaults to Builder Hub's known-good March 3–12, 2026 direct Viem `walletClient.writeContract` path; Ledger execute mode defaults to `STEP8_SUBMISSION_BACKEND=ledger-direct`, which signs the same payload through the Core-style Ledger SDK backend. Its gas limit defaults to `STEP8_GAS_LIMIT=2000000`; leave this default in place. `STEP8_SUBMISSION_BACKEND=cast` enables the generated Foundry path only as an explicit fallback.

Run the full non-transaction check:

```bash
npm run check:step8
```

This command does more than an ordinary RPC preflight: it resolves and
checksum-verifies the preferred signature-aggregator binary, runs it locally,
requests signatures from validators at the UI's 67% quorum, stops the service,
verifies the signed message, constructs the Warp access list, and simulates
`initializeValidatorSet(conversionData, 0)`. The preferred aggregator is the
latest stable release unless a newer prerelease is explicitly targeted at the
selected network. Set `STEP8_SIGNATURE_AGGREGATOR_RELEASE_TAG` only when you
need to pin one exact aggregator build. It never signs or broadcasts an EVM
transaction. It also writes Builder Hub's exact manual command, without the
private-key value, to `deployments/step-8-ui-cast-chain-<CHAIN_ID>.sh`.

If the validator is local or NATed and the aggregator sees validator weight but cannot connect to it, use the separate local-validator variant:

```bash
npm run check:step8:local-validator
```

Set `STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS=true` and point `STEP8_VALIDATOR_API_URL` at the local AvalancheGo API. The variant derives a manual `NodeID@host:stakingPort` peer for the aggregator. The generic Step 8 script remains unchanged for normal Builder Hub parity usage.

To print that exact command as well as writing it:

```bash
npm run generate:step8
```

After reviewing the Subnet ID, blockchain ID, proxy, conversion transaction/ID, validators, weight, signed-message hash, and successful simulation, execute:

```bash
npm run deploy:step8
```

The execute command repeats every lookup and signature check, then uses the local Viem private-key account to sign and broadcast exactly one L1 transaction. Nonce and fees are selected by Viem/RPC, matching the March UI. Before aggregation and again immediately before submission, it refuses to proceed if the signer has a pending nonce. After submission returns a hash, the script verifies the exact transaction—including gas and Warp access list—is visible through the same RPC, waits for a successful receipt, and verifies `isValidatorSetInitialized()`, total weight, node-to-validation mappings, active validator records, and `RegisteredInitialValidator` events before writing `deployments/step-8-chain-<CHAIN_ID>.json`.

See [STEP_8.md](./STEP_8.md) for the complete local-service lifecycle, input resolution, safety boundary, and current verified preflight.
See [STEP_8_UI_COMMAND_AUDIT_2026-07-22.md](./STEP_8_UI_COMMAND_AUDIT_2026-07-22.md) for the decoded screenshot command and the node-side comparison.
See [STEP_8_MARCH_2026_REPOSITORY_ANALYSIS.md](./STEP_8_MARCH_2026_REPOSITORY_ANALYSIS.md) for the known-good repository comparison and validator-node diagnosis.

### Why two UI-identical libraries still have different `eth_getCode`

Solidity replaces the first 20-byte zero constant in a library runtime with that library's own deployed address. Therefore a new strict-UI deployment will still differ from `0xf2160157e1301fa857806445d25d19cce8e9ea18` in those 20 address bytes. The remaining runtime—including the UI's 12-byte Solidity metadata trailer—must match exactly, and the script now enforces that after deployment.

`ValidatorManager` similarly contains its linked `ValidatorMessages` address, so manager bytecode from different deployment pairs will differ at that address. On chain 81826, the UI manager `0x95371804f05b447a785f9673b7569e65876b010e` and the earlier script manager `0x01e23a9b555cd7238a9323fb021a804fbee0ead8` have identical creation and runtime bytecode after normalizing their respective linked-library addresses. The adjusted script preserves this exact UI SDK path.

The earlier script deployment at `0x8b00564edaaa26918bb647f978ba8454f3b497af` remains functionally equivalent but used the SDK library artifact with different IPFS metadata. Existing contracts cannot be changed; `npm run deploy` creates a new strict-parity library and manager pair.

## Step 6 output for Step 7

The important output for the next Builder Hub stage is:

- `contracts.proxy`: the live Validator Manager address for all later calls
- `contracts.desiredImplementation`: the implementation now behind that proxy
- `contracts.proxyAdmin`: the authority used for the upgrade

After Step 6, later manager calls must target the **proxy address**, never the implementation. The Step 6 record retains the proxy, admin, previous implementation, desired/current implementation, transaction, block, production UI provenance, and post-upgrade checks.

## Step 7 output for Step 8

The Step 7 record retains the proxy, implementation, CB58 and bytes32 Subnet IDs, owner/admin, churn settings, initialization transaction/block, and verified post-state. Step 8 must continue calling the proxy and use the same Subnet ID.

## Rerun behavior

Step 5 intentionally does not silently resume or reuse a deployment. Every `npm run deploy` invocation attempts two new deployments and replaces the per-chain JSON record with the latest run. Save or rename a completed record before redeploying if you need a history of attempts.

Step 6 is idempotent. Every `npm run deploy:step6` invocation re-checks the current proxy implementation; when it already matches the desired implementation, no transaction is sent.

Step 7 is also idempotent only when the stored settings match exactly. If the manager is already initialized with different settings, the script stops because the one-time initializer cannot be replayed.

Step 8 checks `isValidatorSetInitialized()` before starting an aggregator. If already initialized, it audits every initial validator against the conversion data and sends nothing. Otherwise, initialization is permanent and the script refuses mismatched conversion, proxy, Subnet, blockchain, signature, or access-list data before broadcast.

Use Builder Hub's manual-address option if step 5 already completed and you only need to continue with the existing implementation.

## Common failures

- **RPC chain-ID mismatch:** correct `L1_CHAIN_ID` or the RPC URL; never deploy until they agree.
- **Insufficient funds:** transfer the target L1's native token to the printed signer address.
- **Gas estimate rejected:** verify RPC readiness and transaction/deployer allowlists.
- **Receipt timeout:** do not rerun immediately. The failure record now labels a discoverable unmined hash as `pending_confirmation`, and the next run refuses to queue behind it. Confirm, replace, or cancel that exact nonce first. A timeout does not prove failure.
- **Foundry cast unavailable:** irrelevant for the default `STEP8_SUBMISSION_BACKEND=viem` path. If Cast is explicitly selected, install/update Foundry or set `STEP8_CAST_BINARY`.
- **Step 8 transaction remains pending while ordinary transfers mine:** do not retry behind the pending nonce. `STEP8_GAS_LIMIT=2000000` is retained for parity with Builder Hub's generated private-key command, but a live attempt with that limit also remained pending, so gas limit is not the root cause. Check `/ext/health` and validator-side AvalancheGo debug logs; `eth_call` and `eth_estimateGas` do not perform the miner's real BLS Warp predicate verification.
- **Node health says `partial sync should not be configured for a validator`:** Step 8 now treats this as non-blocking. If the transaction still stays pending, inspect validator-side AvalancheGo miner/debug logs because `eth_call` and `eth_estimateGas` do not exercise the real Warp predicate inclusion path.
- **Nonce changed:** another process used the signing account. Rerun `npm run check`; actual receipt addresses remain authoritative.
- **GitHub API rate limit:** add a read-only `GITHUB_TOKEN` to `.env`; anonymous access is limited.
- **SDK mismatch:** the production UI changed its resolved Interchain SDK. Update and validate this project before deploying; the script deliberately fails closed.
- **UI flow changed:** inspect the new production component before adapting the script; it will not claim strict parity automatically.
- **Missing/invalid Step 7 Subnet ID:** copy the converted L1 Subnet ID in CB58 form; do not use the blockchain ID or Primary Network ID.
- **Already initialized with different settings:** do not retry; inspect the recorded/current owner, Subnet ID, and churn configuration.
- **Local aggregator cannot connect to enough stake:** ensure the validator staking port is reachable from the aggregator. For local validators, use `npm run check:step8:local-validator` with `STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS=true` and `STEP8_VALIDATOR_API_URL=http://127.0.0.1:<apiPort>` so the variant can derive a manual peer like `NodeID-...@127.0.0.1:<stakingPort>`.
- **Insufficient signature weight:** confirm that enough conversion validators are online and can independently verify the conversion justification.
- **Conversion metadata mismatch:** do not override around it; confirm the Avalanche network, Subnet ID, conversion transaction, L1 blockchain ID, and conversion-registered proxy.
- **Warp simulation failure:** never send calldata without the exact printed EIP-2930 access list; the signed message is transported through that list.

## Security boundary

Possession of `.env` plus the configured key file is sufficient to spend from the configured account. Prefer `PRIVATE_KEY_FILE` over storing the key directly in `.env`, restrict both files to the local user, and rotate or empty the deployment key after use. Generated deployment records and aggregator runtime configuration are owner-only (`0600`) and contain no private key. The official aggregator binds its short-lived HTTP API while running; use host firewall controls on shared machines and do not expose its selected port publicly.
