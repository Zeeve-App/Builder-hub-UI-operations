import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveLatestProductionUi } from "../lib/builder-hub-ui.mjs";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SHARED_RESOURCES_ROOT = resolve(
  PROJECT_ROOT,
  process.env.SHARED_RESOURCES_DIR?.trim() || "../shared-resources",
);

test("resolver selects the newest successful Production deployment and immutable files", async () => {
  const failedCommit = "a".repeat(40);
  const successfulCommit = "b".repeat(40);
  const artifactBytes = readFileSync(join(SHARED_RESOURCES_ROOT, "artifacts", "ValidatorMessages.json"));
  const validatorManagerArtifactBytes = readFileSync(
    join(SHARED_RESOURCES_ROOT, "artifacts", "ValidatorManager.json"),
  );
  const proxyAdminArtifactBytes = readFileSync(join(SHARED_RESOURCES_ROOT, "artifacts", "ProxyAdmin.json"));
  const step5ComponentSource = `
    import ValidatorMessagesABI from '@/contracts/icm-contracts/compiled/ValidatorMessages.json';
    import { deployValidatorManager as sdkDeployValidatorManager } from '@avalanche-sdk/interchain/validator-manager';
    walletClient.deployContract({ bytecode: ValidatorMessagesABI.bytecode.object });
    sdkDeployValidatorManager(walletClient, chainClient, {
      icmInitializable: ICMInitializable.Allowed,
      validatorMessagesAddress: validatorMessagesLibAddress,
    });
  `;
  const step6ComponentSource = `
    import ProxyAdminABI from '@/contracts/openzeppelin-4.9/compiled/ProxyAdmin.json';
    const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
    const GENESIS_PROXY_ADDRESS = '0xfacade0000000000000000000000000000000000';
    const info = await getSubnetInfo(subnetId);
    const contractAddress = info.l1ValidatorManagerDetails?.contractAddress;
    await chainPublicClient.getStorageAt({ address: proxyAddress, slot: ADMIN_SLOT });
    await chainPublicClient.readContract({ functionName: 'getProxyImplementation' });
    await walletClient.writeContract({
      functionName: 'upgrade',
      args: [proxyAddress, desiredImplementation],
    });
  `;
  const step7ComponentSource = `
    import ValidatorManagerABI from '@/contracts/icm-contracts/compiled/ValidatorManager.json';
    import { CB58ToHex } from '@avalanche-sdk/client/utils';
    import { initializeValidatorManager } from '@avalanche-sdk/interchain/validator-manager';
    const vmcData = useVMCAddress(subnetId);
    const [churnPeriodSeconds] = useState('0');
    const [maximumChurnPercentage] = useState('20');
    const subnetIDHex = CB58ToHex(subnetId || '');
    const settings = {
      admin: formattedAdmin,
      subnetID: formattedSubnetId,
      churnPeriodSeconds: BigInt(churnPeriodSeconds),
      maximumChurnPercentage: Number(maximumChurnPercentage),
    };
    initializeValidatorManager(walletClient, chainPublicClient!, {
      address: managerAddress,
      settings,
    });
  `;
  const step8ComponentSource = `
    import ValidatorManagerABI from '@/contracts/icm-contracts/compiled/ValidatorManager.json';
    import { extractSubnetToL1ConversionDataFromPChainTx, initializeValidatorSet } from '@avalanche-sdk/interchain/validator-manager';
    import { packWarpIntoAccessList } from '@avalanche-sdk/interchain/warp';
    const extracted = await extractSubnetToL1ConversionDataFromPChainTx({
      pChainRpcUrl: getPChainRpcUrl(isTestnet),
    });
    const conversionTx = subnetInfo.l1ConversionTransactionHash;
    const manager = subnetInfo.l1ValidatorManagerDetails?.contractAddress;
    chainPublicClient.readContract({ functionName: 'isValidatorSetInitialized' });
    aggregateSignature({
      message: data.unsignedMessageHex,
      justification: data.justificationHex,
      signingSubnetId: data.signingSubnetId,
    });
    initializeValidatorSet(walletClient, chainPublicClient, {
      contractAddress: conversionResult.managerAddress,
      aggregateSignatures: async () => add0x(L1ConversionSignature),
    });
    const privateKeyCommand = 'cast send $CONTRACT $CALLDATA --access-list $ACCESS_LIST --gas-limit 2000000';
  `;
  const chainkitHookSource = `
    const aggregateSignature = async ({ message, justification, signingSubnetId, quorumPercentage = 67 }) => {
      const signatureAggregatorRequest = { message, quorumPercentage };
      signatureAggregatorRequest.justification = justification;
      signatureAggregatorRequest.signingSubnetId = signingSubnetId;
      return sdk.data.signatureAggregator.aggregate({ signatureAggregatorRequest });
    };
  `;

  const fetchImpl = async (url) => {
    if (url.includes("/deployments?")) {
      return Response.json([
        {
          id: 2,
          sha: failedCommit,
          environment: "Production",
          created_at: "2026-01-02T00:00:00Z",
        },
        {
          id: 1,
          sha: successfulCommit,
          environment: "Production",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);
    }
    if (url.includes("/deployments/2/statuses")) {
      return Response.json([{ state: "failure", created_at: "2026-01-02T00:01:00Z" }]);
    }
    if (url.includes("/deployments/1/statuses")) {
      return Response.json([
        {
          state: "success",
          created_at: "2026-01-01T00:01:00Z",
          environment_url: "https://production.example",
        },
      ]);
    }
    assert.match(url, new RegExp(successfulCommit));
    if (url.includes("ValidatorMessages.json")) return new Response(artifactBytes);
    if (url.includes("ValidatorManager.json")) {
      return new Response(validatorManagerArtifactBytes);
    }
    if (url.includes("ProxyAdmin.json")) return new Response(proxyAdminArtifactBytes);
    if (url.includes("versions.json")) {
      return Response.json({ "ava-labs/icm-services": "c".repeat(40) });
    }
    if (url.includes("package.json")) {
      return Response.json({
        dependencies: {
          "@avalanche-sdk/interchain": "^9.0.0",
          "@avalanche-sdk/client": "^8.0.0",
        },
      });
    }
    if (url.includes("yarn.lock")) {
      return new Response(
        '"@avalanche-sdk/interchain@^9.0.0":\n  version "9.0.1"\n\n' +
          '"@avalanche-sdk/client@^8.0.0":\n  version "8.0.2"\n',
      );
    }
    if (url.includes("DeployValidatorManager.tsx")) return new Response(step5ComponentSource);
    if (url.includes("ProxySetup.tsx")) return new Response(step6ComponentSource);
    if (url.includes("Initialize.tsx")) return new Response(step7ComponentSource);
    if (url.includes("InitValidatorSet.tsx")) return new Response(step8ComponentSource);
    if (url.includes("useAvalancheSDKChainkit.ts")) return new Response(chainkitHookSource);
    return new Response("not found", { status: 404 });
  };

  const snapshot = await resolveLatestProductionUi({ fetchImpl });
  assert.equal(snapshot.provenance.selection.commit, successfulCommit);
  assert.equal(snapshot.provenance.selection.deploymentId, 1);
  assert.equal(snapshot.provenance.sdk.resolvedVersion, "9.0.1");
  assert.equal(snapshot.provenance.clientSdk.resolvedVersion, "8.0.2");
  assert.equal(snapshot.provenance.versions.icmServicesCommit, "c".repeat(40));
  assert.equal(
    snapshot.provenance.uiFlow.genesisProxyAddress,
    "0xfacade0000000000000000000000000000000000",
  );
  assert.ok(snapshot.provenance.proxyAdmin.fileSha256);
  assert.ok(snapshot.provenance.validatorManager.fileSha256);
  assert.equal(snapshot.provenance.uiFlow.initializeDefaults.maximumChurnPercentage, 20);
  assert.equal(snapshot.provenance.uiFlow.initializeValidatorSetDefaults.messageIndex, 0);
  assert.equal(snapshot.provenance.uiFlow.initializeValidatorSetDefaults.quorumPercentage, 67);
  assert.equal(
    snapshot.provenance.uiFlow.initializeValidatorSetDefaults.privateKeyGasLimit,
    2_000_000,
  );
  assert.ok(snapshot.provenance.uiFlow.initializeValidatorSetComponentSha256);
  assert.ok(snapshot.provenance.uiFlow.chainkitHookSha256);
});
