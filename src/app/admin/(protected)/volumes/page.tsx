"use client";

import { useState, type FormEvent } from "react";
import { AlertTriangle, CheckCircle2, HardDrive, LockKeyhole, RefreshCw, ShieldCheck } from "lucide-react";
import { useQuery } from "@/hooks/use-query";
import { apiFetch } from "@/lib/client/api";
import { formatBytes } from "@/utils/format";
import { useToast } from "@/components/providers";
import { AsyncButton } from "@/components/ui/button";
import { CardsSkeleton, ErrorState } from "@/components/ui/feedback";
import type { VolumesPayload } from "@/types/volume";

const GiB = 1024 ** 3;
const size = (bytes: number | null) => bytes === null ? "Unknown" : formatBytes(bytes);

export default function VolumesPage() {
  const query = useQuery<VolumesPayload>("/api/volumes", { refreshIntervalMs: 10000 });
  const { toast } = useToast();
  // Operator grant is held in memory only; never persist it in browser storage.
  const [grant, setGrant] = useState("");
  const [volumeId, setVolumeId] = useState("");
  const [path, setPath] = useState("");
  const [label, setLabel] = useState("");
  const [quotaGiB, setQuotaGiB] = useState("10");
  const [confirmed, setConfirmed] = useState(false);
  const [adoptLegacy, setAdoptLegacy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const data = query.data;
  const headers = { "x-stg-management-token": grant };
  const canManage = Boolean(data?.managementEnabled && grant.length >= 32);

  async function approve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canManage || !confirmed) return;
    setBusy(true); setFormError(null);
    try {
      const quotaBytes = Number(quotaGiB) * GiB;
      if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1) throw new Error("Choose a positive quota representable in whole bytes.");
      await apiFetch("/api/volumes", { method: "POST", headers,
        body: JSON.stringify({ path, volumeId, label, quotaBytes, confirmApproval: true, adoptLegacy }) });
      setConfirmed(false); setPath(""); setLabel(""); setAdoptLegacy(false);
      query.refresh(); toast("Storage root approved", "success");
    } catch (error) { setFormError(error instanceof Error ? error.message : "Storage approval failed."); }
    finally { setBusy(false); }
  }
  async function change(id: string, patch: object) {
    try {
      await apiFetch(`/api/volumes/${id}`, { method: "PATCH", headers, body: JSON.stringify(patch) });
      query.refresh(); toast("Storage policy updated", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "Storage policy update failed.", "error");
      throw error;
    }
  }

  if (!data && query.loading) return <CardsSkeleton />;
  if (!data) return <ErrorState message={query.error ?? "Drive information is unavailable."} onRetry={query.refresh} />;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><p className="text-xs uppercase tracking-[0.2em] text-ink-faint">Storage control plane</p>
          <h1 className="mt-2 text-2xl font-semibold text-ink">Drives &amp; Volumes</h1>
          <p className="mt-2 text-sm text-ink-muted">Live operating-system volume metadata. Only explicitly approved directories can store application files.</p></div>
        <button type="button" className="btn-secondary" onClick={query.refresh} disabled={query.refreshing}>
          <RefreshCw className={`h-4 w-4 ${query.refreshing ? "animate-spin" : ""}`} /> Refresh
        </button>
      </div>
      {data.backend !== "local" ? <div className="card p-5 text-sm text-ink-muted">The Vercel backend is selected. Drive discovery and approvals are disabled. Choose STORAGE_BACKEND=local on the server to use local storage.</div> : <>
        {(query.error || data.discoveryError) && <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-600 dark:text-red-300">{query.error || data.discoveryError} Last successful data is retained; do not treat stale capacities as current.</div>}
        {data.platform !== "win32" && <div className="flex gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-200"><AlertTriangle className="h-5 w-5 shrink-0" /><p>Linux development inventory uses mount-source identities, not hardware GUIDs. Windows discovery reads volume GUIDs through CIM; native Rust drive operations and Windows certification are still pending.</p></div>}
        <section aria-labelledby="detected-volumes">
          <h2 id="detected-volumes" className="mb-3 text-base font-semibold text-ink">Detected volumes <span className="font-normal text-ink-faint">({data.volumes.length})</span></h2>
          <div className="grid gap-4 lg:grid-cols-2">
            {data.volumes.map((volume) => <article key={volume.id} className="card space-y-4 p-5">
              <div className="flex items-start gap-3"><span className="rounded-lg bg-sky-500/10 p-2.5 text-sky-500"><HardDrive className="h-5 w-5" /></span>
                <div className="min-w-0 flex-1"><h3 className="font-semibold text-ink">{volume.label}</h3><p className="mt-1 break-all font-mono text-xs text-ink-muted">{volume.mountPaths.join(", ") || "No usable mount path"}</p></div>
                <span className="rounded-md bg-slate-500/10 px-2 py-1 text-xs text-ink-muted">{volume.filesystem}</span></div>
              <dl className="grid grid-cols-3 gap-3 text-sm"><div><dt className="text-xs text-ink-faint">Capacity</dt><dd className="mt-1 font-medium text-ink">{size(volume.capacityBytes)}</dd></div><div><dt className="text-xs text-ink-faint">Used on volume</dt><dd className="mt-1 font-medium text-ink">{size(volume.usedBytes)}</dd></div><div><dt className="text-xs text-ink-faint">Available</dt><dd className="mt-1 font-medium text-ink">{size(volume.availableBytes)}</dd></div></dl>
              {volume.capacityBytes !== null && volume.capacityBytes > 0 && volume.usedBytes !== null && <div className="h-1.5 overflow-hidden rounded-full bg-slate-500/10" role="meter" aria-label={`${volume.label} volume usage`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(volume.usedBytes / volume.capacityBytes * 100)}><div className="h-full rounded-full bg-sky-500" style={{ width: `${Math.min(100, volume.usedBytes / volume.capacityBytes * 100)}%` }} /></div>}
              <p className="break-all font-mono text-[11px] text-ink-faint">{volume.id}</p><p className="text-xs text-ink-muted">{volume.kind} · {volume.stableIdentity ? "Stable OS volume GUID" : "Development mount identity"} · Not automatically approved</p>
            </article>)}
            {!data.volumes.length && <p className="card p-5 text-sm text-ink-muted">No supported volumes reported by the operating system. No drives were scanned for file contents.</p>}
          </div>
          <p className="mt-3 text-xs text-ink-faint">Observed {new Date(data.checkedAt).toLocaleString()}. Volume usage includes other applications, not just ST-G files.</p>
        </section>

        <section className="card p-5" aria-labelledby="operator-access">
          <h2 id="operator-access" className="flex items-center gap-2 font-semibold text-ink"><LockKeyhole className="h-4 w-4 text-sky-500" /> Local operator authorization</h2>
          <p className="mt-2 text-sm text-ink-muted">Storage changes require your administrator session plus a separate server-configured operator token. This token is never saved in browser storage. Clearing it locks these controls.</p>
          {data.managementEnabled ? <div className="mt-4 flex max-w-2xl gap-2"><label className="sr-only" htmlFor="operator-grant">Local operator token</label><input id="operator-grant" type="password" autoComplete="off" value={grant} onChange={(event) => setGrant(event.target.value)} className="field-input min-w-0 flex-1" placeholder="Enter local operator token" /><button type="button" className="btn-secondary" onClick={() => setGrant("")} disabled={!grant}>Lock</button></div> : <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">Changes are disabled. On the server, configure STG_LOCAL_MANAGEMENT_TOKEN with at least 32 random characters and restart. Never share it with customer clients or add it to a NEXT_PUBLIC variable.</p>}
        </section>

        <section aria-labelledby="approved-roots"><h2 id="approved-roots" className="mb-3 text-base font-semibold text-ink">Approved storage roots</h2>
          <div className="space-y-3">{data.roots.map((root) => <article key={root.id} className="card p-5">
            <div className="flex flex-wrap items-start justify-between gap-3"><div><h3 className="flex items-center gap-2 font-semibold text-ink">{root.status === "online" ? <CheckCircle2 className="h-4 w-4 text-emerald-500" /> : <AlertTriangle className="h-4 w-4 text-red-500" />}{root.label}{root.isDefault && <span className="rounded bg-sky-500/10 px-2 py-0.5 text-xs font-normal text-sky-600 dark:text-sky-300">Upload target</span>}</h3><p className="mt-2 break-all font-mono text-xs text-ink-muted">{root.path}</p></div>
              <div className="flex flex-wrap gap-2">{!root.isDefault && root.enabled && <AsyncButton className="btn-secondary" disabled={!canManage || root.status !== "online"} onClick={() => change(root.id, { isDefault: true })}>Use for new uploads</AsyncButton>}
                <AsyncButton className="btn-secondary" disabled={!canManage || root.isDefault} onClick={() => change(root.id, { enabled: !root.enabled })}>{root.enabled ? "Disable writes" : "Enable writes"}</AsyncButton>
              </div></div>
            <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-4"><div><dt className="text-xs text-ink-faint">Policy</dt><dd className="mt-1 text-ink">{root.enabled ? "Writes enabled" : "Read-only"}</dd></div><div><dt className="text-xs text-ink-faint">Root quota</dt><dd className="mt-1 text-ink">{size(root.quotaBytes)}</dd></div><div><dt className="text-xs text-ink-faint">Stored metadata / files</dt><dd className="mt-1 text-ink">{size(root.metadataBytes)} / {root.fileCount}</dd></div><div><dt className="text-xs text-ink-faint">Pending declared bytes</dt><dd className="mt-1 text-ink">{size(root.pendingBytes)}</dd></div></dl>
            {root.error && <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-300">{root.error}</p>}
            <p className="mt-3 text-xs text-ink-faint">Placement is retained when the upload target changes. Disabling writes does not delete files or disable reads. Root removal and automatic relocation are deliberately not offered.</p>
          </article>)}{!data.roots.length && <p className="card p-5 text-sm text-ink-muted">No persisted approvals yet. Select a detected volume and explicitly approve a dedicated directory below.</p>}</div>
          {data.legacyRoot && <p className="mt-3 break-all text-sm text-ink-muted">Configured legacy root: <code>{data.legacyRoot}</code>. Explicitly adopt it below to persist its identity without moving files.</p>}
        </section>

        <section className="card p-5" aria-labelledby="approve-root"><h2 id="approve-root" className="flex items-center gap-2 font-semibold text-ink"><ShieldCheck className="h-4 w-4 text-sky-500" /> Approve a storage directory</h2>
          <p className="mt-2 text-sm text-ink-muted">Create an empty dedicated directory using the operating system and restrict its ACL to the storage account and trusted administrators first. ST-G will verify the selected volume identity, directory identity and atomic-write support. It will not create or scan directories elsewhere.</p>
          <form className="mt-5 space-y-4" onSubmit={approve}>
            <div className="grid gap-4 sm:grid-cols-2"><label className="space-y-1.5 text-sm text-ink-muted"><span>Detected volume</span><select required className="field-input w-full" value={volumeId} onChange={(event) => setVolumeId(event.target.value)}><option value="">Select a volume</option>{data.volumes.filter((volume) => volume.mountPaths.length).map((volume) => <option key={volume.id} value={volume.id}>{volume.label} · {volume.mountPaths.join(", ")}</option>)}</select></label>
              <label className="space-y-1.5 text-sm text-ink-muted"><span>Display label</span><input required maxLength={100} className="field-input w-full" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="Archive SSD" /></label>
              <label className="space-y-1.5 text-sm text-ink-muted"><span>Existing absolute directory</span><input required className="field-input w-full font-mono" value={path} onChange={(event) => setPath(event.target.value)} placeholder={data.platform === "win32" ? "D:\\ST-G-Storage" : "/srv/st-g/objects"} /></label>
              <label className="space-y-1.5 text-sm text-ink-muted"><span>Root quota (GiB)</span><input required type="number" min="0.001" step="any" className="field-input w-full" value={quotaGiB} onChange={(event) => setQuotaGiB(event.target.value)} /></label></div>
            {data.legacyRoot && <label className="flex items-start gap-2 text-sm text-ink-muted"><input type="checkbox" checked={adoptLegacy} onChange={(event) => setAdoptLegacy(event.target.checked)} className="field-check mt-1" /><span>Adopt the exact configured legacy root, preserving its existing contents. Do not use this for an arbitrary non-empty directory.</span></label>}
            <label className="flex items-start gap-2 text-sm text-ink-muted"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="field-check mt-1" /><span>I authorize ST-G to store private files inside this directory and confirm its OS permissions have been restricted.</span></label>
            {formError && <p role="alert" className="text-sm text-red-600 dark:text-red-300">{formError}</p>}
            <button className="btn-primary" type="submit" disabled={!canManage || !confirmed || !volumeId || busy || Boolean(data.discoveryError)}>{busy ? "Verifying and approving…" : "Verify & approve storage root"}</button>
          </form>
        </section>
      </>}
    </div>
  );
}
