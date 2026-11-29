import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import { SolidFireClient } from "./solidfire-client.js";

const id = z.number().int().nonnegative().safe();
const iops = z.number().nonnegative().finite();
const qosSchema = z.object({
  minIOPS: iops,
  maxIOPS: iops,
  burstIOPS: iops,
  burstTime: iops.optional(),
});
const volumeSchema = z.object({
  volumeID: id,
  accountID: id,
  name: z.string(),
  status: z.string(),
  qos: qosSchema,
  qosPolicyID: id.nullable().optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
});
const policySchema = z.object({
  qosPolicyID: id,
  name: z.string(),
  qos: qosSchema,
  volumeIDs: z.array(id),
});
const nodeSchema = z.object({
  nodeID: id,
  role: z.string().nullable().optional(),
  maintenanceMode: z.string().nullable().optional(),
  platformInfo: z.object({
    nodeType: z.string().nullable().optional(),
    configuredIops: iops.nullable().optional(),
  }).nullable().optional(),
});
const statSchema = z.object({
  volumeID: id,
  timestamp: z.string().optional(),
  samplePeriodMSec: iops.optional(),
  actualIOPS: iops.optional(),
  normalizedIOPS: iops.optional(),
  averageIOPSize: iops.optional(),
  latencyUSec: iops.optional(),
  throttle: iops.optional(),
  burstIOPSCredit: iops.optional(),
});

type Volume = z.infer<typeof volumeSchema>;
type Policy = z.infer<typeof policySchema>;
const pageSize = 25;

function parseResponse<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${method} returned an unexpected response shape: ${parsed.error.message}`);
  }
  return parsed.data;
}

async function activeVolumes(client: SolidFireClient): Promise<Volume[]> {
  const volumes: Volume[] = [];
  let startVolumeID = 0;
  for (;;) {
    const raw = await client.call<unknown>("ListActiveVolumes", {
      startVolumeID,
      limit: pageSize,
      includeVirtualVolumes: true,
    });
    const page = parseResponse(z.object({ volumes: z.array(volumeSchema) }), raw, "ListActiveVolumes").volumes;
    if (page.length === 0) return volumes;
    for (const volume of page) {
      if (volume.volumeID < startVolumeID) {
        throw new Error("ListActiveVolumes returned duplicate or out-of-order volume IDs.");
      }
      volumes.push(volume);
      startVolumeID = volume.volumeID + 1;
      if (!Number.isSafeInteger(startVolumeID)) {
        throw new Error("ListActiveVolumes returned a volume ID that cannot be paginated safely.");
      }
    }
  }
}

async function policies(client: SolidFireClient): Promise<Policy[]> {
  return parseResponse(
    z.object({ qosPolicies: z.array(policySchema) }),
    await client.call<unknown>("ListQoSPolicies"),
    "ListQoSPolicies",
  ).qosPolicies;
}

const limitations = [
  "Results are read-only and API calls are not an atomic cluster snapshot.",
  "QoS limits alone do not establish workload requirements or historical usage.",
];

export async function getQoSAnalysis(client: SolidFireClient) {
  const [volumes, rawNodes] = await Promise.all([
    activeVolumes(client),
    client.call<unknown>("ListAllNodes"),
  ]);
  const nodesResult = parseResponse(z.object({
    nodes: z.array(nodeSchema),
    pendingActiveNodes: z.array(z.unknown()),
  }), rawNodes, "ListAllNodes");
  const storageNodes = nodesResult.nodes.filter((node) => node.role === "Storage");
  const unknownRoles = nodesResult.nodes.filter((node) => node.role == null);
  const missingRatings = storageNodes.filter(
    (node) => node.platformInfo?.configuredIops == null || node.platformInfo.configuredIops <= 0,
  );
  const maintenanceNodes = storageNodes.filter(
    (node) => node.maintenanceMode != null && node.maintenanceMode !== "Disabled",
  );
  const minimumIOPS = volumes.reduce((sum, volume) => sum + volume.qos.minIOPS, 0);
  const maximumIOPS = volumes.reduce((sum, volume) => sum + volume.qos.maxIOPS, 0);
  const warnings = [...limitations];
  if (unknownRoles.length) warnings.push("Some active node roles are unknown; N-1 capacity cannot be estimated.");
  if (missingRatings.length) warnings.push("Some active storage nodes lack a positive configuredIops rating; N-1 capacity cannot be estimated.");
  if (nodesResult.pendingActiveNodes.length || maintenanceNodes.length) {
    warnings.push("Pending-active or maintenance nodes make N-1 capacity uncertain.");
  }
  if (storageNodes.length < 2) warnings.push("N-1 capacity is not applicable with fewer than two active storage nodes.");

  const canEstimate = storageNodes.length >= 2 && unknownRoles.length === 0
    && missingRatings.length === 0 && maintenanceNodes.length === 0
    && nodesResult.pendingActiveNodes.length === 0;
  const ratings = storageNodes.map((node) => node.platformInfo?.configuredIops ?? 0);
  const totalRatedIOPS = storageNodes.length && !unknownRoles.length && !missingRatings.length
    ? ratings.reduce((sum, rating) => sum + rating, 0) : null;
  const nMinusOneIOPS = canEstimate && totalRatedIOPS !== null ? totalRatedIOPS - Math.max(...ratings) : null;
  const customVolumes = volumes.filter((volume) => volume.qosPolicyID === null).length;
  const unknownPolicyVolumes = volumes.filter((volume) => volume.qosPolicyID === undefined).length;
  if (unknownPolicyVolumes) warnings.push("Some volumes did not report a QoS policy ID; their policy association is unknown.");
  if (customVolumes) warnings.push("Custom QoS can be intentional; review consistency with workload requirements.");
  warnings.push("N-1 is a rated-capacity estimate, not a guarantee of placement, health, or performance.");

  return {
    generatedAt: new Date().toISOString(),
    scope: "all active volumes, including virtual volumes",
    volumeCount: volumes.length,
    minimumIOPS,
    maximumIOPS,
    policyAssociations: {
      custom: customVolumes,
      policy: volumes.length - customVolumes - unknownPolicyVolumes,
      unknown: unknownPolicyVolumes,
    },
    nodes: storageNodes.map((node) => ({
      nodeID: node.nodeID,
      nodeType: node.platformInfo?.nodeType ?? null,
      configuredIops: node.platformInfo?.configuredIops ?? null,
      maintenanceMode: node.maintenanceMode ?? null,
    })),
    nMinusOne: {
      totalRatedIOPS,
      estimatedIOPS: nMinusOneIOPS,
      minimumHeadroomIOPS: nMinusOneIOPS === null ? null : nMinusOneIOPS - minimumIOPS,
      status: nMinusOneIOPS === null ? "unknown"
        : minimumIOPS > nMinusOneIOPS ? "overcommitted"
          : minimumIOPS === nMinusOneIOPS ? "at_limit" : "within_estimate",
    },
    recommendations: nMinusOneIOPS === null
      ? ["Verify node health and ratings before assessing N-1 headroom."]
      : minimumIOPS >= nMinusOneIOPS
        ? ["Review minimum commitments and workload requirements: there is no estimated N-1 headroom. Do not change QoS without workload history and owner review."]
        : ["Monitor minimum commitments and node health; estimated headroom does not guarantee performance."],
    warnings,
  };
}

function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(a, b) * 0.1;
}

export async function getQoSPolicyAnalysis(client: SolidFireClient) {
  const [allPolicies, volumes] = await Promise.all([policies(client), activeVolumes(client)]);
  const matches: Array<{ policyIDs: number[]; kind: string }> = [];
  for (let i = 0; i < allPolicies.length; i++) {
    for (let j = i + 1; j < allPolicies.length; j++) {
      const a = allPolicies[i]!;
      const b = allPolicies[j]!;
      if (a.qos.minIOPS !== b.qos.minIOPS) continue;
      if (a.qos.maxIOPS === b.qos.maxIOPS && a.qos.burstIOPS === b.qos.burstIOPS
          && a.qos.burstTime === b.qos.burstTime) {
        matches.push({ policyIDs: [a.qosPolicyID, b.qosPolicyID], kind: "identical_limits" });
      } else if (nearlyEqual(a.qos.maxIOPS, b.qos.maxIOPS)
          && nearlyEqual(a.qos.burstIOPS, b.qos.burstIOPS)
          && a.qos.burstTime === b.qos.burstTime) {
        matches.push({ policyIDs: [a.qosPolicyID, b.qosPolicyID], kind: "same_minimum_within_10_percent" });
      }
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    policies: allPolicies.map((policy) => ({
      qosPolicyID: policy.qosPolicyID,
      name: policy.name,
      qos: policy.qos,
      activeVolumeCount: volumes.filter((volume) => volume.qosPolicyID === policy.qosPolicyID).length,
      reportedVolumeCount: policy.volumeIDs.length,
    })),
    customVolumeCount: volumes.filter((volume) => volume.qosPolicyID === null).length,
    unknownPolicyVolumeCount: volumes.filter((volume) => volume.qosPolicyID === undefined).length,
    reviewPairs: matches,
    recommendations: allPolicies.length === 0
      ? ["No policies are configured. Consider whether shared policies would simplify administration; custom QoS may be intentional."]
      : matches.length
        ? ["Review similar policies with workload owners before consolidating them."]
        : ["Review policy assignments against workload requirements; no similar limit pairs were identified."],
    warnings: [
      ...limitations,
      "Similar policies and custom QoS may be intentional; review them with workload owners.",
      "Similarity compares min, max, burst and burst time, not QoS curves; 10% is a review heuristic.",
      "Reported policy volume counts may include volumes outside the active-volume scope.",
    ],
  };
}

function workloadContext(attributes: Record<string, unknown> | undefined) {
  const fields: Record<string, string> = {};
  for (const key of ["docker-name", "fstype", "namespace", "pvc", "pvcName", "pvcNamespace"]) {
    if (typeof attributes?.[key] === "string") fields[key] = attributes[key];
  }
  let tridentPlatform: string | null = null;
  let tridentMalformed = false;
  if (typeof attributes?.trident === "string") {
    try {
      const parsed: unknown = JSON.parse(attributes.trident);
      const trident = z.object({ platform: z.string().optional() }).safeParse(parsed);
      if (trident.success) tridentPlatform = trident.data.platform ?? null;
      else tridentMalformed = true;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      tridentMalformed = true;
    }
  }
  return {
    recognizedAttributes: fields,
    tridentPlatform,
    kubernetesIndicated: tridentPlatform?.toLowerCase() === "kubernetes",
    tridentMalformed,
  };
}

export async function getVolumeQoSAnalysis(client: SolidFireClient, volumeID: number) {
  const [rawVolumes, allPolicies, rawStats] = await Promise.all([
    client.call<unknown>("ListVolumes", { volumeIDs: [volumeID], includeVirtualVolumes: true }),
    policies(client),
    client.call<unknown>("ListVolumeStats", { volumeIDs: [volumeID], includeVirtualVolumes: true }),
  ]);
  const found = parseResponse(z.object({ volumes: z.array(volumeSchema) }), rawVolumes, "ListVolumes").volumes;
  const stats = parseResponse(z.object({ volumeStats: z.array(statSchema) }), rawStats, "ListVolumeStats").volumeStats;
  const volume = found.find((item) => item.volumeID === volumeID);
  if (!volume) throw new Error(`Volume ${volumeID} was not returned by ListVolumes.`);
  const policy = allPolicies.find((item) => item.qosPolicyID === volume.qosPolicyID);
  const sample = stats.find((item) => item.volumeID === volumeID);
  const warnings = [
    ...limitations,
    "Statistics are a point-in-time sample, not evidence of peak or long-term usage.",
    "Volume names and attributes do not establish workload priority or performance requirements.",
  ];
  if (!sample) warnings.push("No statistics were returned for this volume.");
  if (volume.qosPolicyID === undefined) warnings.push("The volume did not report a QoS policy ID.");
  else if (volume.qosPolicyID !== null && !policy) warnings.push("The referenced QoS policy was not returned.");
  const context = workloadContext(volume.attributes);
  if (context.tridentMalformed) warnings.push("The Trident attribute could not be interpreted.");
  return {
    generatedAt: new Date().toISOString(),
    volume: {
      volumeID: volume.volumeID,
      accountID: volume.accountID,
      name: volume.name,
      status: volume.status,
      qos: volume.qos,
      qosPolicyID: volume.qosPolicyID ?? null,
      policyAssociation: volume.qosPolicyID === undefined ? "unknown" : volume.qosPolicyID === null ? "custom" : "policy",
      policy: policy ? { qosPolicyID: policy.qosPolicyID, name: policy.name, qos: policy.qos } : null,
      workloadContext: context,
    },
    stats: sample ?? null,
    warnings,
  };
}

export function registerQoSTools(server: McpServer, clientFactory: () => SolidFireClient): void {
  const result = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  });
  server.registerTool("get_qos_analysis", {
    title: "Analyze cluster QoS commitments",
    description: "Summarize active volume QoS and estimate N-1 rated capacity when node ratings are available.",
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async () => result(await getQoSAnalysis(clientFactory())));
  server.registerTool("get_qos_policy_analysis", {
    title: "Analyze QoS policies",
    description: "Summarize policy usage and flag similar limits for review.",
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async () => result(await getQoSPolicyAnalysis(clientFactory())));
  server.registerTool("get_volume_qos_analysis", {
    title: "Analyze volume QoS",
    description: "Show a volume's QoS, policy, selected workload attributes and current statistics.",
    inputSchema: { volumeID: id },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ volumeID }) => result(await getVolumeQoSAnalysis(clientFactory(), volumeID)));
}
