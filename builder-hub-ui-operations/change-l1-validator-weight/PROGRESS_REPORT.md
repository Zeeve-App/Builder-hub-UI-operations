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

## 2026-07-29 update — Ledger signer support

- Added `.env` signer selection with `SIGNER_MODE=private-key` as the default and `SIGNER_MODE=ledger` for Ledger-backed EVM submission.
- `initiate` and `complete` can now submit EVM transactions through the Core-style direct Ledger SDK backend by default.
- `EVM_LEDGER_BACKEND=cast` remains available as an explicit fallback for EVM phases.
- `pchain` remains private-key automated through the current JS SDK; when `P_CHAIN_SIGNER_MODE=ledger`, the script records an Avalanche CLI Ledger command and stops with a resume instruction.
- Validation passed with `npm run validate`.
