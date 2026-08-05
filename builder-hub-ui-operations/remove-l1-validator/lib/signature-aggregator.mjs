import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { arch as hostArch, platform as hostPlatform } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { isHex } from "viem";

const execFileAsync = promisify(execFile);
const REPOSITORY = "ava-labs/icm-services";
const GITHUB_API = `https://api.github.com/repos/${REPOSITORY}`;
const RELEASE_PREFIX = "signature-aggregator-v";
const USER_AGENT = "avalanche-builder-hub-step-8-script";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function githubHeaders(githubToken, accept = "application/vnd.github+json") {
  return {
    Accept: accept,
    "User-Agent": USER_AGENT,
    ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
  };
}

async function checkedFetch(
  url,
  { githubToken, fetchImpl = fetch, accept, timeoutMs = 30_000 } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: githubHeaders(githubToken, accept),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) return response;
      const remaining = response.headers.get("x-ratelimit-remaining");
      const reset = response.headers.get("x-ratelimit-reset");
      const rateLimitDetail =
        remaining === "0"
          ? ` GitHub API rate limit exhausted; reset epoch ${reset}. Set GITHUB_TOKEN in .env.`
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

function parseVersion(tagName) {
  const match = tagName.match(/^signature-aggregator-v(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const version = match.slice(1, 4).map(Number);
  version.suffix = match[4] ?? "";
  return version;
}

function compareVersions(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return b[index] - a[index];
  }
  return 0;
}

function isVersionAtLeast(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return true;
}

function prereleaseTokens(version) {
  return String(version?.suffix || "")
    .replace(/^-/, "")
    .toLowerCase()
    .split(/[._-]+/)
    .filter(Boolean);
}

function targetedPrereleaseHints(network) {
  const normalized = String(network || "").trim().toLowerCase();
  if (!normalized) return [];
  const hints = new Set([normalized]);
  if (normalized === "fuji") hints.add("testnet");
  if (normalized === "testnet") hints.add("fuji");
  if (normalized === "mainnet") hints.add("mainnet");
  return [...hints];
}

function hasExpectedReleaseAssets(release, platform, arch) {
  try {
    const version = release.tag_name.slice(RELEASE_PREFIX.length);
    const assetName = signatureAggregatorAssetName(release.tag_name, platform, arch);
    const checksumName = `signature-aggregator_${version}_checksums.txt`;
    return Boolean(
      release.assets?.some((candidate) => candidate.name === assetName) &&
        release.assets?.some((candidate) => candidate.name === checksumName),
    );
  } catch {
    return false;
  }
}

export function selectLatestStableSignatureAggregatorRelease(releases) {
  if (!Array.isArray(releases)) {
    throw new Error("GitHub signature-aggregator releases response is not an array.");
  }
  const candidates = releases
    .filter((release) => !release.draft && !release.prerelease)
    .map((release) => ({ release, version: parseVersion(release.tag_name ?? "") }))
    .filter(({ version }) => version && !version.suffix)
    .sort((a, b) => compareVersions(a.version, b.version));
  if (candidates.length === 0) {
    throw new Error("No stable signature-aggregator release was found in icm-services.");
  }
  return candidates[0].release;
}

export function selectPreferredSignatureAggregatorRelease(
  releases,
  { network, platform = hostPlatform(), arch = hostArch() } = {},
) {
  if (!Array.isArray(releases)) {
    throw new Error("GitHub signature-aggregator releases response is not an array.");
  }

  const stableCandidates = releases
    .filter((release) => !release.draft && !release.prerelease)
    .map((release) => ({ release, version: parseVersion(release.tag_name ?? "") }))
    .filter(
      ({ release, version }) =>
        version &&
        !version.suffix &&
        hasExpectedReleaseAssets(release, platform, arch),
    )
    .sort((a, b) => compareVersions(a.version, b.version));
  const stable = stableCandidates[0];

  const prereleaseHints = targetedPrereleaseHints(network);
  const targetedPrereleases = releases
    .filter((release) => !release.draft && release.prerelease)
    .map((release) => ({ release, version: parseVersion(release.tag_name ?? "") }))
    .filter(({ release, version }) => {
      if (!version?.suffix || prereleaseHints.length === 0) return false;
      const tokens = prereleaseTokens(version);
      return (
        prereleaseHints.some((hint) => tokens.includes(hint)) &&
        hasExpectedReleaseAssets(release, platform, arch)
      );
    })
    .sort((a, b) => compareVersions(a.version, b.version));
  const targetedPrerelease = targetedPrereleases[0];

  if (targetedPrerelease && (!stable || isVersionAtLeast(targetedPrerelease.version, stable.version))) {
    return targetedPrerelease.release;
  }
  if (stable) return stable.release;
  if (targetedPrerelease) return targetedPrerelease.release;
  throw new Error(
    `No usable signature-aggregator release was found for ${platform}/${arch}` +
      (network ? ` on ${network}` : "") +
      ".",
  );
}

export function signatureAggregatorAssetName(tagName, platform = hostPlatform(), arch = hostArch()) {
  const version = parseVersion(tagName);
  if (!version) throw new Error(`Invalid signature-aggregator tag ${tagName}.`);
  const versionText = tagName.slice(RELEASE_PREFIX.length);
  const goos = platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : null;
  const goarch = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  if (!goos || !goarch) {
    throw new Error(
      `The official signature-aggregator release has no supported asset for ${platform}/${arch}.`,
    );
  }
  return `signature-aggregator_${versionText}_${goos}_${goarch}.tar.gz`;
}

export function parseChecksums(contents) {
  const checksums = new Map();
  for (const line of contents.split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match) checksums.set(match[2], match[1].toLowerCase());
  }
  return checksums;
}

export function validateArchiveEntries(entries) {
  const normalized = entries.filter(Boolean).map((entry) => entry.replace(/^\.\//, ""));
  if (!normalized.includes("signature-aggregator")) {
    throw new Error("Official archive does not contain the signature-aggregator binary.");
  }
  for (const entry of normalized) {
    if (entry.startsWith("/") || entry.split("/").includes("..")) {
      throw new Error(`Refusing unsafe path in signature-aggregator archive: ${entry}`);
    }
  }
  return normalized;
}

async function resolveTagCommit(tagName, githubToken, fetchImpl) {
  let object = await (
    await checkedFetch(`${GITHUB_API}/git/ref/tags/${encodeURIComponent(tagName)}`, {
      githubToken,
      fetchImpl,
    })
  ).json();
  object = object.object;
  for (let depth = 0; object?.type === "tag" && depth < 3; depth += 1) {
    const tag = await (
      await checkedFetch(`${GITHUB_API}/git/tags/${object.sha}`, { githubToken, fetchImpl })
    ).json();
    object = tag.object;
  }
  if (object?.type !== "commit" || !/^[0-9a-f]{40}$/.test(object.sha ?? "")) {
    throw new Error(`Could not resolve ${tagName} to an immutable commit SHA.`);
  }
  return object.sha;
}

export async function resolveSignatureAggregatorReleaseTag({
  tagName,
  githubToken,
  fetchImpl = fetch,
  platform = hostPlatform(),
  arch = hostArch(),
} = {}) {
  if (!tagName || !parseVersion(tagName)) {
    throw new Error(`Invalid signature-aggregator release tag: ${tagName || "<empty>"}.`);
  }
  const version = tagName.slice(RELEASE_PREFIX.length);
  const assetName = signatureAggregatorAssetName(tagName, platform, arch);
  const checksumName = `signature-aggregator_${version}_checksums.txt`;
  try {
    const response = await checkedFetch(`${GITHUB_API}/releases/tags/${encodeURIComponent(tagName)}`, {
      githubToken,
      fetchImpl,
    });
    const release = await response.json();
    const asset = release.assets?.find((candidate) => candidate.name === assetName);
    const checksumAsset = release.assets?.find((candidate) => candidate.name === checksumName);
    if (!asset?.browser_download_url || !checksumAsset?.browser_download_url) {
      throw new Error(`Release ${tagName} does not publish ${assetName} and ${checksumName}.`);
    }
    const commit = await resolveTagCommit(tagName, githubToken, fetchImpl);
    return {
      repository: REPOSITORY,
      resolutionSource: "configured-release-tag",
      releaseId: release.id,
      tagName,
      version,
      commit,
      publishedAt: release.published_at,
      htmlUrl: release.html_url,
      asset: {
        name: asset.name,
        url: asset.browser_download_url,
        githubDigest: asset.digest ?? null,
        size: asset.size,
      },
      checksumAsset: {
        name: checksumAsset.name,
        url: checksumAsset.browser_download_url,
        githubDigest: checksumAsset.digest ?? null,
      },
    };
  } catch (apiError) {
    const { stdout } = await execFileAsync(
      "git",
      [
        "ls-remote",
        "--tags",
        `https://github.com/${REPOSITORY}.git`,
        `refs/tags/${tagName}`,
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    const match = stdout.trim().match(/^([0-9a-f]{40})\s+refs\/tags\/[^\s^]+/);
    if (!match) throw apiError;
    const releaseBase = `https://github.com/${REPOSITORY}/releases/download/${tagName}`;
    return {
      repository: REPOSITORY,
      resolutionSource: "configured-release-tag-git-fallback-after-github-api-failure",
      resolutionWarning: apiError instanceof Error ? apiError.message : String(apiError),
      releaseId: null,
      tagName,
      version,
      commit: match[1],
      publishedAt: null,
      htmlUrl: `https://github.com/${REPOSITORY}/releases/tag/${tagName}`,
      asset: {
        name: assetName,
        url: `${releaseBase}/${assetName}`,
        githubDigest: null,
        size: null,
      },
      checksumAsset: {
        name: checksumName,
        url: `${releaseBase}/${checksumName}`,
        githubDigest: null,
      },
    };
  }
}

export async function resolveLatestSignatureAggregatorRelease({
  githubToken,
  fetchImpl = fetch,
  platform = hostPlatform(),
  arch = hostArch(),
  network,
} = {}) {
  try {
    let releases = [];
    for (let page = 1; page <= 5; page += 1) {
      const response = await checkedFetch(`${GITHUB_API}/releases?per_page=100&page=${page}`, {
        githubToken,
        fetchImpl,
      });
      const pageReleases = await response.json();
      if (!Array.isArray(pageReleases)) {
        throw new Error("GitHub releases response is not an array.");
      }
      releases = releases.concat(pageReleases);
      if (pageReleases.length < 100) break;
    }

    const release = selectPreferredSignatureAggregatorRelease(releases, { network, platform, arch });
    const assetName = signatureAggregatorAssetName(release.tag_name, platform, arch);
    const checksumName = `signature-aggregator_${release.tag_name.slice(RELEASE_PREFIX.length)}_checksums.txt`;
    const asset = release.assets?.find((candidate) => candidate.name === assetName);
    const checksumAsset = release.assets?.find((candidate) => candidate.name === checksumName);
    if (!asset?.browser_download_url || !checksumAsset?.browser_download_url) {
      throw new Error(
        `Selected release ${release.tag_name} does not publish ${assetName} and ${checksumName}.`,
      );
    }
    const commit = await resolveTagCommit(release.tag_name, githubToken, fetchImpl);
    return {
      repository: REPOSITORY,
      resolutionSource: release.prerelease
        ? "github-releases-api-targeted-prerelease"
        : "github-releases-api-latest-stable",
      prerelease: Boolean(release.prerelease),
      releaseId: release.id,
      tagName: release.tag_name,
      version: release.tag_name.slice(RELEASE_PREFIX.length),
      commit,
      publishedAt: release.published_at,
      htmlUrl: release.html_url,
      asset: {
        name: asset.name,
        url: asset.browser_download_url,
        githubDigest: asset.digest ?? null,
        size: asset.size,
      },
      checksumAsset: {
        name: checksumAsset.name,
        url: checksumAsset.browser_download_url,
        githubDigest: checksumAsset.digest ?? null,
      },
    };
  } catch (apiError) {
    const { stdout } = await execFileAsync(
      "git",
      [
        "ls-remote",
        "--tags",
        `https://github.com/${REPOSITORY}.git`,
        "refs/tags/signature-aggregator-v*",
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    const commits = new Map();
    for (const line of stdout.trim().split(/\r?\n/)) {
      const match = line.match(/^([0-9a-f]{40})\s+refs\/tags\/(signature-aggregator-v[^\s^]+)(\^\{\})?$/);
      const version = match ? parseVersion(match[2]) : null;
      if (!match || !version || version.suffix) continue;
      const existing = commits.get(match[2]);
      if (!existing || match[3]) commits.set(match[2], match[1]);
    }
    const selected = selectLatestStableSignatureAggregatorRelease(
      [...commits.keys()].map((tag_name) => ({ tag_name, draft: false, prerelease: false })),
    );
    const tagName = selected.tag_name;
    const version = tagName.slice(RELEASE_PREFIX.length);
    const commit = commits.get(tagName);
    const assetName = signatureAggregatorAssetName(tagName, platform, arch);
    const checksumName = `signature-aggregator_${version}_checksums.txt`;
    const releaseBase = `https://github.com/${REPOSITORY}/releases/download/${tagName}`;
    return {
      repository: REPOSITORY,
      resolutionSource: "git-tags-fallback-after-github-api-failure",
      resolutionWarning: apiError instanceof Error ? apiError.message : String(apiError),
      releaseId: null,
      tagName,
      version,
      commit,
      publishedAt: null,
      htmlUrl: `https://github.com/${REPOSITORY}/releases/tag/${tagName}`,
      asset: {
        name: assetName,
        url: `${releaseBase}/${assetName}`,
        githubDigest: null,
        size: null,
      },
      checksumAsset: {
        name: checksumName,
        url: `${releaseBase}/${checksumName}`,
        githubDigest: null,
      },
    };
  }
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function downloadBytes(url, options) {
  const response = await checkedFetch(url, {
    ...options,
    accept: "application/octet-stream",
    timeoutMs: 120_000,
  });
  return Buffer.from(await response.arrayBuffer());
}

export async function ensureSignatureAggregatorBinary(
  projectRoot,
  release,
  { githubToken, fetchImpl = fetch, forceDownload = false } = {},
) {
  const versionDirectory = join(projectRoot, ".cache", "signature-aggregator", release.tagName);
  const archivePath = join(versionDirectory, release.asset.name);
  const binaryPath = join(versionDirectory, "signature-aggregator");
  const metadataPath = join(versionDirectory, "release.json");
  await mkdir(versionDirectory, { recursive: true, mode: 0o700 });

  const checksumBytes = await downloadBytes(release.checksumAsset.url, {
    githubToken,
    fetchImpl,
  });
  const checksumDigest = sha256(checksumBytes);
  const expectedChecksumFileDigest = release.checksumAsset.githubDigest?.replace(/^sha256:/, "");
  if (expectedChecksumFileDigest && checksumDigest !== expectedChecksumFileDigest) {
    throw new Error(`Published checksum-file digest mismatch for ${release.checksumAsset.name}.`);
  }
  const expectedArchiveDigest = parseChecksums(checksumBytes.toString("utf8")).get(
    release.asset.name,
  );
  if (!expectedArchiveDigest) {
    throw new Error(`Checksum file does not contain ${release.asset.name}.`);
  }
  const apiArchiveDigest = release.asset.githubDigest?.replace(/^sha256:/, "");
  if (apiArchiveDigest && apiArchiveDigest !== expectedArchiveDigest) {
    throw new Error(`GitHub asset digest conflicts with the published checksum file.`);
  }

  let archiveBytes;
  let cacheHit = false;
  if (!forceDownload && (await pathExists(archivePath))) {
    archiveBytes = await readFile(archivePath);
    cacheHit = sha256(archiveBytes) === expectedArchiveDigest;
  }
  if (!cacheHit) {
    archiveBytes = await downloadBytes(release.asset.url, { githubToken, fetchImpl });
    const actualArchiveDigest = sha256(archiveBytes);
    if (actualArchiveDigest !== expectedArchiveDigest) {
      throw new Error(
        `Downloaded ${release.asset.name} SHA-256 ${actualArchiveDigest}; expected ${expectedArchiveDigest}.`,
      );
    }
    const temporaryArchivePath = `${archivePath}.tmp-${process.pid}`;
    await writeFile(temporaryArchivePath, archiveBytes, { mode: 0o600 });
    await rename(temporaryArchivePath, archivePath);
  }

  const archiveDigest = sha256(archiveBytes);
  let shouldExtract = true;
  if (await pathExists(binaryPath)) {
    try {
      const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
      const binaryBytes = await readFile(binaryPath);
      shouldExtract =
        metadata.tagName !== release.tagName ||
        metadata.commit !== release.commit ||
        metadata.archiveSha256 !== archiveDigest ||
        metadata.binarySha256 !== sha256(binaryBytes);
    } catch {
      shouldExtract = true;
    }
  }

  if (shouldExtract) {
    const { stdout } = await execFileAsync("tar", ["-tzf", archivePath], {
      maxBuffer: 1024 * 1024,
    });
    validateArchiveEntries(stdout.split(/\r?\n/));
    await execFileAsync(
      "tar",
      ["-xzf", archivePath, "-C", versionDirectory, "--no-same-owner", "--no-same-permissions"],
      { maxBuffer: 1024 * 1024 },
    );
    await chmod(binaryPath, 0o755);
  }

  const binaryBytes = await readFile(binaryPath);
  const metadata = {
    schemaVersion: 1,
    resolvedAt: new Date().toISOString(),
    ...release,
    archiveSha256: archiveDigest,
    binarySha256: sha256(binaryBytes),
    cacheHit,
  };
  const temporaryMetadataPath = `${metadataPath}.tmp-${process.pid}`;
  await writeFile(temporaryMetadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryMetadataPath, metadataPath);
  return { binaryPath, archivePath, metadataPath, metadata };
}

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

async function logTail(logPath, byteCount = 8_192) {
  try {
    const contents = await readFile(logPath);
    return contents.subarray(Math.max(0, contents.length - byteCount)).toString("utf8").trim();
  } catch {
    return "";
  }
}

export function buildLocalAggregatorConfig({
  avalancheApiBaseUrl,
  apiPort,
  metricsPort,
  signingSubnetId,
  allowPrivateIPs = false,
  manuallyTrackedPeers = [],
  logLevel = "info",
}) {
  const config = {
    "log-level": logLevel,
    "info-api": { "base-url": avalancheApiBaseUrl },
    "p-chain-api": { "base-url": avalancheApiBaseUrl },
    "api-port": apiPort,
    "metrics-port": metricsPort,
    "signature-cache-size": 1_048_576,
    "allow-private-ips": allowPrivateIPs,
    "tracked-subnet-ids": [signingSubnetId],
  };
  if (manuallyTrackedPeers.length > 0) {
    config["manually-tracked-peers"] = manuallyTrackedPeers.map(({ id, ip }) => ({ id, ip }));
  }
  return config;
}

export async function startLocalSignatureAggregator({
  projectRoot,
  binaryPath,
  chainId,
  avalancheApiBaseUrl,
  signingSubnetId,
  apiPort,
  metricsPort,
  allowPrivateIPs = false,
  manuallyTrackedPeers = [],
  logLevel = "info",
  startupTimeoutMs = 120_000,
}) {
  const selectedApiPort = apiPort || (await reserveFreePort());
  let selectedMetricsPort = metricsPort || (await reserveFreePort());
  while (selectedMetricsPort === selectedApiPort) selectedMetricsPort = await reserveFreePort();

  const runtimeDirectory = join(projectRoot, ".cache", "signature-aggregator", "runtime");
  await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
  const runId = `chain-${chainId}-${Date.now()}-${process.pid}`;
  const configPath = join(runtimeDirectory, `${runId}.json`);
  const logPath = join(runtimeDirectory, `${runId}.log`);
  const serviceConfig = buildLocalAggregatorConfig({
    avalancheApiBaseUrl,
    apiPort: selectedApiPort,
    metricsPort: selectedMetricsPort,
    signingSubnetId,
    allowPrivateIPs,
    manuallyTrackedPeers,
    logLevel,
  });
  await writeFile(configPath, `${JSON.stringify(serviceConfig, null, 2)}\n`, { mode: 0o600 });

  const logStream = createWriteStream(logPath, { flags: "a", mode: 0o600 });
  const child = spawn(binaryPath, ["--config-file", configPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  const exitPromise = once(child, "exit").then(([code, signal]) => ({ code, signal }));
  const baseUrl = `http://127.0.0.1:${selectedApiPort}`;
  const deadline = Date.now() + startupTimeoutMs;
  let lastHealth = "not requested";

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const tail = await logTail(logPath);
      throw new Error(
        `Local signature aggregator exited with code ${child.exitCode}. ${tail || `See ${logPath}.`}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(3_000),
      });
      lastHealth = `HTTP ${response.status}`;
      if (response.ok) {
        return {
          child,
          exitPromise,
          baseUrl,
          apiPort: selectedApiPort,
          metricsPort: selectedMetricsPort,
          configPath,
          logPath,
          async stop() {
            if (child.exitCode === null) child.kill("SIGTERM");
            await Promise.race([
              exitPromise,
              new Promise((resolve) => setTimeout(resolve, 10_000)),
            ]);
            if (child.exitCode === null) child.kill("SIGKILL");
            logStream.end();
          },
        };
      }
    } catch (error) {
      lastHealth = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }

  if (child.exitCode === null) child.kill("SIGTERM");
  logStream.end();
  const tail = await logTail(logPath);
  throw new Error(
    `Local signature aggregator did not become healthy within ${startupTimeoutMs} ms ` +
      `(last health result: ${lastHealth}). ${tail || `See ${logPath}.`}`,
  );
}

export async function aggregateLocalSignatures({
  baseUrl,
  unsignedMessageHex,
  justificationHex,
  signingSubnetId,
  pChainHeight = 0,
  timeoutMs = 180_000,
  retryIntervalMs = 3_000,
  onRetry,
  fetchImpl = fetch,
}) {
  const requestBody = JSON.stringify({
    message: unsignedMessageHex,
    justification: justificationHex,
    "signing-subnet-id": signingSubnetId,
    "quorum-percentage": 67,
    "quorum-percentage-buffer": 0,
    "pchain-height": pChainHeight,
  });
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let lastDetail = "no response";

  while (Date.now() < deadline) {
    attempt += 1;
    const remainingMs = Math.max(1, deadline - Date.now());
    const response = await fetchImpl(`${baseUrl}/aggregate-signatures`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: requestBody,
      signal: AbortSignal.timeout(remainingMs),
    });
    let body;
    try {
      body = await response.json();
    } catch {
      body = {};
    }
    if (response.ok) {
      const raw = body["signed-message"];
      const signedMessageHex =
        typeof raw === "string" && raw.startsWith("0x") ? raw : `0x${raw ?? ""}`;
      if (
        !isHex(signedMessageHex) ||
        signedMessageHex.length <= 2 ||
        signedMessageHex.length % 2 !== 0
      ) {
        throw new Error("Local signature aggregator returned an invalid signed-message hex value.");
      }
      return signedMessageHex;
    }

    lastDetail = `HTTP ${response.status}: ${body.error ?? "unknown error"}`;
    const waitingForStakeConnection =
      response.status >= 500 && /failed to connect to a threshold of stake/i.test(lastDetail);
    if (!waitingForStakeConnection) {
      throw new Error(`Local signature aggregator returned ${lastDetail}`);
    }
    const delayMs = Math.min(retryIntervalMs, Math.max(0, deadline - Date.now()));
    if (delayMs <= 0) break;
    onRetry?.({ attempt, delayMs, detail: lastDetail });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(
    `Local signature aggregator could not connect to 67% validator stake within ${timeoutMs} ms ` +
      `(last result: ${lastDetail}).`,
  );
}
