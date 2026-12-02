-- Approved storage is application data, not an inferred drive-letter setting.
-- Existing files stay in the explicitly approved legacy `primary` root.
CREATE TABLE storage_roots (
  id text PRIMARY KEY,
  label text NOT NULL,
  canonical_path text NOT NULL UNIQUE,
  volume_id text NOT NULL,
  identity_kind text NOT NULL CHECK (identity_kind IN ('windows-volume-guid', 'linux-mount-source')),
  device_id text NOT NULL,
  directory_id text NOT NULL,
  quota_bytes integer NOT NULL CHECK (quota_bytes >= 0),
  enabled integer NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  is_default integer NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  approved_by text NOT NULL REFERENCES users(id),
  approved_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX storage_roots_one_default ON storage_roots(is_default) WHERE is_default = 1;
-- Placement precedes the file metadata insert for legacy direct API uploads.
-- Keep it separate so every adapter call (including retries) resolves the same
-- approved root even if the default changes before metadata finalization.
CREATE TABLE storage_object_locations (
  storage_path text PRIMARY KEY,
  root_id text NOT NULL REFERENCES storage_roots(id),
  created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX storage_object_locations_root_idx ON storage_object_locations(root_id);
