# Builder Hub Step 7 — Initialize ValidatorManager Through the Proxy

## Purpose

[`scripts/initialize-manager-step-7.mjs`](./scripts/initialize-manager-step-7.mjs) recreates Builder Hub Step 7 without a browser wallet. It calls `ValidatorManager.initialize(settings)` through the proxy upgraded in Step 6 so that live proxy storage receives:

- owner/admin address;
- converted L1 Subnet ID;
- churn-period duration;
- maximum churn percentage.

This stage does not initialize the validator set and does not write to the P-Chain.

## Handoff from Step 6

The script automatically opens:

```text
deployments/step-6-chain-<L1_CHAIN_ID>.json
```

It requires a completed strict-UI record, reads `contracts.proxy`, checks the current EIP-1967 implementation against `contracts.desiredImplementation`, and begins its initialization-event scan at the recorded upgrade block.

An optional `STEP7_PROXY_ADDRESS` is accepted only when it matches the Step 6 record. If no record is available, an explicit address can be used, but the record-based handoff is recommended.

## Required input

Add the actual converted L1 Subnet ID to `.env` in CB58 form:

```dotenv
STEP7_SUBNET_ID=your-cb58-subnet-id
```

This is the Subnet ID—not the EVM chain ID and not the L1 blockchain ID. The script uses the production UI dependency's `CB58ToHex` function and requires the result to be exactly 32 nonzero bytes. It rejects the Primary Network ID.

The Subnet ID is still required as an explicit one-time Step 7 setting because it must not be inferred from the EVM chain ID. It can be obtained from Builder Hub L1 details, Glacier, conversion transaction information, or the P-Chain deployment output.

## Initialization settings

The current Builder UI defaults are used when these are omitted:

```dotenv
# Defaults to the address derived from PRIVATE_KEY
STEP7_ADMIN_ADDRESS=

# Valid range: 0 through 86400 seconds
STEP7_CHURN_PERIOD_SECONDS=0

# Valid range: 1 through 20 percent
STEP7_MAXIMUM_CHURN_PERCENTAGE=20
```

`STEP7_ADMIN_ADDRESS` becomes the manager owner. Verify it carefully; it does not have to equal the transaction signer when explicitly supplied.

## Safe operating sequence

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-step-5
npm ci
npm run check:step7
```

The check command does not sign or broadcast. It:

- resolves and logs the newest successful Builder Hub Production commit;
- validates that commit's `Initialize.tsx` and exact `ValidatorManager.json`;
- verifies installed Interchain and Client SDK versions;
- loads and verifies the Step 6 proxy handoff;
- checks proxy and implementation bytecode;
- converts the CB58 Subnet ID to `bytes32`;
- reads `owner()`, `subnetID()`, `getChurnTracker()`, and `isValidatorSetInitialized()`;
- scans `Initialized` events in 2,000-block chunks from the Step 6 upgrade;
- proves the installed SDK and UI artifact encode identical calldata;
- simulates `initialize(settings)` and estimates buffered gas.

Review every printed value. Then run the state-changing command:

```bash
npm run deploy:step7
```

The script follows the production UI's SDK path:

```solidity
ValidatorManager(proxy).initialize({
    admin: STEP7_ADMIN_ADDRESS,
    subnetID: CB58ToHex(STEP7_SUBNET_ID),
    churnPeriodSeconds: STEP7_CHURN_PERIOD_SECONDS,
    maximumChurnPercentage: STEP7_MAXIMUM_CHURN_PERCENTAGE
})
```

It waits for confirmation, reads all stored settings again, and writes:

```text
deployments/step-7-chain-<L1_CHAIN_ID>.json
```

## One-time safety boundary

Initialization cannot be undone or repeated. Before simulation, the script treats any nonzero owner, Subnet ID, churn setting, or `Initialized` event as evidence that initialization was consumed.

- Exact existing settings: success without broadcasting.
- Different existing settings: hard failure with the current values displayed.
- All-zero state and no event: simulation/execution is allowed.

## Current completed chain state

The completed Step 6 record confirms:

| Item | Value |
|---|---|
| Proxy | `0xfacade0000000000000000000000000000000000` |
| Implementation | `0x56da6fb85c6a47c7703baf2baf1196b539c5e93e` |
| Step 6 transaction | `0x1d3ae8c2b5d300cc2f4773d2b5a145c3930c3fd420aebe48892598ecff8daaae` |
| Step 6 block | `13` |
| Step 7 transaction | `0x63470bb74b01a0e2241067f009e0c7dc5a189853e3f64735b24d06c98dfd76a4` |
| Step 7 block | `14` |
| Stored owner | `0xd1b3cbb3D2a64EE438b0882dc70af5b1956089A0` |
| Stored Subnet ID | `0x65b69262d0072c2dbbabde3d570c91cda450915515bc526ecdec6ff999756ebf` |
| Stored churn | `0 seconds / 20%` |

Step 7 is complete. `isValidatorSetInitialized() == false` is expected until Step 8 imports the initial validator set; it does not mean Step 7 failed.

## Step 8 handoff

After the Step 7 record has `status: "complete"`, Step 8 must use:

- `contracts.proxy` as the live Validator Manager address;
- `settings.subnetIdCb58` as the Subnet ID;
- the churn settings verified in `postcheck`.

Do not call Step 8 against the implementation address.

The implemented Step 8 script and operating instructions are in [STEP_8.md](./STEP_8.md).
