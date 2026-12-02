/**
 * Storage adapter contract for the ST-G self-hosted platform.
 *
 * This is the platform-neutral boundary that replaces the former Vercel Blob
 * dependency. The reference implementation is `LocalFilesystemStorage`, which
 * writes bytes to administrator-approved local volumes. Alternative backends
 * (S3-compatible, network mounts, etc.) can implement the same interface and
 * be selected at runtime without changing application code.
 *
 * SECURITY MODEL:
 *  - The engine never accepts an absolute path from a caller. Every object key
 *    is resolved against a single approved storage root plus a per-tenant
 *    namespace, with strict traversal / symlink-escape protection.
 *  - Quotas and per-customer isolation are enforced at the engine level so a
 *    storage backend cannot itself be trusted to enforce them.
 */

export type StorageTier = "standard" | "archive";

export interface StorageRootConfig {
  /** Stable volume identifier (e.g. a Windows volume GUID or a generated UUID). */
  id: string;
  /** Canonical absolute directory that has been administrator-approved. */
  path: string;
  /** Human label shown in the admin UI. */
  label: string;
  /** Whether writes are currently accepted on this root. */
  enabled: boolean;
  /** Maximum bytes for the whole root; null = unlimited. */
  quotaBytes: number | null;
  /** Stable volume serial / GUID used to detect reconnection. */
  volumeId?: string | null;
}

export interface PutObjectInput {
  rootId: string;
  /** Per-tenant namespace (e.g. customer id or "admin"). Must not contain "..". */
  namespace: string;
  /** Relative object key inside the namespace. Never a client absolute path. */
  key: string;
  body: NodeJS.ReadableStream | Buffer | Uint8Array;
  contentType: string;
  sizeBytes: number;
  /** Optional precomputed integrity hash (sha256 hex). */
  contentHash?: string;
}

export interface PutObjectResult {
  rootId: string;
  namespace: string;
  key: string;
  absolutePath: string;
  sizeBytes: number;
  contentHash: string;
  storedAt: string;
}

export interface GetObjectOptions {
  /** HTTP Range header value, e.g. "bytes=0-1023". */
  range?: string;
  /** When true the caller promises to NOT expose the bytes publicly. */
  internal?: boolean;
}

export interface StorageStream {
  stream: NodeJS.ReadableStream;
  sizeBytes: number;
  contentType: string;
  /** Resolved content length after range application (<= sizeBytes). */
  contentLength: number;
  statusCode: 200 | 206 | 404 | 416;
  /** Set when statusCode is 206. */
  contentRange?: string;
  /** Total size for 416 responses. */
  totalSize?: number;
  etag?: string;
}

export interface ObjectMetadata {
  rootId: string;
  namespace: string;
  key: string;
  sizeBytes: number;
  contentType: string;
  contentHash: string | null;
  storedAt: string;
  modifiedAt: string;
}

export interface ListEntry {
  key: string;
  sizeBytes: number;
  modifiedAt: string;
  isDirectory: boolean;
}

export interface ListOptions {
  prefix?: string;
  recursive?: boolean;
  limit?: number;
}

export interface StorageUsage {
  rootId: string;
  usedBytes: number;
  quotaBytes: number | null;
  fileCount: number;
}

export interface StorageHealth {
  reachable: boolean;
  configured: boolean;
  roots: Array<{
    id: string;
    label: string;
    path: string;
    enabled: boolean;
    exists: boolean;
    /** Unknown until a real write probe; never infer Windows ACLs from mode bits. */
    writable: boolean | null;
    /** Offline volumes have unknown usage, not zero usage. */
    usage: StorageUsage | null;
  }>;
  latencyMs: number;
  checkedAt: string;
  error?: string | null;
}

export interface QuotaProvider {
  /**
   * Returns the current bytes used for a root/namespace plus the effective
   * quota. Implementations should read from the metadata database so quota is
   * enforced against reality, not the filesystem scan.
   */
  getUsage(rootId: string, namespace: string): Promise<{ usedBytes: number; quotaBytes: number | null }>;
}

export interface StorageAdapter {
  /** Approve / register a storage root at runtime (after admin approval). */
  addRoot(config: StorageRootConfig): void;
  removeRoot(rootId: string): void;
  listRoots(): StorageRootConfig[];

  put(input: PutObjectInput): Promise<PutObjectResult>;
  get(rootId: string, namespace: string, key: string, options?: GetObjectOptions): Promise<StorageStream>;
  delete(rootId: string, namespace: string, key: string): Promise<boolean>;
  stat(rootId: string, namespace: string, key: string): Promise<ObjectMetadata | null>;
  exists(rootId: string, namespace: string, key: string): Promise<boolean>;
  copy(rootId: string, namespace: string, fromKey: string, toKey: string): Promise<void>;
  move(rootId: string, namespace: string, fromKey: string, toKey: string): Promise<void>;
  list(rootId: string, namespace: string, options?: ListOptions): Promise<ListEntry[]>;
  createFolder(rootId: string, namespace: string, key: string): Promise<void>;
  /** Empty folders only; callers must explicitly authorize each file deletion. */
  deleteFolder(rootId: string, namespace: string, key: string): Promise<void>;

  usage(rootId: string): Promise<StorageUsage>;
  healthCheck(): Promise<StorageHealth>;
}
