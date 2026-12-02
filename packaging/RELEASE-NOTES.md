# ST-G Local Storage Server — Windows x64 Development Preview 1

**Runnable portable server preview. Not the completed Tauri desktop app, Windows service, installer, or managed tunnel product. Not intended for public multi-customer hosting.**

## Download and start

1. Download `ST-G-Server-Preview-windows-x64.zip` and `SHA256SUMS.txt` below. GitHub's automatically generated source archives are source code, not the runnable application.
2. Verify the ZIP using PowerShell `Get-FileHash .\ST-G-Server-Preview-windows-x64.zip -Algorithm SHA256` and compare with `SHA256SUMS.txt`.
3. Extract the complete ZIP; open `START-HERE.md` and the included self-hosted operating/security documentation.
4. Double-click `Start-ST-G.cmd`, choose your own administrator credentials, and open the printed localhost URL. Keep the console open. A separate Node/npm installation is not required.
5. Default metadata is outside the application at `%LOCALAPPDATA%\ST-G\ServerPreview`. Approve a dedicated existing storage root with restrictive filesystem ACLs in Drives & Volumes. No root is automatically trusted. Back up metadata, signing key and object roots before upgrades.

## Implemented

- Local persistent SQLite with migrations, existing staff auth/roles/sessions/scoped API keys.
- Private filesystem PDF storage, streaming uploads/downloads, range support and integrity checks.
- Persisted root approvals/quotas/policy checks, immutable object placement, real Windows CIM volume inventory and admin controls.
- Existing retention/trash/restore/manual cleanup, audit logs, verified metadata snapshot/restore and documented legacy integration.
- Portable Windows x64 server with bundled Node 22.22.3, dependency notices and checksums.

## Verification

Release publishing depends on successful Linux regression and Windows package jobs in the same GitHub Actions run. The regression suite contains 195 tests across 17 files, plus application/core typechecks, lint and builds. The actual Windows packaged server is smoke-tested with real SQLite administrator bootstrap, login, OS volume discovery, root approval, PDF upload/finalization, signed download and range requests. The PowerShell launcher is syntax-checked; interactive browser/first-run UX is not end-to-end automated. This is not native Windows security, service or installer certification.

## Explicitly unfinished / operating limits

No Tauri/Rust desktop, native handle-relative Windows engine, Windows service/autostart/crash restart/tray, bundled cloudflared, tunnel management, customer tenancy/plans/payments/portal, signed installer or code signing. Launch manually after reboot. Single writer process and trusted-local-writer filesystem ACLs are required. Automatic drive-letter repair and automated self-hosted retention scheduling are pending. Database snapshots alone are not full backups; integrated backup encryption is absent. No public deployment/TLS has been provisioned.

Read the included `docs/SELF-HOSTED.md` and `docs/SELF-HOSTED-ARCHITECTURE.md` for threat model, remaining TOCTOU constraints, backup/recovery and migration instructions. Do not expose the transitional management routes to the public internet.
