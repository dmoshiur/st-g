import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { LocalFilesystemStorage, parseRange } from "../src/core/storage/local-filesystem.js";
import { resolveWithinRoot, safeFileName } from "../src/core/storage/path-safety.js";

let directory: string;
let root: string;
let engine: LocalFilesystemStorage;
const put = (key: string, body: Buffer | Readable = Buffer.from("hello"), sizeBytes = 5, namespace = "customer-a") =>
  engine.put({ rootId: "disk", namespace, key, body, sizeBytes, contentType: "text/plain" });
async function text(key: string, range?: string): Promise<string> {
  const object = await engine.get("disk", "customer-a", key, { range });
  const chunks: Buffer[] = [];
  for await (const chunk of object.stream as Readable) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "stg-engine-"));
  root = join(directory, "approved");
  await mkdir(root);
  engine = new LocalFilesystemStorage({ maxFileBytes: 16 * 1024 * 1024 });
  engine.addRoot({ id: "disk", path: root, label: "Test approved root", enabled: true, quotaBytes: 1024 ** 3 });
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe("approved roots and tenant boundaries", () => {
  it("never auto-approves a root", async () => {
    const empty = new LocalFilesystemStorage();
    expect((await empty.healthCheck()).configured).toBe(false);
    await expect(empty.get("disk", "customer-a", "x")).rejects.toMatchObject({ code: "UNKNOWN_ROOT" });
  });
  it("requires existing dedicated canonical roots and refuses overlap", async () => {
    expect(() => engine.addRoot({ id: "missing", path: join(directory, "missing"), label: "x", enabled: true, quotaBytes: null })).toThrow();
    await mkdir(join(root, "nested"));
    expect(() => engine.addRoot({ id: "nested", path: join(root, "nested"), label: "x", enabled: true, quotaBytes: null })).toThrow(/overlap/);
    expect(() => engine.addRoot({ id: "same", path: root, label: "x", enabled: true, quotaBytes: null })).toThrow(/overlap/);
  });
  it("supports multiple approved roots independently", async () => {
    const other = join(directory, "other"); await mkdir(other);
    engine.addRoot({ id: "second", path: other, label: "Second", enabled: true, quotaBytes: null });
    await engine.put({ rootId: "second", namespace: "customer-a", key: "x", body: Buffer.from("abc"), sizeBytes: 3, contentType: "text/plain" });
    expect(await engine.exists("disk", "customer-a", "x")).toBe(false);
    expect((await engine.usage("second")).usedBytes).toBe(3);
    const config = engine.listRoots(); config[0].path = directory;
    expect(engine.listRoots()[0].path).toBe(root);
  });
  it("keeps customer namespaces isolated", async () => {
    await put("private.txt");
    expect(await engine.exists("disk", "customer-b", "private.txt")).toBe(false);
    expect(await engine.list("disk", "customer-b")).toEqual([]);
    await expect(put("x", Buffer.from("hello"), 5, "../customer-a")).rejects.toThrow();
  });
  it("rejects Windows device namespaces and case-alias tenant IDs", async () => {
    for (const namespace of ["Customer-a", "CON", "con", "nul", "com1", "lpt1"]) {
      await expect(put("x", Buffer.from("hello"), 5, namespace)).rejects.toMatchObject({ code: "INVALID_NAMESPACE" });
    }
  });
  it("rejects overlapping directories even when a child name begins with two dots", async () => {
    const nested = join(root, "..archive"); await mkdir(nested);
    expect(() => engine.addRoot({ id: "nested", path: nested, label: "Nested", enabled: true, quotaBytes: null })).toThrow(/overlap/);
  });
  it("detects disconnection and rejects a replacement directory at the same path", async () => {
    await rename(root, `${root}-offline`);
    await expect(put("x")).rejects.toMatchObject({ code: "VOLUME_OFFLINE" });
    await mkdir(root);
    await expect(put("x")).rejects.toMatchObject({ code: "VOLUME_CHANGED" });
    await rm(root, { recursive: true });
    await rename(`${root}-offline`, root);
    await put("x");
    expect(await text("x")).toBe("hello");
  });
  it("honors read-only approvals", async () => {
    engine.removeRoot("disk");
    engine.addRoot({ id: "disk", path: root, label: "Read only", enabled: false, quotaBytes: null });
    await expect(put("x")).rejects.toMatchObject({ code: "ROOT_READ_ONLY" });
  });
});

describe("path and link security", () => {
  it.each(["../escape", "a/../../escape", "a/../x", "/etc/passwd", "C:\\Windows\\system.ini", "C:secret", "\\\\server\\share", "a\\..\\x", "x\0y", "a//b", "./x", "CON", "NUL.txt", "a.", "a ", "x:ads", ".stg-upload-internal", "a/", ""]) ("rejects unsafe key %j", async (key) => {
    expect(() => resolveWithinRoot(root, key)).toThrow();
    await expect(put(key)).rejects.toThrow();
  });
  it("sanitizes display names without using them as paths", () => {
    expect(safeFileName("../report.pdf")).toBe("_report.pdf");
    expect(safeFileName("NUL.txt")).toBe("file");
    expect(safeFileName("abc\r\n.pdf")).toBe("abc__.pdf");
  });
  it("refuses a root symlink", async () => {
    await symlink(root, join(directory, "alias"), "dir");
    expect(() => engine.addRoot({ id: "alias", path: join(directory, "alias"), label: "Alias", enabled: true, quotaBytes: null })).toThrow();
  });
  it("blocks writes through a parent symlink BEFORE mkdir and never scans its target", async () => {
    const outside = join(directory, "outside"); await mkdir(outside);
    await mkdir(join(root, "customer-a"));
    await symlink(outside, join(root, "customer-a", "escape"), "dir");
    await expect(put("escape/new/x")).rejects.toMatchObject({ code: "SYMLINK_ESCAPE" });
    expect(await readdir(outside)).toEqual([]);
    await expect(engine.list("disk", "customer-a", { recursive: true })).rejects.toMatchObject({ code: "SYMLINK_ESCAPE" });
    await expect(engine.delete("disk", "customer-a", "escape")).rejects.toThrow();
  });
  it("blocks dangling and final-file symlinks", async () => {
    await mkdir(join(root, "customer-a"));
    await symlink(join(directory, "missing"), join(root, "customer-a", "dangling"));
    await expect(put("dangling")).rejects.toMatchObject({ code: "SYMLINK_ESCAPE" });
    const outside = join(directory, "secret"); await writeFile(outside, "private");
    await symlink(outside, join(root, "customer-a", "secret"));
    await expect(engine.get("disk", "customer-a", "secret")).rejects.toMatchObject({ code: "SYMLINK_ESCAPE" });
    expect(await readFile(outside, "utf8")).toBe("private");
  });
  it("rejects existing hard links to outside files", async () => {
    await mkdir(join(root, "customer-a"));
    const outside = join(directory, "secret"); await writeFile(outside, "private");
    await link(outside, join(root, "customer-a", "linked"));
    await expect(engine.get("disk", "customer-a", "linked")).rejects.toMatchObject({ code: "HARDLINK" });
  });
});

describe("streaming integrity, publication, and quotas", () => {
  it("streams, hashes, reads ranges, and counts actual stored bytes", async () => {
    let produced = 0;
    const stream = Readable.from((async function* () {
      for (let i = 0; i < 128; i++) { produced++; yield Buffer.alloc(64 * 1024, 97); }
    })());
    const result = await put("large.bin", stream, 8 * 1024 * 1024);
    expect(produced).toBe(128);
    expect(result.contentHash).toBe(createHash("sha256").update(Buffer.alloc(8 * 1024 * 1024, 97)).digest("hex"));
    expect(await text("large.bin", "bytes=2-5")).toBe("aaaa");
    expect((await engine.usage("disk")).usedBytes).toBe(8 * 1024 * 1024);
    expect(await readdir(join(root, "customer-a"))).toEqual(["large.bin"]);
  });
  it("does not expose an object while receiving its bytes", async () => {
    let unblock!: () => void;
    const block = new Promise<void>((resolve) => { unblock = resolve; });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const upload = put("pending", Readable.from((async function* () { yield Buffer.from("he"); started(); await block; yield Buffer.from("llo"); })()));
    await ready;
    expect(await engine.exists("disk", "customer-a", "pending")).toBe(false);
    unblock(); await upload;
    expect(await text("pending")).toBe("hello");
  });
  it("never overwrites and removes staged bytes after conflicts", async () => {
    await put("same");
    await expect(put("same", Buffer.from("world"))).rejects.toMatchObject({ code: "EEXIST" });
    expect(await text("same")).toBe("hello");
    expect(await readdir(join(root, "customer-a"))).toEqual(["same"]);
  });
  it.each([3, 7])("rejects actual/declaration mismatches (%i) and cleans up", async (declared) => {
    await expect(put("bad", Buffer.from("hello"), declared)).rejects.toMatchObject({ code: "SIZE_MISMATCH" });
    expect(await readdir(join(root, "customer-a"))).toEqual([]);
  });
  it("cleans partial uploads after stream errors", async () => {
    const broken = Readable.from((async function* () { yield Buffer.from("he"); throw new Error("connection lost"); })());
    await expect(put("broken", broken)).rejects.toThrow("connection lost");
    expect(await readdir(join(root, "customer-a"))).toEqual([]);
  });
  it("checks supplied integrity hashes before publication", async () => {
    await expect(engine.put({ rootId: "disk", namespace: "customer-a", key: "bad", body: Buffer.from("hello"),
      sizeBytes: 5, contentType: "text/plain", contentHash: "bad" })).rejects.toMatchObject({ code: "HASH_MISMATCH" });
    expect(await engine.exists("disk", "customer-a", "bad")).toBe(false);
  });
  it.each([-1, NaN, Infinity, 1.5, 100 * 1024 ** 2])("rejects invalid/excessive size %s", async (size) => {
    await expect(put("bad", Buffer.from("hello"), size)).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
  });
  it("serializes concurrent quota checks and counts trashed bytes until deleted", async () => {
    engine.removeRoot("disk"); engine.addRoot({ id: "disk", path: root, label: "Quota", enabled: true, quotaBytes: 5 });
    const results = await Promise.allSettled([put("a"), put("b")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.code).toBe("ROOT_QUOTA_EXCEEDED");
    await engine.delete("disk", "customer-a", "a");
    await put("b");
  });
  it("does not let stale tenant usage bypass quotas during concurrent writes", async () => {
    engine = new LocalFilesystemStorage({ quotas: { getUsage: async () => ({ usedBytes: 0, quotaBytes: 5 }) } });
    engine.addRoot({ id: "disk", path: root, label: "Quota", enabled: true, quotaBytes: null });
    const results = await Promise.allSettled([put("a"), put("b")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason.code).toBe("TENANT_QUOTA_EXCEEDED");
  });
  it("rechecks a root policy changed while an upload is in progress", async () => {
    let writable = true;
    engine = new LocalFilesystemStorage({ authorizeRoot: async (_id, write) => {
      if (write && !writable) throw new Error("Storage write grant revoked.");
    } });
    engine.addRoot({ id: "disk", path: root, label: "Revocable", enabled: true, quotaBytes: null });
    const stream = Readable.from((async function* () { yield Buffer.from("he"); writable = false; yield Buffer.from("llo"); })());
    await expect(put("revoked", stream)).rejects.toThrow("grant revoked");
    expect(await readdir(join(root, "customer-a"))).toEqual([]);
  });
  it("rechecks a quota reduced during a streaming upload before publishing", async () => {
    const stream = Readable.from((async function* () {
      yield Buffer.from("he");
      engine.setRootPolicy("disk", { enabled: true, quotaBytes: 4 });
      yield Buffer.from("llo");
    })());
    await expect(put("over-quota", stream)).rejects.toMatchObject({ code: "ROOT_QUOTA_EXCEEDED" });
    expect(await readdir(join(root, "customer-a"))).toEqual([]);
  });
  it("enforces an authoritative tenant quota provider", async () => {
    engine = new LocalFilesystemStorage({ quotas: { getUsage: async () => ({ usedBytes: 4, quotaBytes: 5 }) } });
    engine.addRoot({ id: "disk", path: root, label: "Quota", enabled: true, quotaBytes: null });
    await expect(put("a")).rejects.toMatchObject({ code: "TENANT_QUOTA_EXCEEDED" });
  });
});

describe("file and folder lifecycle", () => {
  it("copies, moves, lists, and deletes without affecting another namespace", async () => {
    await put("nested/a"); await put("nested/a", Buffer.from("other"), 5, "customer-b");
    await engine.copy("disk", "customer-a", "nested/a", "nested/b");
    await engine.move("disk", "customer-a", "nested/b", "renamed/c");
    expect(await text("renamed/c")).toBe("hello");
    expect(await engine.exists("disk", "customer-a", "nested/b")).toBe(false);
    await expect(engine.move("disk", "customer-a", "nested/a", "renamed/c")).rejects.toMatchObject({ code: "EEXIST" });
    expect((await engine.list("disk", "customer-a", { recursive: true })).filter((e) => !e.isDirectory).map((e) => e.key).sort()).toEqual(["nested/a", "renamed/c"]);
    expect(await engine.delete("disk", "customer-a", "nested/a")).toBe(true);
    expect(await engine.delete("disk", "customer-a", "nested/a")).toBe(false);
    expect(await engine.exists("disk", "customer-b", "nested/a")).toBe(true);
  });
  it("creates and deletes empty folders only", async () => {
    await engine.createFolder("disk", "customer-a", "empty/sub");
    await engine.deleteFolder("disk", "customer-a", "empty/sub");
    await put("empty/file");
    await expect(engine.deleteFolder("disk", "customer-a", "empty")).rejects.toMatchObject({ code: "ENOTEMPTY" });
  });
});

describe("HTTP byte ranges", () => {
  it.each([
    ["bytes=0-3", 10, { start: 0, end: 3 }], ["bytes=3-", 10, { start: 3, end: 9 }],
    ["bytes=-3", 10, { start: 7, end: 9 }], ["bytes=-20", 10, { start: 0, end: 9 }],
    ["bytes=0-99", 10, { start: 0, end: 9 }], ["bytes=10-", 10, null], ["bytes=4-1", 10, null],
    ["bytes=-0", 10, null], ["bytes=-", 10, null], ["bytes=0-1,3-5", 10, null],
    ["bytes=0-1", 0, null], ["bytes=9007199254740992-", 10, null],
  ])("parses %s of %i bytes", (range, size, expected) => { expect(parseRange(range, size)).toEqual(expected); });
  it("returns 206 and 416 with appropriate content ranges", async () => {
    await put("x");
    const partial = await engine.get("disk", "customer-a", "x", { range: "bytes=-2" });
    expect(partial.statusCode).toBe(206); expect(partial.contentRange).toBe("bytes 3-4/5");
    (partial.stream as Readable).destroy();
    const invalid = await engine.get("disk", "customer-a", "x", { range: "bytes=20-" });
    expect(invalid.statusCode).toBe(416); expect(invalid.contentRange).toBe("bytes */5");
  });
});
