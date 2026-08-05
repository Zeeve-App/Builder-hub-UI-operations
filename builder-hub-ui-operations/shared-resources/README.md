# Shared Builder Hub resources

This directory is the shared resource root used by the initialization, add-validator,
remove-validator, and change-validator-weight scripts.

By default each operation directory sets:

```env
SHARED_RESOURCES_DIR=../shared-resources
```

You can override that path with an absolute path or another relative path in the
operation's `.env`.

## What lives here

- `artifacts/ValidatorMessages.json` — exact `ValidatorMessages` artifact resolved
  from the latest successful Builders Hub Production deployment.
- `artifacts/ValidatorManager.json` — exact `ValidatorManager` artifact used by the
  Builder Hub UI for manager deployment/initialization and later validator operations.
- `artifacts/ProxyAdmin.json` — exact OpenZeppelin 4.9 `ProxyAdmin` artifact used by
  the Builder Hub proxy upgrade step.
- `artifacts/BuilderHubSnapshot.json` — provenance for the resolved Builder Hub UI
  commit, artifact hashes, and SDK versions.
- `.cache/signature-aggregator/<release>/` — verified official signature-aggregator
  release archives and extracted binaries.
- `.cache/signature-aggregator/runtime/` — temporary runtime configs/logs created
  while a local signature-aggregator process is running.

## Refreshing resources

From `builder-hub-ui-initialization`, run:

```bash
npm run sync:ui-artifact
```

That refreshes `artifacts/` in this shared directory from the latest successful
Builders Hub Production deployment and records the immutable commit/hash provenance.

For signature aggregation, leave `SIGNATURE_AGGREGATOR_RELEASE_TAG` empty. The scripts
will resolve the latest stable `ava-labs/icm-services` signature-aggregator release.
If a newer prerelease is explicitly targeted at the selected network, for example a
Fuji-tagged prerelease, the resolver prefers that prerelease. To force one exact build,
set `SIGNATURE_AGGREGATOR_RELEASE_TAG=signature-aggregator-v...`.

## Private-key address tester

The shared tester derives Avalanche addresses from `PRIVATE_KEY_FILE` or `PRIVATE_KEY`
without printing the key:

```bash
cd /home/shivang-dutta/Desktop/Avalanche-products-analysis/builder-hub-ui-operations/initialization
npm run derive:addresses -- --network fuji
```

Or point at a key file directly:

```bash
npm run derive:addresses -- --network fuji --private-key-file /absolute/path/to/private-key.txt
```

The output includes:

- `X-Chain` — Avalanche X-chain address.
- `P-Chain` — Avalanche P-chain address.
- `C-Chain (EVM / avalanche-cli)` — the `0x...` C-chain/EVM address shown by
  `avalanche key list`.
- `C-Chain bech32 (Core coreEth)` — Core Wallet's C-prefixed bech32 form used
  by Avalanche atomic/CCT flows.
