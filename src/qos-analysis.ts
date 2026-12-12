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
  totalSize: z.unknown().optional(),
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
  nonZeroBlocks: id.nullable().optional(),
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

export async function getAccountAnalysis(client: SolidFireClient, includeEfficiency = false) {
  const [volumes, rawStructure] = await Promise.all([
    activeVolumes(client),
    client.call<unknown>("GetClusterStructure"),
  ]);
  const accountRecords = parseResponse(z.object({
    accounts: z.array(z.object({ accountID: id, username: z.string().nullable().optional() })),
  }), rawStructure, "GetClusterStructure").accounts;
  const names = new Map<number, string | null>();
  for (const account of accountRecords) {
    if (names.has(account.accountID)) {
      throw new Error(`GetClusterStructure returned duplicate account ID ${account.accountID}.`);
    }
    names.set(account.accountID, account.username || null);
  }
  const accounts = new Map<number, {
    accountID: number; volumeCount: number; minimumIOPS: number;
    provisionedBytes: bigint; missingSizeCount: number;
  }>();
  for (const volume of volumes) {
    let account = accounts.get(volume.accountID);
    if (!account) {
      account = { accountID: volume.accountID, volumeCount: 0, minimumIOPS: 0, provisionedBytes: 0n, missingSizeCount: 0 };
      accounts.set(volume.accountID, account);
    }
    account.volumeCount++;
    account.minimumIOPS += volume.qos.minIOPS;
    if (!Number.isFinite(account.minimumIOPS) || account.minimumIOPS > Number.MAX_SAFE_INTEGER) {
      throw new Error(`Account ${volume.accountID} minimum IOPS total exceeds the safe numeric range.`);
    }
    if (volume.totalSize == null) account.missingSizeCount++;
    else {
      const size = z.number().int().nonnegative().safe().safeParse(volume.totalSize);
      if (!size.success) throw new Error(`Volume ${volume.volumeID} has an invalid or unsafe totalSize.`);
      account.provisionedBytes += BigInt(size.data);
    }
  }
  const results = [];
  for (const account of [...accounts.values()].sort((a, b) => a.accountID - b.accountID)) {
    const efficiency = includeEfficiency
      ? parseResponse(z.object({
        compression: z.number().finite(),
        deduplication: z.number().finite(),
        thinProvisioning: z.number().finite(),
        timestamp: z.string(),
        missingVolumes: z.array(id),
      }), await client.call<unknown>("GetAccountEfficiency", { accountID: account.accountID }), "GetAccountEfficiency")
      : null;
    results.push({
      accountID: account.accountID,
      accountName: names.get(account.accountID) ?? null,
      volumeCount: account.volumeCount,
      minimumIOPS: account.minimumIOPS,
      provisionedBytes: account.missingSizeCount ? null : account.provisionedBytes.toString(),
      missingSizeCount: account.missingSizeCount,
      minimumIOPSPerGiB: account.missingSizeCount || account.provisionedBytes === 0n
        ? null : account.minimumIOPS / (Number(account.provisionedBytes) / 2 ** 30),
      efficiency,
    });
  }
  return {
    generatedAt: new Date().toISOString(),
    scope: "active volumes, including virtual volumes, grouped by account ID",
    accounts: results,
    warnings: [
      "API calls are not an atomic snapshot; only accounts with active volumes are included.",
      "An account name may be unavailable if the account was not returned by GetClusterStructure.",
      "Minimum IOPS are current effective volume settings, including custom QoS, not historical guarantees.",
      "Efficiency data, when requested, covers all account volumes and is collected after garbage collection; inspect its timestamp and missingVolumes.",
      "Differences in IOPS density or efficiency are not proof of waste or a recommendation to change QoS.",
    ],
  };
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
  const [volumes, rawNodes, rawCapacity] = await Promise.all([
    activeVolumes(client),
    client.call<unknown>("ListAllNodes"),
    client.call<unknown>("GetClusterCapacity"),
  ]);
  const capacity = parseResponse(z.object({
    clusterCapacity: z.object({
      maxIOPS: z.number().int().nonnegative().safe().nullable().optional(),
      timestamp: z.string().optional(),
    }),
  }), rawCapacity, "GetClusterCapacity").clusterCapacity;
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
  if ([minimumIOPS, maximumIOPS].some((value) => !Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER)) {
    throw new Error("QoS IOPS totals exceed the safe numeric range.");
  }
  const warnings = [...limitations];
  if (unknownRoles.length) warnings.push("Some active node roles are unknown; N-1 capacity cannot be estimated.");
  if (missingRatings.length) warnings.push("Some active storage nodes lack a positive configuredIops rating; N-1 capacity cannot be estimated.");
  if (nodesResult.pendingActiveNodes.length || maintenanceNodes.length) {
    warnings.push("Pending-active or maintenance nodes make N-1 capacity uncertain.");
  }
  if (storageNodes.length < 2) warnings.push("N-1 capacity is not applicable with fewer than two active storage nodes.");
  if (!capacity.maxIOPS) warnings.push("The cluster maximum IOPS estimate is missing or zero; its comparison is unavailable.");
  warnings.push("Cluster maximum IOPS is an estimate, not guaranteed capacity; a ratio does not predict actual performance or reductions.");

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
    clusterMaximum: {
      estimatedIOPS: capacity.maxIOPS ?? null,
      sampleTimestamp: capacity.timestamp ?? null,
      minimumPercentOfEstimate: capacity.maxIOPS ? minimumIOPS / capacity.maxIOPS * 100 : null,
      overcommitted: capacity.maxIOPS ? minimumIOPS > capacity.maxIOPS : null,
    },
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
  const summarize = (items: Volume[]) => items.reduce((result, volume) => {
    result.volumeCount++;
    result.minIOPS += volume.qos.minIOPS;
    result.maxIOPS += volume.qos.maxIOPS;
    result.burstIOPS += volume.qos.burstIOPS;
    if ([result.minIOPS, result.maxIOPS, result.burstIOPS].some((value) => !Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER)) {
      throw new Error("QoS IOPS totals exceed the safe numeric range.");
    }
    return result;
  }, { volumeCount: 0, minIOPS: 0, maxIOPS: 0, burstIOPS: 0 });
  const total = summarize(volumes);
  const percentage = (part: number, whole: number) => whole === 0 ? null : part / whole * 100;
  const group = (items: Volume[]) => {
    const sums = summarize(items);
    return {
      ...sums,
      volumePercent: percentage(sums.volumeCount, total.volumeCount),
      minIOPSPercent: percentage(sums.minIOPS, total.minIOPS),
      maxIOPSPercent: percentage(sums.maxIOPS, total.maxIOPS),
      burstIOPSPercent: percentage(sums.burstIOPS, total.burstIOPS),
    };
  };
  const custom = group(volumes.filter((volume) => volume.qosPolicyID === null));
  const policyAssigned = group(volumes.filter((volume) => volume.qosPolicyID != null));
  const unknown = group(volumes.filter((volume) => volume.qosPolicyID === undefined));
  const shareDifference = (share: number | null) =>
    share === null || custom.volumePercent === null ? null : share - custom.volumePercent;
  return {
    generatedAt: new Date().toISOString(),
    policies: allPolicies.map((policy) => ({
      qosPolicyID: policy.qosPolicyID,
      name: policy.name,
      qos: policy.qos,
      activeVolumeCount: volumes.filter((volume) => volume.qosPolicyID === policy.qosPolicyID).length,
      reportedVolumeCount: policy.volumeIDs.length,
    })),
    customVolumeCount: custom.volumeCount,
    unknownPolicyVolumeCount: unknown.volumeCount,
    assignmentSummary: {
      scope: "active volumes, including virtual volumes",
      total, custom, policyAssigned, unknown,
      customShareMinusVolumeSharePercentagePoints: {
        minIOPS: shareDifference(custom.minIOPSPercent),
        maxIOPS: shareDifference(custom.maxIOPSPercent),
        burstIOPS: shareDifference(custom.burstIOPSPercent),
      },
    },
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
      "Percentages use all active volumes or their total configured IOPS as the denominator, including unknown assignments.",
      "Configured max and burst sums are not reservations, current demand, or proof of simultaneous bursts; disproportionate shares warrant context, not automatic changes.",
      "Policy-assigned means a policy ID was reported, not that it was verified against the policy list.",
    ],
  };
}

function workloadContext(attributes: Record<string, unknown> | undefined) {
  const fields: Record<string, string> = {};
  for (const key of ["docker-name", "fstype", "namespace", "pvc", "pvcName", "pvcNamespace", "pv_name", "pvc_name", "pvc_namespace", "k8s_cluster_id"]) {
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
    kubernetesIndicated: tridentPlatform?.trim().toLowerCase() === "kubernetes"
      || ["pv_name", "pvc_name", "pvc_namespace"].every((key) => !!fields[key]?.trim()),
    tridentMalformed,
  };
}

export async function getCsiAnalysis(client: SolidFireClient) {
  const volumes = await activeVolumes(client);
  const csiVolumes = volumes.filter((volume) => workloadContext(volume.attributes).kubernetesIndicated);
  const otherTaggedVolumeCount = volumes.filter((volume) =>
    !workloadContext(volume.attributes).kubernetesIndicated
      && volume.attributes != null && Object.keys(volume.attributes).length > 0).length;
  const names = new Map<number, string | null>();
  let startAccountID = 0;
  while (csiVolumes.length) {
    const accounts = parseResponse(z.object({
      accounts: z.array(z.object({ accountID: id, username: z.string().nullable().optional() })),
    }), await client.call<unknown>("ListAccounts", {
      startAccountID, limit: pageSize, includeStorageContainers: true,
    }), "ListAccounts").accounts;
    if (!accounts.length) break;
    for (const account of accounts) {
      if (account.accountID < startAccountID) throw new Error("ListAccounts returned duplicate or out-of-order account IDs.");
      names.set(account.accountID, account.username || null);
      startAccountID = account.accountID + 1;
      if (!Number.isSafeInteger(startAccountID)) throw new Error("ListAccounts returned an account ID that cannot be paginated safely.");
    }
  }
  const stats = new Map<number, z.infer<typeof statSchema>>();
  for (let offset = 0; offset < csiVolumes.length; offset += pageSize) {
    const volumeIDs = csiVolumes.slice(offset, offset + pageSize).map((volume) => volume.volumeID);
    const result = parseResponse(z.object({ volumeStats: z.array(statSchema) }),
      await client.call<unknown>("ListVolumeStats", { volumeIDs, includeVirtualVolumes: true }), "ListVolumeStats");
    for (const sample of result.volumeStats) {
      if (!volumeIDs.includes(sample.volumeID) || stats.has(sample.volumeID)) {
        throw new Error(`ListVolumeStats returned an unexpected or duplicate volume ID ${sample.volumeID}.`);
      }
      stats.set(sample.volumeID, sample);
    }
  }

  type Group = {
    clusterID: string | null; namespace: string | null; accountID: number | null;
    volumeCount: number; provisionedBytes: bigint; missingSizeCount: number;
    nonZeroBytes: bigint; missingNonZeroCount: number;
    minIOPS: number; maxIOPS: number; burstIOPS: number;
    actualIOPS: number; missingIOPSCount: number; missingTimestampCount: number; sampleTimestamps: string[];
  };
  const clusters = new Map<string, Group>();
  const namespaces = new Map<string, Group>();
  const accountGroups = new Map<string, Group>();
  const groups = new Map<string, Group>();
  let conflictingNamespaces = 0;
  const add = (map: Map<string, Group>, clusterID: string | null, namespace: string | null,
    accountID: number | null, volume: Volume) => {
    const key = JSON.stringify([clusterID, namespace, accountID]);
    let group = map.get(key);
    if (!group) {
      group = { clusterID, namespace, accountID, volumeCount: 0, provisionedBytes: 0n, missingSizeCount: 0,
        nonZeroBytes: 0n, missingNonZeroCount: 0, minIOPS: 0, maxIOPS: 0, burstIOPS: 0,
        actualIOPS: 0, missingIOPSCount: 0, missingTimestampCount: 0, sampleTimestamps: [] };
      map.set(key, group);
    }
    group.volumeCount++;
    if (volume.totalSize == null) group.missingSizeCount++;
    else {
      const size = z.number().int().nonnegative().safe().safeParse(volume.totalSize);
      if (!size.success) throw new Error(`Volume ${volume.volumeID} has an invalid or unsafe totalSize.`);
      group.provisionedBytes += BigInt(size.data);
    }
    const sample = stats.get(volume.volumeID);
    if (sample?.nonZeroBlocks == null) group.missingNonZeroCount++;
    else group.nonZeroBytes += BigInt(sample.nonZeroBlocks) * 4096n;
    if (sample?.actualIOPS == null) group.missingIOPSCount++;
    else group.actualIOPS += sample.actualIOPS;
    if (sample?.timestamp) group.sampleTimestamps.push(sample.timestamp);
    else group.missingTimestampCount++;
    group.minIOPS += volume.qos.minIOPS;
    group.maxIOPS += volume.qos.maxIOPS;
    group.burstIOPS += volume.qos.burstIOPS;
    if ([group.actualIOPS, group.minIOPS, group.maxIOPS, group.burstIOPS]
      .some((value) => !Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER)) {
      throw new Error("CSI IOPS totals exceed the safe numeric range.");
    }
  };
  for (const volume of csiVolumes) {
    const fields = workloadContext(volume.attributes).recognizedAttributes;
    const clusterID = fields.k8s_cluster_id?.trim() || null;
    const namespaceValues = [...new Set([fields.pvc_namespace, fields.pvcNamespace, fields.namespace]
      .map((value) => value?.trim()).filter((value): value is string => !!value))];
    if (namespaceValues.length > 1) conflictingNamespaces++;
    const namespace = namespaceValues.length === 1 ? namespaceValues[0]! : null;
    add(clusters, clusterID, null, null, volume);
    add(namespaces, clusterID, namespace, null, volume);
    add(accountGroups, clusterID, null, volume.accountID, volume);
    add(groups, clusterID, namespace, volume.accountID, volume);
  }
  const results = (groups: Map<string, Group>) => [...groups.values()].map((group) => {
    const timestamps = group.sampleTimestamps.sort();
    return {
      clusterID: group.clusterID, namespace: group.namespace, accountID: group.accountID,
      accountName: group.accountID === null ? null : names.get(group.accountID) ?? null,
      volumeCount: group.volumeCount,
      provisionedBytes: group.missingSizeCount ? null : group.provisionedBytes.toString(),
      missingSizeCount: group.missingSizeCount,
      nonZeroBytes: group.missingNonZeroCount ? null : group.nonZeroBytes.toString(),
      missingNonZeroCount: group.missingNonZeroCount,
      configuredIOPS: { min: group.minIOPS, max: group.maxIOPS, burst: group.burstIOPS },
      sampledActualIOPS: group.missingIOPSCount ? null : group.actualIOPS,
      missingIOPSCount: group.missingIOPSCount,
      missingTimestampCount: group.missingTimestampCount,
      firstSampleTimestamp: timestamps[0] ?? null,
      lastSampleTimestamp: timestamps.at(-1) ?? null,
    };
  });
  return {
    generatedAt: new Date().toISOString(),
    scope: "active volumes with Kubernetes-indicating attributes, including virtual volumes",
    activeVolumeCount: volumes.length,
    kubernetesIndicatedVolumeCount: csiVolumes.length,
    unclassifiedVolumeCount: volumes.length - csiVolumes.length,
    otherTaggedVolumeCount,
    conflictingNamespaceVolumeCount: conflictingNamespaces,
    groups: results(groups),
    clusters: results(clusters),
    namespaces: results(namespaces),
    accounts: results(accountGroups),
    warnings: [
      "Kubernetes indication requires non-empty pv_name, pvc_name and pvc_namespace attributes or Trident platform kubernetes; attributes do not prove ownership.",
      "Other tagged volumes may deserve individual inspection; unclassified volumes may include Kubernetes volumes.",
      "Missing cluster IDs and namespaces are grouped as null, not inferred; unknown cluster IDs may represent multiple clusters.",
      "Conflicting namespace attributes are grouped as unknown.",
      "API calls are not atomic; sample timestamps can differ and summed IOPS are not necessarily simultaneous or historical.",
      "Missing sizes or samples make the corresponding group total unknown.",
      "Account names may be unavailable if accounts are missing from ListAccounts.",
      "Non-zero bytes are 4 KiB blocks after garbage collection, not filesystem usage or physical consumption.",
      "Configured maximum and burst IOPS are not reservations or simultaneous demand.",
      "Deleted volumes and historical attribution are not included; quota attributes are not aggregated.",
    ],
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
  const size = volume.totalSize == null ? null : z.number().int().nonnegative().safe().safeParse(volume.totalSize);
  if (size && !size.success) throw new Error(`Volume ${volumeID} has an invalid or unsafe totalSize.`);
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
      totalSizeBytes: size?.data ?? null,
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
  server.registerTool("get_account_analysis", {
    title: "Compare account capacity and QoS commitments",
    description: "Summarize current active-volume capacity and minimum IOPS by account; optionally fetch live efficiency.",
    inputSchema: { includeEfficiency: z.boolean().default(false).describe("Fetch efficiency for each account with active volumes.") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ includeEfficiency }) => result(await getAccountAnalysis(clientFactory(), includeEfficiency)));
  server.registerTool("get_csi_analysis", {
    title: "Analyze Kubernetes CSI volumes",
    description: "Summarize likely Kubernetes active volumes by cluster ID, namespace and account using groups as the main table; mention otherTaggedVolumeCount separately for inspection.",
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async () => result(await getCsiAnalysis(clientFactory())));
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
