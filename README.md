# FulfillOps Backend

![CI](https://github.com/gopichand-retail-apps/fulfillops-backend/actions/workflows/ci.yml/badge.svg)

[Architecture guide](docs/architecture.md) — source map, workflows, contracts, data, security, and checks.

## Repository layout and deployment boundary

This independent repository owns FulfillOps's NestJS / TypeScript API and authoritative server-side warehouse workflow state. The UI is the separate [fulfillops-frontend](https://github.com/gopichand-retail-apps/fulfillops-frontend) repository. Keep the current directory names, Git histories, origins, and independent builds.

The Vercel configuration belongs to the frontend only. This API has no verified Vercel deployment adapter. In `FULFILLOPS_STORAGE=memory` mode (default), state resets on restart; in `FULFILLOPS_STORAGE=sqlite` mode, warehouse orders, memberships, work lines, append-only audit events, and idempotency replay records persist in a SQLite file configured outside the repository via `FULFILLOPS_DB_FILE`. Do not expose the local simulator beyond loopback or point it at real records.

Use Node **24.15.0**, npm, and the committed package-lock.json. From the full Retail Apps workspace, `./scripts/Start-Apps.ps1 -App FulfillOps` uses the emitted `dist/src/main.js` entry after setup. From this repository alone, build with `npm.cmd run build`, then run `node dist/src/main.js`.

Health: http://127.0.0.1:5202/api/v1/health. The [API contract](openapi.json) and [canonical architecture](docs/architecture.md) describe the existing routes and trust boundaries. The architecture guide is inside this repository.

Known release gaps: Local synthetic identities only (no external OIDC/SSO provider), single-writer SQLite topology (`busy_timeout = 2000`), and in-memory HTTP session tokens (`HttpOnly` cookie sessions reset across API restarts). Simulated shipping only; `start:prod` still references `dist/main` while `nest build` emits `dist/src/main.js`.

NestJS API for the FulfillOps warehouse workflow. This is an independent
repository from `fulfillops-frontend`; open both in VS Code with
`../FulfillOps.code-workspace`.

## Run

```bash
npm ci
npm run start:dev
```

The API binds to `127.0.0.1:5202` and validates the incoming `Host` header before body parsing, `helmet`, or throttling (loopback `127.0.0.1`, `localhost`, `[::1]` on any port, plus optional `FULFILLOPS_ALLOWED_HOSTS`; disallowed hosts receive `421 HOST_NOT_ALLOWED` with `Cache-Control: no-store`). Health check:
`GET http://127.0.0.1:5202/api/v1/health`.

### Configuration

The API reads these environment variables (see `.env.example`; no `.env` file is loaded automatically):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `5202` | Loopback port for the API. |
| `WAREHOUSE_TIME_ZONE` | `UTC` | Validated IANA zone (for example `America/New_York`) used for `WH-04` and fallback summary `packedToday` day boundaries; unknown values fail startup. |
| `FULFILLOPS_STORAGE` | `memory` | Storage engine selector: `memory` (seeded synthetic memory store) or `sqlite` (durable SQLite store via `node:sqlite`, WAL + 2s `busy_timeout`). |
| `FULFILLOPS_DB_FILE` | _(unset)_ | Required when `FULFILLOPS_STORAGE=sqlite`; filesystem path strictly outside the backend repository directory. |
| `FULFILLOPS_ALLOWED_HOSTS` | _(unset)_ | Optional comma-separated additional allowed `Host` hostnames (validated at startup; `*`, wildcards, empty segments, schemes, ports, and paths fail startup). |

### Durable SQLite storage, seeding, and backup scripts

Durable SQLite mode (`FULFILLOPS_STORAGE=sqlite`) runs numbered forward-only migrations from `migrations/` (`0001_initial.sql`), refuses databases whose `schema_migrations` version is newer than code, and **starts empty**:

```powershell
$env:FULFILLOPS_STORAGE = "sqlite"
$env:FULFILLOPS_DB_FILE = "$env:TEMP\fulfillops\fulfillops.db"
npm.cmd run seed:synthetic                                              # seeds synthetic WH-04 (North DC) & WH-09 (South DC), profiles, and orders idempotently
npm.cmd run db:backup -- $env:FULFILLOPS_DB_FILE "$env:TEMP\fulfillops\backup.db" # creates VACUUM INTO backup + .counts.json sidecar outside repo
npm.cmd run db:restore-check -- "$env:TEMP\fulfillops\backup.db"        # verifies foreign keys, migrations, schema version, and row counts against a temp restore
```

## API

- `GET /api/v1/auth/profiles`
- `POST /api/v1/auth/session`
- `POST /api/v1/auth/logout`
- `GET /api/v1/summary?warehouseId=...` (requires session cookie; metrics cover every order in the session's warehouse; `packedToday` counts distinct packages first packed on today's date in the warehouse's configured IANA time zone)
- `GET /api/v1/orders?warehouseId=...&status=all&q=headphones&limit=50` (requires session cookie; bounded to 50)
- `GET /api/v1/orders/:id` (requires session cookie; `404 ORDER_NOT_FOUND` for orders in another warehouse or revoked memberships)
- `GET /api/v1/returns?warehouseId=...` (requires session cookie; scoped to the active session's warehouse)
- `POST /api/v1/orders/:id/actions` (requires session cookie, active warehouse membership/role, `Idempotency-Key`, and `version`)

Read and mutation endpoints require an HttpOnly `fulfillops_session` cookie (returning `401 AUTH_REQUIRED` when absent/expired). The API lists synthetic profile IDs across two synthetic warehouses (`WH-04` North DC and `WH-09` South DC), rejects unknown profiles, and enforces active warehouse membership and action role from the server-side session (`404 ORDER_NOT_FOUND` on revoked membership or cross-warehouse requests; `403 ROLE_FORBIDDEN` when the active role lacks permission). HTTP sessions remain in memory for up to eight hours; changing profiles revokes the previous session. This is not a production identity provider.

Example allocation request:

```json
{
  "action": "allocate",
  "version": 1
}
```

First request `GET /api/v1/auth/profiles`, then `POST /api/v1/auth/session` with
`{ "profileId": "warehouse_manager" }`. The session cookie is returned as
`HttpOnly; SameSite=Lax`; it is never returned in JSON.

Every response includes a `requestId`. Errors use `{ code, message, requestId }`.
Request and workflow completion/failure events are emitted as JSON to stdout;
request and response bodies are not logged.

The complete OpenAPI contract is in [`openapi.json`](openapi.json).

## Verify

```powershell
npm.cmd run format:check
npm.cmd run lint
node node_modules/typescript/bin/tsc -p tsconfig.build.json --noEmit
npm.cmd run validate:openapi
npm.cmd run test:cov
npm.cmd run coverage:check
npm.cmd run test:e2e
npm.cmd run build
```

TypeScript runs with `"strict": true` (checked via `tsc --noEmit` across both `tsconfig.json` and `tsconfig.build.json`). Jest enforces >=90% aggregate coverage across statements, branches, functions, and lines (verified by `npm.cmd run coverage:check`, excluding `scripts/**`, `src/main.ts`, and `*.module.ts`) plus >=95% on `src/fulfillment/fulfillment.service.ts` and `src/auth/demo-session.service.ts`. E2E suites verify HTTP contracts (`test/app.e2e-spec.ts`) and SQLite durability, concurrency, backup/restore, and cross-warehouse denial (`test/sqlite-durability.e2e-spec.ts`).

## Demo limits

In `memory` mode (default), order state and replay keys reset on API restart; in `sqlite` mode (`FULFILLOPS_STORAGE=sqlite`), domain records and idempotency replays persist across restarts while HTTP cookie sessions remain in process memory. All warehouses (`WH-04`, `WH-09`), profiles, and orders are synthetic. Single-writer SQLite mode is targeted for local/single-API-process durability (`FUL-03` carrier webhooks and `FUL-05` cross-app intake integration remain out of scope). Shipment actions remain local simulations.
