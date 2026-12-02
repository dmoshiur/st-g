import { createHmac, timingSafeEqual } from "node:crypto";
import { validateKey } from "./path-safety.ts";

export interface StorageCapability {
  version: 1;
  method: "GET" | "PUT" | "DELETE";
  pathname: string;
  expiresAt: number;
  contentLength?: number;
  contentType?: string;
  filename?: string;
  disposition?: "inline" | "attachment";
}

export class CapabilityError extends Error {
  constructor() { super("Missing, expired or invalid storage capability."); this.name = "CapabilityError"; }
}

function validate(value: unknown, now: number): asserts value is StorageCapability {
  if (!value || typeof value !== "object") throw new CapabilityError();
  const item = value as StorageCapability;
  if (item.version !== 1 || !["GET", "PUT", "DELETE"].includes(item.method) ||
      !Number.isSafeInteger(item.expiresAt) || item.expiresAt <= now || item.expiresAt > now + 86400 * 1000) throw new CapabilityError();
  try { validateKey(item.pathname); } catch { throw new CapabilityError(); }
  if (item.method === "PUT" && (!Number.isSafeInteger(item.contentLength) || item.contentLength! < 0 ||
      typeof item.contentType !== "string" || item.contentType.length > 150 || /[\r\n]/.test(item.contentType))) throw new CapabilityError();
  if (item.filename !== undefined && (typeof item.filename !== "string" || item.filename.length > 200)) throw new CapabilityError();
  if (item.disposition !== undefined && !["inline", "attachment"].includes(item.disposition)) throw new CapabilityError();
}

/** Explicit method, path, byte-count and expiry binding. Never sign arbitrary URLs. */
export function signCapability(value: StorageCapability, key: Buffer, now = Date.now()): string {
  if (key.length < 32) throw new Error("Storage signing keys require at least 32 random bytes.");
  validate(value, now);
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
}

export function verifyCapability(token: string, method: string, key: Buffer, now = Date.now()): StorageCapability {
  if (key.length < 32 || token.length > 4096 || !/^[\w-]+\.[\w-]+$/.test(token)) throw new CapabilityError();
  const [payload, signature] = token.split(".");
  const expected = createHmac("sha256", key).update(payload).digest();
  const actual = Buffer.from(signature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new CapabilityError();
  let value: unknown;
  try { value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { throw new CapabilityError(); }
  validate(value, now);
  if (value.method !== method) throw new CapabilityError();
  return value;
}
