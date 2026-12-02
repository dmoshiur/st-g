import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { success } from "@/lib/api/response";
import { parseJson } from "@/lib/api/body";
import { requireAdminRequest } from "@/lib/security/request-auth";
import { enforceRateLimit } from "@/lib/security/rate-limit";
import { query } from "@/lib/db/client";
import { ApiError } from "@/lib/api/errors";
import { storageApiError, storageBackend } from "@/lib/storage/local-filesystem";
import { approveStorageRoot, listApprovedRoots, managementEnabled, requireStorageManagementGrant, verifyApprovedRoot } from "@/lib/storage/root-registry";
import { discoverVolumes } from "../../../../platform/src/core/storage/volumes";
import type { VolumesPayload } from "@/types/volume";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return apiRoute(request, async (requestId) => {
    const actor = await requireAdminRequest(request, "manage_settings");
    enforceRateLimit(`volumes:read:${actor.uid}`, 30);
    const backend = storageBackend();
    if (backend !== "local") return success<VolumesPayload>({ backend, platform: process.platform,
      checkedAt: new Date().toISOString(), discoveryError: null, managementEnabled: false, legacyRoot: null, volumes: [], roots: [] }, requestId);
    const [inventory, roots] = await Promise.all([discoverVolumes(), listApprovedRoots()]);
    const summaries: VolumesPayload["roots"] = [];
    for (const root of roots) {
      let error: string | null = null;
      try { await verifyApprovedRoot(root, inventory); }
      catch (cause) { error = cause instanceof ApiError ? cause.message : "Storage identity could not be verified."; }
      // Legacy rows with no placement stay in primary. These are explicitly
      // metadata counts, not fabricated filesystem usage or device capacity.
      const totals = await query<{ file_count: number; metadata_bytes: number; pending_bytes: number }>(`
        SELECT COALESCE(SUM(CASE WHEN f.status IN ('active','trash','deleting') THEN 1 ELSE 0 END),0) AS file_count,
          COALESCE(SUM(CASE WHEN f.status IN ('active','trash','deleting') THEN f.size_bytes ELSE 0 END),0) AS metadata_bytes,
          COALESCE(SUM(CASE WHEN f.status='uploading' THEN f.size_bytes ELSE 0 END),0) AS pending_bytes
        FROM files f LEFT JOIN storage_object_locations l ON l.storage_path=f.storage_path
        WHERE l.root_id=$1 OR (l.root_id IS NULL AND $1='primary')`, [root.id]);
      const usage = totals.rows[0];
      summaries.push({ id: root.id, label: root.label, path: root.path, volumeId: root.volumeId,
        enabled: root.enabled, isDefault: root.isDefault, quotaBytes: root.quotaBytes, approvedAt: root.approvedAt,
        status: error ? "unavailable" : "online", error, fileCount: Number(usage.file_count),
        metadataBytes: Number(usage.metadata_bytes), pendingBytes: Number(usage.pending_bytes) });
    }
    return success<VolumesPayload>({ backend, ...inventory, discoveryError: inventory.error,
      managementEnabled: managementEnabled(), legacyRoot: process.env.STG_APPROVED_STORAGE_ROOT || null,
      roots: summaries }, requestId);
  }, { route: "volumes" });
}

const approveSchema = z.object({
  path: z.string().min(1).max(1000), volumeId: z.string().min(1).max(200),
  label: z.string().trim().min(1).max(100), quotaBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  confirmApproval: z.literal(true), adoptLegacy: z.boolean().optional(),
}).strict();

export async function POST(request: Request) {
  return apiRoute(request, async (requestId) => {
    const actor = await requireAdminRequest(request, "manage_settings", true);
    enforceRateLimit(`volumes:mutate:${actor.uid}`, 30);
    requireStorageManagementGrant(request);
    if (storageBackend() !== "local") throw new ApiError(409, "LOCAL_STORAGE_DISABLED", "Select the local backend before approving storage.");
    const input = await parseJson(request, approveSchema);
    try { return success({ root: await approveStorageRoot(input, actor.uid) }, requestId, 201); }
    catch (error) { storageApiError(error); }
  }, { route: "volumes/approve" });
}
