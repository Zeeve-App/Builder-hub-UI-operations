# Core Ledger signing analysis and script changes

Date: 2026-08-02

## What Ava Labs Core does differently

The old script path delegated Ledger signing to Foundry:

```text
cast send ... --ledger
```

Core does not use Foundry for Ledger EVM signing. In the cloned Ava Labs repositories:

- Core Mobile uses `@avalabs/hw-app-avalanche` for Avalanche C-Chain and Avalanche L1 EVM transactions.
- It creates a raw EVM transaction, serializes it, asks the Ledger app to sign it, then broadcasts the signed raw transaction through RPC.
- For Avalanche-app EVM transactions it calls:

```text
AppAvalanche.signEVMTransaction(derivationPath, unsignedTx, resolution)
```

- For non-Avalanche EVM networks it uses:

```text
Eth.signTransaction(derivationPath, unsignedTx, resolution)
```

- Before signing, Core verifies the Ledger-derived EVM address for the selected derivation path.
- Core also attempts Ledger transaction-resolution metadata via `@ledgerhq/hw-app-eth/lib/services/ledger`. This can allow clearer signing for known transaction shapes. Contract deploys and custom L1 manager calls may still require blind signing.
- Core explicitly maps APDU `0x6984` from the Avalanche app to a likely blind-signing requirement for foreign-EVM/L1 contract payloads. This is a Ledger app safety decision; scripts cannot bypass it.

Relevant inspected files:

- `core-mobile/packages/core-mobile/app/services/wallet/LedgerWallet.ts`
- `core-mobile/packages/core-mobile/app/services/ledger/types.ts`
- `core-mobile/packages/core-mobile/app/services/wallet/utils.ts`
- `core-extension/packages/service-worker/src/services/wallet/WalletService.ts`

## What was replicated

The scripts now include a Core-style direct Ledger EVM backend:

- Shared helper: `shared-resources/lib/ledger-evm-signer.mjs`
- Uses `@avalabs/hw-app-avalanche@1.1.1`
- Uses `@ledgerhq/hw-app-eth@6.45.18`
- Uses `@ledgerhq/hw-transport-node-hid@6.33.5` for local CLI USB/HID transport
- Builds and serializes EIP-1559 EVM transactions by default
- Verifies the Ledger-derived EVM address against `LEDGER_EVM_ADDRESS`
- Signs through the Avalanche Ledger app by default
- Broadcasts with `eth_sendRawTransaction`
- Attempts Core-style transaction-resolution/clear-signing metadata before relying on blind-signing fallback.
- By default it does not pre-block merely because `arbitraryDataEnabled=0`; set `EVM_LEDGER_PRECHECK_BLIND_SIGNING=true` only if you want the script to fail early instead of asking the Ledger app to try the transaction.

The private-key implementation was not changed. Viem private-key paths remain the existing tested paths.

## Ledger environment controls

Default Ledger settings added to all four operation folders:

```dotenv
EVM_LEDGER_BACKEND=core
EVM_LEDGER_APP=avalanche
EVM_LEDGER_TX_TYPE=eip1559
LEDGER_DERIVATION_PATH_TYPE=bip44
LEDGER_ACCOUNT_INDEX=0
LEDGER_ADDRESS_INDEX=0
```

Fallbacks:

- `EVM_LEDGER_BACKEND=cast` forces the old Foundry `cast --ledger` backend for steps 5/6/7 and operation EVM phases.
- `STEP8_SUBMISSION_BACKEND=cast` forces the old Foundry Step 8 path.
- `EVM_LEDGER_APP=ethereum` can be used if the Ledger Ethereum app is installed and the target address/path belongs to that app.
- `EVM_LEDGER_TX_TYPE=legacy` can be used if a specific L1 RPC or Ledger app version has trouble with EIP-1559.

## Remaining Ledger limitation

If the Ledger Avalanche app returns APDU `0x6984`, the script now reports the same conclusion Core reports: the app likely requires blind signing / contract data for this custom Avalanche L1 EVM payload. The direct SDK path removes Foundry as a variable, but it cannot force the physical Ledger app to sign a payload the app refuses.

Core's behavior is not a blind-signing bypass. Core first tries to give the Ledger app transaction-resolution metadata so the app can clear-sign known transaction shapes. If the Ledger app still cannot parse or safely display the payload, Core maps the same `0x6984` response to "Enable blind signing." Contract deployments and custom ValidatorManager calls on a new L1 commonly have no Ledger plugin/contract metadata, so the physical Ledger app may still require blind signing even through the Core-style path.
