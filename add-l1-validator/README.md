# Add L1 Validator — Builders Hub UI Parity Script

This folder recreates the permissioned L1 “Add Validator” flow from Avalanche Builders Hub without requiring a browser wallet for the EVM transactions.

The UI flow is intentionally split into three legs:

1. `initiate`: call `ValidatorManager.initiateValidatorRegistration(...)` on the L1.
2. `pchain`: extract the unsigned Warp message from the initiation receipt, aggregate signatures, and submit `RegisterL1ValidatorTx` on the P-Chain.
3. `complete`: extract the P-Chain registration transaction, aggregate the P-Chain acknowledgement Warp message, and call `ValidatorManager.completeValidatorRegistration(0)` on the L1 with the Warp access list.

## Setup

Install from this folder only:

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-ui-operations/add-l1-validator
npm install
```

Then configure this folder:

```bash
cp .env.example .env
```

Fill in at minimum:

```bash
L1_RPC_URL=
L1_CHAIN_ID=
PRIVATE_KEY_FILE=
# Or PRIVATE_KEY=
SHARED_RESOURCES_DIR=../shared-resources
VALIDATOR_MANAGER_ADDRESS=
SUBNET_ID=
NODE_ID=
BLS_PUBLIC_KEY=
BLS_PROOF_OF_POSSESSION=
VALIDATOR_WEIGHT=
VALIDATOR_BALANCE_AVAX=
```

## Private-key signing

This script now supports private-key signing only:

```dotenv
PRIVATE_KEY_FILE=/absolute/path/to/private-key.txt
# Or PRIVATE_KEY=0x...
# Optional if P-Chain should use a different key:
# P_CHAIN_PRIVATE_KEY_FILE=/absolute/path/to/p-chain-private-key.txt
```

If `REMAINING_BALANCE_OWNER_ADDRESSES` and `DISABLE_OWNER_ADDRESSES` are empty, the script derives the active P-Chain signer address from the configured private key and uses it for both owner structs.

## Shared resources

The script reads the UI-compatible `ValidatorManager.json` from
`../shared-resources/artifacts/ValidatorManager.json` by default, not from this
folder. Refresh the shared Builder Hub artifacts from the initialization package:

```bash
cd ../builder-hub-ui-initialization
npm run sync:ui-artifact
```

## Run each phase separately

```bash
npm run check:initiate
npm run execute:initiate
```

Copy the `txHash` from `records/add-initiate-*.json`, then:

```bash
npm run execute:pchain -- --evm-tx 0xINITIATE_TX_HASH
```

Copy the `pChainTxId` from `records/add-pchain-*.json`, then:

```bash
npm run execute:complete -- --pchain-tx P_CHAIN_TX_ID
```

## Run all phases

Only use this after the `.env` is correct:

```bash
npm run execute:all
```

## Signature aggregation

By default, the script downloads the preferred `signature-aggregator` release from `ava-labs/icm-services` into `../shared-resources/.cache`: latest stable unless a newer prerelease is explicitly targeted at the selected network, such as a Fuji-tagged build. It runs the binary locally, aggregates signatures, then stops it.

Endpoint roles are intentionally split:

- `AVALANCHE_API_BASE_URL` is used by the signature aggregator to discover/connect to the current validator set.
- `P_CHAIN_API_BASE_URL` is used by the Avalanche SDK wallet to build and submit P-chain transactions, and must expose both `/ext/bc/P` and `/ext/bc/X`.
- If `AGGREGATOR_MANUAL_PEERS` is empty, the script auto-discovers validator peers from `P_CHAIN_RPC_URL` and `AVALANCHE_API_BASE_URL`.

If you already run an aggregator, set:

```bash
SIGNATURE_AGGREGATOR_BASE_URL=http://host:port
```

If auto-discovery cannot reach your validators, use:

```bash
AGGREGATOR_ALLOW_PRIVATE_IPS=true
AGGREGATOR_MANUAL_PEERS=NodeID-...@host:stakingPort
```

## UI parity notes

- NodeID and P-Chain owner address parsing follows Builders Hub’s `parseNodeID` and `parsePChainAddress` behavior.
- The initiation phase enforces the UI’s `<20%` churn guard unless `SKIP_CHURN_CHECK=true`.
- The P-Chain phase also writes a Builders Hub-style `platform-cli l1 register-validator` command into `records/`.
- The completion phase also writes the equivalent `cast send` command with the packed Warp access list.
