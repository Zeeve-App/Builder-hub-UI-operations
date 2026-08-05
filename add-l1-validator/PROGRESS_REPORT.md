# Progress Report — Add L1 Validator

## Created

- `scripts/add-l1-validator.mjs`
- `.env.example`
- `package.json`
- `records/`

## Builders Hub behavior mirrored

- `initiateValidatorRegistration(nodeID, blsPublicKey, remainingBalanceOwner, disableOwner, weight)`
- extraction of the initiation Warp message from the EVM receipt
- local signature aggregation using the official `signature-aggregator`
- P-Chain `RegisterL1ValidatorTx` submission through Avalanche SDK private-key signing
- CLI fallback command generation matching the UI’s `platform-cli l1 register-validator`
- P-Chain transaction extraction through `extractRegisterL1ValidatorMessageFromPChainTx`
- L1 completion through `completeValidatorRegistration(0)` with an EIP-2930 Warp access list

## Assumptions

- The ValidatorManager is EOA-owned by the signer. If your manager is owned by a PoAManager/multisig contract, keep using the UI or adapt the completion target.
- The same private key is used for L1 EVM transactions and P-Chain transaction signing unless `P_CHAIN_PRIVATE_KEY` is set.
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
