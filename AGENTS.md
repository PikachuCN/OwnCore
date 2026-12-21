# OwnCore Engineering Collaboration & Architecture Guardrails (`AGENTS.md`)

This document defines the canonical, model-agnostic and harness-agnostic engineering constraints for all human and automated contributors working on OwnCore. Every structural rule below is enforced automatically by `tests/OwnCore.Verifier` with non-zero exit codes.

## 1. Core Architectural Principles

- **Small Core**: `OwnCore.Core` remains a pure `.NET 10` library with zero ASP.NET Core Web, zero database drivers, zero relational abstractions, zero business ID prefixes (`mem_`/`prv_`/`blk_`/`tmp_`), and zero hardcoded business capabilities (`memory.*`/`blog.*`).
- **Stable Contracts**: Cross-module collaboration uses thin `*.Contracts` assemblies and versioned JSON fixtures in `docs/contracts/`. Never create duplicate ad-hoc DTOs.
- **Independent Modules**: Each module owns an isolated database bound by the composition root via `IModuleSqlExecutor<TModuleMarker>`. Business modules must never reference another module's implementation project.
- **Parallel-Friendly Boundaries**: Minimize edits to shared files, isolate module directories on both backend and frontend, and never add unapproved backend dependencies.

## 2. Public Repository Hygiene

- Commit only curated engineering outputs: source code, verification suites, contracts, formal documentation, ADRs, and build definitions.
- Never commit raw AI transcripts, model-specific prompts, internal review instructions, unconfirmed brainstorm drafts, personal absolute paths, or credentials.
- Distill enduring architectural decisions into objective ADRs under `docs/decisions/` (context, decision, alternatives, trade-offs).

## 3. Enforced Dependency Boundaries (Verified by `OwnCore.Verifier`)

1. **`OwnCore.Core`**: Must use `Microsoft.NET.Sdk` with zero `<FrameworkReference>`, zero `<PackageReference>`, zero `<ProjectReference>`, and `<InternalsVisibleTo>` restricted exclusively to `OwnCore.Hosting`.
2. **`OwnCore.Hosting`**: Exposes only read-only `HttpContextAccessReader` publicly; `TrustedAccessContextIssuer` is `internal` with `<InternalsVisibleTo>` restricted exclusively to `OwnCore.Host`.
3. **`OwnCore.Storage.Sqlite`**: Sole project allowed to directly reference `Microsoft.Data.Sqlite` (must set `PrivateAssets="compile"`). Its source and compiled IL must contain zero `Microsoft.AspNetCore.*` references. It must not parse domain Canonical JSON.
4. **`OwnCore.Memory.Contracts`**: References only `OwnCore.Core`; `<InternalsVisibleTo>` restricted exclusively to `OwnCore.Memory` so only `Memory` can construct `MemoryAccessDecision` and `AuthorizedRecallEnvelope`. Must contain zero retired Block or Blog preview types (`BlockId`, `PreviewId`, `prv_`, `blk_`, `tmp_`).
5. **Business Modules (`OwnCore.Memory` and future modules)**:
   - Must not reference `Microsoft.Data.Sqlite`, `OwnCore.Storage.Sqlite`, `OwnCore.Host`, or other business module implementation projects.
   - Must not access raw `DbConnection`, arbitrary filesystem paths, global database registries, or cross-database `ATTACH` / `JOIN`.
   - Domain use-case layers must not depend on `HttpContext`, cookies, or `ISqlTransactionSession`; they depend only on `AccessContext` and module-local repository interfaces.
   - Capabilities are declared strictly within `<moduleId>.*` via pure `ModuleDescriptor.DeclaredCapabilities` and frozen by `OwnCore.Host`'s `TrustedCapabilityCatalog` for enabled modules only; declaration does not equal authorization, and Owner-exclusive capabilities (`AgentGrantable = false`) are never open to Agents.
   - Production `OwnCore.Host` and `Dockerfile` must contain zero references to `OwnCore.DemoLauncher`.
6. **Frontend Workspace (`web/workspace/`)**:
   - `src/modules/<A>/` must never import internal files from `src/modules/<B>/` or pass full memory records across modules (use `src/shell/navigationIntents.ts` ID tuples only).
   - Never store long-lived authentication credentials in `localStorage` or log private memory content.
   - Keep TypeScript `strict: true` and run `tsc --noEmit` independently alongside `vite build`.
7. **Honest Security Boundary**: Physical per-module databases, typed scopes, and dependency scanning are engineering ownership and misuse-prevention boundaries—**not** an OS-level security sandbox for untrusted in-process code.

## 4. Security, Authorization & Data Rules

- `AccessContext` uses frozen immutable collections (`FrozenSet<string>`) constructed solely by trusted Host/Hosting infrastructure, validated against the enabled-module `TrustedCapabilityCatalog`. Client headers, query parameters, and `ClientOriginDeclaration` are never authorization proofs.
- Strictly separate **requested space scope** (`MemorySpaceRequestScope`) from **server-determined authorization scope** (`MemorySpaceAuthorizationScope`). Restricted principals cannot widen their authorized space or capability ceiling through request payloads.
- Separate conclusion readability from source excerpt visibility (`ExcerptShareMode` defaults exclusively to `owner_only`; `DerivationMode` distinguishes `owner_standalone_conclusion` from `source_bound_derivation`).
- Fail closed by default: explicit empty `spaceIds: []`, duplicate identifiers (`SpaceId`, `SourceRefId`, `MemoryId`, or capability grants—explicitly rejected across all layers, never silently deduplicated), stale/mismatched revisions, mixed unauthorized space scopes, cross-principal grant mismatches, disabled-module capabilities, and unauthorized principals must be rejected without ever falling back to partial or full output.
- Never satisfy tests via hardcoded indices, canary string matching, or test-specific branches.
- Logs, error responses, and audit records must never contain raw credentials, session tokens, or unauthorized private text.
- Separate a disabled module's **business lifecycle** (zero DI registration, zero routes, zero migrations, zero background tasks) from its **controlled maintenance lifecycle** (read-only offline snapshot and structured export without activating business services or running normal migrations).

## 5. Build, Verification & Shared File Discipline

- Lock dependencies via `packages.lock.json` (`--locked-mode`) and `pnpm-lock.yaml` (`--frozen-lockfile`). Build and run verification against `-c Release --no-restore` / `--no-build --no-restore`.
- PowerShell scripts (`.ps1`) use GBK (CP936) + CRLF and must check `$LASTEXITCODE` after every native command.
- Report verification outcomes strictly using four states: `PASS` / `FAIL` / `BLOCKED` / `NOT RUN`. Never equate static checks, mocks, or unexecuted scripts with runtime `PASS`.
- Never use destructive history rewrites (`git reset --hard`) on shared work; verify `.owncore-temp-test-marker` before deleting any temporary test directory.
- Shared foundation paths (`OwnCore.sln`, `Directory.Build.props`, `global.json`, `packages.lock.json`, `src/OwnCore.Core/`, `src/OwnCore.Hosting/`, `src/OwnCore.Storage.Sqlite/`, `src/OwnCore.Memory.Contracts/`, `src/OwnCore.Host/`, `tests/OwnCore.Verifier/`, `docs/contracts/`, `web/workspace/src/shell/`, `Dockerfile`) should be changed serially through coordinated review.
