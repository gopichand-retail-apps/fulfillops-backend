# FulfillOps Backend Architecture

Maintained in this independent Git repository at **docs/architecture.md**. Updated **2026-11-09**. The guide covers the implemented stack, interfaces, data model, operational limits, and release requirements.

## Contents

1. [Scope, users, and repository boundary](#1-scope-users-and-repository-boundary)
2. [Context, containers, and trust boundaries](#2-context-containers-and-trust-boundaries)
3. [Source ownership and module map](#3-source-ownership-and-module-map)
4. [Screens, navigation, and lifecycle](#4-screens-navigation-and-lifecycle)
5. [Primary workflows and recovery](#5-primary-workflows-and-recovery)
6. [Domain, persistence, and data ownership](#6-domain-persistence-and-data-ownership)
7. [API and internal contracts](#7-api-and-internal-contracts)
8. [Security, privacy, and egress](#8-security-privacy-and-egress)
9. [Design, accessibility, and platform adapters](#9-design-accessibility-and-platform-adapters)
10. [Build, checks, and deployment](#10-build-checks-and-deployment)
11. [Architecture decisions and tradeoffs](#11-architecture-decisions-and-tradeoffs)
12. [Requirements traceability](#12-requirements-traceability)
13. [Dated verification and limitations](#13-dated-verification-and-limitations)
14. [Extension rules and companion repository](#14-extension-rules-and-companion-repository)

## 1. Scope, users, and repository boundary

Warehouse workflow simulation for pickers, packers, and warehouse managers.

Order queues, picking, packing, simulated shipping, returns, and workflow recovery.

This repository owns the NestJS / TypeScript API and Process memory state. UI rendering belongs to the separate frontend. The service validates and executes the domain operations described below.

There are two independent Git roots for this application, each with its own README and architecture guide. A parent app/workspace folder is a checkout convenience. Use synthetic records; current local services remain on loopback.

### Scope and users

FulfillOps is a local warehouse-workflow simulator for seeded synthetic orders. The frontend is a React + TypeScript console on loopback port 5201; the NestJS API listens on loopback port 5202. There is no database or live carrier integration.

the relevant configuration or validation section in this guide
for current verification results and deployment blockers.

## 2. Context, containers, and trust boundaries

```mermaid
flowchart LR
  U["FulfillOps user"] --> F["React and Vite frontend - port 5201"]
  F -->|"Host-checked loopback API requests"| A["NestJS / TypeScript API - port 5202"]
  A --> M["Memory mode: seeded in-memory state (default)"]
  A --> S["SQLite mode: WAL SQLite via node:sqlite outside repo"]
  BM["Validated public/bundled content model"] --> F
```

The API is the data authority, enforces Host header checks (`127.0.0.1`, `localhost`, `[::1]`, `FULFILLOPS_ALLOWED_HOSTS`) before body parsing/helmet/throttling, and scopes all reads and mutations by server session warehouse membership. CORS is not authentication.

### Context and containers

```mermaid
flowchart LR
    Operator[Warehouse operator]
    UI[React workspace<br/>127.0.0.1:5201]
    Model[Public + bundled content model<br/>fulfillops-model.json]
    API[NestJS API + Host Check<br/>127.0.0.1:5202]
    Session[DemoSessionService<br/>hashed in-memory tokens]
    Service[FulfillmentService]
    Repo[OrderRepository<br/>InMemory or SqliteOrderRepository]
    SQLite[(WAL SQLite<br/>node:sqlite)]
    Logs[Structured JSON stdout]

    Operator --> UI
    UI -->|Versioned REST + request ID| API
    UI --> Model
    UI -->|HttpOnly session cookie; version + idempotency key| API
    API --> Session
    API --> Service
    Service --> Repo
    Repo -->|FULFILLOPS_STORAGE=sqlite| SQLite
    API --> Logs
```

The browser is untrusted. The API rejects non-loopback/unapproved `Host` headers (`421 HOST_NOT_ALLOWED`, `Cache-Control: no-store`), validates request DTOs, resolves the active `memberId`, `warehouseId`, and `role` from an opaque server-issued HttpOnly session cookie, and checks active warehouse membership before every read (`401 AUTH_REQUIRED` when anonymous; `404 ORDER_NOT_FOUND` on cross-warehouse or revoked access) and every mutation. Sessions expire after eight hours and are revoked on profile switch or logout.

All synthetic orders belong to one of two local synthetic warehouses (`WH-04` North DC or `WH-09` South DC) and remain isolated per warehouse. Profiles hold local synthetic IDs (`picker`, `packer`, `warehouse_manager`, `wh09-picker`, `wh09-packer`, `wh09-warehouse_manager`) without credentials; the service must not be exposed outside loopback.

## 3. Source ownership and module map

| Owner/path | Responsibility |
| --- | --- |
| [src/main.ts](../src/main.ts)<br>[src/app-setup.ts](../src/app-setup.ts) | Process bootstrap, middleware ordering, strict Host check, validation, and exception envelope |
| [src/common/host-check.middleware.ts](../src/common/host-check.middleware.ts)<br>[src/common/api-exception.filter.ts](../src/common/api-exception.filter.ts)<br>[src/common/request-context.middleware.ts](../src/common/request-context.middleware.ts) | Host-header validation (421), safe error mapping, CORS origin handling, and request correlation |
| [src/app.controller.ts](../src/app.controller.ts)<br>[src/auth/demo-auth.controller.ts](../src/auth/demo-auth.controller.ts)<br>[src/fulfillment/fulfillment.controller.ts](../src/fulfillment/fulfillment.controller.ts) | HTTP route and request-adapter owners (session-required reads and mutations) |
| [src/auth/demo-session.service.ts](../src/auth/demo-session.service.ts)<br>[src/fulfillment/fulfillment.service.ts](../src/fulfillment/fulfillment.service.ts)<br>[src/fulfillment/fulfillment-fallback.ts](../src/fulfillment/fulfillment-fallback.ts)<br>[src/fulfillment/fulfillment-workflow-log.ts](../src/fulfillment/fulfillment-workflow-log.ts)<br>[src/fulfillment/domain/action-rules.ts](../src/fulfillment/domain/action-rules.ts)<br>[src/fulfillment/domain/order-summary.ts](../src/fulfillment/domain/order-summary.ts) | Warehouse membership resolution, workflow state machine, fallback action execution, summary aggregation, and authorization policy |
| [src/fulfillment/data/storage-config.ts](../src/fulfillment/data/storage-config.ts)<br>[src/fulfillment/data/sqlite-migrations.ts](../src/fulfillment/data/sqlite-migrations.ts)<br>[migrations/0001_initial.sql](../migrations/0001_initial.sql) | Storage mode selection (`memory`\|`sqlite`), repo-root checks, and forward-only schema migration runner |
| [src/fulfillment/data/order.repository.ts](../src/fulfillment/data/order.repository.ts)<br>[src/fulfillment/data/in-memory-order.repository.ts](../src/fulfillment/data/in-memory-order.repository.ts)<br>[src/fulfillment/data/in-memory-intake.ts](../src/fulfillment/data/in-memory-intake.ts)<br>[src/fulfillment/data/sqlite-order.repository.ts](../src/fulfillment/data/sqlite-order.repository.ts)<br>[src/fulfillment/data/sqlite-order-queries.ts](../src/fulfillment/data/sqlite-order-queries.ts)<br>[src/fulfillment/data/sqlite-order-hydration.ts](../src/fulfillment/data/sqlite-order-hydration.ts)<br>[src/fulfillment/data/sqlite-order-writers.ts](../src/fulfillment/data/sqlite-order-writers.ts)<br>[src/fulfillment/data/sqlite-seed.ts](../src/fulfillment/data/sqlite-seed.ts)<br>[src/fulfillment/data/sqlite-backup.ts](../src/fulfillment/data/sqlite-backup.ts) | Repository contract, in-memory and transactional `BEGIN IMMEDIATE` SQLite repositories, SQLite read/hydration/writer helpers, synthetic seeding, and `VACUUM INTO` backup/restore verification |
| [scripts/seed-synthetic.mjs](../scripts/seed-synthetic.mjs)<br>[scripts/backup-sqlite.mjs](../scripts/backup-sqlite.mjs)<br>[scripts/restore-check.mjs](../scripts/restore-check.mjs) | Operator CLI scripts for seeding empty SQLite files, backups, and restore verification |
| [openapi.json](../openapi.json) | Published request/response contract source |
| [test](../test)<br>[.github/workflows](../.github/workflows) | Unit/E2E tests (including `sqlite-durability.e2e-spec.ts`) and CI workflows |

The source map follows the existing framework directories and test placement.

## 4. Screens, navigation, and lifecycle

This repository has no rendered screens. It supports the frontend through the HTTP/domain contracts in sections 5–7. Startup health is http://127.0.0.1:5202/api/v1/health; that configured address is not evidence of a running service. In `FULFILLOPS_STORAGE=memory` mode state resets on restart; in `FULFILLOPS_STORAGE=sqlite` mode, warehouse orders, memberships, events, and idempotency replays survive process restarts.

## 5. Primary workflows and recovery

### Current product use cases

1. **Open workspace and session:** load the validated content model, fetch API
   roles, and create the default synthetic `picker` session. Profile changes
   rotate the prior cookie-backed session. Missing API/profile/session data is
   surfaced with model copy and a retry path.
2. **Review summary and queue:** load open-order, pick-ready, packed, and at-risk
   metrics; list orders with bounded status, search, and limit filters.
3. **Inspect an order:** fetch an order detail, inspect items, locations,
   promised time, current status, version, and event history.
4. **Allocate:** a warehouse manager allocates only an `accepted` order; the API
   records an allocation reference and increments the order version.
5. **Pick:** a picker records item quantities for allocated/picking orders;
   unknown SKUs, missing quantities, and over-picking fail without changing the
   order. Partial picks remain `picking`; completing every line advances to
   `picked`.
6. **Pack:** a packer may pack only a fully picked order. The API creates a
   synthetic package ID and records the timestamp.
7. **Ship:** a packer or warehouse manager may ship only a packed order. The API
   creates a `ParcelPilot`-shaped simulation and `SIM-*` tracking number; no
   carrier request is made.
8. **Return:** a warehouse manager may return only a shipped order and must
   provide a supported reason.
9. **Recover:** API/network failures preserve existing page state where
   possible and show safe model messages; refresh/retry reloads server data.
   Stale versions, denied roles, invalid transitions, and duplicate-key
   conflicts are surfaced without presenting a failed action as complete.
10. **Switch data source:** each build selects mock or live API endpoints
    explicitly. Both test modes use a dedicated ephemeral API; they do not
    bypass the backend with browser-generated order state.

Order intake, wave planning, label printing, cancellation, durable persistence,
warehouse/tenant isolation, real identity, live carrier integration, and
PortfolioOps export are not implemented. The current seed repository creates
the initial orders; there is no order-intake API.

### Primary workflow

Precondition: the local UI/API are available, a synthetic profile session is
active, and the seeded order is in a state compatible with the selected action.
A manager allocates; a picker records item picks; a packer packs and simulates
shipment; a manager records a return. Each command validates the session role,
order version/state, payload, and idempotency key before saving a cloned order.
Success updates the UI and records a safe workflow event. Invalid/expired
sessions, roles, transitions, or payloads return a safe error and can be retried
after selecting a valid profile or refreshing; the order remains unchanged on
failure.

```mermaid
sequenceDiagram
    actor Operator
    participant UI as FulfillOps UI
    participant API as NestJS API
    participant Service as FulfillmentService
    participant Repo as In-memory repository
    Operator->>UI: Select role and workflow action
    UI->>API: POST /api/v1/orders/{id}/actions + request/idempotency IDs
    API->>Service: Validate DTO and execute transition
    Service->>Service: Validate role, current state, and replay key
    Service->>Repo: Save next order state
    Repo-->>Service: Saved synthetic order
    Service-->>API: Result or safe failure
    API-->>UI: { data, requestId }
    UI-->>Operator: Updated status or recoverable error
```

## 6. Domain, persistence, and data ownership

The API owns the current persistence boundary. Keep database engines, schema/migration order, exact-money rules where applicable, and transaction invariants consistent with executable source.

### Domain and data ownership

The backend supports two repository implementations behind `OrderRepository`:

- `InMemoryOrderRepository` (default `FULFILLOPS_STORAGE=memory`): seeds two synthetic warehouses (`WH-04`, `WH-09`), six synthetic memberships (picker, packer, and warehouse_manager in each), and synthetic orders in memory; resets on restart.
- `SqliteOrderRepository` (`FULFILLOPS_STORAGE=sqlite`, `FULFILLOPS_DB_FILE` outside the backend repo directory): stores durable state in SQLite (`node:sqlite`, `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 2000`, `PRAGMA foreign_keys = ON`) initialized by numbered forward-only migrations in `migrations/`. Empty SQLite databases stay empty on API startup; synthetic data is loaded explicitly via `npm run seed:synthetic`.

#### Write transaction, idempotency, and duplicate intake

1. **Mutations (`executeAction`)**: execute inside a single `BEGIN IMMEDIATE` transaction — check active membership in `warehouse_memberships` (`404 ORDER_NOT_FOUND` on revoked/wrong-warehouse membership); look up `(warehouse_id, member_id, idempotency_key)` in `replay_results` (`409 IDEMPOTENCY_KEY_REUSED` on payload mismatch or immediate stored replay on exact match); run versioned `UPDATE work_orders SET status = ?, version = version + 1 WHERE id = ? AND warehouse_id = ? AND version = ?` (`409 STALE_ORDER` if version changed); apply guarded pick `UPDATE work_lines SET picked_quantity = picked_quantity + ? WHERE ... AND picked_quantity + ? <= ordered_quantity` (`409 INVALID_TRANSITION` against over-picking); append immutable audit row to `work_events` (SQLite triggers block `UPDATE`/`DELETE` on `work_events`); insert replay row into `replay_results`; `COMMIT`.
2. **Duplicate intake (`intakeOrder`)**: deduplicates source orders via `UNIQUE (business_id, warehouse_id, source_order_ref)` so repeated intake returns `{ created: false }` with the single existing task (cross-app HTTP intake endpoint `FUL-05` remains out of scope).
3. **Migrations and recovery**: `runSqliteMigrations` refuses databases whose `schema_migrations` version exceeds `SUPPORTED_SCHEMA_VERSION` (`1`) or invalid versions; `npm run db:backup` uses SQLite `VACUUM INTO` and writes a SHA-256 + row-count `.counts.json` sidecar; `npm run db:restore-check` opens an isolated temporary restore and validates `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, `schema_migrations`, and sidecar counts.

#### Summary metrics and "packed today" (FUL-04)

`GET /summary` reads every order for the authenticated session's warehouse (using indexed SQL aggregates in SQLite mode), so `openOrders`, `readyToPick`, and `slaAtRisk` stay exact past page 1. `packedToday` counts distinct `package.id` values whose `package.packedAt` falls on today's date in the active warehouse's configured IANA time zone (`warehouses.time_zone`; `WH-04` defaults to validated `WAREHOUSE_TIME_ZONE` and `WH-09` uses `America/New_York`). Status does not subtract previously packed orders that were later shipped or returned.

```mermaid
erDiagram
    WAREHOUSE ||--o{ WAREHOUSE_MEMBERSHIP : scopes
    MEMBER ||--o{ WAREHOUSE_MEMBERSHIP : holds
    WAREHOUSE ||--o{ WORK_ORDER : owns
    WORK_ORDER ||--|{ WORK_LINE : contains
    WORK_ORDER ||--o{ WORK_EVENT : appends
    WORK_ORDER ||--o| ALLOCATION : may_have
    WORK_ORDER ||--o| PACKAGE : may_have
    WORK_ORDER ||--o| SHIPMENT : may_have
    WORK_ORDER ||--o| RETURN_INFO : may_have
    WAREHOUSE ||--o{ REPLAY_RESULT : keys
    MEMBER ||--o{ REPLAY_RESULT : keys
```

## 7. API and internal contracts

The repository contract is [openapi.json](../openapi.json). Keep public paths, status/error envelopes, headers, payload validation, and compatibility tied to that source.

### API-backed mock/live selection

The frontend reads the build-time `VITE_IS_MOCK` flag. The default is `true`.
Mock mode selects `VITE_MOCK_API_BASE_URL`; live-selection mode selects
`VITE_REAL_API_BASE_URL`. Production builds require the selected endpoint to be
explicitly configured; mode selection never falls back to the other endpoint.
The mock and live-selection E2E runs point at separate, isolated test API
instances while making the unselected endpoint unavailable. This proves URL
selection and API-backed workflow routing, not real identity, durable storage,
or a carrier integration. `VITE_API_BASE_URL` is a development-only mock alias.

### API and authorization

Routes are versioned under `/api/v1` and specified by
[`fulfillops-backend/openapi.json`](../openapi.json).
Responses use `{ data, requestId }`; failures use the centralized safe error
envelope. The architecture and API design stay in documentation; the frontend
does not render architecture diagrams or API schemas as product UI.

| Route | Authorization / behavior |
| --- | --- |
| `All routes` | Host check middleware runs first (allows `127.0.0.1`, `localhost`, `[::1]`, validated `FULFILLOPS_ALLOWED_HOSTS`; else `421 HOST_NOT_ALLOWED`, `Cache-Control: no-store`). |
| `GET /health`, `GET /version` | Health, readiness, and SemVer version for the local process. |
| `GET /auth/profiles` | Development/test only; returns active synthetic memberships (`id`, `role`, `warehouseId`, `warehouseName`, `timeZone`), never credentials. |
| `POST /auth/session` | Development/test only; validates profile ID and active warehouse membership, rotates any existing session, sets an HttpOnly cookie. |
| `POST /auth/logout` | Revokes the current in-memory session and expires the cookie. |
| `GET /summary`, `GET /orders`, `GET /orders/:id`, `GET /returns` | Require valid session cookie (`401 AUTH_REQUIRED`) and active warehouse membership; `?warehouseId=` mismatch or cross-warehouse order returns `404 ORDER_NOT_FOUND`. |
| `POST /orders/:id/actions` | Requires valid session cookie, active warehouse membership/role, `Idempotency-Key`, current `version`, and DTO-valid action. |

Role policy is enforced on the server: `warehouse_manager` allocates and records
returns; `picker` picks; `packer` packs and ships; managers may ship. Unknown
profile IDs are rejected; no client-supplied role header grants privileges.
Invalid transitions and unauthorized actions are rejected without changing the
order. A replay with the same idempotency key and fingerprint returns the
previous result; reusing a key for another action is a conflict.

#### State transitions and role matrix

```mermaid
stateDiagram-v2
    [*] --> accepted: seeded intake
    accepted --> allocated: warehouse_manager
    allocated --> picking: picker
    picking --> picking: picker / partial quantity
    picking --> picked: picker / all quantities complete
    picked --> packed: packer
    packed --> shipped: packer or warehouse_manager / simulated carrier
    shipped --> returned: warehouse_manager
```

The API rejects all other transitions. Picks must reference an order SKU and
cannot exceed remaining quantity. Every mutation checks the client-observed
`version` against the server order version and advances it once on success.

#### Synthetic profile/session sequence

```mermaid
sequenceDiagram
    actor Operator
    participant UI as React UI
    participant API as NestJS API
    participant Sessions as DemoSessionService
    Operator->>UI: Open warehouse workspace
    UI->>API: GET /api/v1/auth/profiles
    API-->>UI: Synthetic profile IDs and roles
    UI->>API: POST /api/v1/auth/session {profileId}
    API->>Sessions: Validate profile and revoke previous token
    Sessions-->>API: Random token, store SHA-256 hash and expiry
    API-->>UI: Profile plus HttpOnly Set-Cookie
    UI->>API: POST /orders/{id}/actions plus cookie/version/key
    API->>Sessions: Resolve cookie to server-owned role
    Sessions-->>API: Role code or 401
```

## 8. Security, privacy, and egress

Current release limitation: **Local synthetic identities only (no external OIDC/SSO or user registration), in-memory session cookies (reset on API restart even when order data is SQLite-backed), and single-writer SQLite persistence.**

Only the local simulator controls in the current source are implemented. Host-header validation (`src/common/host-check.middleware.ts`) runs first in `configureFulfillOpsApp` to prevent DNS rebinding against loopback listeners, and fails startup on invalid `FULFILLOPS_ALLOWED_HOSTS` entries (including `*`). CORS, synthetic role/warehouse labels, and mode selection do not constitute a production identity provider.

Keep private credentials out of public models, browser bundles, logs, URLs, and source archives. No additional runtime network destination or external service is configured. Keep logs limited to the source-defined request/trace and safe aggregate fields. Backups, retention, deletion, and real-user ownership need explicit product/operations decisions before external exposure.

## 9. Design, accessibility, and platform adapters

There is no visual rendering or native package in this API repository. Preserve safe errors and stable contracts so the frontend can present accessible recovery states. Hardware scanning, banking/payment rails, shipping providers, and native integrations remain limited to what the current source actually implements; simulator behavior is not device/provider integration.

## 10. Build, checks, and deployment

Configured npm scripts, from this repository with Node **24.15.0**; use `npm.cmd` in PowerShell:

| Command | Actual manifest definition |
| --- | --- |
| `npm.cmd run build` | `nest build` |
| `npm.cmd run format:check` | `prettier --check "src/**/*.ts" "test/**/*.ts" "scripts/validate-openapi.mjs" "scripts/seed-synthetic.mjs" "scripts/backup-sqlite.mjs" "scripts/restore-check.mjs" "scripts/sqlite-cli-loader.mjs" "openapi.json" "package.json"` |
| `npm.cmd run start` | `nest start` |
| `npm.cmd run start:dev` | `nest start --watch` |
| `npm.cmd run start:prod` | `node dist/src/main` (`nest build` emits `dist/src/main.js`) |
| `npm.cmd run lint` | `eslint "{src,apps,libs,test}/**/*.ts"` |
| `npm.cmd run validate:openapi` | `node scripts/validate-openapi.mjs` |
| `npm.cmd run test` | `jest` |
| `npm.cmd run test:cov` | `jest --coverage` |
| `npm.cmd run coverage:check` | `node scripts/check-coverage.mjs` |
| `npm.cmd run seed:synthetic` | `node scripts/seed-synthetic.mjs` |
| `npm.cmd run db:backup` | `node scripts/backup-sqlite.mjs` |
| `npm.cmd run db:restore-check` | `node scripts/restore-check.mjs` |
| `npm.cmd run test:e2e` | `jest --config ./test/jest-e2e.json` |

Install with `npm.cmd ci` and retain [package-lock.json](../package-lock.json). Registry access is required for a clean dependency installation. These commands describe the configured checks; execution results are listed in section 13.

The API remains loopback-only. Default mode `FULFILLOPS_STORAGE=memory` uses in-memory fixtures; `FULFILLOPS_STORAGE=sqlite` uses `node:sqlite` with `FULFILLOPS_DB_FILE` outside the backend repo directory and emits `dist/src/main.js`.

CI configuration is listed in section 3. Run the configured checks before merging or releasing. Deployment requires separate verification of the selected hosting environment.

## 11. Architecture decisions and tradeoffs

### Design patterns and decisions

- **Modular monolith:** `FulfillmentModule` contains the order API, service,
  repository abstraction, memory and SQLite repositories, DTOs, and session boundary.
- **Repository pattern:** `OrderRepository` abstracts reads and writes across
  `InMemoryOrderRepository` (`memory`) and `SqliteOrderRepository` (`sqlite`), returning
  defensive clones and isolating warehouse queries.
- **Transactional state machine:** `FulfillmentService` + `action-rules.ts` own legal transitions.
  In SQLite mode, `BEGIN IMMEDIATE` performs membership verification, replay lookup, versioned order
  update (`409 STALE_ORDER`), guarded line pick update (`409 INVALID_TRANSITION`), append-only audit
  event insertion, and durable idempotency replay persistence atomically.
- **Stack decision:** Node **24.15.0** provides `node:sqlite` (`Stability: 1.2 - Release candidate`)
  built in without native compilation or external Postgres services. `FULFILLOPS_STORAGE=memory`
  remains default while `FULFILLOPS_STORAGE=sqlite` provides single-writer durable warehouse state.
- **DNS rebinding boundary:** `hostCheckMiddleware` validates `Host` against loopback hosts and
  `FULFILLOPS_ALLOWED_HOSTS` before body parsing, `helmet`, or throttling (`421 HOST_NOT_ALLOWED`).

The two Git repositories remain separate. Each owns one maintained README and this repository-local architecture guide. Shared application behavior may be described here for contract context, but implementation changes belong to the owning source module.

## 12. Requirements traceability

| Capability | Acceptance | Owner/path | Current status | Evidence | Risk |
| --- | --- | --- | --- | --- | --- |
| Repository-local architecture | Guide available in this checkout and linked from README | docs/architecture.md; README.md | Documented and updated | Round C doc & OpenAPI checks | Keep documentation consistent with source changes |
| Durable SQLite storage & warehouse membership (FUL-01, FUL-02) | Empty SQLite start, forward migrations, restart/replay/concurrency/backup-restore durability, warehouse isolation (`WH-04`, `WH-09`) | `migrations/0001_initial.sql`; `src/fulfillment/data/*`; `src/auth/*` | Implemented 2026-12-06 | `sqlite-{storage,workflow,backup}.spec.ts`, `test/sqlite-durability.e2e-spec.ts` | Single-writer SQLite topology only; `FUL-03`/`FUL-05` deferred |
| Host-header DNS rebinding control (FUL-R5) & strict TypeScript (FUL-R3) | 421 `HOST_NOT_ALLOWED` (`no-store`) on bad `Host`, strict startup validation, `"strict": true` | `src/common/host-check.middleware.ts`; `src/app-setup.ts`; `tsconfig.json` | Implemented 2026-12-06 | `src/common/host-check.spec.ts`, `test/app.e2e-spec.ts` | Allowlisted hosts must stay explicit (wildcards refused) |
| Public deployment | Verified identity, multi-process DB, hosted TLS/origins | Existing deployment/API boundaries | Needs separate hardening/verification | No new hosted evidence | Local checks do not establish production readiness |

## 13. Dated verification and limitations

Last documentation review: **2026-11-09**. The checks below distinguish documentation validation from application and deployment testing.

- Repository-local guide, README link, source-path references, section/contents anchors, and Mermaid syntax: passed documentation validation.
- New application tests/builds, coverage, dependency audits, browser/device accessibility/performance, hosted CI, and Vercel deployment: **not rerun for the documentation updates**.
- Frontend production builds passed on 2026-11-09 with Node 24.15.0. Build success does not establish that all application quality gates pass.
- Outstanding baseline limit: All server state resets on API restart. The archived production entry and browser command are incorrect for this Windows setup; use dist/src/main.js and the workspace E2E adapter. Real warehouse authorization and durable state remain absent.

The baseline results below record earlier validation. Re-run the listed commands against the current revision before release.

Previously recorded application verification:

No additional per-app verification block existed in the source guide; refer to the original validation ledger.

Stage B FUL-04 slice, 2026-11-26, branch `feature/ful-04-packed-today-and-keys`, Node 24.15.0 on Windows:

- `npm.cmd run build`, `lint`, `format:check`, `validate:openapi` (9 paths, 51 references): passed.
- `npm.cmd run test:cov`: 49 tests in 6 suites passed (includes the 17 HTTP tests); statements 100%, branches 94.47%, functions 100%, lines 100%. `npm.cmd run coverage:check`: passed, critical files meet 95%.
- `npm.cmd run test:e2e`: 17 passed, including startup refusal of an unknown `WAREHOUSE_TIME_ZONE`.
- Not run: `npm audit`, hosted CI, load or restart-durability checks (state is still in memory).

Round C (2026-12-06, branch `feature/ful-01-02-durable-warehouse-work`, Node 24.15.0 on Windows):

- `npm.cmd run lint`, `format:check`, `tsc -p tsconfig.json --noEmit`, `tsc -p tsconfig.build.json --noEmit` (with `"strict": true`), `validate:openapi` (9 paths, 70 references), `build`: passed.
- `npm.cmd run test:cov`: 68 tests in 12 suites passed; aggregate statements 98.15%, branches 90.26%, functions 98.42%, lines 98.35%. `npm.cmd run coverage:check`: passed (`fulfillment.service.ts` and `demo-session.service.ts` meet 95%).
- `npm.cmd run test:e2e`: 22 tests in 2 suites passed (`app.e2e-spec.ts` including Host-header checks + `sqlite-durability.e2e-spec.ts` restart/replay/concurrency/isolation).
- CLI SQLite lifecycle (`seed:synthetic`, `db:backup`, `db:restore-check` on temp DB): passed; local synthetic 5,008-task `WH-04` benchmark measured p95 list (limit 50) 2.50 ms, filtered list 2.30 ms, summary 14.09 ms, full 5,008-order hydration 131.42 ms.
- `gitleaks` branch diff scan (`main..HEAD`, 6 commits): 0 leaks found.
- Not run in Round C: `npm audit`, hosted CI, multi-process DB writer tests.

## 14. Extension rules and companion repository

Start with [README.md](../README.md) and this guide. The companion repository is [fulfillops-frontend](https://github.com/gopichand-retail-apps/fulfillops-frontend); clone the pair as siblings when using the existing local integration/model contract. This guide is inside the current repository and does not depend on a parent-folder architecture file to exist.

Update this guide when owned source, routes, persistence, identity, UI states, egress, or deployment behavior changes. Coordinate public contract changes with the companion repository and tests. Preserve existing data, run isolated checks with synthetic records, record failures, and review release and infrastructure changes before publication.
