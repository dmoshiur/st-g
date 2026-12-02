import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { parseJson } from "@/lib/api/body";
import { success } from "@/lib/api/response";
import { ApiError } from "@/lib/api/errors";
import { requireAdminRequest } from "@/lib/security/request-auth";
import { enforceRateLimit } from "@/lib/security/rate-limit";
import { requireStorageManagementGrant, updateStorageRoot } from "@/lib/storage/root-registry";
import { storageBackend } from "@/lib/storage/local-filesystem";

export const runtime = "nodejs";
const schema = z.object({
  enabled: z.boolean().optional(), isDefault: z.literal(true).optional(),
  quotaBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, "Provide a storage policy change.");

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  return apiRoute(request, async (requestId) => {
    const actor = await requireAdminRequest(request, "manage_settings", true);
    enforceRateLimit(`volumes:mutate:${actor.uid}`, 30);
    requireStorageManagementGrant(request);
    if (storageBackend() !== "local") throw new ApiError(409, "LOCAL_STORAGE_DISABLED", "Local storage is disabled.");
    const { id } = await context.params;
    if (!/^(?:primary|[0-9a-f-]{36})$/.test(id)) throw new ApiError(400, "INVALID_ROOT_ID", "Invalid approved root identifier.");
    const patch = await parseJson(request, schema);
    return success({ root: await updateStorageRoot(id, patch, actor.uid) }, requestId);
  }, { route: "volumes/update" });
}
