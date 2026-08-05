import assert from "node:assert/strict";
import test from "node:test";

import {
  aggregateLocalSignatures,
  buildLocalAggregatorConfig,
  parseChecksums,
  selectLatestStableSignatureAggregatorRelease,
  selectPreferredSignatureAggregatorRelease,
  signatureAggregatorAssetName,
  validateArchiveEntries,
} from "../lib/signature-aggregator.mjs";

test("latest stable selection filters the monorepo's unrelated and prerelease tags", () => {
  const selected = selectLatestStableSignatureAggregatorRelease([
    { tag_name: "icm-relayer-v99.0.0", draft: false, prerelease: false },
    { tag_name: "signature-aggregator-v0.6.0-rc.1", draft: false, prerelease: true },
    { tag_name: "signature-aggregator-v0.5.3", draft: false, prerelease: false },
    { tag_name: "signature-aggregator-v0.5.4", draft: false, prerelease: false },
    { tag_name: "signature-aggregator-v9.0.0", draft: true, prerelease: false },
  ]);
  assert.equal(selected.tag_name, "signature-aggregator-v0.5.4");
});

test("platform release asset names are deterministic and fail closed", () => {
  assert.equal(
    signatureAggregatorAssetName("signature-aggregator-v0.5.4", "linux", "x64"),
    "signature-aggregator_0.5.4_linux_amd64.tar.gz",
  );
  assert.equal(
    signatureAggregatorAssetName("signature-aggregator-v0.6.0-fuji", "linux", "x64"),
    "signature-aggregator_0.6.0-fuji_linux_amd64.tar.gz",
  );
  assert.equal(
    signatureAggregatorAssetName("signature-aggregator-v0.5.4", "darwin", "arm64"),
    "signature-aggregator_0.5.4_darwin_arm64.tar.gz",
  );
  assert.throws(
    () => signatureAggregatorAssetName("signature-aggregator-v0.5.4", "win32", "x64"),
    /no supported asset/,
  );
});

test("preferred release uses a targeted newer prerelease for the selected network", () => {
  const asset = (version) => ({
    assets: [
      { name: `signature-aggregator_${version}_linux_amd64.tar.gz` },
      { name: `signature-aggregator_${version}_checksums.txt` },
    ],
  });
  const selected = selectPreferredSignatureAggregatorRelease(
    [
      {
        tag_name: "signature-aggregator-v0.5.4",
        draft: false,
        prerelease: false,
        ...asset("0.5.4"),
      },
      {
        tag_name: "signature-aggregator-v0.6.0-fuji",
        draft: false,
        prerelease: true,
        ...asset("0.6.0-fuji"),
      },
      {
        tag_name: "signature-aggregator-v0.7.0-rc.1",
        draft: false,
        prerelease: true,
        ...asset("0.7.0-rc.1"),
      },
    ],
    { network: "fuji", platform: "linux", arch: "x64" },
  );
  assert.equal(selected.tag_name, "signature-aggregator-v0.6.0-fuji");
});

test("published checksums and archive paths are parsed safely", () => {
  const hash = "a".repeat(64);
  const checksums = parseChecksums(`${hash}  signature-aggregator_0.5.4_linux_amd64.tar.gz\n`);
  assert.equal(checksums.get("signature-aggregator_0.5.4_linux_amd64.tar.gz"), hash);
  assert.deepEqual(
    validateArchiveEntries(["LICENSE", "README.md", "signature-aggregator", ""]),
    ["LICENSE", "README.md", "signature-aggregator"],
  );
  assert.throws(
    () => validateArchiveEntries(["signature-aggregator", "../escape"]),
    /unsafe path/,
  );
});

test("local service configuration tracks the signing subnet", () => {
  const config = buildLocalAggregatorConfig({
    avalancheApiBaseUrl: "https://api.avax-test.network",
    apiPort: 18080,
    metricsPort: 18081,
    signingSubnetId: "subnet-id",
    allowPrivateIPs: true,
    manuallyTrackedPeers: [{ id: "NodeID-abc", ip: "127.0.0.1:9670" }],
  });
  assert.equal(config["api-port"], 18080);
  assert.deepEqual(config["tracked-subnet-ids"], ["subnet-id"]);
  assert.equal(config["allow-private-ips"], true);
  assert.equal(config["p-chain-api"]["base-url"], "https://api.avax-test.network");
  assert.deepEqual(config["manually-tracked-peers"], [
    { id: "NodeID-abc", ip: "127.0.0.1:9670" },
  ]);
});

test("local aggregation uses the standalone service's hyphenated request fields", async () => {
  let request;
  const signedMessage = `0x${"ab".repeat(10)}`;
  const result = await aggregateLocalSignatures({
    baseUrl: "http://127.0.0.1:18080",
    unsignedMessageHex: "0x0102",
    justificationHex: `0x${"11".repeat(32)}`,
    signingSubnetId: "subnet-id",
    fetchImpl: async (url, options) => {
      request = { url, body: JSON.parse(options.body) };
      return Response.json({ "signed-message": signedMessage.slice(2) });
    },
  });
  assert.equal(result, signedMessage);
  assert.equal(request.url, "http://127.0.0.1:18080/aggregate-signatures");
  assert.equal(request.body["signing-subnet-id"], "subnet-id");
  assert.equal(request.body["quorum-percentage"], 67);
  assert.equal(request.body["p-chain-height"], 0);
});

test("local aggregation retries transient validator stake connection failures", async () => {
  let attempts = 0;
  const signedMessage = `0x${"cd".repeat(10)}`;
  const retries = [];
  const result = await aggregateLocalSignatures({
    baseUrl: "http://127.0.0.1:18080",
    unsignedMessageHex: "0x0102",
    justificationHex: `0x${"11".repeat(32)}`,
    signingSubnetId: "subnet-id",
    timeoutMs: 1_000,
    retryIntervalMs: 1,
    onRetry: (retry) => retries.push(retry),
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return Response.json(
          { error: "failed to aggregate signatures. error: failed to connect to a threshold of stake" },
          { status: 500 },
        );
      }
      return Response.json({ "signed-message": signedMessage.slice(2) });
    },
  });
  assert.equal(result, signedMessage);
  assert.equal(attempts, 2);
  assert.equal(retries.length, 1);
});
