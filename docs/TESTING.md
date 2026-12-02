# Testing and release verification

Run the local checks before deployment:

```bash
npm ci
npm run typecheck
npm run platform:typecheck
npm run lint
npm test
npm run platform:build
npm run build
```

`npm test` includes portable path/link/range/quota/streaming tests and real local
SQLite/filesystem route, authentication, migration and backup/restore tests.
Temporary test databases are migrated automatically; do not migrate or connect
to a production database to run the tests. Blob compatibility tests use their
existing test-only HTTP emulator with DNS-only loopback routing; no cloud
credentials or `/etc/hosts` changes are required.

The Node adapter requires one writer process and root ACLs protecting against
untrusted local writers. Portable security tests are not Windows certification.
SCM/reboot, native volume identity, reparse-point races, tunnel ingress and
installer acceptance tests remain pending; see [phase gates](SELF-HOSTED-ARCHITECTURE.md).

Use a dedicated Turso database (a local `file:` libSQL database works) and private Blob store for integration tests. Do not use production credentials in local tests.

## Legacy application release gate (also preserve during migration)

1. **Dependency audit:** `package.json`, the lockfile, source imports, environment examples, and deployment config contain no retired third-party auth/database dependency or reference.
2. **Stale-file audit:** there are no retired-provider, provider-config, demo-backend, or mock-service directories left in the application tree.
3. **Migration bootstrap:** `npm run db:migrate` creates libSQL tables, seed roles/settings, and the initial administrator; the second run is a no-op.
4. **First-party login:** the bootstrap administrator and a newly created account can sign in with email/password and receive an HTTP-only, expiring session cookie.
5. **Session security:** logout, expiry, disabled-account rejection, password change, reset-token expiry, one-time reset use, and administrator session revocation work.
6. **Role boundaries:** admin, editor, and viewer permissions are rejected server-side with the correct statuses, regardless of UI controls.
7. **User management:** create, role change, disable/enable, reset password, sign out sessions, delete, last login, and audit activity work from `/admin/users`.
8. **API key secrecy:** key creation returns the secret once, only a one-way digest is present in Turso, logs contain no secret, scopes are enforced, rotation works, and revocation returns `401`.
9. **API protocol:** `/api/v1` returns request IDs, structured JSON errors, correct status codes, database-backed rate-limit responses, and audit/request metric rows.
10. **Blob upload:** a known-good PDF uploads to Vercel Private Blob, size/MIME/magic-byte checks run before activation, and oversized or invalid bytes are rejected.
11. **Metadata source of truth:** the active file row, categories, tags, retention values, actor, and audit record are in Turso; Blob contains bytes only.
12. **Private access:** preview/download are authenticated server streams or short-lived signed links; no permanent public PDF URL appears in a browser response, log, or client bundle.
13. **File lifecycle:** edit, favorite, Trash, restore, permanent delete, failed-delete retry, and stale-upload cleanup update Turso and Blob consistently.
14. **Retention worker:** Vercel Cron authentication, Turso cleanup locking, automatic retention, Trash expiry, cleanup dry-run, notifications, and retry behavior work.
15. **Production verification:** `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` all pass; inspect client chunks and environment configuration to confirm server secrets remain server-only.

The application intentionally keeps password-reset delivery local-token based. In non-production, `POST /api/auth/password/request` returns a reset token for local testing; production deployments should connect an organization-controlled SMTP/notification worker without changing first-party authentication or password verification.

## Local-foundation checkpoint (2026-12-02)

Verified in the Linux sandbox with Node 22.22.3:

- `npm run typecheck` and `npm run platform:typecheck`: passed.
- `npm run lint`: passed with zero warnings.
- `npm test`: **195 passed across 17 files**, no skipped tests.
- `npm run platform:build`: passed.
- `npm run build`: Next.js production build passed.
- `git diff --check`: passed.

The suite includes real temporary SQLite migrations and bootstrap login,
authenticated local init/PUT/complete, digest persistence, PDF rejection,
range/416 transport, file-state access revocation, session and API-key
revocation, and verified snapshot/restore without overwrites. Portable engine
coverage includes multiple approved roots, traversal and link rejection,
disconnection/replacement, actual-size/hash verification, concurrent quota
checks, tenant namespace separation, cancellation cleanup and no-clobber file
operations. Existing Blob HTTP integration tests also run without host-file
changes. This does not assert Windows-native, desktop, SCM or installer readiness.


### Persisted volume-control continuation

The verified suite now also covers the used migration 003 root/placement
registry, real OS volume inventory on Linux, Windows CIM parser fixtures,
legacy adoption without moving bytes, multiple upload targets, immutable
placement during default changes, policy enforcement, independent management
grants, approval auditing, root replacement, and registry persistence in a
separate process. Rendering tests check disabled-by-default controls, unknown
metrics, retained content during refresh and no browser-storage writes. Policy
and quota revocation during an active stream are checked before publication.
Case-alias/device namespaces and overlapping `..name` directories are rejected.
The full typecheck/lint/core-build/production-build checks were rerun. No live
Windows/CIM, Tauri, SCM, cloudflared or installer execution is claimed.
