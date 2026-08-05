#!/usr/bin/env node

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";

import { resolveAndPersistLatestProductionUi } from "../lib/builder-hub-ui.mjs";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
loadDotenv({ path: `${PROJECT_ROOT}/.env`, quiet: true });
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);

console.log("Resolving the latest successful Builders Hub Production deployment...");
const snapshot = await resolveAndPersistLatestProductionUi(SHARED_RESOURCES_ROOT, {
  githubToken: process.env.GITHUB_TOKEN?.trim() || undefined,
});
const {
  selection,
  validatorMessages,
  validatorManager,
  proxyAdmin,
  sdk,
  clientSdk,
  versions,
} = snapshot.provenance;

console.log(`Builder Hub production commit: ${selection.commit}`);
console.log(`Production deployment ID: ${selection.deploymentId}`);
console.log(`Production deployment status: ${selection.deploymentStatus}`);
if (selection.freshnessVerified === false) {
  console.log("Warning: GitHub API unavailable; refreshed files from the last API-verified Production commit.");
  console.log("Set GITHUB_TOKEN to verify whether a newer successful deployment exists.");
}
console.log(`ValidatorMessages artifact SHA-256: ${validatorMessages.fileSha256}`);
console.log(
  `ValidatorMessages creation Keccak-256: ${validatorMessages.creationBytecodeKeccak256}`,
);
console.log(`ValidatorManager artifact SHA-256: ${validatorManager.fileSha256}`);
console.log(`ProxyAdmin artifact SHA-256: ${proxyAdmin.fileSha256}`);
console.log(`Resolved Interchain SDK: ${sdk.package}@${sdk.resolvedVersion}`);
console.log(`Resolved Client SDK: ${clientSdk.package}@${clientSdk.resolvedVersion}`);
console.log(`Resolved ICM source commit: ${versions.icmServicesCommit}`);
console.log(`Shared resource root: ${SHARED_RESOURCES_ROOT}`);
