using OwnCore.Hosting.Storage;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Services;

namespace OwnCore.Memory;

/// <summary>
/// Memory 本地全文检索诊断与验证控制端口（零私密正文、零 AccessContext，仅供进程内宿主自检与自动化验收套件使用）。
/// </summary>
public sealed class MemorySearchDiagnosticsService
{
    private readonly IMemoryRepository _repository;
    private readonly MemoryRecallService _recallService;

    internal MemorySearchDiagnosticsService(
        IMemoryRepository repository,
        MemoryRecallService recallService)
    {
        _repository = repository ?? throw new ArgumentNullException(nameof(repository));
        _recallService = recallService ?? throw new ArgumentNullException(nameof(recallService));
    }

    public MemoryRecallSearchTelemetrySnapshot GetTelemetrySnapshot() =>
        _recallService.GetSearchTelemetrySnapshot();

    public Task<DerivedTextIndexRuntimeCapabilities> ProbeRuntimeCapabilitiesAsync(CancellationToken ct = default) =>
        _repository.ProbeSearchIndexCapabilitiesAsync(ct);

    public Task RebuildSearchIndexAsync(CancellationToken ct = default) =>
        _repository.RebuildSearchIndexAsync(ct);

    public Task SimulateCorruptionForVerificationAsync(CancellationToken ct = default) =>
        _repository.SimulateSearchIndexCorruptionForVerificationAsync(ct);
}
