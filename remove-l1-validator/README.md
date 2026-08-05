# Remove L1 Validator — Builders Hub UI Parity Script

This folder recreates the permissioned L1 “Remove Validator” flow from Avalanche Builders Hub.

The UI flow has three legs:

1. `initiate`: call `ValidatorManager.initiateValidatorRemoval(validationID)` on the L1.
2. `pchain`: extract the unsigned Warp message, aggregate signatures, and submit `SetL1ValidatorWeightTx` on the P-Chain.
3. `complete`: extract the P-Chain weight transaction, aggregate the P-Chain removal acknowledgement, and call `ValidatorManager.completeValidatorRemoval(0)` on the L1 with the Warp access list.

## Setup

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-ui-operations/remove-l1-validator
npm install
cp .env.example .env
```

Fill in at minimum:

```bash
L1_RPC_URL=
L1_CHAIN_ID=
PRIVATE_KEY_FILE=
# Or PRIVATE_KEY=
VALIDATOR_MANAGER_ADDRESS=
SUBNET_ID=
VALIDATION_ID=
```

## Private-key signing

This script now supports private-key signing only:

```dotenv
PRIVATE_KEY_FILE=/absolute/path/to/private-key.txt
# Or PRIVATE_KEY=0x...
# Optional if P-Chain should use a different key:
# P_CHAIN_PRIVATE_KEY_FILE=/absolute/path/to/p-chain-private-key.txt
```

## Run each phase separately

```bash
npm run check:initiate
npm run execute:initiate
```

Copy the `txHash` from `records/remove-initiate-*.json`, then:

```bash
npm run execute:pchain -- --evm-tx 0xINITIATE_TX_HASH
```

Copy the `pChainTxId` from `records/remove-pchain-*.json`, then:

```bash
npm run execute:complete -- --pchain-tx P_CHAIN_TX_ID
```

## Run all phases

```bash
npm run execute:all
```

## Endpoint roles

- `AVALANCHE_API_BASE_URL` is used by the signature aggregator to discover/connect to the current validator set.
- `P_CHAIN_API_BASE_URL` is used by the Avalanche SDK wallet to build and submit P-chain transactions, and must expose both `/ext/bc/P` and `/ext/bc/X`.
- If `AGGREGATOR_MANUAL_PEERS` is empty, the script auto-discovers validator peers from `P_CHAIN_RPC_URL` and `AVALANCHE_API_BASE_URL`.

## Shared resources

The script reads `ValidatorManager.json` from
`../shared-resources/artifacts/ValidatorManager.json` and stores downloaded
signature-aggregator releases under `../shared-resources/.cache`. Refresh the
contract artifacts from `../builder-hub-ui-initialization` with:

```bash
npm run sync:ui-artifact
```

With `SIGNATURE_AGGREGATOR_RELEASE_TAG` empty, the resolver picks the latest
stable aggregator release unless a newer prerelease is explicitly tagged for the
selected network.

## UI parity notes

- The middle P-Chain leg is the same transaction type used by Builders Hub: `platform-cli l1 set-validator-weight`.
- The completion leg intentionally creates `newL1ValidatorRegistrationMessage(validationID, false)`, matching the UI’s removal completion logic.
- `ALLOW_RESEND_REMOVAL=true` enables the same fallback concept as the UI’s `resendValidatorRemovalMessage(validationID)` path when a removal message is already pending.

## Generated artifacts

Each run writes JSON records under `records/`. The P-Chain phase writes a `platform-cli` command, and the completion phase writes a `cast send` command with the Warp access list.
