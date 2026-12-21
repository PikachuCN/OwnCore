# OwnCore

[简体中文](README.zh-CN.md)

OwnCore is an owner-controlled personal digital hub built as a modular monolith on **.NET 10 LTS** and **React + TypeScript**. Personal memory is treated as the authoritative core asset; applications such as Blog are decoupled modules built on explicit, least-privilege contracts. Even with AI features disabled, network access disconnected, or individual modules turned off, the owner retains full capability to record, read, edit, search, and export personal data.

## Architectural Principles

- **Small Core**: `OwnCore.Core` is a pure `.NET 10` library with zero dependencies on ASP.NET Core Web, database drivers, relational abstractions, or editor/block models.
- **Stable Contracts**: Cross-module collaboration uses thin `*.Contracts` assemblies and versioned HTTP/JSON fixtures in `docs/contracts/` with strictly separated content revisions, schema versions, and database migration versions.
- **Independent Modules**: Each module owns its isolated SQLite database bound by the composition root (`IModuleSqlExecutor<TModuleMarker>`). Disabled modules have zero business activation while remaining accessible to controlled offline maintenance backups.
- **Automated Boundary Enforcement**: Architecture rules, dependency whitelists, and negative self-proof checks are enforced automatically by `tests/OwnCore.Verifier` with non-zero exit codes.

## Repository Layout

| Path | Purpose |
|---|---|
| `src/OwnCore.Core/` | Pure `.NET 10` primitives, 5-dimensional immutable `AccessContext`, and zero-side-effect module dependency graph validator |
| `src/OwnCore.Hosting/` | Interface-segregated (ISP) hosting contracts, `Hosting.Storage` controlled SQL executor/migration/export ports, and trusted access context issuer |
| `src/OwnCore.Memory.Contracts/` | Block identifiers, selection and server-side authorization scopes, `ApprovedMemoryProjection`, and shared DTOs |
| `src/OwnCore.Storage.Sqlite/` | Sole project directly referencing `Microsoft.Data.Sqlite` (`PrivateAssets="compile"`, zero `Microsoft.AspNetCore.*` IL references) |
| `src/OwnCore.Host/` | Sole composition root, built-in Cookie + Antiforgery + restricted test token auth, consistent backup orchestrator, and same-origin SPA static hosting |
| `tests/OwnCore.Verifier/` | Zero-external-test-framework verification runner (architecture guard with negative fixtures, contract checks, real SQLite, and real Kestrel HTTP auth) |
| `web/workspace/` | Standalone `React + TypeScript (strict) + Vite + pnpm` modular static SPA served same-origin by `OwnCore.Host` |
| `docs/` | Architecture guide, requirements, development/deployment guides, ADRs (`docs/decisions/`), and shared JSON fixtures (`docs/contracts/`) |

## Quick Verification

Prerequisites: `.NET SDK 11.0.101` (matching `global.json`, targeting `net10.0` LTS), `Node.js 24+`, and `pnpm 10.33.0`.

```powershell
# Run full local verification (frontend frozen install, tsc, build, backend locked restore, Release build, all Verifier suites)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-baseline.ps1

# Optional: Linux Docker multi-stage build and container smoke test (requires Linux Docker engine)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-docker.ps1
```

## Current Project Status

- **Foundation Baseline (`v0.1.0` candidate)**: Core contracts, ISP hosting layer, isolated SQLite adapter, Host auth/security baseline, modular SPA workspace shell, multi-stage `Dockerfile` (`aspnet:10.0-noble`), and executable Verifier suites are implemented and verified locally.
- **Upcoming Core Modules**: Full `OwnCore.Memory` and `OwnCore.Blog` domain implementations and end-to-end dual-directory backup/restore tests are planned as the next milestone.

## Documentation

- Architecture Overview: [docs/architecture.md](docs/architecture.md)
- Contributing Guide: [CONTRIBUTING.md](CONTRIBUTING.md)
- AI & Engineering Collaboration Rules: [AGENTS.md](AGENTS.md)
- Requirements & Boundaries (中文): [docs/requirements.md](docs/requirements.md)
- Development & Verification (中文): [docs/development.md](docs/development.md)
- Build, Push, Release & Dual-Arch CI (中文): [docs/release.md](docs/release.md)
- Deployment, Compose, Migration & Ops (中文): [docs/deployment.md](docs/deployment.md)
- Plugins & Distributed Boundaries (中文): [docs/plugins-and-distributed.md](docs/plugins-and-distributed.md)
- Architecture Decision Records: [docs/decisions/README.md](docs/decisions/README.md)
- Shared Contract Fixtures: [docs/contracts/README.md](docs/contracts/README.md)
- Verification Ledger (中文): [docs/progress.md](docs/progress.md)
