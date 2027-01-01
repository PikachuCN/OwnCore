# OwnCore

[简体中文](README.zh-CN.md)

OwnCore is an owner-controlled personal digital hub built as a modular monolith on **.NET 10 LTS** and **React + TypeScript**. Personal memory is treated as the authoritative core asset; applications such as Blog are decoupled modules built on explicit, least-privilege contracts. Even with AI features disabled, network access disconnected, or individual modules turned off, the owner retains full capability to record, read, edit, search, and export personal data.

## Architectural Principles

- **Small Core**: `OwnCore.Core` is a pure `.NET 10` library with zero dependencies on ASP.NET Core Web, database drivers, relational abstractions, business ID prefixes, or hardcoded business capabilities.
- **Stable Contracts**: Cross-module collaboration uses thin `*.Contracts` assemblies and versioned HTTP/JSON fixtures in `docs/contracts/` with strictly separated content revisions, schema versions, and database migration versions.
- **Independent Modules**: Each module owns its isolated SQLite database bound by the composition root (`IModuleSqlExecutor<TModuleMarker>`). Disabled modules have zero business activation while remaining accessible to controlled offline maintenance backups.
- **Automated Boundary Enforcement**: Architecture rules, dependency whitelists, and negative self-proof checks are enforced automatically by `tests/OwnCore.Verifier` with non-zero exit codes.

## Repository Layout

| Path | Purpose |
|---|---|
| `src/OwnCore.Core/` | Pure `.NET 10` generic primitives, `SystemCapabilities`, 5-dimensional immutable `AccessContext`, and zero-side-effect module dependency & capability validator |
| `src/OwnCore.Hosting/` | Interface-segregated (ISP) hosting contracts, `Hosting.Storage` controlled SQL executor/migration/export ports, and trusted access context issuer |
| `src/OwnCore.Memory.Contracts/` | Multi-Agent Memory v2 strong-typed identifiers (`mem_`/`spc_`/`prop_`/`src_`/`gnt_`/`prg_`), `MemoryCapabilities`, space/source authorization policy, `MemoryAccessDecision` / `AuthorizedRecallEnvelope`, and shared DTOs |
| `src/OwnCore.Storage.Sqlite/` | Sole project directly referencing `Microsoft.Data.Sqlite` (`PrivateAssets="compile"`, zero `Microsoft.AspNetCore.*` IL references) |
| `src/OwnCore.Blog/` | [Private blog](docs/blog-drafts.md) with categorized, paged posts, Markdown editing, revision history, single-post export and snapshot / JSON recovery |
| `src/OwnCore.Host/` | Sole composition root, enabled-module `TrustedCapabilityCatalog`, built-in Cookie + Antiforgery + restricted test token auth, consistent backup orchestrator, and same-origin SPA static hosting |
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
- **Stage C / C0 (Contract Cutover & Core Isolation)**: `ADR-009` supersedes legacy block/preview contracts; `OwnCore.Core` contains zero business prefixes or capabilities; `OwnCore.Host` freezes capabilities dynamically per enabled module; `OwnCore.Memory.Contracts` v2 and 12 strict JSON fixtures are verified locally.
- **Apps → My blog** opens the post manager. Browse categories, search titles and keywords, or open a post to write. Pausing updates the working draft. Choose **Save version** or press Ctrl+S to record a change in history. Export a saved version or a frozen selection with optional byline and publication time in private Hexo-compatible front matter. The bundled Blog module works with Memory, Files and AI disabled. New Windows demo instances enable it. Existing installations opt in through `OwnCore.Modules.blog.Enabled` and a restart.
- **Space settings** lets the owner change the display name, interface language, time zone and saved theme. Memory and Files can open in a list or grid. Blog can set a byline for new articles. See [settings ownership and migration (中文)](docs/workspace-settings.md).
- **Settings → Plugins** groups the host identity service, official modules, bundled applications, themes and registered widget types. It shows live registration details and links to existing settings. See the [draft and recovery guide](docs/blog-drafts.md).
- The [workspace design system (中文)](docs/workspace-design-system.md) documents shared controls, accessible interactions, themes and motion preferences.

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
