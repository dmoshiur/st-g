import "server-only";

import { listApprovedRoots } from "@/lib/storage/root-registry";
import { describeBlobStoreConfiguration } from "@/lib/env";
import { VercelBlobStorageService } from "@/lib/storage/vercel-blob";
import { LocalFilesystemStorageService, storageBackend } from "@/lib/storage/local-filesystem";
import type { StorageService } from "@/lib/storage/storage-service";

let storage: StorageService | undefined;

export function getStorageService(): StorageService {
  storage ??= storageBackend() === "local" ? new LocalFilesystemStorageService() : new VercelBlobStorageService();
  return storage;
}

export type { StorageService } from "@/lib/storage/storage-service";

export function storageProviderName(): "local-filesystem" | "vercel-private-blob" {
  return storageBackend() === "local" ? "local-filesystem" : "vercel-private-blob";
}

/** Preserve diagnostics response shape without reporting irrelevant Blob errors. */
export async function describeStorageConfiguration() {
  if (storageBackend() === "vercel") return { ...describeBlobStoreConfiguration(), provider: storageProviderName() };
  const registered = (await listApprovedRoots()).length;
  const legacy = Boolean(process.env.STG_APPROVED_STORAGE_ROOT);
  const approved = legacy || registered > 0;
  return {
    provider: storageProviderName(), approvedRootCount: registered, ok: approved, authMode: "none" as const,
    storeId: null, storeIdSource: null, oidcTokenInEnv: false, onVercel: false, vercelEnv: null,
    missing: approved ? [] : ["STG_APPROVED_STORAGE_ROOT"], warnings: [],
    variables: [{ name: "STG_APPROVED_STORAGE_ROOT", present: legacy, required: registered === 0,
      role: "store-identifier" as const, source: "stored-env" as const,
      guidance: "Optional legacy root setting. Persisted approvals are managed in Drives & Volumes." }],
    error: approved ? null : "No local storage root has been approved. Use Drives & Volumes or the explicit legacy root setting.",
    hasReadWriteToken: false, hasWebhookPublicKey: false,
  };
}
