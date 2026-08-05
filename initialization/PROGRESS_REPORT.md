# Progress Report — Builder Hub Bypass, Steps 5–8

**Last updated:** 2026-07-27

## Final live diagnosis for chain 36339

The chain is unblocked. At the end of the investigation:

```text
L1 block:                 12
signer latest nonce:      11
signer pending nonce:     11
validator set initialized: false
```

Step 8 is not complete, so no deployment go-ahead has been issued. Another
initialization transaction must not be submitted until the actual validator is
reconfigured.

The live transaction matrix isolates the failure below the script and contract layers:

| Nonce | Real transaction | Result |
|---|---|---|
| 6 | Ordinary self-transfer at only `maxFee=2.400000001 gwei`, `priority=1 wei` | Mined in block 8 |
| 7 | Exact March-UI Step 8 call, seven-key Warp access list, gas `2,000,000`, Viem, `250/200 gwei` | Excluded from blocks; replaced by self-transfer in block 9 |
| 8 | Same Step 8 call, gas `500,000`, Viem, `250/200 gwei` | Excluded; replaced by a self-transfer with the same `500,000` gas envelope in block 10 |
| 9 | Zero-value self-transfer, no calldata, exact Warp access list, EIP-1559 type 2 | Excluded; no-access-list replacement mined in block 11 |
| 10 | Same state-neutral Warp-access-list test, Cast-signed EIP-2930 type 1 | Excluded; no-access-list replacement mined in block 12 |

This rules out insufficient fee, gas limit, Viem, Cast, transaction type, contract
calldata, proxy/implementation state, Step 7 settings, and receipt polling. The
minimal trigger is the Warp-predicate access list itself. Node metrics incremented
`GetWarpValidatorSets` for these attempts, showing that the block builder entered the
Warp predicate path and then skipped the transaction.

The actual validator at `43.207.73.245:9660` reports:

```text
NodeID: NodeID-2Bji7k5kJPyKD5W9JFLoAjuh398mm6BXe
health.validation: partial sync should not be configured for a validator
```

The Fuji P-Chain independently confirms that this same NodeID is currently a Primary
Network validator. Its node configuration also enables
`partial-sync-primary-network=true`. AvalancheGo explicitly marks that combination
unsupported. Builder Hub generates partial-sync configuration for L1 nodes, but that
is valid only when the node identity is not simultaneously an active Primary Network
validator.

The exact inner miner error is logged only at AvalancheGo debug level. It is not
available through the public EVM, Admin, or Debug APIs on this managed node. The
actionable root location is nevertheless conclusive: this validator's block builder
cannot include Warp-predicate transactions. The only concrete live configuration
defect is its unsupported partial-sync/Primary-validator combination.

Step 7 was re-audited and is correct:

```text
transaction: 0xf2104cd83b1a0ffd36aa6eb57c3f89bafc85dbe96fc3a10f58ba741e5e6297a1
block:       4
proxy:       0xfAcadE0000000000000000000000000000000000
subnetID:    0xc2db748e3b87112ea3f25d3565b4ae3915a6b4271496c43a21185622a6aa92d5
owner:       0xb3aDAc1C11277e2D8a74412044548e133C56CEc6
churn:       0 seconds / 20%
```

Those values exactly match the P-Chain conversion transaction, manager proxy,
blockchain ID, initial NodeID, BLS key, and weight used by Step 8. No missing Step 7
field or incorrect handoff was found.

The script now optionally checks the actual validator API before aggregation or
broadcast. This chain's `.env` sets
`STEP8_VALIDATOR_API_URL=http://43.207.73.245:9660`, so execute mode fails safely
before signing while this health defect remains. The UI-parity gas limit was restored
to `2,000,000`. The full test suite passes: 38/38.

## 2026-07-27 March-parity addendum

The official Builder Hub repository was reconstructed for the requested known-good
window, 2026-03-03 through 2026-03-12. The Step 8 source is identical at boundary
commits `8d6d71e095944fffc5a3a0c5424b9c71c7d0a6f7` and
`52c52c8143249c46308a63a06919ffb60d79285c`. That implementation submitted
directly with Viem `walletClient.writeContract`, a Warp access list, and gas
`2,000,000`; it did not use the later Interchain SDK orchestrator.

The script now defaults to that direct March path with
`STEP8_SUBMISSION_BACKEND=viem`. The recent execute-only undefined `useCast` and
`walletClient` references were fixed, the manual 25% fee override was removed, nonce
and fees are again selected by Viem/RPC, and automatic replacement of a pending Step
8 transaction is prohibited. Cast remains an explicit fallback.

The current chain-36339 attempt `0x50bd5c62...7574f71` was RPC-accepted at nonce 4
but remained unmined for approximately 23.4 hours. A plain nonce-4 replacement then
mined in block 5 and the chain advanced. Aggregation reached weight 100/100, the
calldata/access list passed reconstruction, and simulation estimated `362013` gas.
This strongly points to validator/block-builder Warp-predicate readiness if the new
direct-March path also remains pending. The restricted EVM gateway does not expose
the actual validator's `/ext/info`, `/ext/health`, or P-Chain API, so validator debug
logs are still required for proof.

Full evidence and operator checks are in
[`STEP_8_MARCH_2026_REPOSITORY_ANALYSIS.md`](./STEP_8_MARCH_2026_REPOSITORY_ANALYSIS.md).

## Scope completed

- Implemented separate private-key scripts for Builder Hub Steps 5, 6, 7, and 8.
- Kept the steps connected through owner-only per-chain deployment records rather than combining their irreversible transactions.
- Added dynamic resolution of the newest successful Builder Hub `Production` deployment and immutable commit-pinned source/artifact retrieval.
- Added last API-verified Production selection fallback for GitHub rate-limit/network failures, with explicit freshness warnings.
- Added exact artifact hashes, UI component hashes, SDK lockfile resolution, and ICM source provenance.
- Implemented strict Step 5 `ValidatorMessages` UI artifact deployment and SDK-linked `ValidatorManager` deployment.
- Implemented Step 6 EIP-1967 proxy/admin verification and OpenZeppelin 4.9 `ProxyAdmin.upgrade(proxy, implementation)`.
- Implemented Step 7 `initialize(settings)` with exact UI defaults, CB58 conversion, simulation, one-time-state detection, and storage postchecks.
- Implemented Step 8 conversion metadata resolution, P-Chain extraction, canonical conversion reconstruction, signed Warp access-list transport, simulation, Builder Hub's known-good March direct-Viem submission path, optional Cast fallback, and validator postchecks.
- Added dynamic official signature-aggregator stable-tag selection, immutable tag commit logging, platform asset selection, published checksum verification, safe archive extraction, cache integrity verification, and a short-lived local-service lifecycle.
- Added local signature aggregation with the stand-alone service's hyphenated request schema, exact 32-byte Subnet justification, signing Subnet, 67% quorum, zero buffer, and proposed P-Chain height.
- Added Step 8 safeguards for Step 7/Glacier/conversion manager mismatches, Subnet/blockchain mismatches, malformed node IDs/BLS keys/weights, signed-message mismatch, missing Warp access lists, insufficient balance, and already-initialized state.
- Aligned Step 8 private-key transaction preparation with Builder Hub's explicit `2,000,000` gas limit. A later live attempt with that limit also remained pending, proving that gas limit was not the root cause.
- Added previous-hash and signer pending-nonce guards before aggregation and immediately before broadcast; receipt timeouts now retain a machine-readable pending state.
- Restored the Step 8 direct Viem `walletClient.writeContract` sender from the known-good March UI. The SDK still extracts and reconstructs the conversion, and the script verifies RPC acceptance and exact transaction fields before receipt polling.
- Added owner-only generation of Builder Hub's exact manual command plus a no-transaction `npm run generate:step8` mode.
- Added focused unit tests and full operating documentation for Step 8.

## Live deployment state

| Step | Status | Live result |
|---|---|---|
| 5 | Complete | Library `0xf2160157e1301fa857806445d25d19cce8e9ea18`, block 1; implementation `0x95371804f05b447a785f9673b7569e65876b010e`, block 2 |
| 6 | Complete | Proxy `0xfacade0000000000000000000000000000000000` upgraded in block 3 |
| 7 | Complete | `initialize(settings)` transaction `0xf2104cd83b1a0ffd36aa6eb57c3f89bafc85dbe96fc3a10f58ba741e5e6297a1`, block 4 |
| 8 | Blocked before safe retry | Multiple actual Warp-predicate transactions were excluded; every pending nonce was recovered. Current nonce is clean at `11/11`, and the validator health guard now prevents another broadcast until the node is fixed. |

Step 7 live state:

```text
Owner:     0xb3aDAc1C11277e2D8a74412044548e133C56CEc6
Subnet:    0xc2db748e3b87112ea3f25d3565b4ae3915a6b4271496c43a21185622a6aa92d5
Churn:     0 seconds / 20%
Set init:  false (expected until Step 8)
```

## Step 8 live preflight

| Check | Result |
|---|---|
| Latest Builder UI commit during UI-parity check | `df1e951e194630fa9b540623db21a46d4258a1aa` |
| Step 8 UI/ChainKit source integrity | Passed |
| ValidatorManager artifact/SDK parity | Passed |
| Latest stable local aggregator | `signature-aggregator-v0.5.4` |
| Aggregator tag commit | `40e1c898d44242aee25693a9cde4bc2485bd8242` |
| Official Linux amd64 archive SHA-256 | `56e3f09135d63b272416d515daa71d5601d2c3071377edcb9251a2b98d351ced` |
| Aggregator health and validator connectivity | Passed |
| 67% BLS signature aggregation | Passed |
| Signed/unsigned Warp message match | Passed |
| BLS signature vs conversion validator key | Independently verified |
| Subnet ID | `2UpNH6nPU1CYo12jfUFv2xyaH2Ut17GwaYSeRzR4DpYFFjnxYq` |
| L1 blockchain ID | `2RRQuu7dKhyrTqP5a3N93ZPPcbvddEWFZVjtjLoZ3HycvAMPgo` |
| Conversion transaction | `2HMPArmtVzQpR87p7Nj6d6fRKCYwMSPgvXap4C52vn1xKFfgUJ` |
| Conversion ID | `0xfe4013480243583cb94aa35df5decaf3e6e2060e0352d7f2778449d4e0b2ee0c` |
| Initial validator count / weight | `1 / 100` |
| Signed message / access-list keys | `199 bytes / 7 keys` |
| `initializeValidatorSet(conversionData, 0)` simulation | Passed |
| RPC gas estimate | `362013` |
| Builder private-key gas limit | `2000000` |
| Actual predicate transaction tests | Viem type 2 and Cast type 1 both RPC-accepted, then excluded by the block builder |
| Current RPC/nonce state | RPC available; L1 block 12; signer latest/pending `11/11` |
| Actual validator health | Failed: Primary validator with partial Primary Network sync enabled |

## Step 8 Builder Hub and node audit

The cloned official Builder Hub repository is clean at Production commit
`df1e951e194630fa9b540623db21a46d4258a1aa`. The Step 8 component, resolved
SDK sources, and generated private-key command were compared with the script.

| Audit item | Result |
|---|---|
| UI conversion extraction and canonical message | Exact same `@avalanche-sdk/interchain@0.2.0-alpha.3` implementation |
| Hosted UI aggregation vs local aggregator | Exact same signed Warp bytes |
| BLS signature vs validator key | Independently verified |
| UI calldata and Warp access list | Exact match; one precompile entry with seven storage keys |
| UI `cast` path vs earlier script Viem signer | Exact same signed raw transaction byte-for-byte when nonce and fees are fixed |
| Current script submission path | Invokes the March UI's direct Viem `walletClient.writeContract` path; Cast is an explicit fallback |
| Connected-wallet UI path vs script | Transport differs (`eth_sendTransaction` wallet provider vs Foundry-signed `eth_sendRawTransaction`), but the transaction fields are the same; the UI exposes this local `cast send` path itself |
| L1 ProposerVM P-Chain height | Verified repeatedly through height `290238`; the node returned the expected one-validator set and BLS key |
| Real Warp predicate verification | Runs only in the block builder; `eth_call` and `eth_estimateGas` do not perform this BLS verification |
| Node health | Unhealthy: the node is a current Fuji Primary Network validator while `partial-sync-primary-network` is enabled, an unsupported combination |
| Node build provenance | Reports AvalancheGo `v1.14.2` at git commit `c8a1e073...`; the Production UI's L1 Docker path pins `avaplatform/subnet-evm:v1.14.2`, built on the official `avaplatform/avalanchego:v1.14.2` image associated with release commit `6e5acf909...` |

No material Step 8 payload, access-list, aggregation, signing, or serialization
difference remains between the UI and the script. The next useful evidence is the
validator's AvalancheGo debug log for one attempted transaction. In the official
node source the relevant messages are `Transaction predicate failed verification
in miner` and `Transaction failed, account skipped`. The public RPC does not expose
the `debug` or `admin` namespace, so that error cannot be recovered from RPC after
the transaction has been replaced.

## Verification status

| Check | Status |
|---|---|
| JavaScript syntax and CLI help | Passed |
| Exact dependency installation and lockfile | Passed |
| Complete unit/integrity suite | Passed; 38 tests |
| Production UI snapshot schema | Passed; schema 5 includes the Step 8 private-key gas limit |
| Official aggregator binary version | Passed; binary reports `0.5.4` |
| Local aggregator checksum/cache validation | Passed |
| Live Step 8 signature aggregation | Passed |
| Live Step 8 L1 simulation | Passed |
| Step 8 state-changing transaction | Not complete; actual predicate transactions were excluded and safely replaced; signer nonce is clean at `11/11` |

## Deliverables

- `scripts/deploy-step-5.mjs`
- `scripts/upgrade-proxy-step-6.mjs`
- `scripts/initialize-manager-step-7.mjs`
- `scripts/initialize-validator-set-step-8.mjs`
- `lib/builder-hub-ui.mjs`
- `lib/signature-aggregator.mjs`
- `scripts/sync-ui-artifact.mjs`
- `README.md`, `STEP_6.md`, `STEP_7.md`, `STEP_8.md`, `STEP_8_UI_COMMAND_AUDIT_2026-07-22.md`, and `STEP_8_MARCH_2026_REPOSITORY_ANALYSIS.md`
- `artifacts/ValidatorMessages.json`, `ValidatorManager.json`, `ProxyAdmin.json`, and `BuilderHubSnapshot.json`
- `.env.example` and ignored `.env`
- `tests/signature-aggregator.test.mjs` and `tests/step8.test.mjs`, plus the earlier test suite
- ignored `.cache/signature-aggregator/` for verified release/runtime files
- ignored `deployments/` for owner-only per-chain records

## Next action

The managed-node operator must update the same validator—preserving its staking TLS
and BLS keys—as follows:

1. set `partial-sync-primary-network` to `false`;
2. update AvalancheGo to a current network-compatible stable release;
3. restart it and allow the Primary Network and this L1 to bootstrap fully;
4. confirm `/ext/health` no longer reports the `validation` or `futureupgrade`
   failures.

The current NodeID is embedded in the conversion, so replacing it with an unrelated
node is not a Step 8 workaround. After the same validator is healthy, run:

```bash
npm run deploy:step8
```

The command will first verify the real validator health, repeat conversion resolution
and signature aggregation, then invoke Builder Hub's known-good March direct Viem
path. If a pending transaction ever needs removal, use:

```bash
deployments/replace-pending-step8.sh --execute
```

The helper derives the signer and current pending nonce from `.env`; it will not send
anything when latest and pending nonce already match.

## 2026-07-29 update — Ledger signer support

- Added `.env` signer selection with `SIGNER_MODE=private-key` as the default and `SIGNER_MODE=ledger` for Ledger-backed EVM submission.
- Added `lib/signer-mode.mjs` for shared Ledger backend selection.
- Step 5 Ledger mode deploys the exact UI-resolved creation bytecode through the Core-style direct Ledger SDK backend by default.
- Steps 6 and 7 Ledger mode submit the same simulated calldata through the Core-style direct Ledger SDK backend by default.
- Step 8 Ledger mode defaults to `STEP8_SUBMISSION_BACKEND=ledger-direct` and still renders Ledger-compatible manual cast commands when requested.
- `EVM_LEDGER_BACKEND=cast` remains available as an explicit fallback for EVM phases.
- Validation passed: initialization package `npm run validate` completed with 39 tests passing.

## 2026-08-05 update — successful two-validator Step 5–8 initialization test

Target network:

- RPC: `https://Rpc-testing-avalanche-L1.zeeve.net/ext/bc/w7fotHBED7CWjUmVQkcX2v4wV3hypfZob7LJNC1CRfX5Vb5iw/rpc`
- Chain: `Imperfect Wealth Chain` / chain ID `77693`
- Blockchain ID: `w7fotHBED7CWjUmVQkcX2v4wV3hypfZob7LJNC1CRfX5Vb5iw`
- Subnet ID: `heRQRcJfd79eVfwcfD9qWX2aw37kJmDEwSsSmjwQxDXkM5yM7`

Execution result:

- Step 5 completed. ValidatorMessages deployed at `0xf2160157e1301fa857806445d25d19cce8e9ea18`; ValidatorManager implementation deployed at `0x95371804f05b447a785f9673b7569e65876b010e`.
- Step 6 completed. Proxy `0xfAcadE0000000000000000000000000000000000` was upgraded to `0x95371804f05b447A785f9673B7569E65876B010e`.
- Step 7 completed. ValidatorManager proxy was initialized with owner/admin `0xb3aDAc1C11277e2D8a74412044548e133C56CEc6`.
- Step 8 completed. Transaction `0x1ea5d2c158e5855eca87ca9864417572973984668cd94490dd5965a7928b7083` confirmed in block `5`.

Multi-validator aggregation result:

- P-Chain current validators in the signing subnet: `2`.
- Required quorum: `134/200`.
- Aggregator peer coverage: `200/200` from `2` peers.
- Peer handling used the existing manual server peer plus `info.peers` auto-discovery; no second validator was hardcoded.
- Postcheck confirmed `isValidatorSetInitialized = true`, total validator weight `200`, and `2` registered initial validator events.
