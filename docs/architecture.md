# OwnCore Architecture

OwnCore is designed as an owner-controlled modular monolith with strict separation between core primitives, hosting integration, persistence adapters, domain contracts, business modules, and the standalone frontend workspace. Per [ADR-009](decisions/ADR-009-multi-agent-memory-contracts-and-core-isolation.md), `OwnCore.Memory` is the independent multi-Agent long-term memory system, `OwnCore.Core` remains free of business prefixes and business capabilities, and [`OwnCore.Blog`](blog-drafts.md) stores private Markdown drafts in an independent module database. [ADR-014](decisions/ADR-014-bundled-blog-and-plugin-directory.md) describes the bundled application and the read-only plugin directory. [ADR-016](decisions/ADR-016-blog-library.md) covers its versioned library, independent metadata writes, selected revisions and single-post export.

[原始文件与版本](storage-originals.md)由可独立启停的 `OwnCore.Storage` 负责。`OwnCore.Storage.Sqlite` 只提供数据库适配。文件能力、ID 和版本规则不进入 Core，Memory 不依赖文件模块的实现。详见 [ADR-012](decisions/ADR-012-original-file-versions.md)。

## 1. Project Dependency Graph

```mermaid
flowchart TD
    subgraph Foundation["Core Foundation Projects"]
        Core["OwnCore.Core\n(Pure .NET 10 / Zero Web / Zero DB / Zero Business Prefixes or Capabilities\nInternalsVisibleTo: OwnCore.Hosting)"]
        Hosting["OwnCore.Hosting\n(ISP Module Interfaces + Hosting.Storage\nInternalsVisibleTo: OwnCore.Host)"]
        Sqlite["OwnCore.Storage.Sqlite\n(Sole Microsoft.Data.Sqlite Adapter\nPrivateAssets=compile / Zero AspNetCore IL)"]
        StorageContracts["OwnCore.Storage.Contracts\nOriginalVersionReference v1"]
        MemContracts["OwnCore.Memory.Contracts\n(Memory v2 Strong IDs / Space & Source Policy\nMemoryAccessDecision & AuthorizedRecallEnvelope / DTOs\nInternalsVisibleTo: OwnCore.Memory)"]
        Host["OwnCore.Host\n(Composition Root / TrustedCapabilityCatalog / Auth\nBackup Orchestrator / Same-Origin SPA Hosting)"]
        Verifier["tests/OwnCore.Verifier\n(Architecture Guard + Real Runtime Verification)"]
    end

    subgraph Modules["Business Modules (Zero Cross-Implementation Refs)"]
        Storage["OwnCore.Storage\n原件目录、批次和版本\nIModuleSqlExecutor + IModuleContentStore"]
        Memory["OwnCore.Memory\n(Authoritative Multi-Agent Memory Store\nIModuleSqlExecutor<MemoryMarker>)"]
    end

    subgraph Frontend["web/workspace (Standalone Static SPA)"]
        Shell["src/shell/\n(Layout / Tokens / Fetch / i18n\nmoduleRegistry / navigationIntents)"]
        FeStorage["src/modules/storage/\n文件与版本"]
        FeMemory["src/modules/memory/\n(Planned Lazy-Loaded Chunk)"]
    end

    Hosting --> Core
    Sqlite --> Core
    Sqlite -. "Hosting.Storage Only\n(Zero AspNetCore IL)" .-> Hosting
    MemContracts --> Core
    StorageContracts --> Core
    Storage --> Core
    Storage --> Hosting
    Storage --> StorageContracts

    Memory --> Core
    Memory --> Hosting
    Memory --> MemContracts

    Host --> Core
    Host --> Hosting
    Host --> Sqlite
    Host --> Memory
    Host --> Storage

    Verifier --> Core
    Verifier --> Hosting
    Verifier --> Sqlite
    Verifier --> MemContracts
    Verifier --> Host

    Verifier --> Storage
    Verifier --> StorageContracts
    FeStorage --> Shell
    FeMemory --> Shell
    Host -. "Same-Origin dist/" .-> Shell
```

## 2. Trusted Capability Catalog & Space/Source Authorization Flow

To prevent confused-deputy privilege escalation and keep `OwnCore.Core` business-agnostic:

1. **Startup Capability Freeze (`TrustedCapabilityCatalog`)**: `OwnCore.Host` collects `SystemCapabilities` (`system.*`) plus `ModuleDescriptor.DeclaredCapabilities` from **enabled modules only** (never disabled modules), rejects reserved module IDs, cross-namespace or `system.*` claims, and duplicates, and freezes the active catalog.
2. **Declaration != Authorization**: Declaring a capability does not grant it. `OwnerAutoGrant = false` capabilities are registered without auto-granting to Owner; `AgentGrantable = false` (Owner-exclusive operations such as `system.diagnostics.read`, `system.backup.execute`, `system.identities.manage`, `memory.review`, `memory.space.manage`, `memory.purge`) are strictly forbidden for Agents and RestrictedTest principals.
3. **Orthogonal Space & Source Enforcement**: Every memory operation validates `AccessContext` capabilities, monotonic `ResourceScope`, exact `PrincipalId` binding against server-resolved `MemorySpaceAuthorizationScope`, 4-state `MemorySpaceRequestScope` (pan-search `null` vs fail-closed explicit empty `[]`, duplicate rejection, and all-or-nothing mixed-scope rejection `403 SPACE_ACCESS_DENIED`), and per-link source excerpt visibility (`ExcerptShareMode` defaulting exclusively to `owner_only`) plus conclusion derivation mode (`owner_standalone_conclusion` vs `source_bound_derivation`).

```mermaid
sequenceDiagram
    actor Caller as Owner / Agent
    participant Host as OwnCore.Host (Auth + TrustedCapabilityCatalog)
    participant Mem as OwnCore.Memory (memory.db, Planned C2)

    Caller->>Host: HTTP Request (Cookie+CSRF or Bearer Token)
    alt Unauthenticated / Revoked / Invalid Bearer (No Cookie Fallback)
        Host-->>Caller: 401 UNAUTHENTICATED
    else Missing/Invalid Antiforgery (Cookie State-Changing)
        Host-->>Caller: 403 ANTIFORGERY_FAILED
    else Authenticated
        Host->>Host: Issue immutable AccessContext via internal TrustedAccessContextIssuer\nValidated against frozen TrustedCapabilityCatalog (enabled modules only)
        Host->>Mem: Forward request with read-only HttpContextAccessReader context
        Mem->>Mem: Validate MemorySpaceRequestScope (reject [], duplicates, bad IDs)\nResolve server-side MemorySpaceAuthorizationScope (bound to PrincipalId)
        alt Unauthorized Capability / Mixed Unauthorized Space / Owner-Only Op
            Mem-->>Host: Fail-Closed Reject (403 / 422, zero partial return)
            Host-->>Caller: 403 / 422 JSON Error
        else Authorized
            Mem->>Mem: Enforce per-link ExcerptShareMode (default owner_only)\nand DerivationMode -> construct internal AuthorizedRecallEnvelope
            Mem-->>Host: 200 OK (conclusions + redacted/restricted/deleted source views)
            Host-->>Caller: 200 OK (Cache-Control: no-store)
        end
    end
```

## 3. Module Activation & Maintenance Lifecycle

```mermaid
stateDiagram-v2
    [*] --> DiscoverMetadata: 1. Read pure ModuleDescriptor metadata (zero DB/IO side effects)
    DiscoverMetadata --> ValidateGraph: 2. Pure graph & capability namespace check\n(duplicates, reserved IDs, cycles, missing/disabled deps, contract versions)
    ValidateGraph --> StartupAbort: Validation failed
    StartupAbort --> [*]: Abort startup (non-zero exit; never auto-enable disabled modules)

    ValidateGraph --> Partition: 3. Split enabled vs disabled sets & freeze TrustedCapabilityCatalog (enabled only)
    Partition --> DisabledBusiness: Enabled=false (Business Lifecycle)
    DisabledBusiness --> MaintenanceOffline: Zero DI/routes/migrations/capabilities; disk DB preserved.\nControlled full backups use read-only maintenance snapshots only.

    Partition --> EnabledTopo: Enabled=true (Topological Order)
    EnabledTopo --> BindAndActivate: 4. Bind typed IModuleSqlExecutor<T> via IModuleStorageDeclaration<T>,\nregister DI, run IStorageMigrationModule in StartingAsync before Kestrel listens, map endpoints
    BindAndActivate --> Running: 5. Expose enabled features & granted capabilities via /api/system/capabilities
```

## 4. Storage, Versioning & Consistent Backup Design

- **Three Orthogonal Versions**:
  1. `ContentRevision`: Append-only optimistic concurrency revision per memory item (`1, 2, 3...`).
  2. `ContentSchemaVersion`: Version of engine-independent Canonical JSON payload (`schemaVersion`).
  3. `DbMigrationVersion`: Physical table schema migration version per module database.
- **Typed Per-Module Storage Isolation**: `OwnCore.Storage.Sqlite` wraps single-DB connections behind `IModuleSqlExecutor<TModuleMarker>` and `ISqlTransactionSession`, never exposing raw `DbConnection` or arbitrary filesystem paths. Enabled modules declaring `IModuleStorageDeclaration<TModuleMarker>` have their per-module executor bound by `OwnCore.Host` (strictly verifying `TModuleMarker.ModuleId == Descriptor.ModuleId`) and their `IStorageMigrationModule` migrations executed in topological order during `IHostedLifecycleService.StartingAsync` before Kestrel begins accepting traffic (aborting startup on migration failure); disabled modules receive zero binding, zero migrations, and preserve existing `.db` files untouched. Read-only queries (`QueryAsync` / `ExecuteScalarAsync`) enforce `PRAGMA query_only = ON` so writes cannot bypass the backup write-pause gate.
- **Consistent Backup & Dual-Path Recovery**:
  - `HostBackupOrchestrator` and `HostMigrationPackageService` coordinate `IWritePauseGate` (new writes return HTTP `503`), SQLite Online Backup API snapshots for built-in portable `host-identity` (`data/host-identity/host-identity.db`) plus enabled and disabled module DBs, module-owned `IModuleExportParticipant` single-value UTF-8 JSON exports, and atomic manifest publication (`full-consistent` fail-closed vs explicit `snapshot-only`).
  - Local non-portable Agent credential digests live in an isolated `StateDirectory` (`state/host-auth.db`), are validated against bidirectional/symlink path overlaps, and are strictly excluded from all backups, snapshots, and JSON exports (never resurrected on restore, while remaining intact across in-place container rebuilds).
  - Sessions and ephemeral `DataProtection` keys are never included in backups and are never resurrected on restore.
  - Recovery verification tests SQLite snapshots and pure Canonical JSON exports in two separate clean directories.

### 原件备份边界

原件内容由宿主保管，业务模块透过强类型端口写入流或打开通过完整性校验的对象。存储位置与下载文件名分离。备份时普通附件在停写窗口复制。不可变原件可以在恢复写入后按冻结元数据中的精确清单复制，因为本阶段没有物理删除。全量和仅快照备份都检查 `storage.db`、目录标记、每版对象、字节长度与 SHA-256。一旦引入回收，必须先解决备份和读取期间的对象保留问题。JSON 恢复无需源数据库文件，仍须提供原件和清单。

## 5. Security Boundary Honesty & Phased Roadmap

- **In-Process Boundary**: Per-module databases, `InternalsVisibleTo` restrictions, typed SQL executors, and automated dependency guards enforce ownership and prevent accidental cross-module coupling; they are **not** an OS-level security sandbox for hostile in-process code.
- **Phased Execution Roadmap**:
  1. **C0 (Done)**: `ADR-009`, Core de-businessification, `TrustedCapabilityCatalog`, `OwnCore.Memory.Contracts` v2, 12 strict fixtures, and Verifier guard upgrades.
  2. **C1 (Current)**: Host portable identity store (`data/host-identity/host-identity.db`) + isolated non-portable multi-credential store (`state/host-auth.db`), real-time capability & resource intersection auth (`AgentBearerScheme`, no Cookie fallback), Owner-only Identities & Credentials UI (`#/identities`), zero-dependency Hash router, `loadMessages(locale)`, responsive layout tokens, and B04 logout-failure safety curtain.
  3. **C2–C2.5 (Next)**: `OwnCore.Memory` core storage/recall/bitemporal engine and early interactive walkthrough.
  4. **Later Stages (Separately Authorized)**: Advanced governance & purge-ledger recovery (`C3`), full workspace & isolated Windows demo package (`C4`), external harness governance (`M09`), and independently installable applications.
