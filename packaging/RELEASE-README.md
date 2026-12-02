# ST-G local storage server — development preview

**This is a portable server preview, not the completed Tauri desktop application,
Windows background service, installer or managed Cloudflare Tunnel product.**
Do not use it as an internet-facing multi-customer storage service.

## Windows x64 portable ZIP

1. Download the Windows x64 ZIP from the GitHub prerelease and verify its SHA-256
   against the release checksums. Extract ALL files to a new directory.
2. Read `docs/SELF-HOSTED.md`, particularly the ACL, backup and single-writer
   constraints. A local browser is the current admin interface.
3. Double-click `Start-ST-G.cmd`. No separate Node/npm installation is needed;
   the ZIP includes the tested Node 22.22.3 runtime and Windows build dependencies.
4. On first run, provide your own administrator email/password. There is no
   shared/default password. Secrets are not passed as command-line arguments.
5. Open the localhost URL printed by the launcher. The server binds loopback
   only. Keep the console open; closing it stops the server.
6. Create a dedicated existing storage directory on NTFS outside the extracted
   application and app-data folders. Restrict its ACL to the server account and
   trusted OS administrators before use. No directory is automatically approved.
7. In Drives & Volumes, use the optional clipboard operator grant offered by
   the launcher to authorize approvals. It is process-lifetime only. Clear your
   clipboard/history after pasting. Customers must never receive this token.

Default persistent metadata path: `%LOCALAPPDATA%\ST-G\ServerPreview`. An explicit
absolute `STG_DATA_DIR` environment variable overrides it. A `PORT` environment
variable overrides 3000. The launcher intentionally refuses inherited external
DB URLs so it cannot accidentally migrate a configured cloud database.

Production cookie security is preserved. Use `http://localhost:<port>` as
printed, not a LAN IP. Modern browsers treat localhost as a trustworthy origin;
if your browser rejects Secure localhost cookies, use a proper local TLS reverse
proxy rather than weakening cookie policy. This preview does not install TLS.

The first-run marker only indicates setup ran; SQLite is the user source of
truth. If the database is missing/corrupt, stop and recover from backup. Do not
silently reset it or overwrite customer data. To intentionally initialize a new
empty installation, use a new empty STG_DATA_DIR rather than deleting old data.

## Upgrades, backup and uninstall

Stop the server and take a verified metadata AND object-root backup first.
Extract the next release to a different application directory, retaining the
same STG_DATA_DIR. The launcher applies pending migrations before serving.

Example backup using the bundled runtime (PowerShell, from the extracted folder):

```powershell
$env:STG_DATA_DIR = Join-Path $env:LOCALAPPDATA 'ST-G\ServerPreview'
.\node.exe scripts/database-snapshot.mjs backup E:\ST-G-Backups\new-snapshot.sqlite
```

The backup destination parent must already exist. Database-only backup is NOT
a full storage backup. Follow `docs/SELF-HOSTED.md` for object copying and
verified restore; integrated backup encryption is not implemented.

Uninstall means stop the console and remove the extracted application folder.
Metadata and object roots are outside it and must not be deleted implicitly.
There is no service/startup entry to remove: this preview installs neither.

## Included functionality

Local SQLite; existing staff authentication/roles/sessions/scoped API keys;
private PDF upload/validation/streaming/ranges; retention/trash/restore/manual
cleanup; persisted multi-root approvals; Windows CIM volume metadata; per-root
quotas; audit logs; metadata backup/restore; legacy compatibility.

## NOT included

Tauri/Rust desktop, native handle-relative Windows engine, Windows service,
autostart or crash restart, system tray, cloudflared/tunnel setup, isolated
customer tenancy/plans/payments/portal, encryption UI, native installer or code
signing. Automatic drive-letter remapping and automatic self-hosted retention
scheduling are also pending. The server must be launched manually after reboot.

The Windows package build runs a real HTTP smoke test on Windows before upload;
that is not full Windows security/SCM/installer certification. Check the release
notes for actual assets and verification status. `release-manifest.json` lists
the build's platform/runtime/commit and explicitly absent components.
