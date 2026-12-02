import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { lstatSync, realpathSync } from "node:fs";

export class PathSafetyError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = "PathSafetyError";
  }
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/** Platform-independent keys: reject Windows paths even when running on Unix. */
export function validateKey(key: string): string[] {
  if (typeof key !== "string" || !key || key.length > 1024) {
    throw new PathSafetyError("Invalid storage key.", "INVALID_KEY");
  }
  if (isAbsolute(key) || win32.isAbsolute(key) || key.includes("\\")) {
    throw new PathSafetyError("Only relative, slash-separated keys are allowed.", "INVALID_KEY");
  }
  const parts = key.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.length > 200 ||
        /[<>:"|?*\x00-\x1f\x7f]/u.test(part) || /[. ]$/.test(part) ||
        RESERVED.test(part) || part.startsWith(".stg-")) {
      throw new PathSafetyError("Unsafe storage key component.", "INVALID_KEY");
    }
  }
  return parts;
}

// Canonical lowercase IDs prevent tenant aliases on case-insensitive Windows
// filesystems. Customer display names must never be passed as namespaces.
export function validateNamespace(namespace: string): void {
  if (!/^[a-z0-9_-]{1,80}$/.test(namespace) || RESERVED.test(namespace)) {
    throw new PathSafetyError("Invalid tenant namespace.", "INVALID_NAMESPACE");
  }
}

export function resolveWithinRoot(root: string, key: string): string {
  const target = resolve(root, ...validateKey(key));
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new PathSafetyError("Path escapes storage root.", "ESCAPE");
  }
  return target;
}

/**
 * Check EVERY existing component, including parents of missing destinations.
 * Call before mkdir/open/unlink, not after. Dangling symlinks are rejected too.
 * Root ACLs must prevent other processes changing directories during operations;
 * Node has no portable dir-handle-relative API for eliminating that race.
 */
export function assertInsideRoot(root: string, target: string): string {
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new PathSafetyError("Path escapes storage root.", "ESCAPE");
  }
  let current = root;
  const device = lstatSync(root).dev;
  const parts = rel.split(sep);
  for (let i = 0; i <= parts.length; i++) {
    if (i > 0) current = resolve(current, parts[i - 1]);
    try {
      const info = lstatSync(current);
      if (info.dev !== device) throw new PathSafetyError("Nested mountpoints are not allowed inside storage roots.", "MOUNT_ESCAPE");
      if (info.isSymbolicLink()) throw new PathSafetyError("Links are not allowed in storage.", "SYMLINK_ESCAPE");
      if (i < parts.length && !info.isDirectory()) throw new PathSafetyError("Invalid parent directory.", "NOT_DIRECTORY");
      if (info.isFile() && info.nlink > 1) throw new PathSafetyError("Hard-linked objects are not allowed.", "HARDLINK");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
  return target;
}

/** Approval is explicit; never creates or scans directories outside this root. */
export function canonicalRoot(path: string): string {
  if (!isAbsolute(path)) throw new PathSafetyError("Storage roots must be absolute.", "INVALID_ROOT");
  const root = resolve(path);
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(root) !== root) {
    throw new PathSafetyError("Approve a canonical directory, not a symlink.", "INVALID_ROOT");
  }
  if (resolve(root, "..") === root) throw new PathSafetyError("Approve a dedicated directory, not a drive root.", "INVALID_ROOT");
  return root;
}

/** Display names are metadata only; never use them as storage keys. */
export function safeFileName(displayName: string): string {
  const name = String(displayName).normalize("NFC").replace(/[<>:"/\\|?*\x00-\x1f\x7f]/gu, "_")
    .replace(/^\.+|[. ]+$/g, "").slice(0, 180);
  return !name || RESERVED.test(name) ? "file" : name;
}
