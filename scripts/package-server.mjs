import { cp, mkdir, readdir, readFile, rm, writeFile, copyFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
if (process.version !== "v22.22.3") throw new Error("Release packaging requires Node 22.22.3 to match the bundled runtime license and tested build.");
const source = path.join(root, ".next", "standalone");
await access(path.join(source, "server.js"));
const output = path.join(root, "dist", `ST-G-Server-Preview-${process.platform}-${process.arch}`);
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
function safeAsset(filename) {
  const name = path.basename(filename);
  return !/^\.env(?:\.|$)/.test(name) && !/\.(?:sqlite(?:-wal|-shm)?|db|key|pem|pfx)$/i.test(name);
}
await cp(source, output, { recursive: true, filter: safeAsset });
await cp(path.join(root, ".next", "static"), path.join(output, ".next", "static"), { recursive: true });
for (const directory of ["migrations", "docs", "packaging/licenses"]) {
  await cp(path.join(root, directory), path.join(output, directory === "packaging/licenses" ? "licenses" : directory), { recursive: true, filter: safeAsset });
}
await mkdir(path.join(output, "scripts"), { recursive: true });
for (const script of ["local-config.mjs", "migrate.mjs", "database-snapshot.mjs"]) {
  await copyFile(path.join(root, "scripts", script), path.join(output, "scripts", script));
}
for (const filename of ["README.md", "API.md"]) await copyFile(path.join(root, filename), path.join(output, filename));
// Preserve actual license/notice files for packages traced into the runtime.
const notices = [];
async function legalFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Unexpected symlink in portable dependency tree.");
    const current = path.join(directory, entry.name);
    if (entry.isDirectory()) { await legalFiles(current); continue; }
    if (entry.name !== "package.json") continue;
    const manifest = JSON.parse(await readFile(current, "utf8"));
    notices.push({ name: manifest.name, version: manifest.version, license: manifest.license ?? "See package notices" });
    const sourceDirectory = path.join(root, path.relative(output, directory));
    let originals;
    try { originals = await readdir(sourceDirectory, { withFileTypes: true }); } catch { continue; }
    for (const legal of originals.filter((item) => item.isFile() && /^(?:licen[sc]e|notice|copying|copyright)(?:[.-]|$)/i.test(item.name))) {
      await copyFile(path.join(sourceDirectory, legal.name), path.join(directory, legal.name));
    }
  }
}
await legalFiles(path.join(output, "node_modules"));
await writeFile(path.join(output, "licenses", "DEPENDENCIES.json"), JSON.stringify(notices, null, 2) + "\n");
await copyFile(process.execPath, path.join(output, process.platform === "win32" ? "node.exe" : "node"));
if (process.platform === "win32") {
  for (const filename of ["Start-ST-G.cmd", "Start-ST-G.ps1"]) await copyFile(path.join(root, "packaging", "windows", filename), path.join(output, filename));
}
await copyFile(path.join(root, "packaging", "RELEASE-README.md"), path.join(output, "START-HERE.md"));
await writeFile(path.join(output, "release-manifest.json"), JSON.stringify({
  product: "ST-G local storage SERVER preview (not the Tauri desktop product)",
  version: "0.1.0-server-preview.1", platform: process.platform, arch: process.arch,
  node: process.version, commit: process.env.GITHUB_SHA ?? process.env.STG_BUILD_COMMIT ?? "local-unpublished-build",
  dataIncluded: false, windowsServiceIncluded: false, tauriIncluded: false, cloudflaredIncluded: false,
}, null, 2) + "\n");
console.log(output);
