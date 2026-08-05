const DEFAULT_QUORUM_PERCENTAGE = 67;

function splitCsv(value) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizeAvalancheApiBaseUrl(value) {
  const trimmed = String(value || "").trim().replace(/\/+$/, "");
  const extIndex = trimmed.indexOf("/ext/");
  return extIndex === -1 ? trimmed : trimmed.slice(0, extIndex);
}

function validateUrl(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid http:// or https:// URL.`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`${name} must use http:// or https://.`);
  }
  return value.replace(/\/$/, "");
}

function validateNodeId(name, value) {
  if (typeof value !== "string" || !/^NodeID-[1-9A-HJ-NP-Za-km-z]+$/.test(value)) {
    throw new Error(`${name} must be an Avalanche NodeID.`);
  }
}

function validateHostPort(name, value) {
  try {
    const parsed = new URL(`http://${value}`);
    if (!parsed.hostname || !parsed.port) throw new Error("missing host or port");
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      throw new Error("invalid port");
    }
  } catch {
    throw new Error(`${name} must be in host:port format.`);
  }
}

function peerNodeID(peer) {
  return peer?.nodeID || peer?.id || peer?.ID || peer?.nodeId || "";
}

function peerPublicIP(peer) {
  return peer?.publicIP || peer?.PublicIP || peer?.ip || "";
}

function hostPortFromApiAndAdvertisedIp(validatorApiUrl, advertisedIp) {
  const apiUrl = new URL(validateUrl("STEP8_VALIDATOR_API_URL", validatorApiUrl));
  const advertised = new URL(`http://${advertisedIp}`);
  const isLocalApiHost = ["127.0.0.1", "localhost", "::1"].includes(apiUrl.hostname);
  const host = isLocalApiHost ? apiUrl.hostname : advertised.hostname;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${formattedHost}:${advertised.port}`;
}

async function jsonRpc(url, method, params = {}, timeoutMs = 15_000, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`${method} returned non-JSON HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  if (!response.ok) {
    throw new Error(`${method} returned HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  if (payload.error) {
    throw new Error(`${method} failed: ${payload.error.message || JSON.stringify(payload.error)}`);
  }
  return payload.result;
}

export function parseManualAggregatorPeers(value, envName = "STEP8_AGGREGATOR_MANUAL_PEERS") {
  return splitCsv(value).map((entry) => {
    const separatorIndex = entry.indexOf("@");
    if (separatorIndex <= 0 || separatorIndex === entry.length - 1) {
      throw new Error(`${envName} entries must use NodeID@host:port format.`);
    }
    const id = entry.slice(0, separatorIndex);
    const ip = entry.slice(separatorIndex + 1);
    validateNodeId(`${envName} NodeID`, id);
    validateHostPort(`${envName} host:port`, ip);
    return { id, ip, source: "manual" };
  });
}

export async function resolveAggregatorPeerFromValidatorApi(
  validatorApiUrl,
  timeoutMs = 15_000,
  fetchImpl = fetch,
) {
  const infoUrl = `${validateUrl("STEP8_VALIDATOR_API_URL", validatorApiUrl)}/ext/info`;
  const [nodeIdResult, nodeIpResult] = await Promise.all([
    jsonRpc(infoUrl, "info.getNodeID", {}, timeoutMs, fetchImpl),
    jsonRpc(infoUrl, "info.getNodeIP", {}, timeoutMs, fetchImpl),
  ]);
  const nodeID = nodeIdResult?.nodeID;
  const advertisedIp = nodeIpResult?.ip;
  validateNodeId("validator API NodeID", nodeID);
  validateHostPort("validator API advertised staking IP", advertisedIp);
  return {
    id: nodeID,
    ip: hostPortFromApiAndAdvertisedIp(validatorApiUrl, advertisedIp),
    source: "validator-api",
  };
}

export async function fetchSubnetValidators(
  pChainRpcUrl,
  signingSubnetId,
  timeoutMs = 15_000,
  fetchImpl = fetch,
) {
  const result = await jsonRpc(
    validateUrl("STEP8_P_CHAIN_RPC_URL", pChainRpcUrl),
    "platform.getCurrentValidators",
    { subnetID: signingSubnetId },
    timeoutMs,
    fetchImpl,
  );
  return (result?.validators || [])
    .map((validator) => {
      const nodeID = validator?.nodeID;
      const weight = BigInt(validator?.weight ?? 0);
      if (!nodeID || weight <= 0n) return null;
      validateNodeId("P-Chain validator NodeID", nodeID);
      return { nodeID, weight };
    })
    .filter(Boolean);
}

export async function discoverAggregatorPeers({
  pChainRpcUrl,
  avalancheApiBaseUrl,
  signingSubnetId,
  timeoutMs = 15_000,
  validators,
  fetchImpl = fetch,
}) {
  const subnetValidators =
    validators ?? (await fetchSubnetValidators(pChainRpcUrl, signingSubnetId, timeoutMs, fetchImpl));
  const validatorNodeIDs = new Set(subnetValidators.map((validator) => validator.nodeID));
  if (validatorNodeIDs.size === 0) return [];

  const infoUrl = `${normalizeAvalancheApiBaseUrl(avalancheApiBaseUrl)}/ext/info`;
  const discovered = new Map();
  const addPeer = (id, ip, source) => {
    if (!id || !ip || !validatorNodeIDs.has(id) || discovered.has(id)) return;
    try {
      validateNodeId("discovered peer NodeID", id);
      validateHostPort("discovered peer host:port", ip);
      discovered.set(id, { id, ip, source });
    } catch {
      // Ignore malformed peer entries from remote APIs.
    }
  };

  const [nodeIDResult, nodeIPResult, peersResult] = await Promise.allSettled([
    jsonRpc(infoUrl, "info.getNodeID", {}, timeoutMs, fetchImpl),
    jsonRpc(infoUrl, "info.getNodeIP", {}, timeoutMs, fetchImpl),
    jsonRpc(infoUrl, "info.peers", {}, timeoutMs, fetchImpl),
  ]);

  if (nodeIDResult.status === "fulfilled" && nodeIPResult.status === "fulfilled") {
    addPeer(nodeIDResult.value?.nodeID, nodeIPResult.value?.ip, "info-self");
  }
  if (peersResult.status === "fulfilled") {
    for (const peer of peersResult.value?.peers || []) {
      addPeer(peerNodeID(peer), peerPublicIP(peer), "info-peers");
    }
  }

  return [...discovered.values()];
}

export function mergeAggregatorPeers(...peerLists) {
  const merged = new Map();
  for (const peers of peerLists) {
    for (const peer of peers || []) {
      if (!peer?.id || !peer?.ip || merged.has(peer.id)) continue;
      merged.set(peer.id, peer);
    }
  }
  return [...merged.values()];
}

export function quorumRequiredWeight(totalWeight, quorumPercentage = DEFAULT_QUORUM_PERCENTAGE) {
  if (totalWeight <= 0n) return 0n;
  return (totalWeight * BigInt(quorumPercentage) + 99n) / 100n;
}

export function computeAggregatorPeerCoverage(
  validators,
  peers,
  quorumPercentage = DEFAULT_QUORUM_PERCENTAGE,
) {
  const validatorWeightByNodeID = new Map(validators.map((validator) => [validator.nodeID, validator.weight]));
  const totalWeight = validators.reduce((sum, validator) => sum + validator.weight, 0n);
  const reachableNodeIDs = new Set();
  let reachableWeight = 0n;
  for (const peer of peers) {
    const weight = validatorWeightByNodeID.get(peer.id);
    if (weight === undefined || reachableNodeIDs.has(peer.id)) continue;
    reachableNodeIDs.add(peer.id);
    reachableWeight += weight;
  }
  const missingValidators = validators.filter((validator) => !reachableNodeIDs.has(validator.nodeID));
  const requiredWeight = quorumRequiredWeight(totalWeight, quorumPercentage);
  return {
    quorumPercentage,
    totalWeight,
    reachableWeight,
    requiredWeight,
    hasDiscoveredQuorum: totalWeight > 0n && reachableWeight >= requiredWeight,
    validators,
    missingValidators,
  };
}

export async function selectAggregatorPeersForSubnet({
  pChainRpcUrl,
  avalancheApiBaseUrl,
  signingSubnetId,
  manualPeers = [],
  validatorApiUrl,
  autoDiscover = true,
  timeoutMs = 15_000,
  quorumPercentage = DEFAULT_QUORUM_PERCENTAGE,
  fetchImpl = fetch,
}) {
  const validators = await fetchSubnetValidators(pChainRpcUrl, signingSubnetId, timeoutMs, fetchImpl);
  const validatorApiPeers = [];
  if (validatorApiUrl) {
    validatorApiPeers.push(
      await resolveAggregatorPeerFromValidatorApi(validatorApiUrl, timeoutMs, fetchImpl),
    );
  }
  const discoveredPeers = autoDiscover
    ? await discoverAggregatorPeers({
        pChainRpcUrl,
        avalancheApiBaseUrl,
        signingSubnetId,
        timeoutMs,
        validators,
        fetchImpl,
      })
    : [];
  const peers = mergeAggregatorPeers(manualPeers, validatorApiPeers, discoveredPeers);
  const coverage = computeAggregatorPeerCoverage(validators, peers, quorumPercentage);
  return { validators, manualPeers, validatorApiPeers, discoveredPeers, peers, coverage };
}

export function aggregatorPeerSelectionLogLines(selection) {
  const { manualPeers, validatorApiPeers, discoveredPeers, peers, coverage } = selection;
  const lines = [
    `P-Chain validators in signing subnet: ${coverage.validators.length}`,
    `Required ${coverage.quorumPercentage}% quorum weight: ${coverage.requiredWeight}/${coverage.totalWeight}`,
    `Aggregator peer coverage: ${coverage.reachableWeight}/${coverage.totalWeight} weight from ${peers.length} peer(s)`,
    `Peer sources: manual=${manualPeers.length}, validator-api=${validatorApiPeers.length}, auto-discovered=${discoveredPeers.length}`,
  ];
  if (peers.length > 0) {
    lines.push(
      ...peers.map((peer) => `  ${peer.id}@${peer.ip}${peer.source ? ` (${peer.source})` : ""}`),
    );
  }
  if (coverage.missingValidators.length > 0) {
    lines.push("Validators not covered by configured/discovered peers:");
    lines.push(
      ...coverage.missingValidators.map(
        (validator) => `  ${validator.nodeID} weight=${validator.weight}`,
      ),
    );
  }
  return lines;
}
