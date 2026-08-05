# Progress Report — Remove L1 Validator

## Created

- `scripts/remove-l1-validator.mjs`
- `.env.example`
- `package.json`
- `records/`

## Builders Hub behavior mirrored

- `initiateValidatorRemoval(validationID)`
- optional resend fallback via `resendValidatorRemovalMessage(validationID)`
- extraction of the initiation Warp message from the EVM receipt
- local signature aggregation using the official `signature-aggregator`
- P-Chain `SetL1ValidatorWeightTx` submission through Avalanche SDK private-key signing
- CLI fallback command generation matching the UI’s `platform-cli l1 set-validator-weight`
- P-Chain weight-message extraction through `extractL1ValidatorWeightMessageFromPChainTx`
- removal acknowledgement construction via `newL1ValidatorRegistrationMessage(validationID, false)`
- L1 completion through `completeValidatorRemoval(0)` with a Warp access list

## Assumptions

- The ValidatorManager is EOA-owned by the signer.
- `VALIDATION_ID` is the 32-byte hex validation ID.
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
