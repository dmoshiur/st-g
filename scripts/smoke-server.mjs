import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const application = path.resolve(process.argv[2] ?? "dist/ST-G-Server-Preview-win32-x64");
const executable = path.join(application, process.platform === "win32" ? "node.exe" : "node");
const directory = await mkdtemp(path.join(tmpdir(), "stg-release-smoke-"));
const objects = path.join(directory, "objects"); await mkdir(objects);
const canonicalObjects = await realpath(objects);
const socket = createServer(); socket.listen(0, "127.0.0.1"); await once(socket, "listening");
const port = socket.address().port; await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
const origin = `http://localhost:${port}`;
const password = randomBytes(24).toString("base64url");
const operatorToken = randomBytes(32).toString("base64url");
const env = { ...process.env, NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: String(port),
  STORAGE_BACKEND: "local", STG_DATA_DIR: path.join(directory, "metadata"), NEXT_PUBLIC_APP_URL: origin,
  STG_LOCAL_MANAGEMENT_TOKEN: operatorToken, INITIAL_ADMIN_EMAIL: "release-smoke@example.org", INITIAL_ADMIN_PASSWORD: password };
for (const name of ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "DIRECT_DATABASE_URL", "DIRECT_DATABASE_AUTH_TOKEN", "DATABASE_URL", "STG_APPROVED_STORAGE_ROOT", "BLOB_STORE_ID", "BLOB_READ_WRITE_TOKEN", "VERCEL"]) delete env[name];
let child; let logs = "";
try {
  execFileSync(executable, ["scripts/migrate.mjs"], { cwd: application, env, stdio: "pipe" });
  delete env.INITIAL_ADMIN_EMAIL; delete env.INITIAL_ADMIN_PASSWORD;
  child = spawn(executable, ["server.js"], { cwd: application, env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Packaged server startup timed out.")), 60000);
    const collect = (chunk) => {
      logs = (logs + chunk.toString()).slice(-30000);
      if (/Ready in/i.test(logs)) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on("data", collect); child.stderr.on("data", collect);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Packaged server exited early (${code}).`)); });
  });
  let cookie = "";
  async function api(url, options = {}) {
    const response = await fetch(new URL(url, origin), { ...options,
      headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers } });
    const payload = await response.json();
    assert(response.ok && payload.success, `HTTP ${response.status}: ${payload.error?.code ?? "Invalid response"}`);
    return { response, data: payload.data };
  }
  const login = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "release-smoke@example.org", password }) });
  cookie = login.response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  assert(cookie.includes("storage_gateway_session="));
  const listing = (await api("/api/volumes")).data;
  assert(!listing.discoveryError, listing.discoveryError);
  let volume; let length = -1;
  for (const candidate of listing.volumes) for (const mount of candidate.mountPaths) {
    const rel = path.relative(mount, canonicalObjects);
    if ((rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) && mount.length > length) {
      volume = candidate; length = mount.length;
    }
  }
  assert(volume, "OS inventory must identify the real smoke-test storage volume.");
  await api("/api/volumes", { method: "POST", headers: { "x-stg-management-token": operatorToken },
    body: JSON.stringify({ path: canonicalObjects, volumeId: volume.id, label: "Release smoke test", quotaBytes: 1024 ** 3, confirmApproval: true }) });
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
  const initialized = (await api("/api/files/upload/init", { method: "POST", body: JSON.stringify({ originalName: "smoke.pdf", size: pdf.length, mimeType: "application/pdf", directToStorage: true }) })).data;
  await api(initialized.uploadUrl, { method: "PUT", body: pdf, headers: { "Content-Type": "application/pdf" } });
  await api(`/api/files/${initialized.file.id}/complete`, { method: "POST", body: "{}" });
  const authorized = (await api(`/api/files/${initialized.file.id}/download`)).data;
  const downloaded = await fetch(new URL(authorized.url, origin));
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), pdf);
  const range = await fetch(new URL(authorized.url, origin), { headers: { Range: "bytes=0-7" } });
  assert.equal(range.status, 206); assert.equal(await range.text(), "%PDF-1.4");
  console.log(`PASS: packaged ${process.platform}/${process.arch} server — real SQLite bootstrap/login, OS discovery, root approval, upload, PDF finalization, download and range.`);
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, "exit"); child.kill(); await stopped;
  }
  await rm(directory, { recursive: true, force: true });
}
