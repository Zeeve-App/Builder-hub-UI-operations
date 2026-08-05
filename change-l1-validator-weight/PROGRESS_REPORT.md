# Progress Report — Change L1 Validator Weight

## Created

- `scripts/change-l1-validator-weight.mjs`
- `.env.example`
- `package.json`
- `records/`

## Builders Hub behavior mirrored

- `initiateValidatorWeightUpdate(validationID, newWeight)`
- current validator and `l1TotalWeight()` lookup for the UI churn guard
- extraction of the initiation Warp message from the EVM receipt
- local signature aggregation using the official `signature-aggregator`
- P-Chain `SetL1ValidatorWeightTx` submission through Avalanche SDK private-key signing
- CLI fallback command generation matching the UI’s `platform-cli l1 set-validator-weight`
- P-Chain weight-message extraction through `extractL1ValidatorWeightMessageFromPChainTx`
- weight acknowledgement construction via `newL1ValidatorWeightMessage(validationID, nonce, weight)`
- L1 completion through `completeValidatorWeightUpdate(0)` with a Warp access list

## Assumptions

- The ValidatorManager is EOA-owned by the signer.
- `VALIDATION_ID` is the 32-byte hex validation ID.
- `NEW_WEIGHT` is a positive integer that fits `uint64`.
- `SUBNET_ID` is the L1 Subnet ID in CB58 form.

## Verification status

- Script syntax check passes with `node --check`.
- Runtime validation depends on live L1/P-Chain state and validator signature availability.

## 2026-08-05 update — private-key-only signer support

- Removed hardware-wallet signer branches, hardware-wallet dependencies, and hardware-wallet environment flags.
- EVM submissions now use the configured private key only.
- P-Chain submissions now use the configured private key, with `P_CHAIN_PRIVATE_KEY_FILE` still available when the P-Chain key must differ from the EVM key.

