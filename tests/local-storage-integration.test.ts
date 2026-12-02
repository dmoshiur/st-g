import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";
import { POST as initialize } from "@/app/api/files/upload/init/route";
import { POST as finalize } from "@/app/api/files/[id]/complete/route";
import { GET, PUT } from "@/app/api/storage/object/route";
import { authenticateUser, revokeSession } from "@/lib/auth/session";
import { getDb, query } from "@/lib/db/client";
import { getStorageService } from "@/lib/storage";
import { inviteUser } from "@/lib/db/users";
import { createBearerKey, revokeBearerKey } from "@/lib/security/bearer-keys";
import { handleBridgeUploadInit, handleBridgeUploadComplete } from "@/lib/bridge/handlers";
import { handleV1DownloadFile } from "@/lib/v1/files";
import { apiRoute } from "@/lib/api/route";

const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
const origin = "http://localhost:3000";
let directory: string;
let cookie: string;
let actorId: string;
const adminPassword = "integration-test-password-2026";

function request(path: string, body: object, session = cookie): Request {
  return new Request(new URL(path, origin), { method: "POST", headers: {
    "Content-Type": "application/json", Host: "localhost:3000", Origin: origin,
    Cookie: session ? `storage_gateway_session=${session}` : "",
  }, body: JSON.stringify(body) });
}
async function begin(bytes = pdf) {
  const response = await initialize(request("/api/files/upload/init", { originalName: "report.pdf", size: bytes.length, mimeType: "application/pdf", directToStorage: true }));
  expect(response.status).toBe(201);
  return (await response.json()).data as { file: { id: string }; pathname: string; uploadUrl: string };
}
function put(url: string, bytes = pdf, headers: Record<string, string> = {}) {
  return PUT(new Request(url, { method: "PUT", body: new Uint8Array(bytes), headers: { "Content-Type": "application/pdf", ...headers } }));
}
function complete(id: string) {
  return finalize(request(`/api/files/${id}/complete`, {}), { params: Promise.resolve({ id }) });
}
async function active() {
  const pending = await begin();
  expect((await put(pending.uploadUrl)).status).toBe(201);
  expect((await complete(pending.file.id)).status).toBe(200);
  const url = await getStorageService().getSignedUrl(pending.pathname, { filename: "report.pdf", disposition: "attachment", expiresInSeconds: 600 });
  return { ...pending, url };
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "stg-local-integration-"));
  await mkdir(join(directory, "objects"));
  for (const name of ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "DIRECT_DATABASE_URL", "DIRECT_DATABASE_AUTH_TOKEN", "DATABASE_URL", "BLOB_STORE_ID", "BLOB_READ_WRITE_TOKEN", "VERCEL"]) vi.stubEnv(name, undefined);
  vi.stubEnv("STG_DATA_DIR", join(directory, "data"));
  vi.stubEnv("STORAGE_BACKEND", "local");
  vi.stubEnv("STG_APPROVED_STORAGE_ROOT", join(directory, "objects"));
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  execFileSync(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, INITIAL_ADMIN_EMAIL: "admin@example.org", INITIAL_ADMIN_PASSWORD: adminPassword } });
  const session = await authenticateUser("admin@example.org", adminPassword);
  cookie = session.cookie; actorId = session.actor.uid;
}, 30000);
afterAll(async () => { getDb().close(); vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

describe("real local SQLite + filesystem + existing authenticated routes", () => {
  it("completes the dashboard init → streaming PUT → verified finalize → range download flow", async () => {
    const file = await active();
    expect(file.uploadUrl).toContain("/api/storage/object?token=");
    expect(await readFile(join(directory, "objects", "legacy", file.pathname))).toEqual(pdf);
    expect((await query("SELECT content_hash FROM files WHERE id = $1", [file.file.id])).rows[0].content_hash)
      .toBe(createHash("sha256").update(pdf).digest("hex"));
    const full = await GET(new Request(file.url));
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer())).toEqual(pdf);
    expect(full.headers.get("cache-control")).toContain("no-store");
    expect(full.headers.get("content-disposition")).toContain("report.pdf");
    const partial = await GET(new Request(file.url, { headers: { Range: "bytes=0-7" } }));
    expect(partial.status).toBe(206); expect(await partial.text()).toBe("%PDF-1.4");
    const invalid = await GET(new Request(file.url, { headers: { Range: "bytes=999999-" } }));
    expect(invalid.status).toBe(416); expect(invalid.headers.get("content-range")).toBe(`bytes */${pdf.length}`);
    await invalid.body?.cancel();
    expect((await complete(file.file.id)).status).toBe(200);
    const logs = await query("SELECT id FROM audit_logs WHERE file_id = $1 AND action = 'UPLOAD'", [file.file.id]);
    expect(logs.rows.length).toBeGreaterThan(0);
  });
  it("rejects unsigned, tampered, and method-swapped capabilities", async () => {
    expect((await GET(new Request(`${origin}/api/storage/object`))).status).toBe(401);
    const pending = await begin();
    expect((await GET(new Request(pending.uploadUrl))).status).toBe(401);
    const modified = new URL(pending.uploadUrl); modified.searchParams.set("token", modified.searchParams.get("token") + "bad");
    expect((await put(modified.href)).status).toBe(401);
  });
  it("never serves a pending file and never overwrites an uploaded object", async () => {
    const pending = await begin();
    const download = await getStorageService().getSignedUrl(pending.pathname, { filename: "x.pdf", disposition: "attachment", expiresInSeconds: 60 });
    expect((await GET(new Request(download))).status).toBe(404);
    expect((await put(pending.uploadUrl)).status).toBe(201);
    expect((await put(pending.uploadUrl)).status).toBe(409);
  });
  it("rejects mismatched declared and streamed sizes without publishing partial bytes", async () => {
    const pending = await begin();
    expect((await put(pending.uploadUrl, pdf, { "Content-Length": "999" })).status).toBe(400);
    expect((await put(pending.uploadUrl, pdf.subarray(0, 12))).status).toBe(413);
    expect(await getStorageService().exists(pending.pathname)).toBe(false);
    const extra = Buffer.concat([pdf, Buffer.from("excess")]);
    expect((await put(pending.uploadUrl, extra)).status).toBe(413);
    expect(await getStorageService().exists(pending.pathname)).toBe(false);
  });
  it("retains the PDF validation lifecycle and removes invalid content", async () => {
    const bad = Buffer.alloc(pdf.length, 120);
    const pending = await begin(bad);
    expect((await put(pending.uploadUrl, bad)).status).toBe(201);
    expect((await complete(pending.file.id)).status).toBe(400);
    expect(await getStorageService().exists(pending.pathname)).toBe(false);
    expect((await query("SELECT status FROM files WHERE id = $1", [pending.file.id])).rows[0].status).toBe("failed");
  });
  it("invalidates links when files enter trash or retention expires", async () => {
    const file = await active();
    await query("UPDATE files SET status = 'trash' WHERE id = $1", [file.file.id]);
    expect((await GET(new Request(file.url))).status).toBe(404);
    await query("UPDATE files SET status = 'active', auto_delete_enabled = 1, delete_at = $2 WHERE id = $1", [file.file.id, new Date(Date.now() - 1000)]);
    expect((await GET(new Request(file.url))).status).toBe(404);
  });
  it("honors pending-upload expiry independently of the capability expiry", async () => {
    const pending = await begin();
    await query("UPDATE files SET upload_expires_at = $2 WHERE id = $1", [pending.file.id, new Date(Date.now() - 1000)]);
    expect((await put(pending.uploadUrl)).status).toBe(409);
  });
  it("preserves real role checks and session revocation", async () => {
    expect((await initialize(request("/api/files/upload/init", {}, ""))).status).toBe(401);
    await inviteUser({ email: "viewer@example.org", role: "viewer", password: "viewer-password-2026" });
    const viewer = await authenticateUser("viewer@example.org", "viewer-password-2026");
    expect((await initialize(request("/api/files/upload/init", {}, viewer.cookie))).status).toBe(403);
    await revokeSession(viewer.cookie);
    expect((await initialize(request("/api/files/upload/init", {}, viewer.cookie))).status).toBe(401);
  });
  it("preserves scoped bearer API init/complete/download, ownership, and revocation", async () => {
    const key = await createBearerKey(actorId, { name: "Local integration", scopes: ["files:upload", "files:download"] });
    const apiRequest = (path: string, body: object) => new Request(new URL(path, origin), {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.keySecret}` }, body: JSON.stringify(body),
    });
    const initialized = await handleBridgeUploadInit(apiRequest("/api/v1/storage/upload/init", { originalName: "api.pdf", size: pdf.length, mimeType: "application/pdf" }), "local-api-init");
    const pending = (await initialized.json()).data;
    expect((await put(pending.uploadUrl)).status).toBe(201);
    const completed = await handleBridgeUploadComplete(apiRequest("/api/v1/storage/upload/complete", { fileId: pending.file.id }), "local-api-complete");
    const payload = (await completed.json()).data;
    const downloaded = await GET(new Request(payload.url));
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(pdf);
    await revokeBearerKey(key.id);
    await expect(handleV1DownloadFile(new Request(`${origin}/api/v1/files/${pending.file.id}/download`, { headers: { Authorization: `Bearer ${key.keySecret}` } }), "revoked-key", pending.file.id)).rejects.toMatchObject({ status: 401 });
  });
  it("persists the signing key across service adapter instances and reports real deep health", async () => {
    const { LocalFilesystemStorageService } = await import("@/lib/storage/local-filesystem");
    const first = new LocalFilesystemStorageService(); const second = new LocalFilesystemStorageService();
    const url = await first.getSignedUrl("pdfs/check.pdf", { filename: "check.pdf", expiresInSeconds: 60, disposition: "inline" });
    expect(second.verify(new URL(url).searchParams.get("token")!, "GET").pathname).toBe("pdfs/check.pdf");
    expect((await first.deepHealthCheck()).reachable).toBe(true);
  });
  it("runs idempotent migrations, makes a verified snapshot, and restores to a new database without overwrites", async () => {
    execFileSync(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, INITIAL_ADMIN_EMAIL: "admin@example.org", INITIAL_ADMIN_PASSWORD: "must-not-replace-existing-password" } });
    expect((await authenticateUser("admin@example.org", adminPassword)).actor.uid).toBe(actorId);
    const snapshot = join(directory, "backup.sqlite");
    execFileSync(process.execPath, ["scripts/database-snapshot.mjs", "backup", snapshot], { env: process.env });
    const restored = join(directory, "restored.sqlite");
    execFileSync(process.execPath, ["scripts/database-snapshot.mjs", "restore", snapshot, restored]);
    const copy = createClient({ url: pathToFileURL(restored).href });
    try {
      const users = await copy.execute("SELECT id FROM users WHERE email = 'admin@example.org'");
      expect(users.rows[0].id).toBe(actorId);
      expect((await copy.execute("SELECT count(*) AS count FROM files")).rows[0].count).toBeGreaterThan(0);
    } finally { copy.close(); }
    expect(() => execFileSync(process.execPath, ["scripts/database-snapshot.mjs", "restore", snapshot, restored], { stdio: "pipe" })).toThrow();
  });
  it("returns stable error envelopes without exposing storage roots", async () => {
    const response = await apiRoute(new Request(`${origin}/api/test`), async () => { throw new Error(join(directory, "private-secret")); });
    const body = await response.text(); expect(response.status).toBe(500); expect(body).not.toContain(directory);
    expect(JSON.parse(body).error.code).toBe("INTERNAL_ERROR");
  });
});
