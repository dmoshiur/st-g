import { constants, createWriteStream, lstatSync } from "node:fs";
import { link, mkdir, open, readdir, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { assertInsideRoot, canonicalRoot, resolveWithinRoot, validateNamespace } from "./path-safety.ts";
import type {
  GetObjectOptions, ListEntry, ListOptions, ObjectMetadata, PutObjectInput, PutObjectResult,
  QuotaProvider, StorageAdapter, StorageHealth, StorageRootConfig, StorageStream, StorageUsage,
} from "./types.ts";

export class StorageError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = "StorageError"; }
}

interface Root { config: StorageRootConfig; dev: number; ino: number; }

/** Strict single-range parsing; invalid and unsatisfiable ranges return 416. */
export function parseRange(range: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix); end = size - 1;
  } else {
    start = Number(match[1]); end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return null;
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

/**
 * Reference local adapter for the existing Node server. All mutations serialize
 * within this instance, including quota checks and publication. Run ONE storage
 * process per approved root; a clustered writer needs DB-backed reservations.
 * Root/tenant ACLs must deny filesystem writes by untrusted local accounts.
 * Native handle-relative Windows operations remain a separate implementation.
 */
export class LocalFilesystemStorage implements StorageAdapter {
  private readonly roots = new Map<string, Root>();
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: { maxFileBytes?: number; quotas?: QuotaProvider; authorizeRoot?: (rootId: string, write: boolean) => Promise<void> } = {}) {}

  addRoot(config: StorageRootConfig): void {
    validateNamespace(config.id);
    if (this.roots.has(config.id)) throw new StorageError("ROOT_EXISTS", "Root is already approved.");
    if (config.quotaBytes !== null && (!Number.isSafeInteger(config.quotaBytes) || config.quotaBytes < 0)) {
      throw new StorageError("INVALID_QUOTA", "Quota must be a non-negative safe integer.");
    }
    const path = canonicalRoot(config.path);
    for (const { config: existing } of this.roots.values()) {
      const a = relative(existing.path, path); const b = relative(path, existing.path);
      if (a === "" || (a !== ".." && !a.startsWith(`..${sep}`) && !isAbsolute(a)) || (b !== ".." && !b.startsWith(`..${sep}`) && !isAbsolute(b))) {
        throw new StorageError("OVERLAPPING_ROOT", "Storage roots must not overlap.");
      }
    }
    const info = lstatSync(path);
    this.roots.set(config.id, { config: { ...config, path }, dev: info.dev, ino: info.ino });
  }

  /** Policy changes preserve the original directory/device fingerprint. */
  setRootPolicy(id: string, patch: { enabled: boolean; quotaBytes: number | null }): void {
    const root = this.roots.get(id);
    if (!root) throw new StorageError("UNKNOWN_ROOT", "Unknown root.");
    if (patch.quotaBytes !== null && (!Number.isSafeInteger(patch.quotaBytes) || patch.quotaBytes < 0)) throw new StorageError("INVALID_QUOTA", "Invalid root quota.");
    root.config.enabled = patch.enabled; root.config.quotaBytes = patch.quotaBytes;
  }

  private async authorize(id: string, write: boolean): Promise<void> { await this.options.authorizeRoot?.(id, write); }

  removeRoot(id: string): void { this.roots.delete(id); }
  listRoots(): StorageRootConfig[] { return [...this.roots.values()].map(({ config }) => ({ ...config })); }

  private root(id: string, write = false): Root {
    const root = this.roots.get(id);
    if (!root) throw new StorageError("UNKNOWN_ROOT", "Storage root has not been approved.");
    let info;
    try { info = lstatSync(root.config.path); } catch { throw new StorageError("VOLUME_OFFLINE", "Storage root is disconnected."); }
    if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== root.dev || info.ino !== root.ino) {
      throw new StorageError("VOLUME_CHANGED", "Storage identity changed; administrator reapproval is required.");
    }
    if (write && !root.config.enabled) throw new StorageError("ROOT_READ_ONLY", "Writes are disabled for this root.");
    return root;
  }

  private path(id: string, namespace: string, key: string, write = false): string {
    validateNamespace(namespace);
    const root = this.root(id, write).config.path;
    return assertInsideRoot(root, resolveWithinRoot(root, `${namespace}/${key}`));
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    this.pending = result.catch(() => undefined);
    return result;
  }

  async put(input: PutObjectInput): Promise<PutObjectResult> {
    return this.exclusive(async () => {
      await this.authorize(input.rootId, true);
      const max = this.options.maxFileBytes ?? 50 * 1024 * 1024;
      if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || input.sizeBytes > max) {
        throw new StorageError("FILE_TOO_LARGE", "Invalid or excessive file size.");
      }
      const target = this.path(input.rootId, input.namespace, input.key, true);
      const root = this.root(input.rootId, true).config;
      await this.checkQuota(input.rootId, input.namespace, input.sizeBytes);
      this.path(input.rootId, input.namespace, input.key, true);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      assertInsideRoot(root.path, target);
      const temp = join(dirname(target), `.stg-upload-${randomUUID()}`);
      let written = 0;
      const hash = createHash("sha256");
      const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length;
        if (written > input.sizeBytes || written > max) { callback(new StorageError("SIZE_MISMATCH", "Upload exceeded its declared size.")); return; }
        hash.update(chunk); callback(null, chunk);
      } });
      try {
        const body = input.body instanceof Uint8Array ? Readable.from([input.body]) : input.body;
        await pipeline(body, meter, createWriteStream(temp, { flags: "wx", mode: 0o600 }));
        if (written !== input.sizeBytes) throw new StorageError("SIZE_MISMATCH", "Upload size differs from its declaration.");
        const digest = hash.digest("hex");
        if (input.contentHash && input.contentHash !== digest) throw new StorageError("HASH_MISMATCH", "Upload integrity check failed.");
        const handle = await open(temp, "r+");
        try { await handle.sync(); } finally { await handle.close(); }
        await this.authorize(input.rootId, true);
        await this.checkQuota(input.rootId, input.namespace, input.sizeBytes);
        // Revalidate after receiving the potentially long-running upload.
        if (this.path(input.rootId, input.namespace, input.key, true) !== target) throw new StorageError("VOLUME_CHANGED", "Storage approval changed during upload.");
        // Atomic no-clobber publication. Requires hard-link support (NTFS/ext4).
        // Fail rather than silently weakening atomicity on unsupported filesystems.
        await link(temp, target);
        return { rootId: input.rootId, namespace: input.namespace, key: input.key,
          absolutePath: target, sizeBytes: written, contentHash: digest, storedAt: new Date().toISOString() };
      } finally {
        // A disconnected mount can be replaced at the same pathname while a
        // stream is active. Never clean up through a changed root. Its original
        // staging file is left for explicit recovery on the original volume.
        let sameRoot = false;
        try { this.root(input.rootId); assertInsideRoot(root.path, dirname(temp)); sameRoot = true; }
        catch { /* Root identity lost: do not touch any replacement directory. */ }
        if (sameRoot) await unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      }
    });
  }

  private async checkQuota(rootId: string, namespace: string, size: number): Promise<void> {
    const usage = await this.usage(rootId);
    if (usage.quotaBytes !== null && usage.usedBytes + size > usage.quotaBytes) {
      throw new StorageError("ROOT_QUOTA_EXCEEDED", "Storage root quota exceeded.");
    }
    if (this.options.quotas) {
      const tenant = await this.options.quotas.getUsage(rootId, namespace);
      if (!Number.isSafeInteger(tenant.usedBytes) || tenant.usedBytes < 0 ||
          (tenant.quotaBytes !== null && (!Number.isSafeInteger(tenant.quotaBytes) || tenant.quotaBytes < 0))) {
        throw new StorageError("INVALID_QUOTA", "Tenant quota could not be verified.");
      }
      // Never rely on a stale caller-provided usage count. Count committed
      // bytes across this engine's approved roots while holding the writer
      // lock; external usage may make the effective count higher, never lower.
      let committed = 0;
      for (const { config } of this.roots.values()) {
        this.root(config.id);
        const path = assertInsideRoot(config.path, resolveWithinRoot(config.path, namespace));
        try { committed += (await this.totals(config.path, path)).usedBytes; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      if (tenant.quotaBytes !== null && Math.max(tenant.usedBytes, committed) + size > tenant.quotaBytes) {
        throw new StorageError("TENANT_QUOTA_EXCEEDED", "Customer quota exceeded.");
      }
    }
  }

  async get(rootId: string, namespace: string, key: string, options: GetObjectOptions = {}): Promise<StorageStream> {
    await this.authorize(rootId, false);
    const path = this.path(rootId, namespace, key);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1) throw new StorageError("NOT_FILE", "Not a regular storage object.");
      const range = options.range ? parseRange(options.range, info.size) : undefined;
      if (range === null) {
        await handle.close();
        return { stream: Readable.from([]), sizeBytes: info.size, contentType: "application/octet-stream",
          contentLength: 0, statusCode: 416, contentRange: `bytes */${info.size}`, totalSize: info.size };
      }
      return { stream: handle.createReadStream(range ? { start: range.start, end: range.end } : {}),
        sizeBytes: info.size, contentType: "application/octet-stream", contentLength: range ? range.end - range.start + 1 : info.size,
        statusCode: range ? 206 : 200, ...(range ? { contentRange: `bytes ${range.start}-${range.end}/${info.size}` } : {}) };
    } catch (error) { await handle.close(); throw error; }
  }

  async stat(rootId: string, namespace: string, key: string): Promise<ObjectMetadata | null> {
    await this.authorize(rootId, false);
    const path = this.path(rootId, namespace, key);
    try {
      const info = await stat(path);
      if (!info.isFile()) return null;
      return { rootId, namespace, key, sizeBytes: info.size, contentType: "application/octet-stream", contentHash: null,
        storedAt: info.birthtime.toISOString(), modifiedAt: info.mtime.toISOString() };
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }

  async exists(rootId: string, namespace: string, key: string): Promise<boolean> { return (await this.stat(rootId, namespace, key)) !== null; }

  async delete(rootId: string, namespace: string, key: string): Promise<boolean> {
    return this.exclusive(async () => {
      await this.authorize(rootId, true);
      const path = this.path(rootId, namespace, key, true);
      try { await unlink(path); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    });
  }

  async copy(rootId: string, namespace: string, from: string, to: string): Promise<void> {
    // Reading through get() keeps all file/symlink checks; put() handles limits,
    // quota, atomic publication and cleanup. The input object remains immutable.
    const source = await this.get(rootId, namespace, from);
    try { await this.put({ rootId, namespace, key: to, body: source.stream, sizeBytes: source.sizeBytes, contentType: source.contentType }); }
    finally { (source.stream as Readable).destroy(); }
  }

  async move(rootId: string, namespace: string, from: string, to: string): Promise<void> {
    await this.exclusive(async () => {
      await this.authorize(rootId, true);
      const source = this.path(rootId, namespace, from, true);
      const dest = this.path(rootId, namespace, to, true);
      if (source === dest) return;
      const info = await stat(source);
      if (!info.isFile()) throw new StorageError("NOT_FILE", "Move accepts files only.");
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await link(source, dest); // fails if destination exists; never clobber
      try { await unlink(source); } catch (error) { await unlink(dest); throw error; }
    });
  }

  async createFolder(rootId: string, namespace: string, key: string): Promise<void> {
    await this.exclusive(async () => { await this.authorize(rootId, true); await mkdir(this.path(rootId, namespace, key, true), { recursive: true, mode: 0o700 }); });
  }

  async deleteFolder(rootId: string, namespace: string, key: string): Promise<void> {
    // Only empty folders. Recursive deletion is deliberately not offered.
    await this.exclusive(async () => { await this.authorize(rootId, true); await rmdir(this.path(rootId, namespace, key, true)); });
  }

  private async scan(root: string, directory: string, recursive: boolean, limit: number, entries: ListEntry[]): Promise<void> {
    const names = await readdir(directory, { withFileTypes: true });
    for (const entry of names) {
      if (entries.length >= limit) return;
      if (entry.name.startsWith(".stg-")) continue;
      const path = assertInsideRoot(root, join(directory, entry.name));
      const info = await stat(path);
      if (!info.isFile() && !info.isDirectory()) throw new StorageError("UNSAFE_ENTRY", "Unsupported filesystem entry.");
      entries.push({ key: relative(root, path).split("\\").join("/"), sizeBytes: info.isFile() ? info.size : 0,
        modifiedAt: info.mtime.toISOString(), isDirectory: info.isDirectory() });
      if (recursive && info.isDirectory()) await this.scan(root, path, true, limit, entries);
    }
  }

  async list(rootId: string, namespace: string, options: ListOptions = {}): Promise<ListEntry[]> {
    await this.authorize(rootId, false);
    validateNamespace(namespace);
    const root = this.root(rootId).config.path;
    const tenant = assertInsideRoot(root, resolveWithinRoot(root, namespace));
    const directory = options.prefix ? this.path(rootId, namespace, options.prefix) : tenant;
    const limit = options.limit ?? 1000;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new StorageError("INVALID_LIMIT", "List limit must be 1–10000.");
    const entries: ListEntry[] = [];
    try { await this.scan(tenant, directory, options.recursive ?? false, limit, entries); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return entries;
  }

  private async totals(root: string, directory: string): Promise<{ usedBytes: number; fileCount: number }> {
    let usedBytes = 0; let fileCount = 0;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".stg-")) continue;
      const path = assertInsideRoot(root, join(directory, entry.name));
      const info = await stat(path);
      if (info.isDirectory()) {
        const nested = await this.totals(root, path);
        usedBytes += nested.usedBytes; fileCount += nested.fileCount;
      } else if (info.isFile()) { usedBytes += info.size; fileCount++; }
      else throw new StorageError("UNSAFE_ENTRY", "Unsupported filesystem entry.");
      if (!Number.isSafeInteger(usedBytes)) throw new StorageError("INVALID_USAGE", "Storage usage exceeds supported precision.");
    }
    return { usedBytes, fileCount };
  }

  async usage(rootId: string): Promise<StorageUsage> {
    await this.authorize(rootId, false);
    const root = this.root(rootId).config;
    return { rootId, quotaBytes: root.quotaBytes, ...await this.totals(root.path, root.path) };
  }

  async healthCheck(): Promise<StorageHealth> {
    const start = performance.now();
    const roots: StorageHealth["roots"] = [];
    let error: string | null = null;
    for (const { config } of this.roots.values()) {
      try {
        const usage = await this.usage(config.id);
        // A non-mutating check cannot prove effective ACL write permission.
        roots.push({ ...config, exists: true, writable: null, usage });
      } catch (cause) {
        error = cause instanceof StorageError ? cause.code : "ROOT_UNAVAILABLE";
        roots.push({ ...config, exists: false, writable: false, usage: null });
      }
    }
    return { configured: roots.length > 0, reachable: roots.length > 0 && !error, roots,
      latencyMs: Math.round(performance.now() - start), checkedAt: new Date().toISOString(), error };
  }
}
