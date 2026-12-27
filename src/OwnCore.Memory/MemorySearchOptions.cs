using Microsoft.Extensions.Configuration;
using OwnCore.Hosting.Storage;

namespace OwnCore.Memory;

/// <summary>
/// Memory 模块本地全文候选索引运行开关配置（默认开启；可通过 OwnCore:Modules:memory:EnableFtsCandidateIndex=false 一键关闭回退兼容路径）。
/// </summary>
public sealed class MemorySearchOptions
{
    public const string EnableFtsConfigKey = "EnableFtsCandidateIndex";

    public bool EnableFtsCandidateIndex { get; init; } = true;

    public static MemorySearchOptions FromConfiguration(IConfiguration? moduleConfig)
    {
        if (moduleConfig is null)
        {
            return new MemorySearchOptions();
        }

        var raw = moduleConfig[EnableFtsConfigKey];
        if (string.IsNullOrWhiteSpace(raw))
        {
            return new MemorySearchOptions { EnableFtsCandidateIndex = true };
        }

        if (bool.TryParse(raw.Trim(), out var parsed))
        {
            return new MemorySearchOptions { EnableFtsCandidateIndex = parsed };
        }

        throw new ArgumentException(
            $"Invalid boolean configuration value '{raw}' for OwnCore:Modules:memory:{EnableFtsConfigKey}. Expected 'true' or 'false'.");
    }
}

/// <summary>
/// 最近一次召回及累计检索路径可观测遥测快照（严格零私密正文、零查询原文，供性能基准与命中验证断言使用）。
/// </summary>
public sealed record MemoryRecallSearchTelemetrySnapshot(
    bool FtsOptionEnabled,
    long AuthoritativeContentEpoch,
    DerivedTextIndexDiagnosticsSnapshot IndexDiagnostics,
    long TotalRecallExecutions,
    long FtsCandidatePathUsedCount,
    long FtsZeroCandidateShortCircuitCount,
    long CompatibilityFallbackUsedCount,
    IReadOnlyDictionary<string, long> FallbackCountsByReason,
    string LastExecutionMode,
    string? LastFallbackReason,
    int LastFtsCandidateCount,
    int LastSingleSlotClosurePeerCount,
    int LastMaterializedItemCount,
    int LastMaterializedRevisionCount);
