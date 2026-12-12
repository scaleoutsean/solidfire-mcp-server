import assert from "node:assert/strict";
import test from "node:test";

import {
  getAccountAnalysis,
  getCsiAnalysis,
  getQoSAnalysis,
  getQoSPolicyAnalysis,
  getVolumeQoSAnalysis,
} from "../src/qos-analysis.js";
import { SolidFireClient, type JsonRpcSender } from "../src/solidfire-client.js";

const config = {
  clusterHost: "cluster.example.test",
  clusterPort: 443,
  nodePort: 442,
  username: "fixture-user",
  password: "fixture-password",
  apiVersion: "12.5",
  rejectUnauthorized: true,
  requestTimeoutMs: 5_000,
};
const qos = { minIOPS: 100, maxIOPS: 1000, burstIOPS: 1500, burstTime: 60 };
const volume = (volumeID: number, extra: object = {}) => ({
  volumeID, accountID: 1, name: `volume-${volumeID}`, status: "active",
  qos, qosPolicyID: null, attributes: {}, ...extra,
});
const node = (nodeID: number, rating?: number) => ({
  nodeID, role: "Storage", maintenanceMode: "Disabled",
  platformInfo: { nodeType: "test", ...(rating === undefined ? {} : { configuredIops: rating }) },
});
function clientWith(sender: JsonRpcSender) {
  return new SolidFireClient(config, sender);
}
function reply(result: unknown) {
  return { id: 1, result };
}

test("cluster analysis paginates active volumes and estimates mixed-node N-1 headroom", async () => {
  const starts: number[] = [];
  const client = clientWith(async (_endpoint, body) => {
    if (body.method === "GetClusterCapacity") {
      return reply({ clusterCapacity: { maxIOPS: 150, timestamp: "2026-01-01T00:00:00Z" } });
    }
    if (body.method === "ListAllNodes") {
      return reply({ nodes: [node(1, 1000), node(2, 2000), node(3, 3000)], pendingActiveNodes: [] });
    }
    assert.equal(body.method, "ListActiveVolumes");
    assert.equal(body.params.includeVirtualVolumes, true);
    const start = Number(body.params.startVolumeID);
    starts.push(start);
    return reply({ volumes: start === 0 ? [volume(1), volume(4, { qosPolicyID: 2 })] : [] });
  });
  const result = await getQoSAnalysis(client);
  assert.deepEqual(starts, [0, 5]);
  assert.equal(result.minimumIOPS, 200);
  assert.equal(result.maximumIOPS, 2000);
  assert.deepEqual(result.clusterMaximum, {
    estimatedIOPS: 150, sampleTimestamp: "2026-01-01T00:00:00Z",
    minimumPercentOfEstimate: 200 / 150 * 100, overcommitted: true,
  });
  assert.deepEqual(result.policyAssociations, { custom: 1, policy: 1, unknown: 0 });
  assert.deepEqual(result.nMinusOne, {
    totalRatedIOPS: 6000, estimatedIOPS: 3000, minimumHeadroomIOPS: 2800, status: "within_estimate",
  });
});

test("account analysis totals effective minimums and capacity without inventing missing sizes", async () => {
  const client = clientWith(async (_endpoint, body) => {
    if (body.method === "GetClusterStructure") {
      return reply({ accounts: [{ accountID: 1, username: "production", initiatorSecret: "secret" }] });
    }
    if (body.method === "GetAccountEfficiency") {
      return reply({ compression: 2, deduplication: 1, thinProvisioning: 3, missingVolumes: [7], timestamp: "2026-01-01T00:00:00Z" });
    }
    return reply({ volumes: body.params.startVolumeID === 0 ? [
      volume(1, { accountID: 1, totalSize: 2 ** 30, qos: { ...qos, minIOPS: 50 } }),
      volume(2, { accountID: 1, totalSize: 2 ** 30, qos: { ...qos, minIOPS: 150 }, qosPolicyID: 2 }),
      volume(7, { accountID: 2 }),
    ] : [] });
  });
  const result = await getAccountAnalysis(client, true);
  assert.equal(result.accounts[0]?.accountName, "production");
  assert.equal(result.accounts[1]?.accountName, null);
  assert.match(result.warnings.join(" "), /name may be unavailable/);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.equal(result.accounts[0]?.minimumIOPS, 200);
  assert.equal(result.accounts[0]?.provisionedBytes, "2147483648");
  assert.equal(result.accounts[0]?.minimumIOPSPerGiB, 100);
  assert.deepEqual(result.accounts[0]?.efficiency?.missingVolumes, [7]);
  assert.equal(result.accounts[1]?.provisionedBytes, null);
  assert.equal(result.accounts[1]?.minimumIOPSPerGiB, null);
  assert.equal(result.accounts[1]?.missingSizeCount, 1);
});

test("account analysis preserves large totals and rejects unsafe volume sizes", async () => {
  const large = 2 ** 52;
  const client = clientWith(async (_endpoint, body) => body.method === "GetClusterStructure"
    ? reply({ accounts: [{ accountID: 1, username: "large" }] })
    : reply({ volumes: body.params.startVolumeID === 0
      ? [volume(1, { totalSize: large }), volume(2, { totalSize: large })] : [] }));
  const result = await getAccountAnalysis(client);
  assert.equal(result.accounts[0]?.provisionedBytes, "9007199254740992");
  assert.equal(result.accounts[0]?.efficiency, null);
  const invalid = clientWith(async (_endpoint, body) => body.method === "GetClusterStructure"
    ? reply({ accounts: [] })
    : reply({ volumes: body.params.startVolumeID === 0
      ? [volume(1, { totalSize: Number.MAX_SAFE_INTEGER + 1 })] : [] }));
  await assert.rejects(() => getAccountAnalysis(invalid), /invalid or unsafe totalSize/);
});

test("account analysis surfaces invalid or duplicate account records", async () => {
  for (const accounts of [[{ accountID: 1, username: "one" }, { accountID: 1, username: "two" }], "invalid"]) {
    const client = clientWith(async (_endpoint, body) => body.method === "GetClusterStructure"
      ? reply({ accounts }) : reply({ volumes: [] }));
    await assert.rejects(() => getAccountAnalysis(client), /GetClusterStructure returned/);
  }
});

test("cluster analysis flags overcommit and does not invent missing or single-node N-1 capacity", async () => {
  async function analyze(nodes: object[], pendingActiveNodes: object[] = []) {
    return getQoSAnalysis(clientWith(async (_endpoint, body) => {
      if (body.method === "ListAllNodes") return reply({ nodes, pendingActiveNodes });
      if (body.method === "GetClusterCapacity") return reply({ clusterCapacity: { maxIOPS: 0 } });
      return reply({ volumes: body.params.startVolumeID === 0 ? [volume(1)] : [] });
    }));
  }
  const over = await analyze([node(1, 50), node(2, 75)]);
  assert.equal(over.clusterMaximum.minimumPercentOfEstimate, null);
  assert.equal(over.clusterMaximum.overcommitted, null);
  assert.equal(over.nMinusOne.status, "overcommitted");
  assert.equal(over.nMinusOne.minimumHeadroomIOPS, -50);
  const atLimit = await analyze([node(1, 100), node(2, 200)]);
  assert.equal(atLimit.nMinusOne.status, "at_limit");
  for (const result of [
    await analyze([node(1, 3000)]),
    await analyze([node(1, 3000), node(2)]),
    await analyze([node(1, 3000), { nodeID: 2, role: "Storage", platformInfo: { configuredIops: null } }]),
    await analyze([node(1, 3000), node(2, 3000)], [{}]),
    await analyze([node(1, 3000), { nodeID: 2, platformInfo: { configuredIops: 3000 } }]),
  ]) {
    assert.equal(result.nMinusOne.status, "unknown");
    assert.equal(result.nMinusOne.estimatedIOPS, null);
    assert.ok(result.warnings.length > 2);
  }
});

test("pagination rejects duplicate or malformed responses", async () => {
  const client = clientWith(async (_endpoint, body) =>
    body.method === "ListAllNodes"
      ? reply({ nodes: [], pendingActiveNodes: [] })
      : body.method === "GetClusterCapacity"
        ? reply({ clusterCapacity: { maxIOPS: 100 } })
      : reply({ volumes: [volume(1)] }),
  );
  await assert.rejects(() => getQoSAnalysis(client), /duplicate or out-of-order/);
  const malformed = clientWith(async (_endpoint, body) =>
    body.method === "ListAllNodes"
      ? reply({ nodes: [], pendingActiveNodes: [] })
      : body.method === "GetClusterCapacity"
        ? reply({ clusterCapacity: { maxIOPS: 100 } })
      : reply({ volumes: [{ volumeID: 1 }] }),
  );
  await assert.rejects(() => getQoSAnalysis(malformed), /unexpected response shape/);
});

test("policy analysis reports active usage and review pairs without treating custom QoS as an error", async () => {
  const client = clientWith(async (_endpoint, body) => {
    if (body.method === "ListQoSPolicies") {
      return reply({ qosPolicies: [
        { qosPolicyID: 1, name: "one", qos, volumeIDs: [1, 99] },
        { qosPolicyID: 2, name: "two", qos, volumeIDs: [] },
        { qosPolicyID: 3, name: "three", qos: { ...qos, maxIOPS: 1050 }, volumeIDs: [] },
        { qosPolicyID: 4, name: "four", qos: { ...qos, minIOPS: 200 }, volumeIDs: [] },
      ] });
    }
    return reply({ volumes: body.params.startVolumeID === 0
      ? [volume(1, { qosPolicyID: 1 }), volume(2), volume(3, { qosPolicyID: undefined })] : [] });
  });
  const result = await getQoSPolicyAnalysis(client);
  assert.equal(result.policies[0]?.activeVolumeCount, 1);
  assert.equal(result.policies[0]?.reportedVolumeCount, 2);
  assert.equal(result.customVolumeCount, 1);
  assert.equal(result.unknownPolicyVolumeCount, 1);
  assert.equal(result.assignmentSummary.custom.volumeCount, 1);
  assert.equal(result.assignmentSummary.policyAssigned.volumeCount, 1);
  assert.equal(result.assignmentSummary.unknown.volumeCount, 1);
  assert.equal(result.assignmentSummary.custom.burstIOPSPercent, 1 / 3 * 100);
  assert.deepEqual(result.reviewPairs, [
    { policyIDs: [1, 2], kind: "identical_limits" },
    { policyIDs: [1, 3], kind: "same_minimum_within_10_percent" },
    { policyIDs: [2, 3], kind: "same_minimum_within_10_percent" },
  ]);
});

test("policy assignment summary compares custom shares with volume shares", async () => {
  const client = clientWith(async (_endpoint, body) => body.method === "ListQoSPolicies"
    ? reply({ qosPolicies: [] })
    : reply({ volumes: body.params.startVolumeID === 0 ? [
      volume(1, { qos: { minIOPS: 800, maxIOPS: 900, burstIOPS: 900 } }),
      volume(2, { qosPolicyID: 1, qos: { minIOPS: 100, maxIOPS: 50, burstIOPS: 50 } }),
      volume(3, { qosPolicyID: undefined, qos: { minIOPS: 100, maxIOPS: 50, burstIOPS: 50 } }),
    ] : [] }));
  const result = await getQoSPolicyAnalysis(client);
  assert.equal(result.assignmentSummary.total.minIOPS, 1000);
  assert.equal(result.assignmentSummary.custom.minIOPSPercent, 80);
  assert.equal(result.assignmentSummary.custom.burstIOPSPercent, 90);
  assert.equal(result.assignmentSummary.unknown.minIOPSPercent, 10);
  assert.equal(result.assignmentSummary.customShareMinusVolumeSharePercentagePoints.minIOPS, 80 - 1 / 3 * 100);
});

test("policy assignment summary leaves zero-denominator shares unknown", async () => {
  const client = clientWith(async (_endpoint, body) => body.method === "ListQoSPolicies"
    ? reply({ qosPolicies: [] }) : reply({ volumes: [] }));
  const summary = (await getQoSPolicyAnalysis(client)).assignmentSummary;
  assert.equal(summary.custom.volumePercent, null);
  assert.equal(summary.custom.minIOPSPercent, null);
  assert.equal(summary.customShareMinusVolumeSharePercentagePoints.burstIOPS, null);
});

test("volume analysis includes selected Kubernetes context and a timestamped sample", async () => {
  const client = clientWith(async (_endpoint, body) => {
    if (body.method === "ListVolumes") return reply({ volumes: [volume(7, {
      qosPolicyID: 2,
      attributes: { "docker-name": "pvc-example", trident: '{"platform":"kubernetes","password":"hidden"}', password: "hidden" },
    })] });
    if (body.method === "ListQoSPolicies") return reply({ qosPolicies: [
      { qosPolicyID: 2, name: "silver", qos, volumeIDs: [7] },
    ] });
    assert.equal(body.method, "ListVolumeStats");
    assert.deepEqual(body.params.volumeIDs, [7]);
    return reply({ volumeStats: [{ volumeID: 7, timestamp: "2026-01-01T00:00:00Z", normalizedIOPS: 42, samplePeriodMSec: 500 }] });
  });
  const result = await getVolumeQoSAnalysis(client, 7);
  assert.equal(result.volume.policy?.name, "silver");
  assert.equal(result.volume.workloadContext.kubernetesIndicated, true);
  assert.deepEqual(result.volume.workloadContext.recognizedAttributes, { "docker-name": "pvc-example" });
  assert.equal(result.stats?.normalizedIOPS, 42);
  assert.equal(result.stats?.samplePeriodMSec, 500);
  assert.ok(!JSON.stringify(result).includes("hidden"));
  assert.ok(result.warnings.some((warning) => warning.includes("point-in-time")));
});

test("volume analysis warns about missing stats, policy and malformed Trident metadata", async () => {
  const client = clientWith(async (_endpoint, body) => {
    if (body.method === "ListVolumes") return reply({ volumes: [volume(7, {
      qosPolicyID: 9, attributes: { trident: "not-json" },
    })] });
    if (body.method === "ListQoSPolicies") return reply({ qosPolicies: [] });
    return reply({ volumeStats: [] });
  });
  const result = await getVolumeQoSAnalysis(client, 7);
  assert.equal(result.stats, null);
  assert.equal(result.volume.policy, null);
  assert.equal(result.volume.workloadContext.tridentMalformed, true);
  assert.ok(result.warnings.some((warning) => warning.includes("No statistics")));
  assert.ok(result.warnings.some((warning) => warning.includes("referenced QoS policy")));
});

test("CSI analysis groups attributed active volumes and preserves missing data", async () => {
  const client = clientWith(async (_endpoint, body) => {
    if (body.method === "ListAccounts") return reply({ accounts: body.params.startAccountID === 0 ? [
      { accountID: 1, username: "csi" }, { accountID: 2, username: "other" },
    ] : [] });
    if (body.method === "ListActiveVolumes") return reply({ volumes: body.params.startVolumeID === 0 ? [
      volume(1, { totalSize: 2 ** 30, attributes: { k8s_cluster_id: "one", pvc_namespace: "demo", pvc_name: "a", pv_name: "pv-a" } }),
      volume(2, { totalSize: 2 ** 30, attributes: { k8s_cluster_id: "one", pvc_namespace: "demo", pvc_name: "b", pv_name: "pv-b" } }),
      volume(3, { accountID: 2, attributes: { pvc_namespace: "demo", trident: '{"platform":"kubernetes"}' } }),
      volume(4, { totalSize: 2 ** 30, attributes: { k8s_cluster_id: "two", pvc_namespace: "demo", pvc_name: "c", pv_name: "pv-c", namespace: "different" } }),
      volume(5, { totalSize: 2 ** 30 }),
      volume(6, { attributes: { veeam: "metadata" } }),
      volume(7, { attributes: { pvc_namespace: "demo", pvc_name: "partial" } }),
      volume(8, { attributes: { pv_name: "pv", pvc_name: " ", pvc_namespace: "demo" } }),
      volume(9, { attributes: { k8s_cluster_id: "one" } }),
      volume(10, { attributes: { trident: "malformed" } }),
    ] : [] });
    assert.equal(body.method, "ListVolumeStats");
    assert.deepEqual(body.params.volumeIDs, [1, 2, 3, 4]);
    return reply({ volumeStats: [
      { volumeID: 1, timestamp: "2026-01-01T00:00:00Z", actualIOPS: 10, nonZeroBlocks: 2 },
      { volumeID: 2, timestamp: "2026-01-01T00:00:01Z", actualIOPS: 20, nonZeroBlocks: 3 },
      { volumeID: 4, actualIOPS: 0, nonZeroBlocks: 0 },
    ] });
  });
  const result = await getCsiAnalysis(client);
  assert.equal(result.activeVolumeCount, 10);
  assert.equal(result.kubernetesIndicatedVolumeCount, 4);
  assert.equal(result.unclassifiedVolumeCount, 6);
  assert.equal(result.otherTaggedVolumeCount, 5);
  assert.equal(result.conflictingNamespaceVolumeCount, 1);
  assert.equal(result.groups.find((group) => group.clusterID === "one" && group.namespace === "demo")?.accountName, "csi");
  const demo = result.namespaces.find((group) => group.clusterID === "one" && group.namespace === "demo")!;
  assert.equal(demo.volumeCount, 2);
  assert.equal(demo.provisionedBytes, "2147483648");
  assert.equal(demo.nonZeroBytes, "20480");
  assert.equal(demo.sampledActualIOPS, 30);
  assert.deepEqual(demo.configuredIOPS, { min: 200, max: 2000, burst: 3000 });
  assert.equal(demo.firstSampleTimestamp, "2026-01-01T00:00:00Z");
  assert.equal(demo.lastSampleTimestamp, "2026-01-01T00:00:01Z");
  const unknown = result.namespaces.find((group) => group.clusterID === null)!;
  assert.equal(unknown.namespace, "demo");
  assert.equal(unknown.provisionedBytes, null);
  assert.equal(unknown.nonZeroBytes, null);
  assert.equal(unknown.sampledActualIOPS, null);
  assert.equal(unknown.missingIOPSCount, 1);
  assert.equal(result.namespaces.find((group) => group.clusterID === "two")?.namespace, null);
  assert.equal(result.namespaces.find((group) => group.clusterID === "two")?.missingTimestampCount, 1);
  assert.equal(result.accounts.find((group) => group.accountID === 2)?.accountName, "other");
});

test("CSI analysis rejects unexpected statistics and recognizes injected PVC attributes", async () => {
  const client = clientWith(async (_endpoint, body) => {
    if (body.method === "ListAccounts") return reply({ accounts: [] });
    if (body.method === "ListActiveVolumes") return reply({ volumes: body.params.startVolumeID === 0
      ? [volume(1, { attributes: { pvc_namespace: "demo", pvc_name: "pvc", pv_name: "pv" } })] : [] });
    return reply({ volumeStats: [{ volumeID: 9 }] });
  });
  await assert.rejects(() => getCsiAnalysis(client), /unexpected or duplicate volume ID/);
  const contextClient = clientWith(async (_endpoint, body) => {
    if (body.method === "ListVolumes") return reply({ volumes: [volume(1, { attributes: { pvc_namespace: "demo", pvc_name: "pvc", pv_name: "pv" } })] });
    if (body.method === "ListQoSPolicies") return reply({ qosPolicies: [] });
    return reply({ volumeStats: [] });
  });
  const result = await getVolumeQoSAnalysis(contextClient, 1);
  assert.equal(result.volume.workloadContext.kubernetesIndicated, true);
  assert.deepEqual(result.volume.workloadContext.recognizedAttributes, { pv_name: "pv", pvc_name: "pvc", pvc_namespace: "demo" });
});
