import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { getDb } from "@/lib/db/client";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { dataDirectory, databaseConfiguration } from "../scripts/local-config.mjs";
import { LocalFilesystemStorageService, storageBackend } from "@/lib/storage/local-filesystem";

afterEach(() => { vi.unstubAllEnvs(); });

describe("persistent local configuration", () => {
  it("uses a stable absolute local database without cloud credentials", () => {
    const root = join(tmpdir(), "stg-config-example");
    const config = databaseConfiguration({ STG_DATA_DIR: root });
    expect(config).toEqual({ url: pathToFileURL(join(root, "st-g.sqlite")).href });
    expect(() => dataDirectory({ STG_DATA_DIR: "./relative" })).toThrow("absolute");
  });
  it("preserves explicit cloud URLs and ignores irrelevant credentials for local SQLite", () => {
    expect(databaseConfiguration({ TURSO_DATABASE_URL: "libsql://example.test", TURSO_AUTH_TOKEN: "test-only" })).toEqual({ url: "libsql://example.test", authToken: "test-only" });
    expect(databaseConfiguration({ DATABASE_URL: "file:./local.db", TURSO_AUTH_TOKEN: "not-for-local" })).toEqual({ url: "file:./local.db" });
    expect(databaseConfiguration({ DIRECT_DATABASE_URL: "file:./direct.db" }).url).toBe("file:./direct.db");
  });
  it("never silently changes an existing Blob deployment or accepts an invalid backend", () => {
    for (const key of ["STORAGE_BACKEND", "BLOB_STORE_ID", "BLOB_READ_WRITE_TOKEN", "VERCEL"]) vi.stubEnv(key, undefined);
    expect(storageBackend()).toBe("local");
    vi.stubEnv("BLOB_STORE_ID", "store_test"); expect(storageBackend()).toBe("vercel");
    vi.stubEnv("STORAGE_BACKEND", "local"); expect(storageBackend()).toBe("local");
    vi.stubEnv("STORAGE_BACKEND", "invalid"); expect(storageBackend).toThrow();
  });
  it("does not create or approve a storage root implicitly", async () => {
    const directory = await mkdtemp(join(tmpdir(), "stg-unapproved-"));
    for (const name of ["DATABASE_URL", "DIRECT_DATABASE_URL", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"]) vi.stubEnv(name, undefined);
    vi.stubEnv("STG_DATA_DIR", directory);
    vi.stubEnv("STG_APPROVED_STORAGE_ROOT", undefined);
    execFileSync(process.execPath, ["scripts/migrate.mjs"], { env: process.env });
    try {
      const service = new LocalFilesystemStorageService();
      expect(service.engine.listRoots()).toEqual([]);
      expect(await service.healthCheck()).toMatchObject({ reachable: false, configured: false, errorCode: "LOCAL_STORAGE_NOT_APPROVED" });
      await expect(service.getSignedUrl("pdfs/test.pdf", { expiresInSeconds: 60, filename: "test.pdf", disposition: "inline" })).rejects.toMatchObject({ code: "LOCAL_STORAGE_NOT_APPROVED" });
    } finally { getDb().close(); await rm(directory, { recursive: true, force: true }); }
  });
});
