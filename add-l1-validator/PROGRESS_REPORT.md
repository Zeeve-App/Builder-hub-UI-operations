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

## 2026-08-05 update — private-key-only signer support

- Removed hardware-wallet signer branches, hardware-wallet dependencies, and hardware-wallet environment flags.
- EVM submissions now use the configured private key only.
- P-Chain submissions now use the configured private key, with `P_CHAIN_PRIVATE_KEY_FILE` still available when the P-Chain key must differ from the EVM key.

