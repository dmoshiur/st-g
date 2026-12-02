import { apiRoute } from "@/lib/api/route";
import { success } from "@/lib/api/response";
import { ApiError } from "@/lib/api/errors";
import { getStorageService } from "@/lib/storage";
import { LocalFilesystemStorageService } from "@/lib/storage/local-filesystem";
import { query } from "@/lib/db/client";
import { enforceRateLimit, enforceDatabaseRateLimit } from "@/lib/security/rate-limit";
import { withBridgeCors, bridgePreflightResponse } from "@/lib/bridge/upload";
import { getClientIp } from "@/lib/security/request-auth";
import { CapabilityError } from "../../../../../platform/src/core/storage/capabilities";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Data-plane only: a method/path/size/expiry-bound capability is mandatory.
 * Never accepts absolute paths, root IDs, tenant IDs or management operations.
 * Recheck live DB state, so trash/deletion/expiry invalidate download links.
 */
async function handle(request: Request): Promise<Response> {
  const response = await apiRoute(request, async (requestId) => {
    const rateKey = `local:object:${getClientIp(request)}`;
    enforceRateLimit(rateKey, 240);
    await enforceDatabaseRateLimit(rateKey, 240);
    const storage = getStorageService();
    if (!(storage instanceof LocalFilesystemStorageService)) throw new ApiError(404, "NOT_FOUND", "Not found.");
    let capability;
    try { capability = storage.verify(new URL(request.url).searchParams.get("token") ?? "", request.method); }
    catch (error) {
      if (error instanceof CapabilityError) throw new ApiError(401, "INVALID_STORAGE_CAPABILITY", "Missing, expired or invalid storage authorization.");
      throw new ApiError(503, "STORAGE_CONFIGURATION_ERROR", "Storage authorization is unavailable.");
    }
    const result = await query<{
      id: string; status: string; size_bytes: number; mime_type: string; original_name: string;
      upload_expires_at: Date | null; auto_delete_enabled: boolean; delete_at: Date | null;
    }>(`SELECT id, status, size_bytes, mime_type, original_name, upload_expires_at, auto_delete_enabled, delete_at
        FROM files WHERE storage_path = $1`, [capability.pathname]);
    const file = result.rows[0];
    if (!file) throw new ApiError(404, "FILE_NOT_FOUND", "The requested file was not found.");

    if (request.method === "PUT") {
      if (file.status !== "uploading" || !file.upload_expires_at || file.upload_expires_at.getTime() <= Date.now()) {
        throw new ApiError(409, "UPLOAD_NOT_PENDING", "This upload is no longer awaiting content.");
      }
      if (!request.body || capability.contentLength !== file.size_bytes || capability.contentType !== file.mime_type) {
        throw new ApiError(400, "UPLOAD_SIZE_MISMATCH", "The upload does not match its authorization.");
      }
      const declared = request.headers.get("content-length");
      if (declared !== null && Number(declared) !== capability.contentLength) throw new ApiError(400, "UPLOAD_SIZE_MISMATCH", "Unexpected upload length.");
      const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (type !== capability.contentType) throw new ApiError(415, "INVALID_FILE_TYPE", "Unexpected upload content type.");
      const stored = await storage.upload({ pathname: capability.pathname, body: request.body, contentLength: capability.contentLength, contentType: capability.contentType! });
      const accepted = await query(`UPDATE files SET content_hash = $2 WHERE id = $1 AND status = 'uploading' AND upload_expires_at > $3 RETURNING id`,
        [file.id, stored.contentHash, new Date()]);
      if (!accepted.rows.length) {
        await storage.delete(capability.pathname);
        throw new ApiError(409, "UPLOAD_NOT_PENDING", "The upload authorization expired or was cancelled while receiving content.");
      }
      // Deliberately remains uploading until existing /complete verifies PDF bytes.
      return success({ uploaded: true }, requestId, 201);
    }
    if (request.method === "DELETE") {
      if (!["uploading", "failed", "deleting"].includes(file.status)) throw new ApiError(409, "DELETE_NOT_ALLOWED", "The file is not pending content removal.");
      await storage.delete(capability.pathname);
      return success({ deleted: true }, requestId);
    }
    if (file.status !== "active" || (file.auto_delete_enabled && file.delete_at && file.delete_at.getTime() <= Date.now())) {
      throw new ApiError(404, "FILE_NOT_FOUND", "The requested file was not found.");
    }
    const stored = await storage.downloadStream(capability.pathname, request.headers.get("range") ?? undefined);
    const ascii = file.original_name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const headers = new Headers({
      "Content-Type": file.mime_type, "Content-Length": String(stored.contentLength),
      "Content-Disposition": `${capability.disposition ?? "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
      "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff", "X-Request-Id": requestId,
    });
    if (stored.contentRange) headers.set("Content-Range", stored.contentRange);
    return new Response(stored.stream, { status: stored.statusCode, headers });
  }, { route: "storage/object" }); // Never log query-string bearer capabilities.
  return withBridgeCors(response, request);
}

export const GET = handle;
export const PUT = handle;
export const DELETE = handle;
export async function OPTIONS(request: Request) { return bridgePreflightResponse(request); }
