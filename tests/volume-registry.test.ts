import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { GET as inventory, POST as approve } from "@/app/api/volumes/route";
import { PATCH as patchRoot } from "@/app/api/volumes/[id]/route";
import { POST as initialize } from "@/app/api/files/upload/init/route";
import { POST as finalize } from "@/app/api/files/[id]/complete/route";
import { GET, PUT } from "@/app/api/storage/object/route";
import { authenticateUser } from "@/lib/auth/session";
import { inviteUser } from "@/lib/db/users";
import { getDb, query } from "@/lib/db/client";
import { LocalFilesystemStorageService } from "@/lib/storage/local-filesystem";
import { approveStorageRoot, listApprovedRoots, verifyApprovedRoot } from "@/lib/storage/root-registry";
import { volumeForPath, discoverVolumes } from "../platform/src/core/storage/volumes";

let directory: string; let legacy: string; let other: string; let cookie: string; let viewerCookie: string; let actor: string; let volumeId: string;
const grant = randomBytes(32).toString("base64url");
const origin = "http://localhost:3000";
const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
function request(path: string, body?: unknown, options: { cookie?: string; token?: string; method?: string; origin?: string } = {}) {
  return new Request(new URL(path, origin), {
    method: options.method ?? (body === undefined ? "GET" : "POST"),
    headers: { Host: "localhost:3000", Origin: options.origin ?? origin, "Content-Type": "application/json",
      Cookie: `storage_gateway_session=${options.cookie ?? cookie}`, "x-stg-management-token": options.token ?? grant },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
function approval(path: string, extra: object = {}) {
  return { path, volumeId, label: "Approved test volume", quotaBytes: 1024 ** 3, confirmApproval: true, ...extra };
}
async function patch(id: string, body: object) {
  return patchRoot(request(`/api/volumes/${id}`, body, { method: "PATCH" }), { params: Promise.resolve({ id }) });
}
async function begin() {
  const response = await initialize(request("/api/files/upload/init", { originalName: "report.pdf", size: pdf.length, mimeType: "application/pdf", directToStorage: true }));
  expect(response.status).toBe(201);
  return (await response.json()).data as { file: { id: string }; pathname: string; uploadUrl: string };
}
async function finish(pending: Awaited<ReturnType<typeof begin>>) {
  const put = await PUT(new Request(pending.uploadUrl, { method: "PUT", body: new Uint8Array(pdf), headers: { "Content-Type": "application/pdf" } }));
  expect(put.status).toBe(201);
  const completed = await finalize(request(`/api/files/${pending.file.id}/complete`, {}), { params: Promise.resolve({ id: pending.file.id }) });
  expect(completed.status).toBe(200);
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "stg-volume-registry-"));
  legacy = join(directory, "legacy"); other = join(directory, "other");
  await mkdir(legacy); await mkdir(other);
  for (const key of ["TURSO_DATABASE_URL", "DIRECT_DATABASE_URL", "DATABASE_URL", "TURSO_AUTH_TOKEN"]) vi.stubEnv(key, undefined);
  vi.stubEnv("STORAGE_BACKEND", "local"); vi.stubEnv("STG_DATA_DIR", join(directory, "metadata"));
  vi.stubEnv("STG_APPROVED_STORAGE_ROOT", legacy); vi.stubEnv("STG_LOCAL_MANAGEMENT_TOKEN", grant); vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  execFileSync(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, INITIAL_ADMIN_EMAIL: "volumes@example.org", INITIAL_ADMIN_PASSWORD: "volumes-test-password-2026" } });
  const session = await authenticateUser("volumes@example.org", "volumes-test-password-2026");
  cookie = session.cookie; actor = session.actor.uid;
  await inviteUser({ email: "viewer@example.org", role: "viewer", password: "viewer-test-password-2026" });
  viewerCookie = (await authenticateUser("viewer@example.org", "viewer-test-password-2026")).cookie;
  const detected = await discoverVolumes();
  expect(detected.error).toBeNull();
  volumeId = volumeForPath(legacy, detected.volumes)!.id;
}, 30000);
afterAll(async () => { getDb().close(); vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

describe("persisted storage approval with real SQLite, filesystem and live OS inventory", () => {
  it("requires administrator authorization even for drive discovery", async () => {
    expect((await inventory(request("/api/volumes", undefined, { cookie: "" }))).status).toBe(401);
    expect((await inventory(request("/api/volumes", undefined, { cookie: viewerCookie }))).status).toBe(403);
    const response = await inventory(request("/api/volumes"));
    const data = (await response.json()).data;
    expect(data.volumes.some((volume: { id: string }) => volume.id === volumeId)).toBe(true);
    expect(data.roots).toEqual([]);
    expect(JSON.stringify(data)).not.toContain(grant);
  });
  it("requires a separate management grant, same-origin mutation, and explicit confirmation", async () => {
    const body = approval(other);
    expect((await approve(request("/api/volumes", body, { token: "wrong" }))).status).toBe(403);
    expect((await approve(request("/api/volumes", body, { origin: "https://attacker.invalid" }))).status).toBe(403);
    expect((await approve(request("/api/volumes", { ...body, confirmApproval: false }))).status).toBe(400);
    vi.stubEnv("STG_LOCAL_MANAGEMENT_TOKEN", "too-short");
    expect((await approve(request("/api/volumes", body))).status).toBe(503);
    vi.stubEnv("STG_LOCAL_MANAGEMENT_TOKEN", grant);
    expect(await listApprovedRoots()).toEqual([]); expect(await readdir(other)).toEqual([]);
  });
  it("refuses incorrect volumes, non-empty roots, credential directories, and symlinks without creating files", async () => {
    expect((await approve(request("/api/volumes", approval(other, { volumeId: "wrong-volume" })))).status).toBe(409);
    await writeFile(join(other, "not-empty"), "keep");
    expect((await approve(request("/api/volumes", approval(other)))).status).toBe(409);
    await rm(join(other, "not-empty"));
    expect((await approve(request("/api/volumes", approval(join(directory, "metadata"))))).status).toBe(400);
    const alias = join(directory, "alias"); await symlink(other, alias, "dir");
    expect((await approve(request("/api/volumes", approval(alias)))).status).toBe(400);
    expect(await readdir(other)).toEqual([]);
  });
  it("preserves a pre-registry file while explicitly adopting the legacy root", async () => {
    // A real legacy upload exists before the new approvals table has any rows.
    const pending = await begin(); await finish(pending);
    expect((await approve(request("/api/volumes", approval(legacy)))).status).toBe(409);
    const response = await approve(request("/api/volumes", approval(legacy, { adoptLegacy: true, label: "Original library" })));
    expect(response.status).toBe(201);
    const root = (await response.json()).data.root;
    expect(root.id).toBe("primary"); expect(root.isDefault).toBe(true);
    const restarted = new LocalFilesystemStorageService();
    expect(await restarted.exists(pending.pathname)).toBe(true);
    expect(Buffer.from(await restarted.download(pending.pathname))).toEqual(pdf);
    expect(await readFile(join(legacy, "legacy", pending.pathname))).toEqual(pdf);
    expect((await listApprovedRoots())[0].approvedBy).toBe(actor);
    expect((await query("SELECT action FROM audit_logs WHERE action='STORAGE_ROOT_APPROVED'")).rows).toHaveLength(1);
  });
  it("supports multiple approved roots and retains placement across default changes and adapter restarts", async () => {
    const original = await begin(); // signed on primary; not yet uploaded
    const response = await approve(request("/api/volumes", approval(other, { label: "Second disk directory" })));
    expect(response.status).toBe(201); const second = (await response.json()).data.root;
    expect((await patch(second.id, { isDefault: true })).status).toBe(200);
    await finish(original); // MUST still land on primary
    const later = await begin(); await finish(later);
    expect(await readFile(join(legacy, "legacy", original.pathname))).toEqual(pdf);
    expect(await readFile(join(other, "legacy", later.pathname))).toEqual(pdf);
    const placements = await query("SELECT root_id FROM storage_object_locations WHERE storage_path=$1", [later.pathname]);
    expect(placements.rows[0].root_id).toBe(second.id);
    const restarted = new LocalFilesystemStorageService();
    expect(Buffer.from(await restarted.download(original.pathname))).toEqual(pdf);
    expect(Buffer.from(await restarted.download(later.pathname))).toEqual(pdf);
    expect((await patch("primary", { enabled: false })).status).toBe(200);
    expect(Buffer.from(await restarted.download(original.pathname))).toEqual(pdf); // read-only is not read denial
    await expect(restarted.delete(original.pathname)).rejects.toMatchObject({ code: "ROOT_READ_ONLY" });
    expect((await patch(second.id, { enabled: false })).status).toBe(409); // cannot disable default
    expect((await patch("primary", { enabled: true })).status).toBe(200);
    expect((await patch(second.id, { quotaBytes: pdf.length })).status).toBe(200);
    const denied = await begin();
    expect((await PUT(new Request(denied.uploadUrl, { method: "PUT", body: new Uint8Array(pdf), headers: { "Content-Type": "application/pdf" } }))).status).toBe(409);
    expect((await patch(second.id, { quotaBytes: 1024 ** 3 })).status).toBe(200);
  });
  it("rejects overlapping approvals transactionally and does not leave probe files", async () => {
    const nested = join(other, "nested"); await mkdir(nested);
    await expect(approveStorageRoot(approval(nested) as Parameters<typeof approveStorageRoot>[0], actor)).rejects.toMatchObject({ code: "OVERLAPPING_ROOT" });
    expect((await readdir(other)).some((name) => name.startsWith(".stg-"))).toBe(false);
    expect(await readdir(nested)).toEqual([]);
  });
  it("detects disconnection and replaced directories without falling back to an existing path", async () => {
    const root = (await listApprovedRoots()).find((root) => root.path === other)!;
    await rename(other, `${other}-offline`);
    await expect(verifyApprovedRoot(root)).rejects.toMatchObject({ code: "ROOT_IDENTITY_MISMATCH" });
    await mkdir(other);
    await expect(verifyApprovedRoot(root)).rejects.toMatchObject({ code: "ROOT_IDENTITY_MISMATCH" });
    const report = (await (await inventory(request("/api/volumes"))).json()).data;
    expect(report.roots.find((item: { id: string }) => item.id === root.id).status).toBe("unavailable");
    expect(await readdir(other)).toEqual([]);
    await rm(other, { recursive: true }); await rename(`${other}-offline`, other);
    expect((await verifyApprovedRoot(root)).id).toBe(root.id);
  });
  it("uses persisted approvals without the legacy environment setting and across a separate process", async () => {
    vi.stubEnv("STG_APPROVED_STORAGE_ROOT", undefined);
    try {
      const service = new LocalFilesystemStorageService();
      const path = (await query<{ storage_path: string }>("SELECT storage_path FROM files WHERE status='active' LIMIT 1")).rows[0].storage_path;
      expect(Buffer.from(await service.download(path))).toEqual(pdf);
      const health = await service.deepHealthCheck();
      expect(health.reachable).toBe(true); expect(health.deepCheck?.cleanedUp).toBe(true);
      const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
        import { createClient } from '@libsql/client';
        import { databaseConfiguration } from './scripts/local-config.mjs';
        const db = createClient(databaseConfiguration());
        const result = await db.execute('SELECT id, volume_id, is_default FROM storage_roots ORDER BY id');
        console.log(JSON.stringify(result.rows)); db.close();
      `], { env: process.env, encoding: "utf8" });
      const persisted = JSON.parse(output);
      expect(persisted).toHaveLength(2);
      expect(persisted.filter((row: { is_default: number }) => row.is_default === 1)).toHaveLength(1);
      expect(persisted.every((row: { volume_id: string }) => row.volume_id === volumeId)).toBe(true);
      // Deep probes clean placement rows when there is no associated file.
      expect((await query("SELECT root_id FROM storage_object_locations WHERE storage_path LIKE 'health/%'")).rows).toEqual([]);
    } finally { vi.stubEnv("STG_APPROVED_STORAGE_ROOT", legacy); }
  });
  it("reports measured metadata and physical volume values separately and does not expose management secrets", async () => {
    const response = await inventory(request("/api/volumes")); const data = (await response.json()).data;
    expect(data.roots).toHaveLength(2);
    expect(data.roots.every((root: { metadataBytes: number }) => root.metadataBytes >= pdf.length)).toBe(true);
    const serialized = JSON.stringify(data); expect(serialized).not.toContain(grant);
    const service = new LocalFilesystemStorageService();
    const path = (await query<{ storage_path: string }>("SELECT storage_path FROM files WHERE status='active' LIMIT 1")).rows[0].storage_path;
    const url = await service.getSignedUrl(path, { filename: "report.pdf", disposition: "attachment", expiresInSeconds: 60 });
    const download = await GET(new Request(url)); expect(download.status).toBe(200); await download.body?.cancel();
  });
});
