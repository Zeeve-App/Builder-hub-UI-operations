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

## 2026-08-05 update — private-key-only signer support

- Removed hardware-wallet signer branches, hardware-wallet dependencies, and hardware-wallet environment flags.
- EVM submissions now use the configured private key only.
- P-Chain submissions now use the configured private key, with `P_CHAIN_PRIVATE_KEY_FILE` still available when the P-Chain key must differ from the EVM key.

