# Step 8 Repository Analysis — Known-Good March 2026 Window

**Analysis date:** 2026-07-27  
**Official repository:** `ava-labs/builders-hub`  
**Known-good window requested:** 2026-03-03 through 2026-03-12

## Live root-cause addendum

Subsequent real transactions on chain 36339 moved the conclusion beyond a generic
timeout diagnosis. Ordinary self-transfers mined at the same nonces and gas envelopes,
but every transaction containing the Warp precompile access list was excluded,
including a zero-value self-transfer with no contract calldata. Both Viem type-2 and
Cast type-1 forms failed. This proves the failure is in validator-side Warp predicate
processing, not `initializeValidatorSet`, Step 7, ABI encoding, gas, fee selection,
sender library, or receipt polling.

The actual validator's health API supplies the configuration defect:

```text
validation: partial sync should not be configured for a validator
```

Its NodeID is also returned by Fuji `platform.getCurrentValidators`, confirming that
the L1 validator identity is concurrently an active Primary Network validator. The
Builder Hub node-config generator does set `partial-sync-primary-network=true`, both
in the March source and currently, but that setting becomes unsupported only when the
same identity is a Primary validator. This explains why the UI can succeed on a
separate L1 yet the identical transaction cannot be built into a block on this node.

The exact inner error still requires the managed validator's debug log. The public APIs
do not expose it, and available local SSH keys are not authorized on the host. The
operator-side fix is to preserve the current staking/BLS keys, disable partial Primary
Network sync, restart and fully bootstrap the node, and update AvalancheGo before the
announced network upgrade. No further transaction-format change is justified.

## Executive conclusion

The ValidatorManager contracts, `initializeValidatorSet` ABI, conversion data, signed
Warp message, and EIP-2930 access-list format did not change between the requested
March window and the current Production UI. The material application change happened
later, on 2026-05-20: Builder Hub replaced its direct
`walletClient.writeContract(...)` call with the
`@avalanche-sdk/interchain` `initializeValidatorSet(...)` orchestrator.

The standalone script had moved even farther from the known-good path: it invoked the
current SDK orchestrator through a wrapper that intercepted the SDK's write and then
submitted with Foundry Cast. A recent local edit also left `useCast` and `walletClient`
undefined in the execute-only callback, so the test suite could pass while execute mode
would fail at runtime.

The script now defaults to the exact March transaction-submission shape:

```text
walletClient.writeContract({
  address: proxy,
  abi: production ValidatorManager ABI,
  functionName: "initializeValidatorSet",
  args: [conversionData, 0],
  accessList: packedSignedWarpMessage,
  gas: 2_000_000,
  chain: selectedL1,
  account: localPrivateKeyAccount
})
```

There is no explicit nonce override and no manual gas-price override in this path.
Viem and the selected L1 RPC prepare those fields, just as they did in the March UI.
Cast remains available only as an explicit fallback with
`STEP8_SUBMISSION_BACKEND=cast`.

This removes the last known script-side submission difference. It does not, by itself,
prove that the next transaction will mine: the prior chain-36339 attempt provides strong
evidence of a validator/block-builder predicate problem, described below.

## Immutable commits and files examined

The local clone's first-parent history was used to select the last commit present at the
end of each boundary date:

| Boundary | Commit |
|---|---|
| End of 2026-03-03 | `8d6d71e095944fffc5a3a0c5424b9c71c7d0a6f7` |
| End of 2026-03-12 | `52c52c8143249c46308a63a06919ffb60d79285c` |

The Step 8 implementation is byte-identical at both commits:

| Input | SHA-256 in the March window |
|---|---|
| `InitValidatorSet.tsx` | `94d9d61ec92449d182f1522a38ec09f4cadbb23400a5b50a75357066585a8572` |
| `useAvalancheSDKChainkit.ts` | `c8c59d3753f17e068ae70c3e980aaa41cac04d8575cf8813f321499b38d834da` |
| `ValidatorManager.json` | `baede60d3c5a21274ac383138b3cc835564ad0cd84f362ed8c0acf8787e3e7af` |
| `ValidatorMessages.json` | `a6f1ff78eb0c08bc05364607d8f4151beb50bc09fc06cd3b7269fe0449f948f7` |

The current Production snapshot at commit
`df1e951e194630fa9b540623db21a46d4258a1aa` has the same two contract-artifact
hashes. Therefore this is not a Step 5 bytecode or Step 6 proxy-implementation
compatibility problem.

## What the March UI actually did

The relevant direct-wallet sequence at commit `52c52c8...` was:

1. Fetch the P-Chain `ConvertSubnetToL1Tx`.
2. Rebuild the conversion message.
3. Ask the hosted ChainKit service for a 67% aggregate signature.
4. Convert the signed Warp message to bytes.
5. Pack those bytes into the Warp precompile's EIP-2930 access list.
6. Call `walletClient.writeContract` directly with gas `2_000_000`.
7. Poll the selected L1's chain-specific public client for the receipt.

The generic-wallet Cast command shown by the UI was a generated alternative. Displaying
that command did not mean the UI had executed it. The connected-wallet path used Viem.

The last substantive pre-window fix was commit
`a8792fe979d9aaa51b817138b54fcff635c313ec` on 2026-02-20. It corrected:

- receipt polling against the wrong chain; and
- a double-encoded manual Cast command.

The standalone script already used the L1 RPC for receipt polling and already generated
raw function calldata. Those two historical bugs were not present in the failed attempt.

## What changed after March

On 2026-05-20, commit
`c7d020f1aa9dd7c58f4bf5a2b99b6bc6a48a140e` replaced the direct write with the
Interchain SDK `initializeValidatorSet` orchestrator. Follow-up commits replaced local
P-Chain extraction with SDK extraction and upgraded the SDK packages.

| Concern | March 3–12 UI | Current UI | Previous local script | Patched local script |
|---|---|---|---|---|
| Contract artifact | ICM artifact | Same bytes | Same bytes | Same bytes |
| Conversion extraction | Local helper | Interchain SDK | Interchain SDK | Interchain SDK plus byte/ID checks |
| Aggregation | Hosted ChainKit | Hosted ChainKit | Local official aggregator | Local official aggregator |
| Send call | Direct Viem `writeContract` | SDK orchestrator | SDK wrapper → Cast | Direct Viem `writeContract` |
| Gas | Explicit `2,000,000` | SDK helper does not set it; generated Cast does | Explicit `2,000,000` | Explicit `2,000,000` |
| Nonce | Wallet/RPC selected | Wallet/RPC selected | Explicit Cast nonce | Wallet/RPC selected |
| Fees | Wallet/RPC selected | Wallet/RPC selected | Cast selected; recent edit added 25% override for Viem | Wallet/RPC selected |
| Receipt RPC | Selected L1 | Selected L1 | Selected L1 | Selected L1 |

The March lockfile resolved Viem `2.45.3` and
`@avalanche-sdk/client@0.0.4-alpha.14`; it had no direct
`@avalanche-sdk/interchain` dependency. The current Production snapshot and this
project use the newer SDK stack, and this project resolves Viem `2.55.4`. Viem was
not globally downgraded because Steps 5–8 are intentionally validated against the
latest Production artifacts/SDKs on each run. The historical behavior restored here
is the transaction-submission API and request shape. Calldata is compared against the
Production artifact before submission, and the resulting RPC transaction is compared
field-for-field afterward, so a serializer change cannot pass silently.

The locally aggregated signature is not structurally different from the UI proof. The
script parses the returned Warp message, verifies that it embeds the exact extracted
unsigned message, and repacks it with the same chunk-plus-`0xff` terminator algorithm.
For the current conversion the aggregator reported signature weight `100` of total
weight `100`.

## Chain-36339 evidence

The prior Step 8 attempt was:

```text
hash:  0x50bd5c62e4c1560d6dbab63fe34ed162508fb75f47db231a3a663089e7574f71
nonce: 4
gas:   2,000,000
```

The same RPC accepted and returned the transaction, and the script's simulation and
gas estimate (`362013`) succeeded. The transaction nevertheless remained unmined.

The chain history is more informative than the receipt timeout:

| Block | Relevant event |
|---|---|
| 3 | Step 6 transaction, signer nonce 2 |
| 4 | Step 7 transaction, signer nonce 3 |
| — | Step 8 at nonce 4 stayed pending |
| 5 | Plain transfer replacement at nonce 4 mined about 23.4 hours later |
| 6 | Another plain transfer mined |

The original Step 8 hash is now absent because it was replaced. Latest and pending
signer nonces are both 5. This proves the timeout was not caused by polling the wrong
chain, and it was not merely a slow network: the chain accepted a simple replacement
at the same nonce while excluding the Warp-predicate transaction.

The L1 RPC gateway exposes only `/ext/bc/<blockchain>/rpc`; attempts to query
`/ext/info`, `/ext/health`, and `/ext/bc/P` return `Not Found`. Consequently the script
cannot prove, through this gateway, which AvalancheGo build the block-producing
validator runs, whether it is fully bootstrapped, or which P-Chain height it can use for
predicate verification.

## Why simulation is insufficient

Warp proofs are carried in an EIP-2930 access list and pre-verified by AvalancheGo
against the validator set at the ProposerVM block's P-Chain height. `eth_call` and
`eth_estimateGas` can validate EVM execution through the RPC node, but they do not prove
that every block-producing validator can obtain the required P-Chain validator set and
accept the predicate while building a block.

The repeated pattern—full BLS quorum, valid packing, successful simulation, RPC-pool
acceptance, then indefinite exclusion while plain transfers mine—is most consistent with
a validator/block-builder predicate-readiness issue. It is not yet proven because the
actual validator debug log and node health API are unavailable through the supplied
gateway.

## Changes made

`scripts/initialize-validator-set-step-8.mjs` now:

- uses the direct March Viem submission path by default;
- removes the SDK orchestrator from transaction submission;
- removes the manual 25% gas-price override;
- leaves nonce and fee preparation to Viem/RPC;
- retains the exact `2,000,000` gas limit and Warp access list;
- verifies the RPC-returned sender, proxy, calldata, nonce, gas, and full access list;
- records transaction type and fee fields for the next diagnosis;
- refuses to replace a previous pending Step 8 transaction automatically;
- supports Cast only with `STEP8_SUBMISSION_BACKEND=cast`;
- records both current Production provenance and the March known-good baseline;
- fixes the execute-only undefined `useCast` and `walletClient` references.

The `.env` default is now:

```dotenv
STEP8_SUBMISSION_BACKEND=viem
```

The regression suite includes an assertion that the March-parity request contains no
`nonce`, `gasPrice`, `maxFeePerGas`, or `maxPriorityFeePerGas` override.

## Required validator-node checks before another broadcast

Run these against the actual validator API base URL, not the restricted L1 EVM gateway:

```bash
VALIDATOR_API=http://VALIDATOR_HOST:9650
BLOCKCHAIN_ID=2RRQuu7dKhyrTqP5a3N93ZPPcbvddEWFZVjtjLoZ3HycvAMPgo

curl -sS -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"info.getNodeVersion","params":{}}' \
  "$VALIDATOR_API/ext/info" | jq

curl -sS -X POST -H 'content-type: application/json' \
  --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"info.isBootstrapped\",\"params\":{\"chain\":\"$BLOCKCHAIN_ID\"}}" \
  "$VALIDATOR_API/ext/info" | jq

curl -sS -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"platform.getHeight","params":{}}' \
  "$VALIDATOR_API/ext/bc/P" | jq

curl -sS -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"health.health","params":{}}' \
  "$VALIDATOR_API/ext/health" | jq
```

Use the current official stable AvalancheGo release on every validator and ensure the
L1 and P-Chain are fully bootstrapped. During the next attempt, capture AvalancheGo
debug logs from every block producer and search for:

```text
predicate
warp
Transaction predicate failed verification in miner
Transaction failed, account skipped
```

Do not broadcast until `latest` and `pending` nonces match and the manager still reports
`isValidatorSetInitialized() == false`.

## Safe next run

First run the non-transaction preflight:

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-step-5
npm run check:step8
```

After validator-node health is confirmed and the printed proxy, Subnet, blockchain,
conversion transaction, signer, and validator weight are correct:

```bash
npm run deploy:step8
```

If the direct March-parity transaction still remains pending while a plain transaction
at the same nonce can mine, stop retrying. At that point the remaining evidence should
come from validator-node logs/configuration, not another change to calldata, gas limit,
signature aggregation, or receipt polling.

## Official references

- [Known-good `InitValidatorSet.tsx` at `52c52c8`](https://github.com/ava-labs/builders-hub/blob/52c52c8143249c46308a63a06919ffb60d79285c/components/toolbox/console/permissioned-l1s/validator-manager-setup/InitValidatorSet.tsx)
- [2026-02-20 chain-specific receipt and Cast fix](https://github.com/ava-labs/builders-hub/commit/a8792fe979d9aaa51b817138b54fcff635c313ec)
- [2026-05-20 SDK-orchestrator refactor](https://github.com/ava-labs/builders-hub/commit/c7d020f1aa9dd7c58f4bf5a2b99b6bc6a48a140e)
- [Avalanche Warp Messaging EVM integration](https://build.avax.network/docs/cross-chain/avalanche-warp-messaging/evm-integration)
- [Current official AvalancheGo releases](https://build.avax.network/docs/nodes/releases)
