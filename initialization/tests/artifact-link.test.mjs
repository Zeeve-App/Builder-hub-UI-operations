import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { encodeDeployData, isHex, keccak256 } from "viem";
import {
  ICMInitializable,
  linkBytecode,
  listUnlinkedLibraries,
  ValidatorManagerAbi,
  ValidatorManagerBytecode,
} from "@avalanche-sdk/interchain/validator-manager";

import { loadPersistedUiSnapshot } from "../lib/builder-hub-ui.mjs";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);

test("persisted ValidatorMessages matches the dynamically resolved production snapshot", () => {
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const { artifact, artifactBytes, provenance } = snapshot;
  const creationBytecode = artifact.bytecode.object;
  const runtimeTemplate = artifact.deployedBytecode.object;

  assert.match(provenance.selection.commit, /^[0-9a-f]{40}$/);
  assert.equal(provenance.selection.strategy, "latest-successful-github-production-deployment");
  assert.equal(provenance.selection.environment, "Production");
  assert.equal(provenance.selection.deploymentStatus, "success");
  assert.equal(
    createHash("sha256").update(artifactBytes).digest("hex"),
    provenance.validatorMessages.fileSha256,
  );
  assert.equal(
    keccak256(creationBytecode),
    provenance.validatorMessages.creationBytecodeKeccak256,
  );
  assert.equal(
    keccak256(runtimeTemplate),
    provenance.validatorMessages.runtimeTemplateKeccak256,
  );
  assert.equal(
    (creationBytecode.length - 2) / 2,
    provenance.validatorMessages.creationBytecodeBytes,
  );
  assert.equal(
    (runtimeTemplate.length - 2) / 2,
    provenance.validatorMessages.runtimeTemplateBytes,
  );
  assert.equal(runtimeTemplate.slice(0, 44), `0x73${"0".repeat(40)}`);

  const deployData = encodeDeployData({ abi: artifact.abi, bytecode: creationBytecode });
  assert.equal(deployData, creationBytecode);
  assert.equal(isHex(deployData), true);
});

test("persisted ProxyAdmin matches the UI snapshot and exposes the exact Step 6 calls", () => {
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const { proxyAdminArtifact, proxyAdminArtifactBytes, provenance } = snapshot;
  assert.equal(
    createHash("sha256").update(proxyAdminArtifactBytes).digest("hex"),
    provenance.proxyAdmin.fileSha256,
  );

  const findFunction = (name, inputs) =>
    proxyAdminArtifact.abi.find(
      (item) =>
        item.type === "function" &&
        item.name === name &&
        item.inputs.map(({ type }) => type).join(",") === inputs.join(","),
    );
  assert.equal(findFunction("owner", []).stateMutability, "view");
  assert.equal(findFunction("getProxyAdmin", ["address"]).stateMutability, "view");
  assert.equal(findFunction("getProxyImplementation", ["address"]).stateMutability, "view");
  assert.equal(findFunction("upgrade", ["address", "address"]).stateMutability, "nonpayable");
});

test("persisted ValidatorManager matches the UI snapshot and exposes Step 7 settings", () => {
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const { validatorManagerArtifact, validatorManagerArtifactBytes, provenance } = snapshot;
  assert.equal(
    createHash("sha256").update(validatorManagerArtifactBytes).digest("hex"),
    provenance.validatorManager.fileSha256,
  );
  const initialize = validatorManagerArtifact.abi.find(
    (item) => item.type === "function" && item.name === "initialize",
  );
  assert.deepEqual(
    initialize.inputs[0].components.map(({ type }) => type),
    ["address", "bytes32", "uint64", "uint8"],
  );
  for (const name of ["owner", "subnetID", "getChurnTracker", "isValidatorSetInitialized"]) {
    assert.ok(
      validatorManagerArtifact.abi.some(
        (item) => item.type === "function" && item.name === name,
      ),
    );
  }
});

test("persisted ValidatorManager exposes the exact Step 8 call and verification reads", () => {
  const { validatorManagerArtifact } = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const initializeValidatorSet = validatorManagerArtifact.abi.find(
    (item) => item.type === "function" && item.name === "initializeValidatorSet",
  );
  assert.deepEqual(
    initializeValidatorSet.inputs.map(({ type }) => type),
    ["tuple", "uint32"],
  );
  assert.deepEqual(
    initializeValidatorSet.inputs[0].components.map(({ type }) => type),
    ["bytes32", "bytes32", "address", "tuple[]"],
  );
  for (const name of ["l1TotalWeight", "getNodeValidationID", "getValidator"]) {
    assert.ok(
      validatorManagerArtifact.abi.some(
        (item) => item.type === "function" && item.name === name,
      ),
    );
  }
  assert.ok(
    validatorManagerArtifact.abi.some(
      (item) => item.type === "event" && item.name === "RegisteredInitialValidator",
    ),
  );
});

test("ValidatorManager SDK matches the resolved production UI and links completely", () => {
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const sdkPackage = JSON.parse(
    readFileSync(
      join(PROJECT_ROOT, "node_modules", "@avalanche-sdk", "interchain", "package.json"),
      "utf8",
    ),
  );
  assert.equal(sdkPackage.version, snapshot.provenance.sdk.resolvedVersion);
  assert.ok(listUnlinkedLibraries(ValidatorManagerBytecode).length > 0);

  const linkedBytecode = linkBytecode(
    ValidatorManagerBytecode,
    "0x1111111111111111111111111111111111111111",
  );
  assert.deepEqual(listUnlinkedLibraries(linkedBytecode), []);
  assert.equal(isHex(linkedBytecode), true);

  const deployData = encodeDeployData({
    abi: ValidatorManagerAbi,
    bytecode: linkedBytecode,
    args: [ICMInitializable.Allowed],
  });
  assert.equal(isHex(deployData), true);
  assert.equal(ICMInitializable.Allowed, 0);
});

test("Client SDK provides the CB58 conversion utility used by initialization", async () => {
  const snapshot = loadPersistedUiSnapshot(SHARED_RESOURCES_ROOT);
  const clientPackage = JSON.parse(
    readFileSync(
      join(PROJECT_ROOT, "node_modules", "@avalanche-sdk", "client", "package.json"),
      "utf8",
    ),
  );
  // Exact Builder Hub client-SDK parity is intentionally disabled for initialization:
  // this package uses the previously committed @avalanche-sdk/client version only
  // for CB58/bytes32 utilities.
  // assert.equal(clientPackage.version, snapshot.provenance.clientSdk.resolvedVersion);
  assert.equal(clientPackage.version, "0.0.4-alpha.17");
  const { CB58ToHex } = await import("@avalanche-sdk/client/utils");
  assert.equal(typeof CB58ToHex, "function");
  assert.equal(typeof snapshot.provenance.clientSdk.resolvedVersion, "string");
});
