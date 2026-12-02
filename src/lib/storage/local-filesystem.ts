import "server-only";

import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { dataDirectory } from "../../../scripts/local-config.mjs";
import { LocalFilesystemStorage, StorageError } from "../../../platform/src/core/storage/local-filesystem";
import { PathSafetyError, validateKey } from "../../../platform/src/core/storage/path-safety";
import { signCapability, verifyCapability, type StorageCapability } from "../../../platform/src/core/storage/capabilities";
import { ApiError } from "@/lib/api/errors";
import { listApprovedRoots, resolveFileRoot, verifyApprovedRoot } from "./root-registry";
import { query } from "@/lib/db/client";
import type {
  ObjectMetadata, SignedDownloadOptions, SignedUploadOptions, StorageHealth, StorageService,
  StorageStream, UploadObjectInput, UploadObjectResult,
} from "./storage-service";

export function storageBackend(): "local" | "vercel" {
  const backend = process.env.STORAGE_BACKEND?.trim() || undefined;
  if (backend !== undefined && backend !== "local" && backend !== "vercel") {
    throw new ApiError(503, "STORAGE_CONFIGURATION_ERROR", "STORAGE_BACKEND must be local or vercel.");
  }
  // Existing configured deployments continue using Blob. A new installation
  // defaults to local, but NEVER auto-approves a filesystem directory.
  return backend ?? (process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID || process.env.VERCEL ? "vercel" : "local");
}

export function storageApiError(error: unknown): never {
  if (error instanceof ApiError) throw error;
  if (error instanceof PathSafetyError) throw new ApiError(400, "INVALID_STORAGE_PATH", "The storage path is invalid.");
  if (error instanceof StorageError) {
    const status = /QUOTA/.test(error.code) ? 409 : /SIZE|LARGE/.test(error.code) ? 413 : 503;
    throw new ApiError(status, error.code, error.message);
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") throw new ApiError(404, "FILE_CONTENT_UNAVAILABLE", "Stored file content is unavailable.");
  if (code === "EEXIST") throw new ApiError(409, "OBJECT_EXISTS", "An object already exists at this destination.");
  if (code === "ENOSPC") throw new ApiError(507, "INSUFFICIENT_STORAGE", "The storage volume is full.");
  throw new ApiError(503, "LOCAL_STORAGE_UNAVAILABLE", "Local storage is unavailable. Check the approved root and its permissions.");
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new ApiError(503, "STORAGE_CONFIGURATION_ERROR", "Storage limits must be positive integers.");
  return parsed;
}

/** Compatibility adapter: legacy staff documents remain in a shared namespace.
 * Customer tenancy is NOT enabled by this adapter; customer APIs must resolve
 * tenant identity from authenticated principals before using the core engine.
 */
export class LocalFilesystemStorageService implements StorageService {
  readonly engine: LocalFilesystemStorage;
  private key?: Buffer;
  private readonly namespace = "legacy";

  constructor() {
    this.engine = new LocalFilesystemStorage({
      maxFileBytes: positiveInteger(process.env.STG_MAX_FILE_BYTES, 100 * 1024 * 1024),
      authorizeRoot: async (id, write) => {
        const approved = (await listApprovedRoots()).find((root) => root.id === id);
        if (approved) {
          await verifyApprovedRoot(approved);
          this.engine.setRootPolicy(id, { enabled: approved.enabled, quotaBytes: approved.quotaBytes });
          if (write && !approved.enabled) throw new ApiError(503, "ROOT_READ_ONLY", "Writes are disabled for this storage root.");
        } else if (id !== "primary" || !process.env.STG_APPROVED_STORAGE_ROOT) {
          throw new ApiError(503, "UNKNOWN_ROOT", "Storage approval is unavailable.");
        }
      },
    });
  }

  private async placement(pathname: string, write = false): Promise<string> {
    const selected = await resolveFileRoot(pathname, write);
    if (selected.root) {
      const config = await verifyApprovedRoot(selected.root);
      const existing = this.engine.listRoots().find((root) => root.id === config.id);
      if (!existing) this.engine.addRoot(config);
      else if (existing.path !== config.path) throw new ApiError(503, "ROOT_IDENTITY_MISMATCH", "Approved root path changed; restart and reverify the service.");
      else this.engine.setRootPolicy(config.id, { enabled: config.enabled, quotaBytes: config.quotaBytes });
      if (write && !config.enabled) throw new ApiError(503, "ROOT_READ_ONLY", "Writes are disabled for this storage root.");
    } else if (!this.engine.listRoots().some((root) => root.id === selected.id)) {
      if (selected.id === "primary" && process.env.STG_APPROVED_STORAGE_ROOT) {
        this.engine.addRoot({ id: "primary", path: process.env.STG_APPROVED_STORAGE_ROOT,
          label: "Configured legacy root", enabled: true,
          quotaBytes: positiveInteger(process.env.STG_LOCAL_QUOTA_BYTES, 10 * 1024 ** 3) });
      } else throw new ApiError(503, "LOCAL_STORAGE_NOT_APPROVED", "No storage root has been approved for this object.");
    }
    return selected.id;
  }

  private signingKey(): Buffer {
    if (!this.key) {
      const directory = dataDirectory();
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const filename = join(directory, "storage-signing.key");
      try { writeFileSync(filename, randomBytes(32), { flag: "wx", mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const info = lstatSync(filename);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("Unsafe signing key file.");
      const key = readFileSync(filename);
      if (key.length !== 32) throw new Error("Invalid storage signing key.");
      this.key = key;
    }
    return this.key;
  }

  private async url(capability: StorageCapability): Promise<string> {
    await this.placement(capability.pathname, capability.method === "PUT");
    validateKey(capability.pathname);
    const token = signCapability(capability, this.signingKey());
    const path = `/api/storage/object?token=${encodeURIComponent(token)}`;
    const origin = process.env.NEXT_PUBLIC_APP_URL?.trim();
    if (!origin) return path;
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new ApiError(503, "STORAGE_CONFIGURATION_ERROR", "NEXT_PUBLIC_APP_URL must be an HTTP(S) origin.");
    }
    return new URL(path, url).href;
  }

  verify(token: string, method: string): StorageCapability { return verifyCapability(token, method, this.signingKey()); }

  async upload(input: UploadObjectInput): Promise<UploadObjectResult & { contentHash: string }> {
    try {
      const body = input.body instanceof Blob ? Readable.fromWeb(input.body.stream() as import("node:stream/web").ReadableStream) :
        input.body instanceof Uint8Array ? input.body : Readable.fromWeb(input.body as import("node:stream/web").ReadableStream);
      const sizeBytes = input.contentLength ?? (input.body instanceof Blob ? input.body.size : input.body instanceof Uint8Array ? input.body.length : NaN);
      const rootId = await this.placement(input.pathname, true);
      const stored = await this.engine.put({ rootId, namespace: this.namespace, key: input.pathname, body,
        sizeBytes, contentType: input.contentType });
      return { pathname: input.pathname, url: `local:${input.pathname}`, contentHash: stored.contentHash };
    } catch (error) { storageApiError(error); }
  }

  async downloadStream(path: string, range?: string): Promise<StorageStream> {
    try {
      const result = await this.engine.get(await this.placement(path), this.namespace, path, { range });
      return { stream: Readable.toWeb(result.stream as Readable) as ReadableStream<Uint8Array>,
        contentLength: result.contentLength, contentType: result.contentType,
        contentRange: result.contentRange, statusCode: result.statusCode };
    } catch (error) { storageApiError(error); }
  }

  async download(path: string, range?: string): Promise<Uint8Array> {
    const result = await this.downloadStream(path, range);
    if (result.statusCode === 416) { await result.stream.cancel(); throw new ApiError(416, "INVALID_RANGE", "Requested range is not satisfiable."); }
    // Only bounded metadata/signature reads should use this legacy method.
    const reader = result.stream.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.length;
        if (length > 8 * 1024 * 1024) throw new ApiError(413, "USE_STREAMING", "Use streaming downloads for large objects.");
        chunks.push(next.value);
      }
      return Buffer.concat(chunks);
    } finally { await reader.cancel(); }
  }

  async delete(path: string): Promise<void> {
    try { await this.engine.delete(await this.placement(path), this.namespace, path);
      await query("DELETE FROM storage_object_locations WHERE storage_path=$1 AND NOT EXISTS (SELECT 1 FROM files WHERE storage_path=$1)", [path]); } catch (error) { storageApiError(error); }
  }
  async copy(from: string, to: string): Promise<UploadObjectResult> {
    try {
      const source = await this.downloadStream(from);
      try { await this.upload({ pathname: to, body: source.stream, contentLength: source.contentLength ?? undefined, contentType: source.contentType ?? "application/octet-stream" }); }
      finally { await source.stream.cancel().catch(() => undefined); }
      return { pathname: to, url: `local:${to}` };
    }
    catch (error) { storageApiError(error); }
  }
  async exists(path: string): Promise<boolean> {
    try { return await this.engine.exists(await this.placement(path), this.namespace, path); } catch (error) { storageApiError(error); }
  }
  async getMetadata(path: string): Promise<ObjectMetadata> {
    try {
      const info = await this.engine.stat(await this.placement(path), this.namespace, path);
      if (!info) throw new ApiError(404, "FILE_CONTENT_UNAVAILABLE", "Stored file content is unavailable.");
      return { contentLength: info.sizeBytes, contentType: info.contentType, lastModified: new Date(info.modifiedAt) };
    } catch (error) { storageApiError(error); }
  }
  async getSignedUrl(pathname: string, options: SignedDownloadOptions): Promise<string> {
    return this.url({ version: 1, method: "GET", pathname, expiresAt: Date.now() + options.expiresInSeconds * 1000,
      filename: options.filename, disposition: options.disposition });
  }
  async getSignedUploadUrl(pathname: string, options: SignedUploadOptions): Promise<string> {
    return this.url({ version: 1, method: "PUT", pathname, expiresAt: Date.now() + options.expiresInSeconds * 1000,
      contentLength: options.contentLength, contentType: options.contentType });
  }
  async getSignedDeleteUrl(pathname: string, expiresInSeconds: number): Promise<string> {
    return this.url({ version: 1, method: "DELETE", pathname, expiresAt: Date.now() + expiresInSeconds * 1000 });
  }
  async healthCheck(): Promise<StorageHealth> {
    const started = performance.now();
    let configured = Boolean(process.env.STG_APPROVED_STORAGE_ROOT);
    try {
      const roots = await listApprovedRoots();
      configured ||= roots.length > 0;
      if (process.env.STG_APPROVED_STORAGE_ROOT && !roots.some((root) => root.id === "primary")) {
        await this.placement("health/legacy-root-health.bin");
      }
      for (const root of roots) {
        const config = await verifyApprovedRoot(root);
        if (!this.engine.listRoots().some((existing) => existing.id === config.id)) this.engine.addRoot(config);
      }
    } catch (error) {
      return { configured, reachable: false, checkedAt: new Date().toISOString(), latencyMs: Math.round(performance.now() - started),
        error: error instanceof ApiError ? error.message : "Approved storage registry is unavailable. Run database migrations and verify attached volumes.",
        errorCode: error instanceof ApiError ? error.code : "STORAGE_REGISTRY_UNAVAILABLE" };
    }
    const result = await this.engine.healthCheck();
    return { configured: result.configured, reachable: result.reachable, checkedAt: result.checkedAt,
      latencyMs: result.latencyMs, error: result.error ?? (!result.configured ? "No storage root has been approved." : null),
      errorCode: !result.configured ? "LOCAL_STORAGE_NOT_APPROVED" : result.error,
      hint: !result.configured ? "Create a dedicated private directory and explicitly set STG_APPROVED_STORAGE_ROOT, then restart." : null };
  }
  async deepHealthCheck(): Promise<StorageHealth> {
    const baseline = await this.healthCheck();
    if (!baseline.reachable) return baseline;
    const started = performance.now();
    const path = `health/${randomUUID()}.bin`;
    const steps: NonNullable<StorageHealth["deepCheck"]>["steps"] = [];
    let cleanedUp = false;
    let failed = false;
    const run = async (step: (typeof steps)[number]["step"], work: () => Promise<void>) => {
      const start = performance.now();
      try { await work(); steps.push({ step, ok: true, latencyMs: Math.round(performance.now() - start) }); }
      catch { steps.push({ step, ok: false, latencyMs: Math.round(performance.now() - start), error: "Local storage probe step failed." }); throw new Error("Probe failed."); }
    };
    try {
      await run("put", async () => { await this.upload({ pathname: path, body: Buffer.from("st-g-health"), contentType: "application/octet-stream" }); });
      await run("head", async () => { if ((await this.getMetadata(path)).contentLength !== 11) throw new Error("Size mismatch."); });
      await run("get", async () => { if (Buffer.from(await this.download(path)).toString() !== "st-g-health") throw new Error("Content mismatch."); });
      await run("delete", async () => { await this.delete(path); cleanedUp = true; });
    } catch { failed = true; }
    finally {
      if (!cleanedUp) {
        try { await this.delete(path); cleanedUp = true; } catch { /* Report failed cleanup; never hide it. */ }
      }
    }
    return { ...baseline, reachable: !failed && cleanedUp, latencyMs: Math.round(performance.now() - started),
      errorCode: failed ? "LOCAL_STORAGE_PROBE_FAILED" : null, error: failed ? "Local storage round-trip failed." : null,
      deepCheck: { ok: !failed && cleanedUp, pathname: path, steps, cleanedUp } };
  }
}
