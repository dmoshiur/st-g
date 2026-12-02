export interface VolumeSummary {
  id: string;
  identityKind: "windows-volume-guid" | "linux-mount-source";
  stableIdentity: boolean;
  label: string;
  filesystem: string;
  mountPaths: string[];
  capacityBytes: number | null;
  availableBytes: number | null;
  usedBytes: number | null;
  kind: "fixed" | "removable" | "unknown";
}
export interface ApprovedRootSummary {
  id: string;
  label: string;
  path: string;
  volumeId: string;
  enabled: boolean;
  isDefault: boolean;
  quotaBytes: number;
  approvedAt: string;
  status: "online" | "unavailable";
  error: string | null;
  fileCount: number;
  metadataBytes: number;
  pendingBytes: number;
}
export interface VolumesPayload {
  backend: "local" | "vercel";
  platform: string;
  checkedAt: string;
  discoveryError: string | null;
  managementEnabled: boolean;
  legacyRoot: string | null;
  volumes: VolumeSummary[];
  roots: ApprovedRootSummary[];
}
