# ST-G Windows-first transformation: audit and architecture

Date: 2026-12-02. This document distinguishes implemented code from the target
architecture. It is not a claim that the nine phases or Windows product are
complete.

## Repository audit: preservation map

The repository is not a frontend mockup. It has an existing first-party backend
with real data and integrations. The audit inventoried the Next.js pages,
components, route handlers, core libraries, migrations, scripts, tests and
operations documents. Compatibility-critical paths inspected include:

| Area | Existing source | Preserve / migration constraint |
| --- | --- | --- |
| Passwords | `src/lib/auth/password.ts`, password policy, migration bootstrap | Scrypt parameter-encoded hashes, salt and digest encoding must remain byte-compatible. No forced password reset merely to switch database/storage. |
| Sessions | `auth/session.ts`, `security/request-auth.ts`, auth routes | Opaque hashed tokens, 7-day lifetime, role lookup on each request, disable/delete checks, revocation and secure cookies. |
| User lifecycle | `db/users.ts`, user routes, user tests | Case-insensitive unique live email, soft-delete, self-lockout checks, generated temporary passwords and session revocation. These are staff accounts, NOT isolated customer accounts. |
| API credentials | `security/api-keys.ts`, `bearer-keys.ts`, `bridge/auth.ts` | Digest-only secrets; bearer, dual-header and legacy header compatibility; generic credential failures; fail-closed scopes; expiry, rotation and revocation. |
| Public API | `v1/files.ts`, `bridge/handlers.ts`, `/api/v1/*`, `API.md` | Existing route names, envelopes, request IDs, scopes, init/PUT/complete ownership, audit and upload logs. |
| Storage boundary | `storage/storage-service.ts`, `storage/index.ts`, `vercel-blob.ts` | Preserve interface while adding local adapter. Keep explicit legacy backend selection. Never silently redirect missing cloud storage into local files. |
| Upload lifecycle | dashboard init/complete routes, bridge handlers, document validation | Pending → verified active, exact bytes and PDF header/trailer checks, uploader authorization, orphan retry, duplicate hints. Client filenames are metadata, never disk paths. |
| Read transport | `files/serve.ts`, preview/download routes | Authenticate/authorize first; stream private bytes; single-range support and no permanent public object URL. Preserve 416 rather than returning a false 200. |
| File states | `files/lifecycle.ts`, `db/files.ts`, trash/restore/permanent-delete routes | `uploading → active/failed`; `active → trash/deleting`; `trash → active/deleting`; recoverable deletion → deleted. Retention uses UTC and optimistic lifecycle conditions. |
| Cleanup | `cleanup/*`, `db/cleanup-lock.ts`, retention/cron routes | Transactional lock, per-file failures, retryable deletion, stale-upload cleanup and audit. Self-hosting needs its own scheduler; Vercel Cron cannot provide it. |
| Database | `db/client.ts`, `001_initial.sql`, `002_users_status.sql`, `scripts/migrate.mjs` | Schema already SQLite-compatible. Preserve SQL placeholder/value/result translations, transaction boundaries, generated user status, migration history and existing data. No need for a second authentication database. |
| Other working features | categories/tags, favorites/recent, notifications, settings, webhooks and client components | Keep them available during incremental replacement. Customer UI must not remove the staff library or silently reinterpret legacy permissions. |
| Verification | auth/user/retention/UI/Blob tests and Blob HTTP emulator | Retain regression coverage, add filesystem and local DB integration coverage. Emulator is test-only, never a production backend. |
| Packaging/security | `next.config.ts`, `middleware.ts`, environment/config and operations docs | Keep server-only secrets, CSP, secure cookie policy. Existing Next admin routes are not a restricted native management listener. |

This is an architectural/core-path audit, not a completed penetration test or a
line-by-line security certification of every existing feature. Further review
is required as each module is migrated. Known inherited risks needing explicit
release gates include proxy-header/IP trust, broad shared-library legacy API
permissions, multipart buffering, webhook destination security, and exposing
staff management endpoints on the same listener as public traffic.

### Continued implementation: persisted volume approvals

Migration `003_storage_roots.sql` now adds the used, tested `storage_roots` and
`storage_object_locations` tables. The adapter consults this registry, verifies
volume/directory identity, and binds object placement before upload. Existing
legacy files stay on `primary`; changing upload targets does not relocate them.
Root policy updates and approvals write audit rows in the same transaction.

`/admin/volumes` and administrator-only `/api/volumes` now expose live OS metrics,
explicit approval, default-target selection and write enable/disable. Mutations
also require a separately configured operator-token header and same-origin
checks. The token is in memory only in the client. Windows inventory uses CIM
with a fixed PowerShell script; Linux uses mountinfo/statfs and explicitly marks
its identities non-stable. Windows execution is still unverified here. This is
a transitional management implementation, not the required Rust/Tauri/native
IPC solution or a safe public management listener.

Tests exercise actual SQLite and filesystem data, registry persistence in a
separate process, pre-registry legacy adoption, multi-root upload placement,
revoked write access, default changes during authorization, quota changes,
offline/replaced root rejection, and parser fixtures. No mock runtime inventory
is used by the application. See the local guide for operating constraints.

### Consequential decisions

1. **Incremental, not a rewrite.** Keep the existing app functional. Add the
   tested portable adapter behind its interface; do not duplicate users, API
   keys, or file state in a disconnected demo server.
2. **SQLite now, native ownership later.** The installed `@libsql/client`
   already supports local SQLite without a Turso account. The app and migration
   script now share a stable local default. This is not a mandatory cloud
   dependency and is not a commitment to a permanent Node-native storage core.
3. **Node adapter is transitional.** This sandbox has Node 22 but no Rust/Cargo,
   Windows SDK, SCM or Windows drive APIs. The implemented portable adapter is
   useful and testable now; it does not satisfy the final Rust/native-service
   requirements. Do not create unverified Rust/installer scaffolding and call it
   a working desktop product.
4. **Legacy shared permissions stay explicit.** Existing integrations access
   the staff library. Customer accounts need a new principal/tenant model,
   object ownership migration, and tests before exposure. Never translate a
   customer-supplied ID into a trusted namespace.
5. **Backend switches are not data migrations.** Existing explicit cloud
   configuration remains valid. Blob objects and Turso metadata need a
   separately verified import/export path before switching a live installation.

## Target process architecture — NOT implemented yet

```text
Windows SCM (automatic startup; independent of interactive login)
  └─ stg-service.exe (Rust; sole metadata/storage authority)
       ├─ local SQLite + schema/operation journal
       ├─ approved volumes by stable Windows volume GUID
       ├─ handle-relative filesystem engine
       ├─ authenticated management IPC (named pipe / restricted loopback)
       │    └─ Tauri 2 admin desktop + React/TypeScript frontend + tray
       ├─ restricted customer/public HTTP listener (loopback)
       │    ├─ versioned customer API
       │    └─ optional portal / compatibility gateway
       └─ supervised pinned cloudflared.exe
            └─ Cloudflare public hostname → customer listener only
```

The desktop is the primary control plane. Closing its window must not stop
storage. Core administration talks to the local service and works offline; it
must not depend on loading a hosted website into the WebView. Native operations
and persistent state belong to the service, not browser localStorage or the
Tauri window process.

The existing Next.js app can temporarily remain an optional portal/legacy
compatibility sidecar. It must eventually call an authenticated service adapter
rather than owning the same SQLite database through a second unconstrained
writer. Reuse compatible React components, but separate Next server-component
assumptions from the desktop frontend.

## Storage and Windows volume identity

- Enumerate volumes via native `FindFirstVolumeW`/`FindNextVolumeW`, mount-path
  APIs, filesystem/volume information and free-space APIs. Enumeration reads
  volume metadata, never recursively scans unapproved contents.
- Persist the volume GUID and selected relative dedicated root, label,
  approval identity/time, enabled/read-only state, filesystem and last-seen
  information. Drive letters are display/mount hints, not identity.
- Require explicit approval before creating service-owned storage directories.
  Apply an ACL for the service account and trusted administrators. Reject
  overlapping roots, unexpected remounts and system/application directories.
- Revalidate the GUID and opened directory/file identity on every operation.
  Use handle-based canonical paths, reparse-point inspection and final opened
  handles to prevent junction/symlink escapes and check/use races. A string
  prefix check is not sufficient for Windows security.
- Detect volume arrivals/removals; pause affected operations and fail with a
  stable unavailable code. Reattach only the same approved identity. Never
  write into an empty mountpoint or reassigned drive letter as a fallback.
- Object keys are server-generated IDs; original names/folders are metadata.
  Service-derived customer namespaces isolate bytes and indexed queries.
- Stream in bounded chunks with backpressure, cancellation, exact size and
  incremental SHA-256. Publish immutable objects without overwrite. Metadata
  rename/move should not need unsafe arbitrary client filesystem paths.
- Whole-root/customer quotas require transactional reservations including
  pending concurrent uploads. The portable adapter currently serializes one
  process and scans only approved roots; the native engine needs indexed
  accounting/reconciliation for large installations.
- Journal write → publish → metadata activation. Recover interruption at every
  boundary idempotently. Never delete unknown files solely because they are
  absent from an old database snapshot.

## Local database and customer migration

Continue versioned SQLite migrations; keep existing tables and hash formats.
Native migration code must consume the same ordered migration history with an
exclusive upgrade lock and a verified pre-upgrade backup. Use WAL, busy timeout,
foreign keys and bounded transactions. Preserve data under a persistent
application-data directory outside the installation folder.

Planned schema additions (not created as unused tables in this checkpoint):

- Approved volume/root registry and observed hardware identity (implemented in migration 003; Windows execution still needs validation).
- Customers separate from staff users; registration/approval/suspension state.
- Plans, customer-plan assignments, quotas and usage/reservation ledgers.
- Per-object tenant, root/volume, logical folder and transfer records.
- Manual payment verification records with actor/time/history.
- Tunnel/settings references to encrypted OS-protected credentials, never raw
  Cloudflare tokens in settings JSON.
- Backup catalog, integrity results and recovery operation journal.

Migrate legacy rows into an explicit staff-owned legacy library; do not assign
all old objects to an arbitrary new customer. Customer APIs must derive the
customer from the verified session/API-key record and apply tenant predicates
to every query, download, folder, quota, restore and deletion operation.

## Management/public trust boundary

- Separate listeners and route registries. Public ingress must not forward
  `/admin`, `/api/users`, `/api/settings`, volume approval, service controls,
  backup paths, tunnel secrets or arbitrary filesystem operations.
- Prefer a named pipe secured to the local desktop/service identities. If a
  local HTTP transport is needed, bind loopback, authenticate every request,
  enforce exact origins, prevent DNS rebinding and use revocable short-lived
  management grants. Loopback by itself is not authentication.
- Use OS-protected credential storage (DPAPI under the correct service identity
  on Windows). Do not expose tunnel credentials or management tokens in the
  frontend bundle, process command line, URLs, logs or exported diagnostics.
- Preserve scrypt compatibility during Rust migration. Use constant-time secret
  verification, fail-closed scopes, session revocation and generic key failures.
- Resolve proxy forwarding headers only from explicitly trusted local proxies.
  Rate-limit by verified identity and connection source; never blindly trust
  a public `X-Forwarded-For` header.
- Public signed capabilities need bounded expiry and byte counts. Decide and
  document principal-bound revocation for customer APIs; the current legacy
  signed URLs are not immediately invalidated by issuer-key revocation.
- Backup encryption must be authenticated and streaming, with an explicit
  recovery-key export/restore test. Do not call ACL-only storage encryption.

## Service, tunnel and installer lifecycle

Native service requirements:

- SCM automatic startup before login where permissions allow; dedicated
  least-privilege account; configured crash-restart policy and event logging.
- Graceful stop: stop accepting writes, drain/cancel streams, resolve journal
  states, checkpoint/close DB and stop the managed tunnel.
- Start/Stop/Restart/Repair commands report real SCM state and errors, not UI
  toggles. Repair must not erase data or silently replace identities.
- Tray may hide/reopen the desktop and display measured service state; quitting
  the desktop does not shut down the service unless explicitly requested.

Tunnel requirements:

- Bundle a version-pinned cloudflared Windows binary with checksum/license
  verification during the release build. Do not download an unpinned binary
  at first run and pretend the installer bundled it.
- Explicit first-time browser authentication; create/select a tunnel; hostname
  validation; credentials protected under the correct OS account.
- Fixed allowlisted origin to the restricted public listener, final catch-all
  HTTP 404. Never forward the management listener or serve an object directory.
- Supervise the real process with bounded restart backoff and shutdown; monitor
  connector readiness and local/public probes separately. Process existence is
  not tunnel readiness. No public URL until actually configured.

Installer requirements:

- Windows release CI builds Rust/Tauri and the service, bundles required
  sidecars/assets, signs/verifies installers where configured and tests upgrade.
- Elevated installation registers SCM recovery/startup, establishes data/ACL
  directories, runs first-admin setup without a shared default password, and
  starts service health verification before reporting success.
- Upgrade stops/drains service, backs up/verifies SQLite, applies migrations,
  restarts and offers rollback without losing customer objects.
- Uninstall removes binaries/service registration but retains data by default;
  destructive data removal requires a separate explicit confirmed action.

## Phase gates and current status

| Phase | Current status | Required next acceptance evidence |
| --- | --- | --- |
| 1 — audit/design | Core-path audit and architecture baseline delivered; deeper module reviews continue with migration | Review migration/threat model against existing integrations; record compatibility fixtures. |
| 2 — storage | Working portable adapter, persisted multi-root/volume registry, explicit double-authorized approvals, OS metrics and web controls; identity/placement/policy tests | Native handle-relative Windows engine, automatic GUID remounting and live Windows/reparse/device-removal validation. |
| 3 — SQLite/auth | Local default, shared configuration, WAL migration, FK enforcement, preserved auth and snapshot/restore tests | Customer/plan schema and transactional reservation/journal migration; native hash compatibility and encrypted recovery. |
| 4 — Rust/Tauri | Not implemented | Compilable native service/core and offline Tauri control plane; real IPC and Windows tests. |
| 5 — background service | Not implemented | SCM install/start/restart/recovery/tray and reboot-before-login tests. |
| 6 — Cloudflare | Not implemented | Pinned bundled binary, real auth/setup/supervision, protected credentials, ingress isolation tests. |
| 7 — customers/portal | Existing staff UI/API preserved; customer tenancy not implemented | Registration/manual approval/payment/plan/tenant authorization and cross-tenant negative tests. |
| 8 — desktop UX | Existing web interface preserved; no desktop mockups added | All twelve requested sections driven by real service commands/metrics, no dead controls or fake statistics. |
| 9 — security/installer | Portable tests/builds only; not a Windows release | Windows security/integration tests, signed packaging, clean install/upgrade/uninstall/restore/reboot evidence. |

## Required failure tests before public release

Traversal (including Windows drive/UNC/ADS/reserved names), symlink/junction/
reparse/hard-link escape and malicious directory swaps; cross-tenant object-ID
access; malformed/revoked/expired credentials and scopes; concurrent upload quota
races; size/hash mismatch; cancellation; disk full; drive removal/reinsertion/
letter reassignment; process kill at each publication/DB state; power-loss
recovery; corrupted DB/snapshot/encrypted archive; upgrade rollback; tunnel loss
and authentication failure; management-route denial over the public tunnel;
Windows startup without login; desktop close while customer transfer continues.

Portable tests do not substitute for these Windows acceptance tests. See
[SELF-HOSTED.md](SELF-HOSTED.md) for what can actually be run at this checkpoint.
