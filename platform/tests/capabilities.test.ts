import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { signCapability, verifyCapability, type StorageCapability } from "../src/core/storage/capabilities.js";

const now = 1800000000000;
const key = randomBytes(32);
const value: StorageCapability = { version: 1, method: "PUT", pathname: "pdfs/server-generated.pdf", expiresAt: now + 60000,
  contentLength: 123, contentType: "application/pdf" };

describe("storage capability boundary", () => {
  it("round-trips a method/path/size-bound capability", () => {
    expect(verifyCapability(signCapability(value, key, now), "PUT", key, now)).toEqual(value);
  });
  it("rejects tampering, other methods, other signing keys, expiration, and malformed tokens", () => {
    const token = signCapability(value, key, now);
    const [payload, signature] = token.split(".");
    const altered = Buffer.from(JSON.stringify({ ...value, pathname: "other/file" })).toString("base64url");
    for (const candidate of [`${altered}.${signature}`, `${payload}.bad`, "", "{}", "a.b.c", "x".repeat(5000)]) {
      expect(() => verifyCapability(candidate, "PUT", key, now)).toThrow();
    }
    expect(() => verifyCapability(token, "GET", key, now)).toThrow();
    expect(() => verifyCapability(token, "PUT", randomBytes(32), now)).toThrow();
    expect(() => verifyCapability(token, "PUT", key, now + 60000)).toThrow();
    expect(() => verifyCapability(token, "PUT", Buffer.alloc(1), now)).toThrow();
  });
  it("rejects traversal, excessive lifetimes, invalid sizes and weak keys at issuance", () => {
    for (const change of [{ pathname: "../secret" }, { expiresAt: now }, { expiresAt: now + 86400001 },
      { contentLength: -1 }, { contentLength: NaN }, { contentType: "text/plain\r\nHeader: x" }]) {
      expect(() => signCapability({ ...value, ...change }, key, now)).toThrow();
    }
    expect(() => signCapability(value, Buffer.alloc(12), now)).toThrow();
  });
});
