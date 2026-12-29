import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import * as z from "zod/v4";

export const positiveID = z.number().int().positive();
export const backupFormat = z.enum(["native", "uncompressed"]);
export const terminalStatus = z.enum(["succeeded", "failed"]);

const recordSchema = z.strictObject({
  id: z.uuid(),
  clusterID: z.string().min(1),
  volumeID: positiveID,
  nodeID: positiveID,
  sizeBytes: positiveID,
  format: backupFormat,
  endpoint: z.string().min(1),
  bucket: z.string().min(1),
  prefix: z.string().min(1),
  handle: positiveID.optional(),
  key: z.string().min(1).optional(),
  terminal: terminalStatus.optional(),
}).refine((r) => (r.handle === undefined) === (r.key === undefined) &&
  (r.terminal === undefined || r.handle !== undefined));

const journalSchema = z.strictObject({ version: z.literal(1), records: z.array(recordSchema) });
export type BackupRecord = z.infer<typeof recordSchema>;
export type TerminalStatus = z.infer<typeof terminalStatus>;

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export class BackupStateBusy extends Error {}

export class BackupState {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
  }

  async #ensureDirectory() {
    await mkdir(this.#directory, { mode: 0o700 }).catch((error: unknown) => {
      if (!hasCode(error, "EEXIST")) throw error;
    });
    const stat = await lstat(this.#directory);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
      throw new Error("Backup state directory must be private and owned by the operator.");
    }
  }

  async read(): Promise<BackupRecord[]> {
    await this.#ensureDirectory();
    const path = join(this.#directory, "jobs.json");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
    if (!file) return [];
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 16 * 1_048_576 ||
          (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
        throw new Error("Invalid backup journal.");
      }
      return journalSchema.parse(JSON.parse(await file.readFile("utf8"))).records;
    } finally {
      await file.close();
    }
  }

  async #save(records: BackupRecord[]): Promise<void> {
    const path = join(this.#directory, `jobs-${randomUUID()}.tmp`);
    const file = await open(path, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify({ version: 1, records }));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path, join(this.#directory, "jobs.json"));
      if (process.platform !== "win32") {
        const dir = await open(this.#directory, "r");
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      }
    } finally {
      await unlink(path).catch((error: unknown) => {
        if (!hasCode(error, "ENOENT")) throw error;
      });
    }
  }

  async locked<T>(run: (records: BackupRecord[], save: () => Promise<void>) => Promise<T>): Promise<T> {
    await this.#ensureDirectory();
    const path = join(this.#directory, "submit.lock");
    const lock = await open(path, "wx", 0o600).catch((error: unknown) => {
      if (hasCode(error, "EEXIST")) throw new BackupStateBusy();
      throw error;
    });
    try {
      await lock.writeFile(`${process.pid}\n`);
      const records = await this.read();
      return await run(records, () => this.#save(records));
    } finally {
      try {
        await lock.close().catch(() => undefined);
      } finally {
        // A cleanup error must not turn an accepted RPC into a reported refusal.
        await unlink(path).catch(() => undefined);
      }
    }
  }
}
