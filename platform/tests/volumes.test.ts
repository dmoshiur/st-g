import { describe, expect, it } from "vitest";
import { discoverVolumes, parseLinuxMounts, parseWindowsVolumes, volumeForPath } from "../src/core/storage/volumes.js";

const guidA = "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\";
const guidB = "\\\\?\\Volume{87654321-1234-1234-1234-1234567890ab}\\";
const fixture = { id: guidA, label: "Data SSD", filesystem: "NTFS", mountPath: "D:\\", driveLetter: "D:", capacity: "1000000000", available: "250000000", driveType: 3 };

describe("OS volume metadata parsing (fixtures, not a fake runtime inventory)", () => {
  it("requires Windows GUID identity, calculates metrics and accepts a single CIM result", () => {
    const volumes = parseWindowsVolumes(JSON.stringify(fixture));
    expect(volumes[0]).toMatchObject({ id: guidA.toLowerCase(), label: "Data SSD", stableIdentity: true,
      identityKind: "windows-volume-guid", capacityBytes: 1000000000, availableBytes: 250000000, usedBytes: 750000000,
      mountPaths: ["D:\\"], kind: "fixed" });
  });
  it("retains the same GUID when a Windows drive letter changes", () => {
    const a = parseWindowsVolumes(JSON.stringify([fixture]));
    const b = parseWindowsVolumes(JSON.stringify([{ ...fixture, driveLetter: "F:", mountPath: "F:\\" }]));
    expect(a[0].id).toBe(b[0].id);
    expect(b[0].mountPaths).toEqual(["F:\\"]);
  });
  it("does not invent metrics or mount paths for unmounted/unavailable volumes", () => {
    const volume = parseWindowsVolumes(JSON.stringify([{ ...fixture, mountPath: guidA, driveLetter: null, capacity: null, available: null }]))[0];
    expect(volume.mountPaths).toEqual([]); expect(volume.capacityBytes).toBeNull(); expect(volume.usedBytes).toBeNull();
    expect(parseWindowsVolumes(JSON.stringify({ ...fixture, capacity: "1", available: "2" }))[0].availableBytes).toBeNull();
    expect(parseWindowsVolumes(JSON.stringify({ ...fixture, capacity: "99999999999999999999999" }))[0].capacityBytes).toBeNull();
  });
  it("rejects malformed, non-GUID and duplicate identities", () => {
    for (const raw of ["{", "null", JSON.stringify({ ...fixture, id: "D:" }), JSON.stringify([fixture, fixture])]) {
      expect(() => parseWindowsVolumes(raw)).toThrow();
    }
    expect(parseWindowsVolumes("")).toEqual([]);
    expect(parseWindowsVolumes(JSON.stringify({ ...fixture, driveType: 4 }))).toEqual([]);
  });
  it("matches the longest Windows mount, not a lookalike prefix or UNC path", () => {
    const volumes = parseWindowsVolumes(JSON.stringify([fixture,
      { ...fixture, id: guidB, mountPath: "D:\\Mounted\\Archive\\", driveLetter: null }]));
    expect(volumeForPath("D:\\Mounted\\Archive\\private", volumes, "win32")?.id).toBe(guidB.toLowerCase());
    expect(volumeForPath("d:\\other", volumes, "win32")?.id).toBe(guidA.toLowerCase());
    expect(volumeForPath("E:\\Data", volumes, "win32")).toBeNull();
    expect(volumeForPath("\\\\server\\share\\Data", volumes, "win32")).toBeNull();
  });
  it("parses mountinfo escaping and does not mistake the development identity for a hardware GUID", () => {
    const mounts = parseLinuxMounts("35 20 8:1 / /media/My\\040Disk rw,relatime - ext4 /dev/sda1 rw\n36 20 0:1 / /proc rw - proc proc rw\n");
    expect(mounts).toHaveLength(1); expect(mounts[0].path).toBe("/media/My Disk");
    expect(mounts[0].id).toMatch(/^linux-/);
    expect(parseLinuxMounts("invalid\n")).toEqual([]);
  });
  it("returns real OS inventory without file scanning on supported test hosts", async () => {
    if (!["linux", "win32"].includes(process.platform)) return;
    const inventory = await discoverVolumes();
    expect(inventory.error).toBeNull();
    expect(inventory.volumes.length).toBeGreaterThan(0);
    if (process.platform === "linux") expect(inventory.volumes.every((volume) => !volume.stableIdentity)).toBe(true);
    for (const volume of inventory.volumes) {
      if (volume.availableBytes !== null) expect(volume.availableBytes).toBeLessThanOrEqual(volume.capacityBytes!);
    }
  });
});
