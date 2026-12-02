# Local self-hosted foundation

**Status: development foundation, not the completed Windows desktop product.**

Local operation now uses the existing authenticated Next.js application with a
real filesystem storage adapter, local SQLite, persisted multi-root approvals,
and a live Drives & Volumes control page. No Turso or Vercel account is
required. There is not yet a Tauri application, Windows SCM service, installer,
Rust-native volume operations, automatic startup, or managed Cloudflare Tunnel.
Do not deploy this checkpoint as a public multi-customer storage service.
See [the architecture and phase gates](SELF-HOSTED-ARCHITECTURE.md).

## Requirements and scope

- Node.js 22+ and `npm ci` for this transitional server.
- A dedicated existing directory on a filesystem supporting hard links (NTFS
  on Windows; ext4 tested on Linux). FAT/exFAT/network-share behavior is not
  certified. Atomic publication fails rather than silently switching to an
  unsafe overwrite/copy fallback.
- **One server/writer process per approved root.** No PM2 cluster, multiple
  Next.js replicas, or serverless deployment for local storage. The in-process
  write queue serializes integrity, publication, and quota checks.
- Restrict directory ACLs to the server identity and trusted OS administrators.
  Node's portable filesystem APIs do not eliminate malicious local
  directory-swap/reparse-point races. Do not let customers or untrusted local
  users write directly into these directories.
- Use HTTPS for production authentication. Existing production cookies remain
  Secure/HttpOnly/SameSite; security is not weakened for an HTTP deployment.
- This compatibility application is still a **shared staff PDF library** with
  admin/editor/viewer roles. Do not create customers as staff users expecting
  tenant isolation. The core adapter's namespace boundary is not a completed
  customer authorization model.

## First local run

### Windows / PowerShell

```powershell
npm ci
Copy-Item .env.example .env.local
# Create an EMPTY dedicated directory on the chosen NTFS volume.
New-Item -ItemType Directory -Path D:\ST-G-Storage
```

Review the directory's ACL with Windows security administration tools. Remove
inherited write access by untrusted users, and grant the intended server account
access. This checkpoint does not create a service account or harden ACLs for you.
Do not use `D:\`, your user profile, Downloads, or a shared directory as a root.

Edit `.env.local`:

```dotenv
STORAGE_BACKEND=local
STG_DATA_DIR=C:\ProgramData\ST-G
STG_APPROVED_STORAGE_ROOT=D:\ST-G-Storage
STG_LOCAL_QUOTA_BYTES=10737418240
STG_MAX_FILE_BYTES=104857600
NEXT_PUBLIC_APP_URL=http://localhost:3000
INITIAL_ADMIN_EMAIL=your-admin@example.org
INITIAL_ADMIN_PASSWORD=choose-a-long-unique-password
```

The root variable is **explicit operator approval**, not automatic drive
selection. It is never inferred, auto-created, or chosen by scanning your disks.
Set limits appropriate for your actual free space; quota is not a physical disk
capacity reading. Protect `.env.local` and use a real unique password.

```powershell
npm run db:migrate
# Remove INITIAL_ADMIN_EMAIL / INITIAL_ADMIN_PASSWORD from .env.local afterward.
npm run dev:local
```

Open `http://localhost:3000/admin/login`. The `dev:local` command binds only loopback; the original `dev` command
retains its all-interface binding for development/preview compatibility. It is not a Windows service and stops when the process stops.

For a TLS-protected production build of the transitional server:

```powershell
npm run build
npm run start:local
```

`npm start` retains the repository's `0.0.0.0` default. Use `start:local`
explicitly and configure an authenticated TLS reverse proxy before any broader
access. The installer/service will own binding and firewall policy in a later
phase. Native desktop administration is not implemented by these commands.

### Linux development

Use an existing private directory, for example `/srv/st-g/objects`, and an
absolute `STG_DATA_DIR` writable only by the server account. Set the same
variables above with Linux paths; then run the same npm commands. Integration
tests use temporary directories, never real customer data.

## Persisted Drives & Volumes controls

After applying migration `003_storage_roots.sql`, the administrator can use
`/admin/volumes` to view real OS inventory and approved roots. Windows inventory
uses a **constant PowerShell/CIM query** of Win32_Volume (not Rust yet) and
records each volume's GUID, filesystem, label, mount path, capacity/free space
and fixed/removable classification. Linux development inventory uses kernel
mount metadata plus `statfs`; its mount-source IDs are explicitly **not** stable
hardware GUIDs. Neither implementation scans unapproved directory contents.
Unavailable capacity is displayed as unknown, not zero.

Storage changes need two independent grants: an administrator session with
same-origin protection, and `STG_LOCAL_MANAGEMENT_TOKEN` configured on the
server with at least 32 random characters. Generate a token locally:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Put that value in the protected server environment, **never** in a
`NEXT_PUBLIC_*` variable, restart the server, and enter it in the page's
password field. The browser holds it only in memory and sends it in a header;
click Lock or reload to clear it. Changes are disabled without server
configuration; an administrator session by itself is insufficient. Inventory
reads remain administrator-only. These are transitional web management routes,
not the final native IPC channel. Keep them off public tunnel ingress; the
restricted public listener has not yet been built.

Approval requires an existing, empty, dedicated canonical directory outside
the application and app-data directory. Select the containing observed volume,
a label and a root quota, confirm restricted OS permissions, and approve it.
Only after that explicit approval passes validation does ST-G perform a small
write/sync/hard-link/delete capability probe inside the selected root. Failed
probes do not produce an approval. Root identity and approval audit are stored
transactionally in SQLite. Nested/overlapping roots, symlink aliases, wrong
volumes and arbitrary non-empty directories are rejected.

To retain an existing environment-configured root, use **Adopt legacy root**
with its exact configured path. It keeps the `primary` identity and existing
`legacy/` object namespace, without relocating files. Do this before removing
`STG_APPROVED_STORAGE_ROOT` from configuration. Once approvals are persisted,
the server can run using only the registry; the environment setting is optional.

Multiple roots are supported. Select **Use for new uploads** to change the
default. Object placement is stored before bytes arrive and is immutable across
later target changes and process restarts. Active/trash files predating the
registry remain on the original `primary` root, never the newly selected target.
A file that was authorized before the target changed stays on its assigned root.
The old multipart bridge flow also records placement before creating metadata.
No root is used as an automatic fallback when another disconnects.

Disabling writes leaves reads available, does not remove files, and prevents
uploads/deletions. Select another enabled default before disabling the current
default. Quota edits are available through the authenticated policy API; uploads
recheck current policy and quota before publication, so a mid-stream disable or
quota reduction fails closed. Physical volume metrics and file-metadata usage
are displayed separately. Root removal and automatic file relocation are not
offered by this checkpoint.

Each persisted access checks the observed volume identity, canonical directory,
and persisted device/directory fingerprint, including when a new adapter
instance starts. Replacement directories fail even at the same pathname.
Reconnecting the same directory at its original mount path works; a drive-letter
change **does not automatically rewrite paths**. The GUID check blocks writing
to a different drive at the old letter. Native handle-based GUID remounting,
notifications and reapproval/repair flows still need implementation/testing.
Windows PowerShell discovery and path behavior are not certified by Linux tests;
security tests for the parser use explicitly identified CIM fixtures.

## Persistent data layout

```text
STG_DATA_DIR/
  st-g.sqlite             existing schema: auth, metadata, settings, audit, etc.
  st-g.sqlite-wal         SQLite WAL while active
  st-g.sqlite-shm         SQLite shared memory while active
  storage-signing.key     random 32-byte capability signing key; secret

STG_APPROVED_STORAGE_ROOT/
  legacy/                 existing shared staff document namespace (on each approved root)
    pdfs/YYYY/MM/<server-generated-UUID>.pdf
    health/<random probe>.bin  (removed after an explicit deep probe)
```

Defaults, when `STG_DATA_DIR` is omitted:

- Windows: `%ProgramData%\ST-G`.
- Linux: `$XDG_DATA_HOME/st-g` or `~/.local/share/st-g`.

Use the same explicit absolute data directory for migration, server, backup,
and later the service. Defaults are independent of the checkout directory but
can differ between OS accounts. Environment-only legacy approvals still use configuration and an in-process
fingerprint. Adopt that root in the persisted registry to retain volume GUID
and directory fingerprint checks across adapter/process restarts. A detected
identity change fails closed, but automatic remapping after drive-letter
changes requires the future native implementation.

SQLite schema migrations remain in `migrations/`; the migration runner enables
WAL for local databases and runs each version once in a write transaction.
Existing passwords and session/API-key formats are unchanged. Every app
connection enables foreign-key enforcement. Run migrations before startup.

## Backend selection and legacy deployments

`STORAGE_BACKEND=local` explicitly chooses local storage.
`STORAGE_BACKEND=vercel` explicitly retains Vercel Private Blob. Without an
explicit selection, an existing Vercel deployment or Blob credential continues
using Blob; otherwise the default is local **with writes disabled until a root
is approved**. Missing/invalid local configuration never falls back to Blob,
and missing Blob configuration never writes to the local disk as a fallback.

Explicit database URL precedence remains compatible:
`TURSO_DATABASE_URL`, `DIRECT_DATABASE_URL`, then `DATABASE_URL`.
Without any URL, the app and migration runner use the same local SQLite file.
Tokens are not passed to a local file database. Prefer absolute URLs for an
existing database; relative `file:` URLs retain their original cwd semantics.

**Changing backend configuration does not migrate existing bytes.** Back up,
copy/export using the old provider's supported tools, preserve `storage_path`,
verify every object and checksum in isolation, and only then switch the live
backend. There is no automated Blob/Turso import in this checkpoint.
Never point local mode at existing cloud metadata and assume its PDFs moved.

## Upload/download protocol

The dashboard receives a local `uploadUrl` from `/api/files/upload/init` even
when it requests `directToStorage: true`. It PUTs the browser File directly with
progress, cancellation, and timeouts. Files above 8 MiB skip the optional
whole-file browser duplicate hint; the engine computes SHA-256 incrementally.
The local PUT persists its server-computed digest. The existing `/complete`
validates size and PDF signatures before activation and keeps that authoritative
digest rather than a client-supplied duplicate hint.
The Blob SDK flow is retained for `STORAGE_BACKEND=vercel`.

Existing `/api/v1/storage/upload/init` → `PUT uploadUrl` → `/complete` clients
can use local mode without changing authentication headers. Use this protocol
for large files. The old multipart bridge endpoint is preserved but still
buffers multipart data; it is not the large-file streaming transport.

`/api/storage/object?token=...` is a data-plane capability endpoint, not a file
server or management API. Tokens are HMAC-bound to operation, server-generated
object key, expiry, and (for PUT) exact byte count/type. PUT requires a pending,
unexpired DB row, and publication never overwrites an existing object. GET
requires a currently active, unexpired DB row and supports single byte ranges.
Invalid ranges return 416 and `Content-Range: bytes */<size>`.

Treat signed URLs as bearer credentials. Do not log their query strings or put
them into analytics. Application logs redact token-bearing URLs. Upstream
proxy access logging needs equivalent query redaction. Issued URLs remain
valid until their expiry unless the file state is revoked (trash/delete/expiry)
or the signing key is rotated; revoking the issuing API key/session alone does
not revoke an already-issued URL. This matches the legacy signed-link model,
not immediate principal-bound customer authorization.

## Backup and restore

Commands load `.env.local` if present. Existing shell variables take precedence.
Snapshots include root approvals and object placement, as well as password hashes, API-key digests, sessions and potentially
sensitive metadata. They are **not encrypted by this tool**; protect with OS
ACLs/encrypted backup media. Integrated encryption is pending.

```powershell
npm run db:backup -- E:\ST-G-Backups\snapshot-2026-12-02.sqlite
npm run db:restore -- E:\ST-G-Backups\snapshot-2026-12-02.sqlite E:\ST-G-Recovery\candidate.sqlite
```

Parent directories must already exist. Outputs must not exist. Backup uses
SQLite `VACUUM INTO`, then integrity, foreign-key, and migration-table checks;
it does not copy an inconsistent live WAL file. Restore prepares and verifies
a **new** database and never overwrites the running database. Commands exit
nonzero on corruption, invalid source, existing destination or publication
failure. Filesystem hard-link support is required for no-clobber publication.

A database snapshot alone is **not a complete storage backup**:

1. Stop incoming traffic and shut down the server cleanly; ensure no writer is
   still active. This checkpoint has no service/quiesce button.
2. Take the database snapshot and separately copy the entire approved object
   root while writes remain stopped. Preserve relative names and hashes.
3. Back up protected configuration and `storage-signing.key` separately, or
   deliberately omit the key and invalidate all old signed links on restore.
4. Store the backup outside approved roots and outside the Git checkout.
5. Test restoration into isolated new directories before resuming traffic.

To activate a restored candidate: keep the server stopped, retain the original
DB and associated WAL/SHM as a recovery set, move them aside together, then put
the verified candidate at the configured DB path (or set `DATABASE_URL` to its
absolute file URL). Never mix an old WAL/SHM with a restored database. Restore
the matching object root, run migrations, verify login and multiple
preview/downloads, check lifecycle and quotas, then reopen traffic. Revoke
sessions/API keys if backups may have been exposed.

## Failure and recovery behavior

- Missing/unapproved/disconnected root: no alternate directory is used.
  The engine rejects operations. Persisted approvals reject changed volume and directory identities
  even on a fresh adapter. Legacy environment-only roots do not have those
  persisted guarantees until adopted. Automatic GUID-based remapping remains
  pending.
- Interrupted stream or wrong byte count/hash: temporary bytes are removed
  and no final object is published.
- Process/power loss: `.stg-upload-*` staging files can remain inside approved
  roots. There is no automatic unknown-file sweeper yet. With the server
  stopped, reconcile against pending DB rows and preserve bytes before removing
  stale staging files. A crash between hard-link publication and staging unlink
  can leave two links to the same object; the adapter fails closed on hard-linked
  final files until an operator verifies and removes the stale staging link.
- Metadata-finalization error: the existing pending/orphan lifecycle keeps bytes
  for retry. Use the existing complete retry before re-uploading.
- Volume full: the API reports 507 for ENOSPC. No overwrite/fallback volume is
  attempted. Quota is enforced against committed bytes, including trash until
  physical deletion; staging overhead still needs free-space headroom.
- Retention cleanup: existing manual/cron routes remain. Self-hosted automatic
  scheduling has **not** been implemented; Vercel Cron does not run on your PC.
- Do not edit customer files behind the server's back. Metadata/object
  reconciliation and managed repair tools are later-phase acceptance gates.

## Verification

```bash
npm ci
npm run typecheck
npm run platform:typecheck
npm run lint
npm test
npm run platform:build
npm run build
```

The normal test command includes existing tests, portable engine security tests,
and real local SQLite/filesystem lifecycle and snapshot integration tests.
No cloud account, live production credential, or mock production data is used.
Windows live CIM/ACL/reparse/physical drive removal, SCM, cloudflared and installer/reboot tests
remain required on Windows before a Windows release can be claimed.
