import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";

export interface DetectedVolume {
  id: string;
  identityKind: "windows-volume-guid" | "linux-mount-source";
  /** True only when the OS supplied a persistent volume GUID. */
  stableIdentity: boolean;
  label: string;
  filesystem: string;
  mountPaths: string[];
  capacityBytes: number | null;
  availableBytes: number | null;
  usedBytes: number | null;
  kind: "fixed" | "removable" | "unknown";
}
export interface VolumeInventory {
  volumes: DetectedVolume[];
  checkedAt: string;
  platform: string;
  error: string | null;
}

const execute = promisify(execFile);
// Constant script only. No user-controlled command, path, interpolation or shell.
// CIM enumerates volume metadata; it never recursively enumerates user files.
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
@(Get-CimInstance -ClassName Win32_Volume | Where-Object { $_.DriveType -in 2,3 } | ForEach-Object {
  [pscustomobject]@{
    id = $_.DeviceID
    label = $_.Label
    filesystem = $_.FileSystem
    mountPath = $_.Name
    driveLetter = $_.DriveLetter
    capacity = if ($null -eq $_.Capacity) { $null } else { [string]$_.Capacity }
    available = if ($null -eq $_.FreeSpace) { $null } else { [string]$_.FreeSpace }
    driveType = $_.DriveType
  }
}) | ConvertTo-Json -Compress -Depth 3
`;

function bytes(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}
function metrics(capacity: number | null, available: number | null) {
  if (capacity === null || available === null || available > capacity) {
    return { capacityBytes: capacity, availableBytes: null, usedBytes: null };
  }
  return { capacityBytes: capacity, availableBytes: available, usedBytes: capacity - available };
}

export function parseWindowsVolumes(raw: string): DetectedVolume[] {
  const json: unknown = JSON.parse(raw.replace(/^\uFEFF/, "") || "[]");
  const rows = Array.isArray(json) ? json : [json];
  if (rows.length > 512) throw new Error("Volume inventory exceeds supported size.");
  const result: DetectedVolume[] = [];
  for (const value of rows) {
    if (!value || typeof value !== "object") throw new Error("Invalid Windows volume inventory.");
    const row = value as Record<string, unknown>;
    if (typeof row.id !== "string" || !/^\\\\\?\\Volume\{[0-9a-f-]{36}\}\\$/i.test(row.id)) throw new Error("Windows did not supply a volume GUID.");
    if (row.driveType !== 2 && row.driveType !== 3) continue;
    const paths = new Set<string>();
    if (typeof row.mountPath === "string" && win32.isAbsolute(row.mountPath) && !row.mountPath.startsWith("\\\\")) paths.add(win32.normalize(row.mountPath));
    if (typeof row.driveLetter === "string" && /^[A-Z]:$/i.test(row.driveLetter)) paths.add(`${row.driveLetter.toUpperCase()}\\`);
    // Unmounted/GUID-only volumes are shown but cannot be approved by a guessed letter.
    result.push({ id: row.id.toLowerCase(), identityKind: "windows-volume-guid", stableIdentity: true,
      label: typeof row.label === "string" && row.label ? row.label : "Unnamed volume",
      filesystem: typeof row.filesystem === "string" ? row.filesystem : "Unknown", mountPaths: [...paths],
      ...metrics(bytes(row.capacity), bytes(row.available)), kind: row.driveType === 2 ? "removable" : "fixed" });
  }
  if (new Set(result.map((volume) => volume.id)).size !== result.length) throw new Error("Duplicate volume identity.");
  return result;
}

interface Mount { id: string; source: string; filesystem: string; path: string; }
function unescapeMount(value: string): string { return value.replace(/\\(040|011|012|134)/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))); }
const DISK_FILESYSTEMS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "ntfs", "ntfs3", "fuseblk", "zfs", "vfat", "exfat", "overlay"]);

export function parseLinuxMounts(raw: string): Mount[] {
  const mounts: Mount[] = [];
  for (const line of raw.trim().split("\n")) {
    const [before, after] = line.split(" - ");
    if (!after) continue;
    const fields = before.split(" "); const details = after.split(" ");
    if (fields.length < 6 || details.length < 3 || !DISK_FILESYSTEMS.has(details[0])) continue;
    const path = unescapeMount(fields[4]);
    if (!isAbsolute(path)) continue;
    const source = unescapeMount(details[1]);
    // Mount source is not a hardware GUID. Mark this explicitly as non-stable.
    const id = `linux-${createHash("sha256").update(`${source}\0${fields[3]}\0${fields[2]}\0${details[0]}`).digest("hex").slice(0, 40)}`;
    mounts.push({ id, source, filesystem: details[0], path });
  }
  return mounts;
}

/** Discover OS volume metadata only; never scan directory contents. */
async function queryVolumes(): Promise<VolumeInventory> {
  const checkedAt = new Date().toISOString();
  try {
    if (process.platform === "win32") {
      const powershell = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const { stdout } = await execute(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64")],
        { timeout: 12000, maxBuffer: 1024 * 1024, windowsHide: true, encoding: "utf8" });
      return { volumes: parseWindowsVolumes(stdout.trim()), checkedAt, platform: process.platform, error: null };
    }
    if (process.platform !== "linux") throw new Error("Volume discovery is supported on Windows and Linux only.");
    const mounts = parseLinuxMounts(await readFile("/proc/self/mountinfo", "utf8"));
    const grouped = new Map<string, DetectedVolume>();
    for (const mount of mounts) {
      const existing = grouped.get(mount.id);
      if (existing) { existing.mountPaths.push(mount.path); continue; }
      let capacity: number | null = null; let available: number | null = null;
      try {
        const info = await statfs(mount.path, { bigint: true });
        capacity = bytes(info.blocks * info.bsize); available = bytes(info.bavail * info.bsize);
      } catch { /* Preserve unknown rather than returning invented zero capacity. */ }
      grouped.set(mount.id, { id: mount.id, identityKind: "linux-mount-source", stableIdentity: false,
        label: mount.source, filesystem: mount.filesystem, mountPaths: [mount.path],
        ...metrics(capacity, available), kind: "unknown" });
    }
    return { volumes: [...grouped.values()], checkedAt, platform: process.platform, error: null };
  } catch {
    return { volumes: [], checkedAt, platform: process.platform, error: "OS volume discovery failed. Check OS permissions and volume-provider availability." };
  }
}

// Coalesce concurrent discovery, but do not cache completed identity results.
// A slow CIM provider cannot spawn one PowerShell process per dashboard poll.
let inFlight: Promise<VolumeInventory> | undefined;
export function discoverVolumes(): Promise<VolumeInventory> {
  inFlight ??= queryVolumes().finally(() => { inFlight = undefined; });
  return inFlight;
}

/** Longest enclosing mount wins; a nested mount must never inherit approval. */
export function volumeForPath(path: string, volumes: DetectedVolume[], platform: string = process.platform): DetectedVolume | null {
  const paths = platform === "win32" ? win32 : { resolve, relative, isAbsolute, sep };
  const target = paths.resolve(path);
  let match: DetectedVolume | null = null; let length = -1;
  for (const volume of volumes) {
    for (const mount of volume.mountPaths) {
      const root = paths.resolve(mount);
      const rel = paths.relative(root, target);
      if (rel === "" || (rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel))) {
        if (root.length > length) { length = root.length; match = volume; }
      }
    }
  }
  return match;
}
