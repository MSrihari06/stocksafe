# Step 1 Completion Report — Setup and Authentication

**Date:** 2026-12-24  
**Scope:** Step 0 (Planning & Repo Init) + Step 1 (Project Foundation & Authentication)  
**Status:** Ready for review (local quality checks & unit tests green; DB/Compose/CI checks pending Postgres/Docker or GitHub Actions push)

---

## 1. What Was Built (Playbook Checklist)

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| Required folders (`services/{gateway,auth,order,inventory,payment}`, `web/`, `packages/{events,common}`, `infra/`, `tests/`, `docs/`) | Done | Created with compilable TypeScript workspace packages for all 5 services and 2 shared packages; placeholders for `web/` and `tests/` |
| Docker Compose for PostgreSQL, Redis, Redpanda with health checks & volumes | Done (unverified locally) | [infra/docker-compose.yml](../../infra/docker-compose.yml) + [infra/postgres/init/01-schemas.sql](../../infra/postgres/init/01-schemas.sql) |
| Strict TypeScript, lint, formatting, migrations, `.env.example` | Done | [tsconfig.base.json](../../tsconfig.base.json), [eslint.config.mjs](../../eslint.config.mjs), [.prettierrc.json](../../.prettierrc.json), [.env.example](../../.env.example), transactional advisory-locked runner in [packages/common/src/migrations.ts](../../packages/common/src/migrations.ts), [services/auth/migrations/001_create_users.sql](../../services/auth/migrations/001_create_users.sql) |
| CI running lint, typecheck, and tests | Done (not yet pushed) | [.github/workflows/ci.yml](../../.github/workflows/ci.yml) — jobs for `quality`, `integration` (real Postgres + Redis services + idempotent migration run), and `compose-validate` |
| `POST /register`, `POST /login`, `GET /me` | Done | [services/auth/src/app.ts](../../services/auth/src/app.ts), [services/auth/src/authService.ts](../../services/auth/src/authService.ts), [services/auth/src/repository.ts](../../services/auth/src/repository.ts) |
| `users` table (`id`, `email` unique, `password_hash`, `role`, `created_at`) | Done | [services/auth/migrations/001_create_users.sql](../../services/auth/migrations/001_create_users.sql) (`auth.users`, lowercase email `CHECK`, role `CHECK`) |
| Bcrypt/Argon2 password hashing | Done | `bcryptjs` in [services/auth/src/password.ts](../../services/auth/src/password.ts) (default cost `12`; 72-byte UTF-8 max enforced before hashing) |
| Short-lived JWT; roles `customer` & `admin`; public signup never creates `admin` | Done | `HS256` pinned, `iss`/`aud` validated, `JWT_EXPIRES_IN` bounded `60s..1h` (default `15m`); `.strict()` rejects `role` field AND `AuthService.register()` hardcodes `'customer'` |
| Validate all input; unified `{ code, message, requestId }` error format | Done | Zod validation + [packages/common/src/errors.ts](../../packages/common/src/errors.ts) + [packages/common/src/requestId.ts](../../packages/common/src/requestId.ts) |
| Required tests (duplicate email, weak password, wrong password, expired/altered token, customer on admin route) | Done | [packages/common/src/common.unit.test.ts](../../packages/common/src/common.unit.test.ts), [services/auth/src/auth.unit.test.ts](../../services/auth/src/auth.unit.test.ts), [services/auth/test/auth.integration.test.ts](../../services/auth/test/auth.integration.test.ts) |
| README setup steps | Done | [README.md](../../README.md) |

---

## 2. Verification Results (Honest Log)

### Executed and Passed Locally (`node v24.21.0`, `npm 11.19.0`, Windows)

| Command | Result | Details |
| :--- | :---: | :--- |
| `npm run format:check` | PASS (`exit 0`) | All matched files use Prettier code style |
| `npm run lint` | PASS (`exit 0`) | 0 errors, 0 warnings |
| `npm run typecheck` | PASS (`exit 0`) | `tsc -b` + `tsconfig.tests.json --noEmit` |
| `npm run build` | PASS (`exit 0`) | Compiled all 7 workspace projects cleanly |
| `npm test` | PASS (`exit 0`) | **2 test files, 21 tests passed** (`6` in `@stocksafe/common`, `15` in `@stocksafe/auth`) in `1.50s` |

### Not Executed Locally (Honest Gaps)

| Check | Status | Reason |
| :--- | :---: | :--- |
| `npm run migrate` | Not run | No PostgreSQL instance / `DATABASE_URL` configured locally yet |
| `npm run test:integration` | Not run | Requires live PostgreSQL (`DATABASE_URL`); fails loudly if unset rather than silently skipping |
| `docker compose -f infra/docker-compose.yml config` / `up` | Not run | Docker is not installed on this machine |
| GitHub Actions CI run | Not run | No remote configured or pushed yet |

### Dependency Audit Notes (`npm audit --audit-level=moderate`)

Reported **4 advisories** (not blindly auto-fixed with `--force` because all suggest major version bumps):
- **`zod` (`<4.6.6`, High — runtime):** memory exhaustion risk on oversized constrained collections (`GHSA-mrhx-c7xc-m3w5`). Fix suggests `zod@4.6.7`.
- **`vitest` / `@vitest/mocker` / `tinypool` (Moderate + Critical — dev-only):** test runner dependencies only, not bundled in runtime services. Fix suggests `vitest@5.1.2`.
- **`eslint@9.39.5` deprecation warning** during `npm install`.

Recommended follow-up: decide whether to upgrade `zod` to `v4` (and `vitest` to `v5`) in a small dedicated maintenance commit before Step 2.

---

## 3. Design Choices & Alternatives (Interview Defense)

1. **`bcryptjs` (cost 12) instead of native `argon2`:** Pure JS works reliably on Windows/Node 24 and CI with zero native build toolchain issues, and we guard the 72-byte bcrypt limit explicitly in Zod. *Alternative:* `argon2id` (`@node-rs/argon2`) — stronger memory-hardness against GPU cracking; preferred once native prebuilds are verified across target deploy images.
2. **Schema-per-service inside one PostgreSQL instance (`auth`, `orders`, `inventory`, `payments`):** Strong logical ownership boundaries (no cross-schema joins) with low operational cost on local/free-tier deployments. Uses `orders` to avoid SQL reserved keyword `ORDER`. *Alternative:* separate database instance per service — stronger blast-radius isolation and independent scaling, at higher cost/complexity.
3. **HS256 short-lived JWT (`15m`) with strict `iss`/`aud`/`algorithms` pinning:** Simple stateless auth for early milestones, with expiry bounded (`60s..1h`) in `loadConfig()`. *Alternative:* RS256/EdDSA asymmetric signing + JWKS endpoint — lets downstream services verify tokens without sharing the signing secret (ideal when scaling beyond one trust boundary).
4. **Advisory-locked transactional SQL migration runner:** Prevents concurrent startup race conditions using `pg_advisory_xact_lock` and rolls back atomically on failure; zero heavy ORM lock-in. *Alternative:* dedicated migration tool (`node-pg-migrate`, Prisma Migrate, or Flyway) — richer CLI rollback tooling and drift detection.
5. **Dummy bcrypt compare on unknown login email:** Reduces timing side-channel that reveals whether an email exists, paired with identical `401 INVALID_CREDENTIALS` responses. *Alternative:* constant-time async queue / rate-limited challenge response.
6. **Public signup uses `.strict()` + hardcoded `'customer'` role:** Defense in depth against mass-assignment privilege escalation. *Alternative:* silent stripping (`.strip()`) + hardcoded `'customer'` — slightly more forgiving for messy clients, less explicit about rejecting invalid payloads.
7. **`npm` workspaces + `tsc -b` project references:** Already installed (`11.19.0`), zero extra package manager, strict cross-package typing. *Alternative:* `pnpm` + Turborepo — faster cached monorepo builds and stricter dependency isolation at larger scale.

---

## 4. Suggested Commands & Git Commit Messages

Inspect and commit Step 1 cleanly in small logical commits (after reviewing diffs):

```bash
git status
# 1. Planning & repo config
git add .gitignore .editorconfig .env.example docs/plan.md
git commit -m "chore: initialize repository config and project plan"

# 2. Monorepo tooling, Compose & CI
git add package.json package-lock.json tsconfig.base.json tsconfig.json tsconfig.tests.json eslint.config.mjs .prettierrc.json .prettierignore vitest.config.ts vitest.integration.config.ts infra/ .github/ packages/events/ services/gateway/ services/order/ services/inventory/ services/payment/ web/ tests/
git commit -m "chore: scaffold monorepo workspaces, compose stack, and CI"

# 3. Shared common package
git add packages/common/
git commit -m "feat(common): add error contract, requestId, logger, JWT RBAC, and migrations"

# 4. Auth service, tests, README & Step 1 report
git add services/auth/ README.md docs/reports/step-01-report.md
git commit -m "feat(auth): implement register, login, me endpoints and tests"
```

---

## 5. Next Step Preview (Step 2: Products, Orders & Stock)

Before starting Step 2, we need your OK and answers on:
1. **Dependency upgrade?** Upgrade `zod` (`v4`) and `vitest` (`v5`) now to clear the `npm audit` advisories, or leave for later?
2. **PostgreSQL runtime for Step 2:** Step 2's check gate (*"500 concurrent buyers for 100 items → exactly 100 succeed, repeatedly"*) **must** be proven against a real PostgreSQL database. Which option will you provide for local runs: **WSL2 Docker CLI**, **free cloud Postgres** (e.g. Neon/Supabase), or **native/WSL2 PostgreSQL**?
3. **Payment gateway (for Step 3):** **Stripe** or **Razorpay**?
4. **Go-ahead:** Confirm **OK to proceed to Step 2**.
