# OwnCore Architecture

OwnCore is designed as an owner-controlled modular monolith with strict separation between core primitives, hosting integration, persistence adapters, domain contracts, business modules, and the standalone frontend workspace.

## 1. Project Dependency Graph

```mermaid
flowchart TD
    subgraph Foundation["Core Foundation Projects"]
        Core["OwnCore.Core\n(Pure .NET 10 / Zero Web / Zero DB / Zero Block\nInternalsVisibleTo: OwnCore.Hosting)"]
        Hosting["OwnCore.Hosting\n(ISP Module Interfaces + Hosting.Storage\nInternalsVisibleTo: OwnCore.Host)"]
        Sqlite["OwnCore.Storage.Sqlite\n(Sole Microsoft.Data.Sqlite Adapter\nPrivateAssets=compile / Zero AspNetCore IL)"]
        MemContracts["OwnCore.Memory.Contracts\n(BlockId / Selection & Auth Scopes\nApprovedMemoryProjection / DTOs)"]
        Host["OwnCore.Host\n(Composition Root / Auth / Backup Orchestrator\nSame-Origin SPA Static Hosting)"]
        Verifier["tests/OwnCore.Verifier\n(Architecture Guard + Real Runtime Verification)"]
    end

    subgraph Modules["Planned Business Modules (Zero Cross-Implementation Refs)"]
        Memory["OwnCore.Memory\n(Authoritative Private Writing Store\nIModuleSqlExecutor<MemoryMarker>)"]
        Blog["OwnCore.Blog\n(Private Preview Curation\nConsumes ApprovedMemoryProjection Only)"]
    end

    subgraph Frontend["web/workspace (Standalone Static SPA)"]
        Shell["src/shell/\n(Layout / Tokens / Fetch / i18n\nmoduleRegistry / navigationIntents)"]
        FeMemory["src/modules/memory/\n(Lazy-Loaded Chunk)"]
        FeBlog["src/modules/blog/\n(Lazy-Loaded Chunk)"]
    end

    Hosting --> Core
    Sqlite --> Core
    Sqlite -. "Hosting.Storage Only\n(Zero AspNetCore IL)" .-> Hosting
    MemContracts --> Core

    Memory --> Core
    Memory --> Hosting
    Memory --> MemContracts

    Blog --> Core
    Blog --> Hosting
    Blog -. "ApprovedMemoryProjection Only\nNo IMemoryProjectionReader" .-> MemContracts

    Host --> Core
    Host --> Hosting
    Host --> Sqlite
    Host --> MemContracts
    Host -. "Composition Root" .-> Memory
    Host -. "Composition Root + Pre-Projection" .-> Blog

    Verifier --> Core
    Verifier --> Hosting
    Verifier --> Sqlite
    Verifier --> MemContracts
    Verifier --> Host

    FeMemory --> Shell
    FeBlog --> Shell
    Host -. "Same-Origin dist/" .-> Shell
```

## 2. Authorization & Pre-Projection Flow

To prevent confused-deputy privilege escalation, permissions are narrowed **before** entering downstream consumer modules. For preview creation (`POST /api/blog/previews`), the trusted Host orchestrator authenticates the request, enforces Antiforgery, requests an exact approved projection from `Memory`, and passes only the immutable `ApprovedMemoryProjection` together with a blog-only `AccessContext` (zero `memory.*` capabilities) into `OwnCore.Blog`.

```mermaid
sequenceDiagram
    actor Owner as Owner (Browser Workspace)
    participant Host as OwnCore.Host (Auth + Trusted Orchestrator)
    participant Mem as OwnCore.Memory (memory.db)
    participant Blog as OwnCore.Blog (blog.db, No Memory Reader)

    Note over Host: Mounted only when blog.Enabled=true

    Owner->>Host: POST /api/blog/previews (Cookie + CSRF + entryId, rev, selectedBlockIds)
    alt Unauthenticated or Revoked/Expired Session
        Host-->>Owner: 401 Unauthorized
    else Missing/Invalid Antiforgery Token
        Host-->>Owner: 403 ANTIFORGERY_FAILED
    else Missing memory.projection.read or blog.preview.create
        Host-->>Owner: 403 Forbidden
    else Pre-Checks Passed
        Host->>Host: Construct narrowed MemoryCtx via internal TrustedAccessContextIssuer\nValidate MemorySelectionScope (non-empty, no duplicate BlockIds)
        Host->>Mem: IMemoryProjectionReader.ReadApprovedProjectionAsync(selection, MemoryCtx)
        Mem->>Mem: Resolve server-side MemoryAuthorizedBlockScope\nVerify current revision, ownership, and exact block membership
        alt Entry Advanced Past Selected Revision
            Mem-->>Host: SourceRevisionStale
            Host-->>Owner: 409 Conflict (require re-confirmation; never auto-advance)
        else Unauthorized / Out-of-Scope / Invalid Selection (Fail-Closed)
            Mem-->>Host: Reject(Reason)
            Host-->>Owner: 403 / 422 (no fallback to full entry; no snapshot saved)
        else Authorized Projection
            Mem-->>Host: ApprovedMemoryProjection (frozen selected blocks only)
            Host->>Host: Construct blog-only BlogCtx (Caps={blog.preview.create}, zero memory.*)
            Host->>Blog: CreatePrivatePreviewAsync(ApprovedMemoryProjection, meta, BlogCtx)
            Blog->>Blog: Single ACID transaction into blog.db (prv_<32hex>, never public/ or wwwroot/)
            Blog-->>Host: 201 Created (metadata + approvedBlocks + /api/blog/previews/prv_...)
            Host-->>Owner: 201 Created
        end
    end

    Owner->>Host: GET /api/blog/previews/prv_... (authenticated)
    Host->>Blog: BlogCtx (Caps={blog.preview.read})
    Blog-->>Owner: 200 OK (HTML-escaped + Cache-Control: no-store + strict CSP)
```

## 3. Module Activation & Maintenance Lifecycle

```mermaid
stateDiagram-v2
    [*] --> DiscoverMetadata: 1. Read pure ModuleDescriptor metadata (zero DB/IO side effects)
    DiscoverMetadata --> ValidateGraph: 2. Pure graph check (duplicates, cycles, missing/disabled deps, contract versions)
    ValidateGraph --> StartupAbort: Validation failed
    StartupAbort --> [*]: Abort startup (non-zero exit; never auto-enable disabled modules)

    ValidateGraph --> Partition: 3. Split enabled vs disabled sets from owncore.json
    Partition --> DisabledBusiness: Enabled=false (Business Lifecycle)
    DisabledBusiness --> MaintenanceOffline: Zero DI/routes/migrations/tasks; disk DB preserved.\nControlled full backups use read-only maintenance snapshots only.

    Partition --> EnabledTopo: Enabled=true (Topological Order)
    EnabledTopo --> BindAndActivate: 4. Bind typed IModuleSqlExecutor<T> via IModuleStorageDeclaration<T>,\nregister DI, run IStorageMigrationModule in StartingAsync before Kestrel listens, map endpoints
    BindAndActivate --> Running: 5. Expose enabled features via /api/system/capabilities
```

## 4. Storage, Versioning & Consistent Backup Design

- **Three Orthogonal Versions**:
  1. `ContentRevision`: Optimistic concurrency revision per aggregate entry (`1, 2, 3...`).
  2. `ContentSchemaVersion`: Version of engine-independent Canonical JSON payload.
  3. `DbMigrationVersion`: Physical table schema migration version per module database.
- **Typed Per-Module Storage Isolation**: `OwnCore.Storage.Sqlite` wraps single-DB connections behind `IModuleSqlExecutor<TModuleMarker>` and `ISqlTransactionSession`, never exposing raw `DbConnection` or arbitrary filesystem paths. Enabled modules declaring `IModuleStorageDeclaration<TModuleMarker>` have their per-module executor bound by `OwnCore.Host` (strictly verifying `TModuleMarker.ModuleId == Descriptor.ModuleId`) and their `IStorageMigrationModule` migrations executed in topological order during `IHostedLifecycleService.StartingAsync` before Kestrel begins accepting traffic (aborting startup on migration failure); disabled modules receive zero binding, zero migrations, and preserve existing `.db` files untouched. Read-only queries (`QueryAsync` / `ExecuteScalarAsync`) enforce `PRAGMA query_only = ON` so writes cannot bypass the backup write-pause gate.
- **Consistent Backup & Dual-Path Recovery**:
  - `HostBackupOrchestrator.ExecuteConsistentBackupAsync` activates `IWritePauseGate` (new writes return HTTP `503`), waits up to 10 seconds for in-flight write transactions to finish naturally (never aborting healthy transactions; `finally`-guaranteed release), runs SQLite Online Backup API snapshots for enabled and disabled module DBs (handling crash-left `-wal` files on disabled DBs via isolated staging copies without mutating the source DB), resumes writes immediately, executes module-owned `IModuleExportParticipant` JSON exports against frozen snapshots, and atomically commits `manifest.json` (`backupMode: "full-consistent"`) last. Full consistent backup is strictly fail-closed: if any existing enabled or disabled database lacks a registered exporter, throws during export, or is canceled, the operation fails (`BackupIncompleteException` / original exception / `OperationCanceledException`), resumes writes, cleans temporary files, and never writes `manifest.json`. Snapshot-only runs require explicitly invoking `ExecuteSnapshotOnlyBackupAsync`, which writes a separate `snapshot-only-manifest.json` (`backupMode: "snapshot-only"`) and never masquerades as a full backup completion marker.
  - Sessions and ephemeral `DataProtection` keys are never included in backups and are never resurrected on restore.
  - Recovery verification tests SQLite snapshots and pure Canonical JSON exports in two separate clean directories.

## 5. Security Boundary Honesty & Future Technical Roadmap

- **In-Process Boundary**: Per-module databases, `InternalsVisibleTo` restrictions, typed SQL executors, and automated dependency guards enforce ownership and prevent accidental cross-module coupling; they are **not** an OS-level security sandbox for hostile in-process code.
- **Planned Technical Spikes** (after the core Memory → Blog loop completes):
  1. **External Plugin Loading**: Evaluate `AssemblyLoadContext`, shared contract assembly type identity, dependency resolution, Docker runtime packaging, and plugin-provided static frontend extensions.
  2. **Lightweight Data Access (`OwnCore.Data`)**: Evaluate minimal reflection mapping and schema metadata utilities without becoming a heavy ORM.
  3. **Rich Block Editing**: Evaluate extensible block types (media, headings, tables, quotes) and editor implementations decoupled from long-term Canonical JSON storage.
  4. **Static Site Publishing**: Introduce an explicitly approved publication pipeline (`pub_` IDs / `public/` artifacts) consumed read-only by an external Go static generator with zero access to private databases.
