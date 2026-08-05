# Shared resource refactor progress

## Completed

- Created `builder-hub-ui-operations/shared-resources`.
- Moved Builder Hub UI contract artifacts into `shared-resources/artifacts`.
- Updated initialization Steps 5–8 to resolve and persist Builder Hub UI artifacts in the shared root.
- Updated add-validator, remove-validator, and change-weight scripts to load
  `ValidatorManager.json` from the shared root by default.
- Updated all local signature-aggregator flows to cache verified release archives,
  extracted binaries, runtime configs, and logs under the shared root.
- Added `SHARED_RESOURCES_DIR=../shared-resources` to the live `.env` files and
  `.env.example` templates.
- Removed the old per-operation artifact/cache duplicates by moving them to the
  desktop trash.

## Release behavior

- Builder Hub contract artifacts are refreshed from the latest successful
  `ava-labs/builders-hub` Production deployment commit.
- The signature aggregator is resolved from `ava-labs/icm-services` releases.
- With `SIGNATURE_AGGREGATOR_RELEASE_TAG` empty, the resolver selects the latest
  stable release unless a newer prerelease is explicitly targeted at the selected
  network, such as a Fuji-tagged prerelease.
- An exact aggregator release can still be pinned with
  `SIGNATURE_AGGREGATOR_RELEASE_TAG=signature-aggregator-v...`.

## Validation

- `npm run validate` passes in:
  - `builder-hub-ui-initialization`
  - `add-l1-validator`
  - `remove-l1-validator`
  - `change-l1-validator-weight`

Latest resource refresh in this workspace resolved Builders Hub Production commit
`25f9e68c8f37f903a71208843c9237fb31a22f52`.
