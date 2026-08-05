# Change L1 Validator Weight — Builders Hub UI Parity Script

This folder recreates the permissioned L1 “Change Weight” flow from Avalanche Builders Hub.

The UI flow has three legs:

1. `initiate`: call `ValidatorManager.initiateValidatorWeightUpdate(validationID, newWeight)` on the L1.
2. `pchain`: extract the unsigned Warp message, aggregate signatures, and submit `SetL1ValidatorWeightTx` on the P-Chain.
3. `complete`: extract the P-Chain weight transaction, aggregate the P-Chain weight acknowledgement, and call `ValidatorManager.completeValidatorWeightUpdate(0)` on the L1 with the Warp access list.

## Setup

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-ui-operations/change-l1-validator-weight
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
NEW_WEIGHT=
```

## Signer mode

Private-key mode remains the default:

```dotenv
SIGNER_MODE=private-key
PRIVATE_KEY_FILE=/absolute/path/to/private-key.txt
# Optional if P-Chain should use a different key:
# P_CHAIN_PRIVATE_KEY_FILE=/absolute/path/to/p-chain-private-key.txt
# Or PRIVATE_KEY=0x...
```

Ledger mode is selected from `.env`:

```dotenv
SIGNER_MODE=ledger
LEDGER_EVM_ADDRESS=0xYourLedgerEvmAddress
LEDGER_P_CHAIN_ADDRESS=P-fuji1...
NODE_ID=NodeID-...
EVM_LEDGER_BACKEND=core
EVM_LEDGER_APP=avalanche
EVM_LEDGER_TX_TYPE=eip1559
LEDGER_DERIVATION_PATH_TYPE=bip44
LEDGER_ACCOUNT_INDEX=0
LEDGER_ADDRESS_INDEX=0
# Optional if you do not use the default EVM account path:
LEDGER_DERIVATION_PATH=m/44'/60'/0'/0/0
```

EVM phases (`initiate` and `complete`) are signed through the Core-style direct Ledger SDK backend and broadcast as raw transactions. Set `EVM_LEDGER_BACKEND=cast` only to force the older Foundry fallback. For the P-Chain phase, `P_CHAIN_SIGNER_MODE=ledger` writes an Avalanche CLI Ledger command into `records/`, stops safely, and tells you to resume with `npm run execute:complete -- --pchain-tx <P_CHAIN_TX_ID>`.

## Run each phase separately

```bash
npm run check:initiate
npm run execute:initiate
```

Copy the `txHash` from `records/change-weight-initiate-*.json`, then:

```bash
npm run execute:pchain -- --evm-tx 0xINITIATE_TX_HASH
```

Copy the `pChainTxId` from `records/change-weight-pchain-*.json`, then:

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

## UI parity notes

- The initiate phase enforces the same churn guard as Builders Hub: the absolute weight delta must be less than 20% of current total L1 weight. Override with `SKIP_CHURN_CHECK=true` only if you intentionally want to bypass that UI check.
- The P-Chain leg is `SetL1ValidatorWeightTx`, matching the UI’s shared weight-update component.
- The completion leg constructs `newL1ValidatorWeightMessage(validationID, nonce, weight)` from the P-Chain transaction data.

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

## Generated artifacts

Each run writes JSON records under `records/`. The P-Chain phase writes a `platform-cli` command, and the completion phase writes a `cast send` command with the Warp access list.
