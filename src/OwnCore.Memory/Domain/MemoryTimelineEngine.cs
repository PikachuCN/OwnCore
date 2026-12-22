using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Domain;

internal sealed record ProjectedRevisionSpan(
    MemoryRevisionRecord Revision,
    DateTimeOffset? EffectiveFromUtc,
    DateTimeOffset? EffectiveToUtc,
    DateTimeOffset? OverlapStartUtc,
    bool IsApproximateBound);

internal sealed record TimelineProjectionResult(
    IReadOnlyList<ProjectedRevisionSpan> LiveSpans,
    IReadOnlySet<long> RetractedRevisions,
    IReadOnlySet<long> CanceledRevisions,
    IReadOnlySet<long> WordingReplacedRevisions);

internal sealed record TimelineEvaluationMatch(
    ProjectedRevisionSpan Span,
    ValidityCertainty ValidityCertainty,
    bool HasScheduledUpdate,
    PostHocAuditDto? PostHocAudit);

/// <summary>
/// 严格确定性双时间前缀重放引擎（纯函数，零 DB/HTTP 依赖）：
/// - 完整实现 R6-02（前缀截取、纠错前序继承、后继传递重映射、写前零重叠拒绝、无状态时钟切换）
/// - 完整实现补正 01 M2-01（wording_fix 使用独立 replaces_wording_of_revision，纳入传递解析且绝不标 is_retracted_as_error）
/// </summary>
internal static class MemoryTimelineEngine
{
    public static TimelineProjectionResult ProjectAt(
        IReadOnlyList<MemoryRevisionRecord> allRevisions,
        DateTimeOffset knowledgeAsOfUtc)
    {
        ArgumentNullException.ThrowIfNull(allRevisions);

        var prefix = allRevisions
            .Where(r => r.RecordedAtUtc <= knowledgeAsOfUtc)
            .OrderBy(r => r.Revision)
            .ToArray();

        var canceled = new HashSet<long>();
        foreach (var r in prefix)
        {
            if (r.CancelsRevision.HasValue)
            {
                canceled.Add(r.CancelsRevision.Value);
            }
        }

        var directCorrection = new Dictionary<long, long>();
        var directWording = new Dictionary<long, long>();
        foreach (var r in prefix)
        {
            if (canceled.Contains(r.Revision))
            {
                continue;
            }

            if (r.ChangeKind == RevisionChangeKind.Correction && r.InvalidatesRevision.HasValue)
            {
                directCorrection[r.InvalidatesRevision.Value] = r.Revision;
            }

            if (r.ChangeKind == RevisionChangeKind.WordingFix && r.ReplacesWordingOfRevision.HasValue)
            {
                directWording[r.ReplacesWordingOfRevision.Value] = r.Revision;
            }
        }

        var retracted = new HashSet<long>(directCorrection.Keys);
        var wordingReplaced = new HashSet<long>(directWording.Keys);

        long Resolve(long rev)
        {
            var cur = rev;
            var guard = 0;
            while (guard++ <= prefix.Length)
            {
                if (directCorrection.TryGetValue(cur, out var corrNext))
                {
                    cur = corrNext;
                    continue;
                }

                if (directWording.TryGetValue(cur, out var wordNext))
                {
                    cur = wordNext;
                    continue;
                }

                break;
            }

            return cur;
        }

        var liveRevisions = prefix
            .Where(r => r.ChangeKind.IsContentBearing()
                        && !canceled.Contains(r.Revision)
                        && !retracted.Contains(r.Revision)
                        && !wordingReplaced.Contains(r.Revision))
            .ToArray();

        var liveMap = new Dictionary<long, MutableSpan>(liveRevisions.Length);
        foreach (var r in liveRevisions)
        {
            var isApprox = r.ValidFromPrecision is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year
                           || r.ValidToPrecision is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year;
            liveMap[r.Revision] = new MutableSpan(r, r.ValidFromBoundUtc, r.ValidToBoundUtc, r.ValidFromBoundUtc, isApprox);
        }

        foreach (var s in liveRevisions)
        {
            if (!s.SupersedesRevision.HasValue)
            {
                continue;
            }

            var targetRev = Resolve(s.SupersedesRevision.Value);
            if (targetRev == s.Revision || !liveMap.TryGetValue(targetRev, out var targetSpan))
            {
                continue;
            }

            var cutover = s.ValidFromBoundUtc ?? s.RecordedAtUtc;
            if (!targetSpan.EffectiveToUtc.HasValue || cutover < targetSpan.EffectiveToUtc.Value)
            {
                targetSpan.EffectiveToUtc = cutover;
            }

            if (!s.ValidFromBoundUtc.HasValue)
            {
                liveMap[s.Revision].OverlapStartUtc = cutover;
            }
        }

        var resultSpans = liveRevisions
            .Select(r =>
            {
                var sp = liveMap[r.Revision];
                return new ProjectedRevisionSpan(
                    sp.Revision,
                    sp.EffectiveFromUtc,
                    sp.EffectiveToUtc,
                    sp.OverlapStartUtc,
                    sp.IsApproximateBound);
            })
            .ToArray();

        return new TimelineProjectionResult(resultSpans, retracted, canceled, wordingReplaced);
    }

    /// <summary>
    /// 写前严格无歧义校验（严禁用排序掩盖重叠）：
    /// 1) 每个存活修订必须具非空有效区间（effFrom &lt; effTo）；
    /// 2) 任意两存活修订区间必须严格互不相交；否则抛出 409 TIMELINE_OVERLAP_AMBIGUITY。
    /// </summary>
    public static TimelineProjectionResult ProjectAndValidateNoOverlapOrThrow(
        IReadOnlyList<MemoryRevisionRecord> allRevisionsWithCandidate,
        string memoryId)
    {
        var projection = ProjectAt(allRevisionsWithCandidate, DateTimeOffset.MaxValue);
        var spans = projection.LiveSpans;

        for (var i = 0; i < spans.Count; i++)
        {
            var a = spans[i];
            var aStart = a.OverlapStartUtc ?? DateTimeOffset.MinValue;
            var aEnd = a.EffectiveToUtc ?? DateTimeOffset.MaxValue;

            if (a.OverlapStartUtc.HasValue && a.EffectiveToUtc.HasValue && aStart >= aEnd)
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.TimelineOverlapAmbiguity,
                    $"Revision {a.Revision.Revision} on '{memoryId}' produces an empty or inverted effective interval [{aStart:O}, {aEnd:O}).",
                    memoryId: memoryId);
            }

            for (var j = i + 1; j < spans.Count; j++)
            {
                var b = spans[j];
                var bStart = b.OverlapStartUtc ?? DateTimeOffset.MinValue;
                var bEnd = b.EffectiveToUtc ?? DateTimeOffset.MaxValue;

                var disjoint = aEnd <= bStart || bEnd <= aStart;
                if (!disjoint)
                {
                    throw new MemoryDomainException(
                        409,
                        MemoryContractErrorCodes.TimelineOverlapAmbiguity,
                        $"Revisions {a.Revision.Revision} and {b.Revision.Revision} on '{memoryId}' have overlapping effective intervals.",
                        memoryId: memoryId);
                }
            }
        }

        return projection;
    }

    public static IReadOnlyList<EffectiveTimelineEntry> BuildDerivedTimelineEntries(
        IReadOnlyList<MemoryRevisionRecord> allRevisions)
    {
        var projection = ProjectAt(allRevisions, DateTimeOffset.MaxValue);
        return projection.LiveSpans
            .Select(s => new EffectiveTimelineEntry(
                s.Revision.MemoryId,
                s.Revision.Revision,
                s.EffectiveFromUtc,
                s.EffectiveToUtc,
                s.IsApproximateBound))
            .ToArray();
    }

    public static bool IsRevisionRetractedInFullChain(IReadOnlyList<MemoryRevisionRecord> allRevisions, long revision)
    {
        var full = ProjectAt(allRevisions, DateTimeOffset.MaxValue);
        return full.RetractedRevisions.Contains(revision);
    }

    public static TimelineEvaluationMatch? EvaluateAt(
        IReadOnlyList<MemoryRevisionRecord> allRevisions,
        DateTimeOffset knowledgeAsOfUtc,
        DateTimeOffset factAsOfUtc,
        bool includeUnknownStart,
        out TimelineEvaluationMatch? uncertainStartMatch)
    {
        uncertainStartMatch = null;
        var projection = ProjectAt(allRevisions, knowledgeAsOfUtc);
        if (projection.LiveSpans.Count == 0)
        {
            return null;
        }

        var hasScheduledFuture = projection.LiveSpans.Any(s =>
            s.EffectiveFromUtc.HasValue && s.EffectiveFromUtc.Value > factAsOfUtc);

        ProjectedRevisionSpan? matched = null;
        foreach (var span in projection.LiveSpans)
        {
            var startOk = !span.OverlapStartUtc.HasValue || span.OverlapStartUtc.Value <= factAsOfUtc;
            var endOk = !span.EffectiveToUtc.HasValue || factAsOfUtc < span.EffectiveToUtc.Value;
            if (startOk && endOk)
            {
                matched = span;
                break;
            }
        }

        if (matched is null)
        {
            return null;
        }

        PostHocAuditDto? postHocAudit = null;
        if (knowledgeAsOfUtc < DateTimeOffset.MaxValue)
        {
            var fullCanceled = new HashSet<long>(
                allRevisions.Where(r => r.CancelsRevision.HasValue).Select(r => r.CancelsRevision!.Value));
            var laterCorrection = allRevisions
                .Where(r => r.ChangeKind == RevisionChangeKind.Correction
                            && !fullCanceled.Contains(r.Revision)
                            && r.InvalidatesRevision == matched.Revision.Revision
                            && r.RecordedAtUtc > knowledgeAsOfUtc)
                .OrderBy(r => r.Revision)
                .FirstOrDefault();

            if (laterCorrection is not null)
            {
                postHocAudit = new PostHocAuditDto(laterCorrection.Revision, laterCorrection.RecordedAtUtc);
            }
        }

        // 未知起点历史查询口径（R6-02）：factAsOf < recordedAtUtc 默认不作为已证实事实返回，仅 includeUnknownStart 时进 uncertainStartItems
        if (!matched.EffectiveFromUtc.HasValue && factAsOfUtc < matched.Revision.RecordedAtUtc)
        {
            if (includeUnknownStart)
            {
                uncertainStartMatch = new TimelineEvaluationMatch(
                    matched,
                    ValidityCertainty.UnknownStartPriorToRecord,
                    hasScheduledFuture,
                    postHocAudit);
            }

            return null;
        }

        return new TimelineEvaluationMatch(
            matched,
            ValidityCertainty.ConfirmedAfterRecorded,
            hasScheduledFuture,
            postHocAudit);
    }

    private sealed class MutableSpan(
        MemoryRevisionRecord revision,
        DateTimeOffset? effectiveFromUtc,
        DateTimeOffset? effectiveToUtc,
        DateTimeOffset? overlapStartUtc,
        bool isApproximateBound)
    {
        public MemoryRevisionRecord Revision { get; } = revision;
        public DateTimeOffset? EffectiveFromUtc { get; set; } = effectiveFromUtc;
        public DateTimeOffset? EffectiveToUtc { get; set; } = effectiveToUtc;
        public DateTimeOffset? OverlapStartUtc { get; set; } = overlapStartUtc;
        public bool IsApproximateBound { get; } = isApproximateBound;
    }
}
