# Step 8 UI Command Audit — 2026-07-22

## Conclusion

The Builder Hub screenshot does not show a successful Step 8 transaction. It shows that
signature aggregation completed, after which the UI generated its manual Foundry command.
The "Initialize Validator Set" card is still gray. In the production source, that card only
becomes complete after the connected-wallet transaction succeeds or an on-chain read returns
`isValidatorSetInitialized() == true`.

The supplied command is internally correct. Reconstructing its inputs from Fuji P-Chain
transaction `2JUy7LdzSimFER27Jzg2XGVKKzspES2htRYfLQ1oeVq7YzwCRb` reproduced its calldata and all
seven access-list storage keys exactly.

## Decoded command

| Field | Value |
|---|---|
| Function | `initializeValidatorSet(conversionData, 0)` |
| Subnet ID | `pbSd2Gp4PYCqTnATqEzq6qRW76crCrqVTeAYyXGtyM1rAsFFx` |
| L1 blockchain ID | `2FsfKp69E2BmuRUbuSbKgWvQS9m2gBzCDiXZkuMrT9mSKnFD2p` |
| EVM chain ID | `79748` |
| Proxy | `0xfAcadE0000000000000000000000000000000000` |
| Initial validator | `NodeID-EKvv1jhJTCzBmKjm8P3jRvQ1cB3sTKDg2` |
| Validator weight | `100` |
| Conversion ID | `0x8f009f0d6e848a6e782d611fb9157cdb313b7712c175c0853546a226bf526b49` |
| Signed Warp message | `199` bytes |
| Warp access-list keys | `7` |
| Gas limit | `2,000,000` |

The access list parses as a Fuji (`networkID = 5`) signed Warp message whose unsigned bytes
exactly match the conversion transaction. Repacking that signed message with the production
SDK returns the supplied access list byte-for-byte.

## Production source comparison

The latest successful Builder Hub Production deployment remains commit
`87154b6804e0c5ac762cc9818de53a59cdabf43a`. Its manual path only renders:

```text
cast send <proxy> <raw calldata>
  --access-list '<packed signed Warp message>'
  --gas-limit 2000000
  --rpc-url <L1 RPC>
  --private-key $PRIVATE_KEY
```

There is no hidden UI transaction step behind that generated command. The connected Core
wallet path is separate: it simulates, calls `walletClient.writeContract`, and waits for a
receipt. Merely displaying the manual command does not submit it or prove it mined.

## Comparison with the chain-81826 attempt

The current standalone script already used `cast Version: 1.5.1-stable` for its latest live
attempt. Cast returned transaction
`0x61495087faf948646859dcfeaec51b64f670d9e5f6f180fe43bd347e556d9ac7` at nonce `19`.
The same RPC immediately returned that exact sender, proxy, calldata, and nonce, proving
`eth_sendRawTransaction` accepted it. The transaction then remained pending until the receipt
timeout; latest/pending nonces were `19/20`.

The automated command adds `--nonce`, `--chain`, `--value 0`, and `--async` for safety and
managed receipt polling. Those flags do not alter the proxy, calldata, Warp access list, gas
limit, or conversion proof. With the same resolved nonce and chain, they do not explain a
transaction being excluded from blocks.

## Live infrastructure evidence

At the time of this audit:

- the chain-81826 gateway returned `Chain ... not found or not assigned to any node`;
- the separate chain-79748 gateway returned `502 Bad Gateway` / `fetch failed`;
- Fuji P-Chain still reported both initial validators as current L1 validators;
- the gateway AvalancheGo health response explicitly listed chain-81826 validator
  `NodeID-AZUKXf87fLGPMLUCmWftppuCeDxVrZjV7` under `disconnectedValidators`.

Therefore the observable difference is the L1 validator/node route, not the generated Cast
payload. A transaction hash and successful receipt from chain 79748 would be required to prove
that its displayed command was actually executed and mined.

## Generated parity command

`npm run check:step8` now writes an owner-only exact Builder Hub command to:

```text
deployments/step-8-ui-cast-chain-<CHAIN_ID>.sh
```

`npm run generate:step8` performs the same no-transaction preflight and also prints the command.
The generated file contains `$PRIVATE_KEY`, never the key value. Automated execution keeps its
nonce guard and separately records RPC acceptance and block confirmation.
