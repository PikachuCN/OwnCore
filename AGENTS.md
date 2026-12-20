# OwnCore Engineering Collaboration & Architecture Guardrails (`AGENTS.md`)

This document defines the canonical, model-agnostic and harness-agnostic engineering constraints for all human and automated contributors working on OwnCore. Every structural rule below is enforced automatically by `tests/OwnCore.Verifier` with non-zero exit codes.

## 1. Core Architectural Principles

- **Small Core**: `OwnCore.Core` remains a pure `.NET 10` library with zero ASP.NET Core Web, zero database drivers, zero relational abstractions, and zero `BlockId` or editor structures.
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
4. **`OwnCore.Memory.Contracts`**: References only `OwnCore.Core`; `<InternalsVisibleTo>` restricted exclusively to `OwnCore.Memory` so only `Memory` can construct `ApprovedMemoryProjection`.
5. **Business Modules (`OwnCore.Memory`, `OwnCore.Blog`, and future modules)**:
   - Must not reference `Microsoft.Data.Sqlite`, `OwnCore.Storage.Sqlite`, `OwnCore.Host`, or other business module implementation projects.
   - Must not access raw `DbConnection`, arbitrary filesystem paths, global database registries, or cross-database `ATTACH` / `JOIN`.
   - Domain use-case layers must not depend on `HttpContext`, cookies, or `ISqlTransactionSession`; they depend only on `AccessContext` and module-local repository interfaces.
   - `OwnCore.Blog` must not resolve or reference `IMemoryProjectionReader` and must not receive an un-narrowed Owner `AccessContext`; it consumes only an immutable `ApprovedMemoryProjection` supplied by trusted Host orchestration.
6. **Frontend Workspace (`web/workspace/`)**:
   - `src/modules/<A>/` must never import internal files from `src/modules/<B>/` or pass full memory records across modules (use `src/shell/navigationIntents.ts` ID tuples only).
   - Never store long-lived authentication credentials in `localStorage` or log private memory content.
   - Keep TypeScript `strict: true` and run `tsc --noEmit` independently alongside `vite build`.
7. **Honest Security Boundary**: Physical per-module databases, typed scopes, and dependency scanning are engineering ownership and misuse-prevention boundaries—**not** an OS-level security sandbox for untrusted in-process code.

## 4. Security, Authorization & Data Rules

- `AccessContext` uses frozen immutable collections (`FrozenSet<string>`) constructed solely by trusted Host/Hosting infrastructure. Client headers, query parameters, and `ClientOriginDeclaration` are never authorization proofs.
- Strictly separate **requested selection scope** (`MemorySelectionScope`) from **server-determined authorization scope** (`MemoryAuthorizedBlockScope`). Restricted principals cannot widen their authorized block ceiling through request payloads.
- Fail closed by default: empty selections, duplicate `BlockId`s (explicitly rejected across all layers—never silently deduplicated), stale/mismatched revisions, cross-entry references, and unauthorized principals must be rejected without ever falling back to full-entry output.
- Never satisfy tests via hardcoded paragraph indices, canary string matching, or test-specific branches.
- Private blog previews live exclusively in `blog.db` (never `public/` or `wwwroot/`) and are served via authenticated endpoints with HTML escaping, `Cache-Control: no-store`, and strict CSP.
- Logs, error responses, and audit records must never contain raw credentials, session tokens, or unauthorized private text.
- Separate a disabled module's **business lifecycle** (zero DI registration, zero routes, zero migrations, zero background tasks) from its **controlled maintenance lifecycle** (read-only offline snapshot and structured export without activating business services or running normal migrations).

## 5. Build, Verification & Shared File Discipline

- Lock dependencies via `packages.lock.json` (`--locked-mode`) and `pnpm-lock.yaml` (`--frozen-lockfile`). Build and run verification against `-c Release --no-restore` / `--no-build --no-restore`.
- PowerShell scripts (`.ps1`) use GBK (CP936) + CRLF and must check `$LASTEXITCODE` after every native command.
- Report verification outcomes strictly using four states: `PASS` / `FAIL` / `BLOCKED` / `NOT RUN`. Never equate static checks, mocks, or unexecuted scripts with runtime `PASS`.
- Never use destructive history rewrites (`git reset --hard`) on shared work; verify `.owncore-temp-test-marker` before deleting any temporary test directory.
- Shared foundation paths (`OwnCore.sln`, `Directory.Build.props`, `global.json`, `packages.lock.json`, `src/OwnCore.Core/`, `src/OwnCore.Hosting/`, `src/OwnCore.Storage.Sqlite/`, `src/OwnCore.Memory.Contracts/`, `src/OwnCore.Host/`, `tests/OwnCore.Verifier/`, `docs/contracts/`, `web/workspace/src/shell/`, `Dockerfile`) should be changed serially through coordinated review.
