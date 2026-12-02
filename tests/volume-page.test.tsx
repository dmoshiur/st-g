// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { VolumesPayload } from "@/types/volume";
import VolumesPage from "@/app/admin/(protected)/volumes/page";

// Rendering fixtures only. Runtime discovery/approval/placement are covered
// against real SQLite, OS metadata and filesystem objects in volume-registry.
const state = vi.hoisted(() => ({ data: null as VolumesPayload | null, loading: false, refreshing: false, error: null as string | null }));
vi.mock("@/hooks/use-query", () => ({ useQuery: () => ({ ...state, refresh: vi.fn() }) }));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement | undefined;
function fixture(): VolumesPayload {
  return { backend: "local", platform: "linux", checkedAt: "2026-12-02T12:00:00Z", discoveryError: null,
    managementEnabled: false, legacyRoot: null,
    volumes: [{ id: "fixture-mount-id", identityKind: "linux-mount-source", stableIdentity: false,
      label: "Fixture volume with unavailable capacity", filesystem: "ext4", mountPaths: ["/media/fixture"],
      capacityBytes: null, availableBytes: null, usedBytes: null, kind: "unknown" }], roots: [] };
}
async function render() {
  container ??= document.createElement("div");
  if (!container.isConnected) document.body.append(container);
  root ??= createRoot(container);
  await act(async () => { root!.render(<VolumesPage />); });
  return container;
}
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined; container?.remove(); container = undefined;
  vi.restoreAllMocks(); state.data = null; state.loading = false; state.refreshing = false; state.error = null;
});

describe("live volume control page boundaries", () => {
  it("renders unknown metrics honestly and disables changes without the independent grant", async () => {
    state.data = fixture();
    const persist = vi.spyOn(Storage.prototype, "setItem");
    const page = await render();
    expect(page.textContent).toContain("Drives & Volumes");
    expect(page.textContent).toContain("not hardware GUIDs");
    expect([...page.querySelectorAll("dd")].map((element) => element.textContent)).toEqual(["Unknown", "Unknown", "Unknown"]);
    const approve = [...page.querySelectorAll("button")].find((button) => button.textContent?.includes("Verify & approve"));
    expect(approve?.disabled).toBe(true);
    expect(page.textContent).toContain("STG_LOCAL_MANAGEMENT_TOKEN");
    expect(persist).not.toHaveBeenCalled();
  });
  it("retains data and entered controls while refreshing and labels refresh failures", async () => {
    state.data = fixture(); await render();
    const firstForm = container!.querySelector("form");
    state.loading = true; state.refreshing = true;
    await render();
    expect(container!.querySelector("form")).toBe(firstForm);
    expect(container!.textContent).toContain("Fixture volume with unavailable capacity");
    state.error = "Connection unavailable"; state.loading = false; state.refreshing = false;
    await render();
    expect(container!.querySelector("[role=alert]")?.textContent).toContain("Last successful data is retained");
  });
  it("does not present local drive controls for the selected cloud backend", async () => {
    state.data = { ...fixture(), backend: "vercel", volumes: [] };
    const page = await render();
    expect(page.textContent).toContain("Vercel backend is selected");
    expect(page.querySelector("form")).toBeNull();
    expect(page.querySelector("input[type=password]")).toBeNull();
  });
});
