import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import type { ListObjectsV2CommandInput, ListObjectsV2CommandOutput } from "@aws-sdk/client-s3";

export interface BackupTarget {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export type PrefixState = "empty" | "occupied" | "unverified";
export type CheckPrefix = (target: BackupTarget, prefix: string, namedRun: boolean, signal?: AbortSignal) => Promise<PrefixState>;
export const runSuffixPattern = /^[A-Za-z0-9-]{1,64}$/;
const elementRoots = new Set(["segments", "native", "uncompressed"]);

export function validRunSuffix(value: string): boolean {
  return runSuffixPattern.test(value) && !elementRoots.has(value.toLowerCase());
}

export const checkS3Prefix: CheckPrefix = async (target, prefix, namedRun, signal) => {
  const client = new S3Client({
    endpoint: target.endpoint,
    region: target.region,
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: target.accessKeyId, secretAccessKey: target.secretAccessKey },
  });
  const timeout = AbortSignal.timeout(10_000);
  const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await inspectS3Prefix(prefix, namedRun, (args) =>
      client.send(new ListObjectsV2Command({ Bucket: target.bucket, ...args }), { abortSignal }));
  } catch {
    return "unverified";
  } finally {
    client.destroy();
  }
};

type ListPrefix = (args: Omit<ListObjectsV2CommandInput, "Bucket">) => Promise<Omit<ListObjectsV2CommandOutput, "$metadata">>;

export async function inspectS3Prefix(prefix: string, namedRun: boolean, list: ListPrefix): Promise<PrefixState> {
  const root = prefix.replace(/\/$/, "");
  const children = new Set<string>();
  const markers = new Set<string>();
  let token: string | undefined;
  let hasDirectory = false;
  // Delimit at each volume/run root so large segment sets do not need to be enumerated.
  for (let page = 0; page < 16; page++) {
    const result: Omit<ListObjectsV2CommandOutput, "$metadata"> = await list({
      Prefix: root,
      Delimiter: "/",
      ...(token ? { ContinuationToken: token } : {}),
    });
    if (result.Prefix !== root || typeof result.IsTruncated !== "boolean") return "unverified";
    if (result.Contents?.some((object) => object.Key === root)) return "occupied";
    if (result.Contents?.some((object) => !object.Key?.startsWith(root))) return "unverified";
    if (result.CommonPrefixes?.some((entry) => !entry.Prefix?.startsWith(root))) return "unverified";
    if (result.CommonPrefixes?.some((entry) => entry.Prefix === `${root}/`) ||
      result.Contents?.some((object) => object.Key?.startsWith(`${root}/`))) {
      if (namedRun) return "occupied";
      hasDirectory = true;
    }
    if (!result.IsTruncated) break;
    if (!result.NextContinuationToken || token === result.NextContinuationToken || page === 15) return "unverified";
    token = result.NextContinuationToken;
  }
  if (!hasDirectory) return "empty";
  token = undefined;
  const directory = `${root}/`;
  for (let page = 0; page < 16; page++) {
    const result: Omit<ListObjectsV2CommandOutput, "$metadata"> = await list({
      Prefix: directory,
      Delimiter: "/",
      ...(token ? { ContinuationToken: token } : {}),
    });
    if (result.Prefix !== directory || typeof result.IsTruncated !== "boolean") return "unverified";
    for (const object of result.Contents ?? []) {
      if (!object.Key?.startsWith(directory)) return "unverified";
      const name = object.Key.slice(directory.length);
      if (name === "" || /^SF(?:Manifest|BackupStartRecord)\./.test(name)) return "occupied";
      if (object.Size !== 0 || !validRunSuffix(name)) return "unverified";
      markers.add(name);
    }
    for (const entry of result.CommonPrefixes ?? []) {
      if (!entry.Prefix?.startsWith(directory) || !entry.Prefix.endsWith("/")) return "unverified";
      const name = entry.Prefix.slice(directory.length, -1);
      if (elementRoots.has(name.toLowerCase())) return "occupied";
      if (!validRunSuffix(name)) return "unverified";
      children.add(name);
    }
    if (!result.IsTruncated) return [...children].every((name) => markers.has(name)) ? "empty" : "unverified";
    if (!result.NextContinuationToken || token === result.NextContinuationToken) return "unverified";
    token = result.NextContinuationToken;
  }
  return "unverified";
}
