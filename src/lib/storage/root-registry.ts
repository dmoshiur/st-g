import "server-only";

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, realpath, readdir, link, open, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ApiError } from "@/lib/api/errors";
import { query, withTransaction, toDate, SQL_NOW } from "@/lib/db/client";
import { canonicalRoot } from "../../../platform/src/core/storage/path-safety";
import { discoverVolumes, volumeForPath, type VolumeInventory } from "../../../platform/src/core/storage/volumes";
import { dataDirectory } from "../../../scripts/local-config.mjs";
import type { StorageRootConfig } from "../../../platform/src/core/storage/types";

export interface ApprovedRoot {
  id: string;
  label: string;
  path: string;
  volumeId: string;
  identityKind: "windows-volume-guid" | "linux-mount-source";
  deviceId: string;
  directoryId: string;
  quotaBytes: number;
  enabled: boolean;
  isDefault: boolean;
  approvedBy: string;
  approvedAt: string;
  updatedAt: string;
}
function decode(row: Record<string, unknown>): ApprovedRoot {
  return { id: String(row.id), label: String(row.label), path: String(row.canonical_path), volumeId: String(row.volume_id),
    identityKind: row.identity_kind as ApprovedRoot["identityKind"], deviceId: String(row.device_id), directoryId: String(row.directory_id),
    quotaBytes: Number(row.quota_bytes), enabled: Boolean(row.enabled), isDefault: Boolean(row.is_default),
    approvedBy: String(row.approved_by), approvedAt: toDate(row.approved_at)!.toISOString(), updatedAt: toDate(row.updated_at)!.toISOString() };
}
export async function listApprovedRoots(): Promise<ApprovedRoot[]> {
  const result = await query("SELECT * FROM storage_roots ORDER BY approved_at, id");
  return result.rows.map(decode);
}
export function managementEnabled(): boolean { return (process.env.STG_LOCAL_MANAGEMENT_TOKEN?.length ?? 0) >= 32; }

/** Additional OS-operator grant; staff sessions alone cannot approve OS paths.
 * Disabled by default. Do not deliver this token to public customer clients.
 */
export function requireStorageManagementGrant(request: Request): void {
  const expected = process.env.STG_LOCAL_MANAGEMENT_TOKEN;
  if (!expected || expected.length < 32) throw new ApiError(503, "LOCAL_MANAGEMENT_DISABLED", "Storage changes require a local operator management token configured on the server.");
  const supplied = request.headers.get("x-stg-management-token") ?? "";
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (supplied.length > 512 || !timingSafeEqual(digest(expected), digest(supplied))) {
    throw new ApiError(403, "LOCAL_MANAGEMENT_DENIED", "The local operator management grant is invalid.");
  }
}
function overlaps(a: string, b: string): boolean {
  const contains = (root: string, target: string) => {
    const rel = relative(root, target);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  return contains(a, b) || contains(b, a);
}

export async function verifyApprovedRoot(root: ApprovedRoot, inventory?: VolumeInventory): Promise<StorageRootConfig> {
  const observed = inventory ?? await discoverVolumes();
  if (observed.error) throw new ApiError(503, "VOLUME_DISCOVERY_UNAVAILABLE", "Volume identity could not be verified.");
  const volume = volumeForPath(root.path, observed.volumes);
  if (!volume || volume.id !== root.volumeId || volume.identityKind !== root.identityKind) {
    throw new ApiError(503, "VOLUME_IDENTITY_MISMATCH", "The approved storage volume is disconnected or has changed identity. No fallback directory will be used.");
  }
  try {
    const path = canonicalRoot(root.path);
    const info = await lstat(path, { bigint: true });
    const mounts = volume.mountPaths.filter((mount) => {
      const rel = relative(resolve(mount), path);
      return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    }).sort((a, b) => b.length - a.length);
    if (!mounts.length || (await lstat(mounts[0], { bigint: true })).dev !== info.dev) throw new Error("Unreported nested mount.");
    if (String(info.dev) !== root.deviceId || String(info.ino) !== root.directoryId) throw new Error("Directory identity changed.");
    return { id: root.id, label: root.label, path, quotaBytes: root.quotaBytes, enabled: root.enabled, volumeId: root.volumeId };
  } catch {
    throw new ApiError(503, "ROOT_IDENTITY_MISMATCH", "The approved storage directory is unavailable or has changed identity. Explicit reapproval is required.");
  }
}

async function writeProbe(path: string): Promise<void> {
  const name = `.stg-approval-${randomUUID()}`;
  const source = join(path, name); const destination = `${source}-link`;
  const payload = randomBytes(32);
  let created = false; let linked = false;
  try {
    const handle = await open(source, "wx", 0o600); created = true;
    try { await handle.writeFile(payload); await handle.sync(); } finally { await handle.close(); }
    await link(source, destination); linked = true;
  } finally {
    // Only remove paths this probe actually created.
    if (linked) await unlink(destination);
    if (created) await unlink(source);
  }
}

export interface ApproveRootInput {
  path: string; volumeId: string; label: string; quotaBytes: number;
  confirmApproval: true; adoptLegacy?: boolean;
}
export async function approveStorageRoot(input: ApproveRootInput, actorId: string): Promise<ApprovedRoot> {
  if (input.confirmApproval !== true) throw new ApiError(400, "APPROVAL_REQUIRED", "Explicit storage approval is required.");
  const path = canonicalRoot(input.path);
  const metadataDirectory = await realpath(dataDirectory()).catch(() => resolve(dataDirectory()));
  // This is only a lexical exclusion guard, never a directory-content read.
  // Do not have the bundler trace the entire checkout as a runtime asset.
  if (overlaps(path, metadataDirectory) || overlaps(path, resolve(/* turbopackIgnore: true */ process.cwd()))) {
    throw new ApiError(400, "UNSAFE_STORAGE_ROOT", "Storage must be outside the application and its metadata/credential directories.");
  }
  const observed = await discoverVolumes();
  if (observed.error) throw new ApiError(503, "VOLUME_DISCOVERY_UNAVAILABLE", "Volume identity could not be verified.");
  const volume = volumeForPath(path, observed.volumes);
  if (!volume || volume.id !== input.volumeId) throw new ApiError(409, "VOLUME_IDENTITY_MISMATCH", "Select the observed volume that contains this directory.");
  if (!Number.isSafeInteger(input.quotaBytes) || input.quotaBytes < 1) throw new ApiError(400, "INVALID_QUOTA", "Quota must be a positive safe integer.");
  const legacy = process.env.STG_APPROVED_STORAGE_ROOT;
  if (input.adoptLegacy && (!legacy || canonicalRoot(legacy) !== path)) throw new ApiError(409, "LEGACY_ROOT_MISMATCH", "Legacy adoption requires the exact configured existing root.");
  if (!input.adoptLegacy && legacy && overlaps(path, canonicalRoot(legacy))) throw new ApiError(409, "OVERLAPPING_ROOT", "This directory overlaps the configured legacy root. Use explicit legacy adoption instead.");
  if (!input.adoptLegacy && (await readdir(path)).length) throw new ApiError(409, "ROOT_NOT_EMPTY", "Approve an empty dedicated directory, or explicitly adopt the configured legacy root.");
  const info = await lstat(path, { bigint: true });
  const id = input.adoptLegacy ? "primary" : randomUUID();
  return withTransaction(async (client) => {
    const roots = (await client.query("SELECT * FROM storage_roots")).rows.map(decode);
    if (roots.some((root) => overlaps(root.path, path))) throw new ApiError(409, "OVERLAPPING_ROOT", "Approved storage roots cannot overlap.");
    if (input.adoptLegacy && roots.some((root) => root.id === "primary")) throw new ApiError(409, "ROOT_EXISTS", "Legacy root has already been adopted.");
    // The explicit approval has now passed all validation. Test the exact
    // write+hardlink primitives used by publication; no broad directory scan.
    await verifyApprovedRoot({ id, label: input.label, path, volumeId: volume.id, identityKind: volume.identityKind,
      deviceId: String(info.dev), directoryId: String(info.ino), quotaBytes: input.quotaBytes,
      enabled: true, isDefault: roots.length === 0, approvedBy: actorId, approvedAt: "", updatedAt: "" });
    await writeProbe(path);
    const after = await lstat(path, { bigint: true });
    if (after.dev !== info.dev || after.ino !== info.ino || after.isSymbolicLink()) throw new ApiError(409, "ROOT_IDENTITY_MISMATCH", "Directory identity changed during approval.");
    const rows = await client.query(`INSERT INTO storage_roots(id,label,canonical_path,volume_id,identity_kind,device_id,directory_id,quota_bytes,approved_by,is_default)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [id, input.label.trim(), path, volume.id, volume.identityKind, String(info.dev), String(info.ino), input.quotaBytes, actorId, roots.length === 0]);
    await client.query(`INSERT INTO audit_logs(action,actor_id,actor_type,details) VALUES ('STORAGE_ROOT_APPROVED',$1,'admin',$2)`,
      [actorId, JSON.stringify({ rootId: id, volumeId: volume.id, adoptedLegacy: Boolean(input.adoptLegacy) })]);
    return decode(rows.rows[0]);
  });
}

export async function updateStorageRoot(id: string, patch: { enabled?: boolean; isDefault?: true; quotaBytes?: number }, actorId: string): Promise<ApprovedRoot> {
  return withTransaction(async (client) => {
    const row = (await client.query("SELECT * FROM storage_roots WHERE id = $1", [id])).rows[0];
    if (!row) throw new ApiError(404, "ROOT_NOT_FOUND", "Approved root not found.");
    const root = decode(row);
    if (patch.enabled === false && root.isDefault) throw new ApiError(409, "DEFAULT_ROOT_REQUIRED", "Select another default upload root before disabling this one.");
    if (patch.isDefault && patch.enabled !== true && !root.enabled) throw new ApiError(409, "ROOT_READ_ONLY", "Enable this root before selecting it for uploads.");
    if (patch.isDefault) {
      await verifyApprovedRoot(root);
      await client.query("UPDATE storage_roots SET is_default = 0 WHERE is_default = 1");
    }
    if (patch.quotaBytes !== undefined && (!Number.isSafeInteger(patch.quotaBytes) || patch.quotaBytes < 1)) throw new ApiError(400, "INVALID_QUOTA", "Quota must be a positive safe integer.");
    const updated = await client.query(`UPDATE storage_roots SET enabled=COALESCE($2,enabled), is_default=COALESCE($3,is_default),
      quota_bytes=COALESCE($4,quota_bytes), updated_at=${SQL_NOW} WHERE id=$1 RETURNING *`,
      [id, patch.enabled, patch.isDefault, patch.quotaBytes]);
    await client.query(`INSERT INTO audit_logs(action,actor_id,actor_type,details) VALUES ('STORAGE_ROOT_UPDATED',$1,'admin',$2)`,
      [actorId, JSON.stringify({ rootId: id, ...patch })]);
    return decode(updated.rows[0]);
  });
}

/** Immutable placement exists before bytes arrive, including bridge uploads
 * that create their file metadata only after storage.upload() succeeds.
 */
export async function resolveFileRoot(pathname: string, write: boolean): Promise<{ id: string; root: ApprovedRoot | null }> {
  const roots = await listApprovedRoots();
  const assigned = (await query<{ root_id: string }>("SELECT root_id FROM storage_object_locations WHERE storage_path=$1", [pathname])).rows[0];
  if (assigned) {
    const root = roots.find((candidate) => candidate.id === assigned.root_id);
    if (!root) throw new ApiError(503, "UNKNOWN_ROOT", "Object placement references an unavailable storage root.");
    return { id: root.id, root };
  }
  const file = (await query<{ status: string }>("SELECT status FROM files WHERE storage_path=$1", [pathname])).rows[0];
  // Old active/trash/cleanup rows must NEVER be redirected to a new volume.
  if (write && (!file || file.status === "uploading")) {
    const selected = roots.find((root) => root.isDefault && root.enabled);
    if (selected) {
      await query("INSERT INTO storage_object_locations(storage_path,root_id) VALUES ($1,$2) ON CONFLICT(storage_path) DO NOTHING", [pathname, selected.id]);
      return resolveFileRoot(pathname, false);
    }
    if (roots.length) throw new ApiError(503, "NO_WRITABLE_ROOT", "No enabled default upload root is configured.");
  }
  return { id: "primary", root: roots.find((root) => root.id === "primary") ?? null };
}
