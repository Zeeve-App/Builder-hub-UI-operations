# Builder Hub Step 8 — Initialize the Initial Validator Set

## Purpose

[`scripts/initialize-validator-set-step-8.mjs`](./scripts/initialize-validator-set-step-8.mjs) recreates Builder Hub Step 8 without a browser wallet. It:

1. loads the completed Step 7 proxy and Subnet ID;
2. resolves the existing `ConvertSubnetToL1Tx` through Glacier;
3. reconstructs canonical conversion data with the Builder-pinned Interchain SDK;
4. downloads and checksum-verifies the preferred official signature aggregator
   release: latest stable, unless a newer prerelease is explicitly targeted at
   the selected network; set `STEP8_SIGNATURE_AGGREGATOR_RELEASE_TAG` only when
   you need to pin one exact aggregator build;
5. runs that service locally and collects validator BLS signatures at 67% quorum;
6. packs the signed Warp message into an EIP-2930 access list;
7. simulates and, only in execute mode, invokes the known-good March 2026 Builder Hub direct Viem `walletClient.writeContract` path for `initializeValidatorSet(conversionData, 0)` through the proxy;
8. verifies every imported validator and the total weight.

Step 8 creates no P-Chain transaction. It reads the existing P-Chain conversion and sends one L1 EVM transaction.

## Current chain-36339 blocker

Step 8 is not yet complete on `Truculent Sloth Chain Node 4`. The chain is clean at
block 12 with signer `latest=11` and `pending=11`; the manager still reports
`isValidatorSetInitialized() == false`.

Live state-changing tests proved that ordinary transfers mine even with very low fees,
while both the exact Step 8 call and a state-neutral self-transfer are excluded as soon
as the signed Warp message is present in the access list. This behavior was reproduced
with Viem EIP-1559 transactions and Cast EIP-2930 transactions, at gas limits
`500,000` and `2,000,000`, and at high fees. The stuck nonce was recovered after every
attempt with a no-access-list self-transfer.

The actual validator may report `partial sync should not be configured for a validator`
through `/ext/health`. The script still supports checking `STEP8_VALIDATOR_API_URL`,
but validator health output is now diagnostic only. It logs health warnings and continues
with Step 8 instead of failing before submission.

## UI parity and the local-service difference

The script dynamically validates the latest successful Builder Hub Production versions of:

- `InitValidatorSet.tsx`;
- `useAvalancheSDKChainkit.ts`;
- `ValidatorManager.json`;
- `@avalanche-sdk/interchain` and `@avalanche-sdk/client`.

The Builder UI calls Avalanche's hosted Data API through ChainKit. This standalone script uses the official open-source `ava-labs/icm-services/signature-aggregator` locally, as requested. That changes only signature-collection transport. For this L1, a direct comparison showed that the hosted service and local service returned the exact same signed Warp bytes. The unsigned conversion message, 32-byte Subnet justification, 67% quorum, signed Warp message, calldata, message index, and access list therefore match the UI flow.

Builder Hub has two submission forms: its connected-wallet call and a generated private-key `cast send` command. During the verified March 3–12, 2026 window, the connected-wallet path directly called `walletClient.writeContract` with the Warp access list and gas `2,000,000`. The UI changed to the Interchain SDK orchestrator on May 20. Execute mode now defaults to the earlier direct Viem path because that is the requested known-good baseline. The Interchain SDK is still used for conversion extraction, canonical reconstruction, and independent validation.

The default direct-Viem path deliberately does not override nonce or fee fields; Viem prepares them through the selected L1 RPC, matching the March UI. The script immediately verifies the submitted transaction's sender, recipient, calldata, nonce, gas, and full access list through the same RPC, then waits for a receipt and performs the validator-set postcheck. Thus “RPC accepted” and “confirmed in a block” are recorded separately. Set `STEP8_SUBMISSION_BACKEND=cast` only when an explicit Cast fallback is required.

## Input resolution

The normal configuration is:

```dotenv
L1_RPC_URL=https://your-l1-rpc/ext/bc/your-blockchain-id/rpc
L1_CHAIN_ID=12345
PRIVATE_KEY_FILE=/absolute/path/to/private-key.txt
# Or PRIVATE_KEY=0xYOUR_64_HEX_CHARACTER_PRIVATE_KEY
STEP8_AVALANCHE_NETWORK=fuji
STEP8_VALIDATOR_API_URL=http://127.0.0.1:9650
```

The script automatically obtains:

| Input | Source |
|---|---|
| Manager proxy | Completed `deployments/step-7-chain-<CHAIN_ID>.json` |
| Subnet ID | Completed Step 7 record |
| Conversion transaction | Glacier Subnet metadata |
| L1 blockchain ID | Conversion transaction, cross-checked with Glacier |
| Initial validators | `platform.getTx` conversion contents |
| Signing subnet | Glacier blockchain metadata |
| Avalanche network ID | `fuji = 5`, `mainnet = 1` |

Optional values are assertions/overrides:

```dotenv
STEP8_SUBNET_ID=
STEP8_PROXY_ADDRESS=
STEP8_CONVERSION_TX_ID=
STEP8_P_CHAIN_RPC_URL=
STEP8_AGGREGATOR_API_BASE_URL=
STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS=
STEP8_AGGREGATOR_MANUAL_PEERS=
```

An explicit Subnet, proxy, or conversion transaction that conflicts with Step 7 or Glacier is rejected.
`STEP8_AGGREGATOR_MANUAL_PEERS` is intentionally only used by
`scripts/initialize-validator-set-step-8-local-validator.mjs`; the generic
`scripts/initialize-validator-set-step-8.mjs` stays as the normal Builder Hub parity path.

## Latest stable local aggregator

On every run, the script queries the official `ava-labs/icm-services` releases and selects the highest stable `signature-aggregator-vX.Y.Z` tag. Because that repository also publishes relayer releases, it intentionally does not use the repository-wide `/releases/latest` result.

For the selected host OS and architecture, it:

- selects the official `.tar.gz` asset;
- downloads the official checksum file;
- verifies SHA-256 before extraction;
- rejects unsafe archive paths;
- records the tag, immutable tag commit, archive hash, and binary hash;
- caches the verified asset under `../shared-resources/.cache/signature-aggregator/<TAG>/`;
- re-checks the latest tag and cached integrity on every run.

Set `STEP8_AGGREGATOR_FORCE_DOWNLOAD=true` to download the release archive again even when the latest verified archive is cached. If the GitHub releases API is rate-limited, the resolver falls back to official remote Git tags and still downloads and validates the release's published checksum file.

The current verified local release is:

```text
Tag:     signature-aggregator-v0.5.4
Commit:  40e1c898d44242aee25693a9cde4bc2485bd8242
Linux amd64 archive SHA-256:
         56e3f09135d63b272416d515daa71d5601d2c3071377edcb9251a2b98d351ced
```

## Local service lifecycle

The script writes an owner-only runtime config under
`../shared-resources/.cache/signature-aggregator/runtime/`, chooses free API and
metrics ports unless fixed values are supplied, starts the binary, and waits for
`/health`.

The generated service config tracks the conversion's signing Subnet and uses the selected network's P-Chain and Info APIs.

For local or NATed validators, use the separate local-validator variant:

```bash
npm run check:step8:local-validator
```

That variant leaves the official aggregator binary unchanged, but adds a manual peer entry to the runtime config. Set `STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS=true`. If `STEP8_VALIDATOR_API_URL` is configured, the local-validator variant derives a manual peer from `info.getNodeID` and `info.getNodeIP`, replacing the advertised host with the validator API host when the API is local. You can override this with `STEP8_AGGREGATOR_MANUAL_PEERS=NodeID-...@127.0.0.1:9670`.

The aggregation request uses the stand-alone API's exact field names:

```json
{
  "message": "<unsigned Warp message>",
  "justification": "<32-byte Subnet ID>",
  "signing-subnet-id": "<Subnet ID>",
  "quorum-percentage": 67,
  "quorum-percentage-buffer": 0,
  "p-chain-height": 0
}
```

The service is stopped in a `finally` block after aggregation succeeds or fails. Its log path is printed for troubleshooting.

Optional service settings:

```dotenv
STEP8_AGGREGATOR_PORT=
STEP8_AGGREGATOR_METRICS_PORT=
STEP8_AGGREGATOR_ALLOW_PRIVATE_IPS=false
STEP8_AGGREGATOR_FORCE_DOWNLOAD=false
STEP8_AGGREGATOR_STARTUP_TIMEOUT_MS=120000
STEP8_AGGREGATION_TIMEOUT_MS=180000
STEP8_GAS_LIMIT=2000000
STEP8_SUBMISSION_BACKEND=viem
STEP8_CAST_BINARY=
```

Only enable private IPs when the validator topology requires it and the machine's network boundary is understood. `STEP8_CAST_BINARY` is normally blank: the script tries `cast` on `PATH`, then `~/.foundry/bin/cast`. Set it to an explicit executable path only for a nonstandard Foundry installation.

## Safe operating sequence

Install exact JavaScript dependencies and run the full check:

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-step-5
npm ci
npm run check:step8
```

Check mode performs network-side signature requests but does not sign or broadcast an EVM transaction. It verifies:

- completed Step 7 handoff;
- L1 chain ID, bytecode, stored owner, stored Subnet, churn, balance, and initialization flag;
- Glacier Subnet, conversion transaction, manager proxy, blockchain, and EVM chain metadata;
- canonical conversion bytes and SHA-256 conversion ID;
- nonempty 20-byte node IDs, 48-byte BLS public keys, and uint64 weights;
- official local aggregator release and checksums;
- signed message contains the exact reconstructed unsigned message;
- SDK and production-UI ABI produce identical calldata;
- Warp access-list construction;
- `initializeValidatorSet(conversionData, 0)` simulation and gas estimate.
- submission gas limit is at least the RPC estimate and matches the Builder private-key default;
- no previous Step 8 hash or unidentified transaction is pending from the signer.

When all printed values are correct, execute:

```bash
npm run deploy:step8
```

To print the exact manual command rendered by Builder Hub while still sending nothing:

```bash
npm run generate:step8
```

Both `check:step8` and `generate:step8` write that command with owner-only permissions to
`deployments/step-8-ui-cast-chain-<CHAIN_ID>.sh`. The file contains the literal
`$PRIVATE_KEY` placeholder, never the key value.

This repeats every check before the local Viem account signs and submits one irreversible L1 transaction. The returned hash is first checked for RPC-pool acceptance, then polled for a successful receipt. Do not reduce `STEP8_GAS_LIMIT` to the printed RPC estimate: the estimate is diagnostic, while `2,000,000` is the known-good March UI limit and the generated private-key-command limit.

## Repeated-timeout diagnosis

Earlier attempts using the RPC estimate (`362025`) remained pending and were canceled. The script was then aligned with Builder Hub's generated private-key command by using gas limit `2000000`. The live `2000000`-gas attempt at nonce 18 also remained pending and was replaced successfully by cancellation transaction `0x19ad70fe68bdabc22d6f80078eb9820171081bd593f7671e7d0890ee5d0d3ce9` in block 20. A later direct-Cast attempt at nonce 19, transaction `0x61495087faf948646859dcfeaec51b64f670d9e5f6f180fe43bd347e556d9ac7`, was accepted and returned by the RPC but also remained pending through the receipt timeout. This rules out both the earlier gas estimate and the Viem sender as root causes.

The local aggregator was ruled out: its signed Warp result was byte-for-byte identical to Builder Hub's hosted aggregation result, and the BLS signature verifies against the conversion validator's key. The SDK calldata and seven-key Warp access list are also identical.

An offline signing comparison fixed nonce, fees, calldata, access list, gas, and chain ID, then signed once with the UI's generated Foundry `cast` path and once with the earlier script's Viem account. The two signed raw transactions and hashes were byte-for-byte identical. Execute mode nevertheless now uses `cast send` directly for strict manual-path parity. This is a useful diagnostic boundary, but it does not make the transaction consensus-different; if it remains pending, the cause is still on the node/block-builder path.

The important node-side findings are:

- the real BLS Warp predicate check occurs in AvalancheGo's block builder, not in `eth_call` or `eth_estimateGas`, so a successful simulation does not prove that the miner can include the transaction;
- the ProposerVM proposed P-Chain height was `289047`, and the node returned the expected one-validator set and BLS key at that exact height;
- AvalancheGo metrics show one successful `GetWarpValidatorSets` request per Step 8 attempt, proving each attempt reached the miner's Warp validation path;
- the node health endpoint can report the current Fuji Primary Network validator while `partial-sync-primary-network` is enabled; this warning is now logged but no longer blocks Step 8 submission;
- the node reports AvalancheGo `v1.14.2` at git commit `c8a1e07301774ef416d1ecccc8daa5fc64d6d79a`, while the Production UI's L1 Docker path pins `avaplatform/subnet-evm:v1.14.2`. That published image is built on the official `avaplatform/avalanchego:v1.14.2` layer associated with release commit `6e5acf909c7a16b991142d6b3979bac5699bdb68`, so the running node is not the exact image selected by the UI.

Before another Step 8 attempt, confirm the validator is bootstrapped and capture AvalancheGo debug logs during the attempt. The two relevant official miner log messages are `Transaction predicate failed verification in miner` and `Transaction failed, account skipped`; the second includes the exact consensus-invalid error that RPC simulation cannot reveal.

The script currently:

- signs and submits through the known-good March direct Viem `walletClient.writeContract` path by default;
- leaves nonce and fee selection to Viem/RPC, with no manual fee buffer;
- verifies the returned hash is retrievable from the same RPC with the exact sender, proxy, calldata, nonce, gas limit, and Warp access list before waiting for its receipt;
- retains Foundry only as the explicit `STEP8_SUBMISSION_BACKEND=cast` fallback;
- submits with gas limit `2,000,000` by default;
- fails before signing if an override is lower than the current RPC estimate;
- checks latest and pending signer nonces before aggregation and again before broadcast;
- refuses to send while a previous Step 8 transaction is pending;
- records a receipt timeout as `pending_confirmation` when the RPC still sees the hash;
- keeps the local service running and retries transient validator stake-connectivity failures within `STEP8_AGGREGATION_TIMEOUT_MS`.

See [STEP_8_MARCH_2026_REPOSITORY_ANALYSIS.md](./STEP_8_MARCH_2026_REPOSITORY_ANALYSIS.md)
for the commit-by-commit comparison, chain-36339 evidence, implemented changes, and
validator-node checks required before another broadcast.

## Current verified preflight

The read-only live check completed successfully on 2026-07-21:

| Item | Verified value |
|---|---|
| L1 | Eatable Serpent Chain, EVM chain ID `81826` |
| Latest L1 block after cancellation | `20` |
| Proxy | `0xfacade0000000000000000000000000000000000` |
| Subnet ID | `mo8LMm8Ey3HwPGGZg98eJ1E1UVNUx5gLnRPT8aj5WxhZMMjHc` |
| L1 blockchain ID | `2owK2Xem5PXXhCg8DGMu3hKBAR6LaY6kohZAF7eyPMdvqXCaU2` |
| Conversion transaction | `2LCPtLzgyJnp7WfZVbzw9eFunpPkJyZq6DAXBnycsGFpTAEzLQ` |
| Conversion ID | `0x89a7093af6eb0c07ba92b53127e0166949d8d1486f162971784d2d6a2a1709d5` |
| Initial validators | `1` |
| Expected total weight | `100` |
| Signed Warp message | `199` bytes, exact unsigned-message match |
| Warp access-list keys | `7` |
| RPC gas estimate | `362025` |
| Submission gas limit | `2000000` |
| Buffered maximum-cost check | `0.3624 COIN` during the UI-parity check; recomputed every run |
| Contract simulation | Passed |

The later `2000000`-gas attempt remained pending and was canceled in block 20. No Step 8 transaction is currently pending.

## Post-transaction checks

After receipt success, the script requires:

```text
isValidatorSetInitialized() == true
l1TotalWeight() == sum(conversion validator weights)
getNodeValidationID(nodeID) != bytes32(0)
getValidator(validationID).status == Active (2)
getValidator(validationID).nodeID/weights == conversion data
one RegisteredInitialValidator event per initial validator
```

The owner-only result is saved to:

```text
deployments/step-8-chain-<L1_CHAIN_ID>.json
```

The record contains the Builder UI provenance, aggregator release/commit/hashes, conversion data, signed-message hash and bytes, access list, transaction receipt, and verified validator state. It never contains the private key.

## Failure guidance

- `/health` timeout: inspect the printed service log and confirm validator networking port `9651` is reachable.
- Insufficient signing weight: enough validators by weight must be online and able to validate the Subnet-ID justification.
- Glacier mismatch: confirm `STEP8_AVALANCHE_NETWORK`; do not bypass a Subnet, blockchain, proxy, or conversion mismatch.
- Simulation revert: do not broadcast manually without diagnosing it. Correct calldata without the matching Warp access list cannot work.
- GitHub API limit: set a read-only `GITHUB_TOKEN`. Immutable Builder files and official release assets are fetched outside the contents API to minimize rate use.
- Receipt timeout: do not send another Step 8 transaction. Inspect the persisted hash; the script blocks reruns while that hash or any other signer nonce is pending.
- Node health reports `partial sync should not be configured for a validator`: this warning is recorded but no longer blocks Step 8. Continue diagnosing with validator-side miner/debug logs if the transaction remains pending.
- Repeated Step 8 pending transaction with successful ordinary cancellations: inspect validator-side AvalancheGo debug logs. RPC simulation does not execute the miner's BLS predicate verification and cannot reveal the skip reason.
- Pending-nonce recovery: `deployments/replace-pending-step8.sh --execute` replaces only the current pending nonce with a high-fee zero-value self-transfer and refuses to send if no pending nonce exists.
