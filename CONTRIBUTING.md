# Contributing to OwnCore

Thank you for your interest in contributing to OwnCore. This repository is a public open-source project focused on small-core modularity, strict data boundaries, and reproducible verification.

## 1. Public Repository Scope & Content Hygiene

Keep this public repository strictly limited to curated engineering artifacts:
- **Allowed**: source code, automated tests/verifiers, versioned interface contracts, formal requirements, architecture docs, deployment/development guides, ADRs (`docs/decisions/`), and contributor guides.
- **Prohibited**: raw AI chat transcripts, model-specific initialization prompts, internal review directives, unconfirmed scratch discussions, personal environment paths/secrets, and temporary task handoff notes.
- Important design outcomes should be distilled into objective ADRs under `docs/decisions/` covering context, decision, alternatives, and trade-offs.

## 2. Dependency Discipline

- **Backend (.NET 10 LTS)**: Prefer built-in `.NET` / ASP.NET Core shared frameworks. `Microsoft.Data.Sqlite` (isolated in `OwnCore.Storage.Sqlite` with `PrivateAssets="compile"`) is the sole approved direct backend NuGet exception. Do not introduce ORM frameworks (EF Core, Dapper), third-party DI containers, event buses, plugin frameworks, or external test/auth NuGet packages without an explicit architectural proposal and ADR.
- **Frontend (`web/workspace/`)**: Lightweight, replaceable packages may be added on demand and locked in `pnpm-lock.yaml`. Heavy enterprise admin suites and monolithic editors are out of scope.
- **Offline Runtime**: Application runtime must not depend on external CDNs, online fonts, telemetry, or outbound APIs.

## 3. Local Build & Verification

Before opening a pull request, run the full verification suite:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-baseline.ps1
```

All changes must preserve:
- Zero compiler warnings (`TreatWarningsAsErrors=true`) and clean `tsc --noEmit`.
- Lockfile integrity (`dotnet restore --locked-mode` and `pnpm install --frozen-lockfile`).
- Zero architecture guard violations (`--suite arch-guard`, including all negative self-proof checks).
- Real, non-empty assertions with honest four-state reporting (`PASS` / `FAIL` / `BLOCKED` / `NOT RUN`).

## 4. Commit & Pull Request Conventions

- Use **Conventional Commits** in English for public history (e.g., `feat(memory): add revision conflict detection`, `fix(host): preserve security headers on error responses`, `docs(adr): document backup lifecycle`).
- Keep changes focused, avoid unnecessary edits to shared contracts/shell files, and accompany architectural changes with an ADR update.
- Never commit secrets, runtime instance directories (`instances/`, `data/`, `backups/`), or local database files.

## 5. Security Reporting

Do not open public issues containing exploitable credentials or unpatched security vulnerabilities. Report security concerns privately to the repository maintainers.
