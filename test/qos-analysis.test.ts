import assert from "node:assert/strict";
import test from "node:test";

import {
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
  assert.deepEqual(result.policyAssociations, { custom: 1, policy: 1, unknown: 0 });
  assert.deepEqual(result.nMinusOne, {
    totalRatedIOPS: 6000, estimatedIOPS: 3000, minimumHeadroomIOPS: 2800, status: "within_estimate",
  });
});

test("cluster analysis flags overcommit and does not invent missing or single-node N-1 capacity", async () => {
  async function analyze(nodes: object[], pendingActiveNodes: object[] = []) {
    return getQoSAnalysis(clientWith(async (_endpoint, body) => {
      if (body.method === "ListAllNodes") return reply({ nodes, pendingActiveNodes });
      return reply({ volumes: body.params.startVolumeID === 0 ? [volume(1)] : [] });
    }));
  }
  const over = await analyze([node(1, 50), node(2, 75)]);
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
      : reply({ volumes: [volume(1)] }),
  );
  await assert.rejects(() => getQoSAnalysis(client), /duplicate or out-of-order/);
  const malformed = clientWith(async (_endpoint, body) =>
    body.method === "ListAllNodes"
      ? reply({ nodes: [], pendingActiveNodes: [] })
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
  assert.deepEqual(result.reviewPairs, [
    { policyIDs: [1, 2], kind: "identical_limits" },
    { policyIDs: [1, 3], kind: "same_minimum_within_10_percent" },
    { policyIDs: [2, 3], kind: "same_minimum_within_10_percent" },
  ]);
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
