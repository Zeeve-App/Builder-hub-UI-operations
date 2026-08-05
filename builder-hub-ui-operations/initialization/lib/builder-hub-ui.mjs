import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { isHex, keccak256 } from "viem";

const REPOSITORY = "ava-labs/builders-hub";
const GITHUB_API = `https://api.github.com/repos/${REPOSITORY}`;
const VALIDATOR_MESSAGES_PATH =
  "contracts/icm-contracts/compiled/ValidatorMessages.json";
const VALIDATOR_MANAGER_PATH =
  "contracts/icm-contracts/compiled/ValidatorManager.json";
const PROXY_ADMIN_PATH = "contracts/openzeppelin-4.9/compiled/ProxyAdmin.json";
const VERSIONS_PATH = "scripts/versions.json";
const PACKAGE_PATH = "package.json";
const LOCKFILE_PATH = "yarn.lock";
const STEP_5_COMPONENT_PATH =
  "components/toolbox/console/permissioned-l1s/validator-manager-setup/DeployValidatorManager.tsx";
const STEP_6_COMPONENT_PATH =
  "components/toolbox/console/permissioned-l1s/validator-manager-setup/ProxySetup.tsx";
const STEP_7_COMPONENT_PATH =
  "components/toolbox/console/permissioned-l1s/validator-manager-setup/Initialize.tsx";
const STEP_8_COMPONENT_PATH =
  "components/toolbox/console/permissioned-l1s/validator-manager-setup/InitValidatorSet.tsx";
const CHAINKIT_HOOK_PATH = "components/toolbox/stores/useAvalancheSDKChainkit.ts";
const USER_AGENT = "avalanche-builder-hub-steps-5-8-script";

export const BUILDER_GENESIS_PROXY_ADDRESS =
  "0xfacade0000000000000000000000000000000000";
export const EIP1967_ADMIN_SLOT =
  "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function githubHeaders(githubToken) {
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
    ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
  };
}

async function checkedFetch(
  url,
  { githubToken, accept = "application/vnd.github+json", fetchImpl = fetch } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { ...githubHeaders(githubToken), Accept: accept },
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) return response;

      const rateLimitRemaining = response.headers.get("x-ratelimit-remaining");
      const rateLimitReset = response.headers.get("x-ratelimit-reset");
      const rateLimitDetail =
        rateLimitRemaining === "0"
          ? ` GitHub API rate limit exhausted; reset epoch ${rateLimitReset}. Set GITHUB_TOKEN in .env.`
          : "";
      const error = new Error(`HTTP ${response.status} while fetching ${url}.${rateLimitDetail}`);
      if (response.status < 500 && response.status !== 429) throw error;
      lastError = error;
    } catch (error) {
      lastError = error;
    }
    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
  throw new Error(`Failed to fetch ${url} after 3 attempts.`, { cause: lastError });
}

async function fetchJson(url, options) {
  return (await checkedFetch(url, options)).json();
}

async function fetchBytes(url, options) {
  const response = await checkedFetch(url, options);
  return Buffer.from(await response.arrayBuffer());
}

function assertCommit(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`GitHub returned invalid Builders Hub commit ${commit}.`);
  }
}

function assertUiStep5Flow(componentSource) {
  const requiredPatterns = [
    /ValidatorMessagesABI\s+from\s+['"]@\/contracts\/icm-contracts\/compiled\/ValidatorMessages\.json['"]/,
    /deployValidatorManager\s+as\s+sdkDeployValidatorManager/,
    /bytecode:\s*ValidatorMessagesABI\.bytecode\.object/,
    /sdkDeployValidatorManager\s*\(/,
    /icmInitializable:\s*ICMInitializable\.Allowed/,
    /validatorMessagesAddress:\s*validatorMessagesLibAddress/,
  ];
  const missing = requiredPatterns.filter((pattern) => !pattern.test(componentSource));
  if (missing.length > 0) {
    throw new Error(
      "Latest production Builder Hub changed its step-5 deployment flow; refusing to claim UI parity.",
    );
  }
}

function assertUiStep6Flow(componentSource) {
  const requiredPatterns = [
    /ProxyAdminABI\s+from\s+['"]@\/contracts\/openzeppelin-4\.9\/compiled\/ProxyAdmin\.json['"]/,
    new RegExp(`ADMIN_SLOT\\s*=\\s*['"]${EIP1967_ADMIN_SLOT}['"]`),
    new RegExp(
      `GENESIS_PROXY_ADDRESS\\s*=\\s*['"]${BUILDER_GENESIS_PROXY_ADDRESS}['"]`,
    ),
    /getSubnetInfo\s*\(/,
    /l1ValidatorManagerDetails\?\.contractAddress/,
    /getStorageAt\s*\(/,
    /functionName:\s*['"]getProxyImplementation['"]/,
    /functionName:\s*['"]upgrade['"]/,
    /args:\s*\[proxyAddress,\s*desiredImplementation/,
  ];
  const missing = requiredPatterns.filter((pattern) => !pattern.test(componentSource));
  if (missing.length > 0) {
    throw new Error(
      "Latest production Builder Hub changed its step-6 proxy-upgrade flow; refusing to claim UI parity.",
    );
  }
}

function assertUiStep7Flow(componentSource) {
  const requiredPatterns = [
    /ValidatorManagerABI\s+from\s+['"]@\/contracts\/icm-contracts\/compiled\/ValidatorManager\.json['"]/,
    /CB58ToHex\s*}\s*from\s*['"]@avalanche-sdk\/client\/utils['"]/,
    /initializeValidatorManager\s*}\s*from\s*['"]@avalanche-sdk\/interchain\/validator-manager['"]/,
    /useVMCAddress\s*\(subnetId\)/,
    /useState\s*\(['"]0['"]\)/,
    /useState\s*\(['"]20['"]\)/,
    /subnetIDHex\s*=\s*CB58ToHex\s*\(subnetId\s*\|\|\s*['"]['"]\)/,
    /admin:\s*formattedAdmin/,
    /subnetID:\s*formattedSubnetId/,
    /churnPeriodSeconds:\s*BigInt\s*\(churnPeriodSeconds\)/,
    /maximumChurnPercentage:\s*Number\s*\(maximumChurnPercentage\)/,
    /initializeValidatorManager\s*\(walletClient,\s*chainPublicClient!?\s*,\s*\{/,
    /address:\s*managerAddress/,
    /settings\s*,/,
  ];
  const missing = requiredPatterns.filter((pattern) => !pattern.test(componentSource));
  if (missing.length > 0) {
    throw new Error(
      "Latest production Builder Hub changed its step-7 initialization flow; refusing to claim UI parity.",
    );
  }
}

function assertUiStep8Flow(componentSource, chainkitSource) {
  const requiredPatterns = [
    /ValidatorManagerABI\s+from\s+['"]@\/contracts\/icm-contracts\/compiled\/ValidatorManager\.json['"]/,
    /extractSubnetToL1ConversionDataFromPChainTx/,
    /initializeValidatorSet/,
    /packWarpIntoAccessList/,
    /getPChainRpcUrl\s*\(isTestnet\)/,
    /l1ConversionTransactionHash/,
    /l1ValidatorManagerDetails\?\.contractAddress/,
    /functionName:\s*['"]isValidatorSetInitialized['"]/,
    /message:\s*data\.unsignedMessageHex/,
    /justification:\s*data\.justificationHex/,
    /signingSubnetId:\s*data\.signingSubnetId/,
    /contractAddress:\s*conversionResult\.managerAddress/,
    /aggregateSignatures:\s*async\s*\(\)\s*=>\s*add0x\(L1ConversionSignature\)/,
    /--gas-limit\s+2000000/,
  ];
  const missing = requiredPatterns.filter((pattern) => !pattern.test(componentSource));
  if (missing.length > 0) {
    throw new Error(
      "Latest production Builder Hub changed its step-8 validator-set flow; refusing to claim UI parity.",
    );
  }
  const requiredChainkitPatterns = [
    /quorumPercentage\s*=\s*67/,
    /signatureAggregatorRequest/,
    /message\s*,/,
    /signatureAggregatorRequest\.justification\s*=\s*justification/,
    /signatureAggregatorRequest\.signingSubnetId\s*=\s*signingSubnetId/,
    /sdk\.data\.signatureAggregator\.aggregate\s*\(/,
  ];
  if (requiredChainkitPatterns.some((pattern) => !pattern.test(chainkitSource))) {
    throw new Error(
      "Latest production Builder Hub changed its ChainKit signature-aggregation flow; refusing to claim UI parity.",
    );
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseDependencyVersion(yarnLock, packageName, dependencyRange) {
  const selector = escapeRegExp(`${packageName}@${dependencyRange}`);
  const match = yarnLock.match(
    new RegExp(`^[^\\r\\n]*${selector}[^\\r\\n]*:\\r?\\n\\s+version\\s+["']([^"']+)["']`, "m"),
  );
  if (!match) {
    throw new Error(
      `Could not resolve ${packageName}@${dependencyRange} from Builder Hub yarn.lock.`,
    );
  }
  return match[1];
}

function validateValidatorMessagesArtifact(artifact) {
  if (!Array.isArray(artifact.abi)) {
    throw new Error("Builder Hub ValidatorMessages artifact has no ABI array.");
  }
  for (const [label, value] of [
    ["creation", artifact.bytecode?.object],
    ["runtime", artifact.deployedBytecode?.object],
  ]) {
    if (typeof value !== "string" || !isHex(value) || value.length % 2 !== 0) {
      throw new Error(`Builder Hub ValidatorMessages ${label} bytecode is invalid.`);
    }
  }
  if (!artifact.deployedBytecode.object.startsWith(`0x73${"0".repeat(40)}`)) {
    throw new Error("Builder Hub library runtime template has an unexpected self-address prefix.");
  }
}

function findAbiFunction(abi, name, inputs) {
  return abi.find(
    (item) =>
      item.type === "function" &&
      item.name === name &&
      item.inputs?.map(({ type }) => type).join(",") === inputs.join(","),
  );
}

function validateProxyAdminArtifact(artifact) {
  if (!Array.isArray(artifact.abi)) {
    throw new Error("Builder Hub ProxyAdmin artifact has no ABI array.");
  }
  const requiredFunctions = [
    ["getProxyAdmin", ["address"], "view"],
    ["getProxyImplementation", ["address"], "view"],
    ["owner", [], "view"],
    ["upgrade", ["address", "address"], "nonpayable"],
  ];
  for (const [name, inputs, stateMutability] of requiredFunctions) {
    const item = findAbiFunction(artifact.abi, name, inputs);
    if (!item || item.stateMutability !== stateMutability) {
      throw new Error(
        `Builder Hub ProxyAdmin artifact is missing ${name}(${inputs.join(",")}) ${stateMutability}.`,
      );
    }
  }
}

function validateValidatorManagerArtifact(artifact) {
  if (!Array.isArray(artifact.abi)) {
    throw new Error("Builder Hub ValidatorManager artifact has no ABI array.");
  }
  const requiredFunctions = [
    ["initialize", ["tuple"], "nonpayable"],
    ["owner", [], "view"],
    ["subnetID", [], "view"],
    ["getChurnTracker", [], "view"],
    ["isValidatorSetInitialized", [], "view"],
    ["l1TotalWeight", [], "view"],
    ["getNodeValidationID", ["bytes"], "view"],
    ["getValidator", ["bytes32"], "view"],
    ["initializeValidatorSet", ["tuple", "uint32"], "nonpayable"],
  ];
  for (const [name, inputs, stateMutability] of requiredFunctions) {
    const item = findAbiFunction(artifact.abi, name, inputs);
    if (!item || item.stateMutability !== stateMutability) {
      throw new Error(
        `Builder Hub ValidatorManager artifact is missing ${name}(${inputs.join(",")}) ${stateMutability}.`,
      );
    }
  }
  const initialize = findAbiFunction(artifact.abi, "initialize", ["tuple"]);
  const settingsTypes = initialize.inputs[0].components?.map(({ type }) => type);
  if (settingsTypes?.join(",") !== "address,bytes32,uint64,uint8") {
    throw new Error("Builder Hub ValidatorManager initialize settings tuple changed.");
  }
  const initializedEvent = artifact.abi.find(
    (item) => item.type === "event" && item.name === "Initialized",
  );
  if (!initializedEvent) {
    throw new Error("Builder Hub ValidatorManager artifact has no Initialized event.");
  }
  const registeredInitialValidatorEvent = artifact.abi.find(
    (item) => item.type === "event" && item.name === "RegisteredInitialValidator",
  );
  if (!registeredInitialValidatorEvent) {
    throw new Error("Builder Hub ValidatorManager artifact has no RegisteredInitialValidator event.");
  }
  const initializeValidatorSet = findAbiFunction(
    artifact.abi,
    "initializeValidatorSet",
    ["tuple", "uint32"],
  );
  const conversionTypes = initializeValidatorSet.inputs[0].components?.map(({ type }) => type);
  if (conversionTypes?.join(",") !== "bytes32,bytes32,address,tuple[]") {
    throw new Error("Builder Hub ValidatorManager ConversionData tuple changed.");
  }
}

async function resolveProductionDeployment({ githubToken, fetchImpl, fallbackSelection }) {
  try {
    const deployments = await fetchJson(
      `${GITHUB_API}/deployments?environment=Production&per_page=20`,
      { githubToken, fetchImpl },
    );
    if (!Array.isArray(deployments) || deployments.length === 0) {
      throw new Error("Builders Hub has no GitHub deployments for the Production environment.");
    }

    const newestFirst = [...deployments].sort(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
    );
    for (const deployment of newestFirst) {
      const statuses = await fetchJson(
        `${GITHUB_API}/deployments/${deployment.id}/statuses?per_page=10`,
        { githubToken, fetchImpl },
      );
      const latestStatus = Array.isArray(statuses)
        ? [...statuses].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]
        : undefined;
      if (latestStatus?.state !== "success") continue;
      assertCommit(deployment.sha);
      return { deployment, status: latestStatus, freshnessVerified: true };
    }
    throw new Error("No successful Builders Hub Production deployment was found.");
  } catch (error) {
    const canUseFallback =
      error instanceof Error &&
      error.message.startsWith("Failed to fetch ") &&
      fallbackSelection?.deploymentStatus === "success";
    if (!canUseFallback) throw error;
    assertCommit(fallbackSelection.commit);
    return {
      deployment: {
        id: fallbackSelection.deploymentId,
        sha: fallbackSelection.commit,
        environment: fallbackSelection.environment ?? "Production",
        created_at: fallbackSelection.deploymentCreatedAt,
      },
      status: {
        state: "success",
        created_at: fallbackSelection.deploymentStatusCreatedAt,
        environment_url: fallbackSelection.environmentUrl,
      },
      freshnessVerified: false,
      fallbackReason: error.message,
    };
  }
}

export async function resolveLatestProductionUi({
  githubToken,
  fetchImpl = fetch,
  fallbackSelection,
} = {}) {
  const { deployment, status, freshnessVerified, fallbackReason } =
    await resolveProductionDeployment({ githubToken, fetchImpl, fallbackSelection });
  const commit = deployment.sha;
  const contentsUrl = (path) =>
    `https://raw.githubusercontent.com/${REPOSITORY}/${commit}/${path}`;
  const fileOptions = {
    githubToken,
    fetchImpl,
    accept: "application/vnd.github.raw+json",
  };

  const [
    artifactBytes,
    validatorManagerArtifactBytes,
    proxyAdminArtifactBytes,
    versionsBytes,
    packageBytes,
    lockfileBytes,
    step5ComponentBytes,
    step6ComponentBytes,
    step7ComponentBytes,
    step8ComponentBytes,
    chainkitHookBytes,
  ] =
    await Promise.all([
      fetchBytes(contentsUrl(VALIDATOR_MESSAGES_PATH), fileOptions),
      fetchBytes(contentsUrl(VALIDATOR_MANAGER_PATH), fileOptions),
      fetchBytes(contentsUrl(PROXY_ADMIN_PATH), fileOptions),
      fetchBytes(contentsUrl(VERSIONS_PATH), fileOptions),
      fetchBytes(contentsUrl(PACKAGE_PATH), fileOptions),
      fetchBytes(contentsUrl(LOCKFILE_PATH), fileOptions),
      fetchBytes(contentsUrl(STEP_5_COMPONENT_PATH), fileOptions),
      fetchBytes(contentsUrl(STEP_6_COMPONENT_PATH), fileOptions),
      fetchBytes(contentsUrl(STEP_7_COMPONENT_PATH), fileOptions),
      fetchBytes(contentsUrl(STEP_8_COMPONENT_PATH), fileOptions),
      fetchBytes(contentsUrl(CHAINKIT_HOOK_PATH), fileOptions),
    ]);

  const artifact = JSON.parse(artifactBytes.toString("utf8"));
  const validatorManagerArtifact = JSON.parse(validatorManagerArtifactBytes.toString("utf8"));
  const proxyAdminArtifact = JSON.parse(proxyAdminArtifactBytes.toString("utf8"));
  const versions = JSON.parse(versionsBytes.toString("utf8"));
  const packageJson = JSON.parse(packageBytes.toString("utf8"));
  const lockfile = lockfileBytes.toString("utf8");
  const step5ComponentSource = step5ComponentBytes.toString("utf8");
  const step6ComponentSource = step6ComponentBytes.toString("utf8");
  const step7ComponentSource = step7ComponentBytes.toString("utf8");
  const step8ComponentSource = step8ComponentBytes.toString("utf8");
  const chainkitHookSource = chainkitHookBytes.toString("utf8");
  validateValidatorMessagesArtifact(artifact);
  validateValidatorManagerArtifact(validatorManagerArtifact);
  validateProxyAdminArtifact(proxyAdminArtifact);
  assertUiStep5Flow(step5ComponentSource);
  assertUiStep6Flow(step6ComponentSource);
  assertUiStep7Flow(step7ComponentSource);
  assertUiStep8Flow(step8ComponentSource, chainkitHookSource);

  const sdkRange = packageJson.dependencies?.["@avalanche-sdk/interchain"];
  const clientSdkRange = packageJson.dependencies?.["@avalanche-sdk/client"];
  const icmServicesCommit = versions["ava-labs/icm-services"];
  if (
    typeof sdkRange !== "string" ||
    typeof clientSdkRange !== "string" ||
    typeof icmServicesCommit !== "string"
  ) {
    throw new Error("Builder Hub dependency/source version metadata is incomplete.");
  }
  const sdkVersion = parseDependencyVersion(
    lockfile,
    "@avalanche-sdk/interchain",
    sdkRange,
  );
  const clientSdkVersion = parseDependencyVersion(
    lockfile,
    "@avalanche-sdk/client",
    clientSdkRange,
  );

  const provenance = {
    schemaVersion: 5,
    resolvedAt: new Date().toISOString(),
    repository: REPOSITORY,
    selection: {
      strategy: "latest-successful-github-production-deployment",
      environment: deployment.environment,
      deploymentId: deployment.id,
      deploymentCreatedAt: deployment.created_at,
      deploymentStatus: status.state,
      deploymentStatusCreatedAt: status.created_at,
      environmentUrl: status.environment_url ?? null,
      commit,
      freshnessVerified,
      ...(freshnessVerified
        ? {}
        : {
            resolutionMode: "last-verified-successful-production-deployment-api-fallback",
            fallbackReason,
          }),
    },
    validatorMessages: {
      path: VALIDATOR_MESSAGES_PATH,
      fileSha256: sha256(artifactBytes),
      creationBytecodeKeccak256: keccak256(artifact.bytecode.object),
      runtimeTemplateKeccak256: keccak256(artifact.deployedBytecode.object),
      creationBytecodeBytes: (artifact.bytecode.object.length - 2) / 2,
      runtimeTemplateBytes: (artifact.deployedBytecode.object.length - 2) / 2,
      compilerVersion: artifact.metadata?.compiler?.version ?? null,
      metadataBytecodeHash: artifact.metadata?.settings?.metadata?.bytecodeHash ?? null,
    },
    validatorManager: {
      path: VALIDATOR_MANAGER_PATH,
      fileSha256: sha256(validatorManagerArtifactBytes),
      compilerVersion: validatorManagerArtifact.metadata?.compiler?.version ?? null,
    },
    proxyAdmin: {
      path: PROXY_ADMIN_PATH,
      fileSha256: sha256(proxyAdminArtifactBytes),
      compilerVersion: proxyAdminArtifact.metadata?.compiler?.version ?? null,
    },
    uiFlow: {
      componentPath: STEP_5_COMPONENT_PATH,
      componentSha256: sha256(step5ComponentBytes),
      proxySetupComponentPath: STEP_6_COMPONENT_PATH,
      proxySetupComponentSha256: sha256(step6ComponentBytes),
      genesisProxyAddress: BUILDER_GENESIS_PROXY_ADDRESS,
      eip1967AdminSlot: EIP1967_ADMIN_SLOT,
      initializeComponentPath: STEP_7_COMPONENT_PATH,
      initializeComponentSha256: sha256(step7ComponentBytes),
      initializeDefaults: {
        admin: "connected-signer",
        churnPeriodSeconds: 0,
        maximumChurnPercentage: 20,
      },
      initializeValidatorSetComponentPath: STEP_8_COMPONENT_PATH,
      initializeValidatorSetComponentSha256: sha256(step8ComponentBytes),
      chainkitHookPath: CHAINKIT_HOOK_PATH,
      chainkitHookSha256: sha256(chainkitHookBytes),
      initializeValidatorSetDefaults: {
        messageIndex: 0,
        quorumPercentage: 67,
        aggregationTransport: "hosted-chainkit-data-api",
        privateKeyGasLimit: 2_000_000,
      },
    },
    versions: {
      path: VERSIONS_PATH,
      fileSha256: sha256(versionsBytes),
      icmServicesCommit,
    },
    sdk: {
      package: "@avalanche-sdk/interchain",
      dependencyRange: sdkRange,
      resolvedVersion: sdkVersion,
      lockfilePath: LOCKFILE_PATH,
      lockfileSha256: sha256(lockfileBytes),
    },
    clientSdk: {
      package: "@avalanche-sdk/client",
      dependencyRange: clientSdkRange,
      resolvedVersion: clientSdkVersion,
      lockfilePath: LOCKFILE_PATH,
      lockfileSha256: sha256(lockfileBytes),
    },
  };

  return {
    artifact,
    artifactBytes,
    validatorManagerArtifact,
    validatorManagerArtifactBytes,
    proxyAdminArtifact,
    proxyAdminArtifactBytes,
    provenance,
  };
}

export async function persistUiSnapshot(projectRoot, snapshot) {
  const artifactDirectory = join(projectRoot, "artifacts");
  const artifactPath = join(artifactDirectory, "ValidatorMessages.json");
  const validatorManagerArtifactPath = join(artifactDirectory, "ValidatorManager.json");
  const proxyAdminArtifactPath = join(artifactDirectory, "ProxyAdmin.json");
  const provenancePath = join(artifactDirectory, "BuilderHubSnapshot.json");
  await mkdir(artifactDirectory, { recursive: true });

  const artifactTemporaryPath = `${artifactPath}.tmp`;
  const validatorManagerTemporaryPath = `${validatorManagerArtifactPath}.tmp`;
  const proxyAdminTemporaryPath = `${proxyAdminArtifactPath}.tmp`;
  const provenanceTemporaryPath = `${provenancePath}.tmp`;
  await writeFile(artifactTemporaryPath, snapshot.artifactBytes, { mode: 0o644 });
  await writeFile(validatorManagerTemporaryPath, snapshot.validatorManagerArtifactBytes, {
    mode: 0o644,
  });
  await writeFile(proxyAdminTemporaryPath, snapshot.proxyAdminArtifactBytes, { mode: 0o644 });
  await writeFile(
    provenanceTemporaryPath,
    `${JSON.stringify(snapshot.provenance, null, 2)}\n`,
    { mode: 0o644 },
  );
  await rename(artifactTemporaryPath, artifactPath);
  await rename(validatorManagerTemporaryPath, validatorManagerArtifactPath);
  await rename(proxyAdminTemporaryPath, proxyAdminArtifactPath);
  await rename(provenanceTemporaryPath, provenancePath);
  return {
    artifactPath,
    validatorManagerArtifactPath,
    proxyAdminArtifactPath,
    provenancePath,
  };
}

export async function resolveAndPersistLatestProductionUi(projectRoot, options = {}) {
  let fallbackSelection;
  try {
    const persisted = JSON.parse(
      readFileSync(join(projectRoot, "artifacts", "BuilderHubSnapshot.json"), "utf8"),
    );
    fallbackSelection = persisted.selection;
  } catch {
    fallbackSelection = undefined;
  }
  const snapshot = await resolveLatestProductionUi({ ...options, fallbackSelection });
  await persistUiSnapshot(projectRoot, snapshot);
  return snapshot;
}

export function loadPersistedUiSnapshot(projectRoot) {
  const artifactPath = join(projectRoot, "artifacts", "ValidatorMessages.json");
  const validatorManagerArtifactPath = join(projectRoot, "artifacts", "ValidatorManager.json");
  const proxyAdminArtifactPath = join(projectRoot, "artifacts", "ProxyAdmin.json");
  const provenancePath = join(projectRoot, "artifacts", "BuilderHubSnapshot.json");
  let artifactBytes;
  let validatorManagerArtifactBytes;
  let proxyAdminArtifactBytes;
  let provenance;
  try {
    artifactBytes = readFileSync(artifactPath);
    validatorManagerArtifactBytes = readFileSync(validatorManagerArtifactPath);
    proxyAdminArtifactBytes = readFileSync(proxyAdminArtifactPath);
    provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
  } catch (error) {
    throw new Error("Missing persisted Builder Hub UI snapshot. Run npm run sync:ui-artifact.", {
      cause: error,
    });
  }

  const artifact = JSON.parse(artifactBytes.toString("utf8"));
  const validatorManagerArtifact = JSON.parse(
    validatorManagerArtifactBytes.toString("utf8"),
  );
  const proxyAdminArtifact = JSON.parse(proxyAdminArtifactBytes.toString("utf8"));
  validateValidatorMessagesArtifact(artifact);
  validateValidatorManagerArtifact(validatorManagerArtifact);
  validateProxyAdminArtifact(proxyAdminArtifact);
  const checks = [
    ["artifact SHA-256", sha256(artifactBytes), provenance.validatorMessages?.fileSha256],
    [
      "ValidatorManager artifact SHA-256",
      sha256(validatorManagerArtifactBytes),
      provenance.validatorManager?.fileSha256,
    ],
    [
      "ProxyAdmin artifact SHA-256",
      sha256(proxyAdminArtifactBytes),
      provenance.proxyAdmin?.fileSha256,
    ],
    [
      "creation bytecode Keccak-256",
      keccak256(artifact.bytecode.object),
      provenance.validatorMessages?.creationBytecodeKeccak256,
    ],
    [
      "runtime template Keccak-256",
      keccak256(artifact.deployedBytecode.object),
      provenance.validatorMessages?.runtimeTemplateKeccak256,
    ],
  ];
  for (const [label, actual, expected] of checks) {
    if (!expected || actual !== expected) {
      throw new Error(`Persisted Builder Hub ${label} mismatch: ${actual}; expected ${expected}.`);
    }
  }
  assertCommit(provenance.selection?.commit);
  return {
    artifact,
    artifactBytes,
    validatorManagerArtifact,
    validatorManagerArtifactBytes,
    proxyAdminArtifact,
    proxyAdminArtifactBytes,
    provenance,
  };
}
