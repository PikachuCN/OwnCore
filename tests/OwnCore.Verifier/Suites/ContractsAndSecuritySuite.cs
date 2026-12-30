using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using OwnCore.Core.Modules;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Memory.Contracts;

namespace OwnCore.Verifier.Suites;

public static class ContractsAndSecuritySuite
{
    public static void Run(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: contracts (Memory v2 严格正反样例 + 强类型 ID + 能力目录 + 空间/来源授权边界 + 模块图校验) ===");

        VerifySharedFixtures(ctx);
        VerifyIdentifiersAndVersions(ctx);
        VerifyCapabilityCatalogAndAccessContext(ctx);
        VerifySpaceAndSourceAuthorizationPolicy(ctx);
        VerifyModuleDependencyGraph(ctx);
    }

    private static void VerifySharedFixtures(VerifierContext ctx)
    {
        var contractsDir = Path.Combine(ctx.RepoRoot, "docs", "contracts");
        // 开启严格反序列化：大小写敏感 + 严禁未映射字段静默丢弃
        var jsonOpts = MemoryJsonDefaults.CreateStrictOptions();

        // 0. 确认 9 份旧样例文件已彻底清理（零双轨残留）
        var retiredFixtures = new[]
        {
            "memory-entry-create-request.valid.json",
            "memory-entry-create-response.valid.json",
            "memory-entry-canonical.v1.json",
            "memory-entry-update-conflict.409.json",
            "blog-preview-create-request.valid.json",
            "blog-preview-create-response.valid.json",
            "blog-preview-stale-revision.409.json",
            "memory-projection-reject-duplicate-block.422.json",
            "memory-projection-reject-unauthorized-block.403.json"
        };
        ctx.AssertTrue(
            retiredFixtures.All(f => !File.Exists(Path.Combine(contractsDir, f))),
            "契约目录守卫：9 份已退役旧块与博客预投影样例均已彻底移除（零双轨）");

        // 1. 提议提交请求/响应
        var propReq = Deserialize<CreateMemoryProposalRequest>(contractsDir, "memory-proposal-create-request.valid.json", jsonOpts);
        ctx.AssertTrue(SpaceId.TryParse(propReq.SpaceId, out _), "合成样例：提议请求 spaceId 符合正式 spc_<32hex> 格式");
        ctx.AssertEqual(ProposalKind.Create, propReq.ProposalKind, "合成样例：提议类型为 create");
        ctx.AssertEqual(FactCardinality.Single, propReq.FactCardinality, "合成样例：factCardinality 解析为 single");
        ctx.AssertTrue(
            propReq.SubjectKind == MemorySubjectKind.Project
            && propReq.SubjectKey == "apollo"
            && propReq.PromotedFromRefs.Count == 0,
            "合成样例：C1.5 提议请求包含 subjectKind/subjectKey 与 promotedFromRefs 字段");
        ctx.AssertTrue(
            propReq.Sources.Count == 1
            && SpaceId.TryParse(propReq.Sources[0].SourceSpaceId, out _)
            && propReq.Sources[0].ExcerptShareMode == ExcerptShareMode.OwnerOnly,
            "合成样例：提议来源携带合法 sourceSpaceId 且默认 excerptShareMode 为 owner_only");

        var propRes = Deserialize<CreateMemoryProposalResponse>(contractsDir, "memory-proposal-create-response.valid.json", jsonOpts);
        ctx.AssertTrue(
            ProposalId.TryParse(propRes.ProposalId, out _)
            && SpaceId.TryParse(propRes.SpaceId, out _)
            && ReviewTicketId.TryParse(propRes.CardReviewTicketId, out _),
            "合成样例：提议响应 proposalId (prop_)、spaceId (spc_) 与 cardReviewTicketId (revt_) 符合正式格式");
        ctx.AssertTrue(
            propRes.Status == ProposalStatus.Pending
            && propRes.RiskLevel == ProposalRiskLevel.Normal
            && propRes.ResultingMemoryId is null
            && !propRes.RequiresExpandedReview,
            "合成样例：共享空间默认提议进入 pending 且未直接生成生效记忆");

        var count = Deserialize<PendingProposalCountResponse>(contractsDir, "memory-proposal-pending-count.v1.json", jsonOpts);
        var summary = Deserialize<PendingProposalSummaryResponse>(contractsDir, "memory-proposal-pending-summary.v1.json", jsonOpts);
        ctx.AssertTrue(count.Count > 0 && count.Count == summary.Count
            && summary.First == new PendingProposalPreviewDto(propReq.Statement, propRes.SubmittedByPrincipalId, propRes.SpaceId),
            "合成样例：待确认角标与首页摘要数量一致，首条仅保留提议正文及显示名引用");

        // 2. Owner 审核确认请求/响应（来源与审核分离 + 必选 reviewTicketId）
        var approveReq = Deserialize<ApproveMemoryProposalRequest>(contractsDir, "memory-proposal-approve-request.valid.json", jsonOpts);
        ctx.AssertTrue(
            ReviewTicketId.TryParse(approveReq.ReviewTicketId, out _)
            && approveReq.ChangeKind == RevisionChangeKind.Initial
            && approveReq.DerivationMode == DerivationMode.OwnerStandaloneConclusion
            && approveReq.ExcerptShareMode == ExcerptShareMode.OwnerOnly,
            "合成样例：Owner 审批携带合法 reviewTicketId 并显式区分结论独立性与原文 owner_only 分享策略");

        var approveRes = Deserialize<ApproveMemoryProposalResponse>(contractsDir, "memory-proposal-approve-response.valid.json", jsonOpts);
        ctx.AssertTrue(
            ProposalId.TryParse(approveRes.ProposalId, out _)
            && MemoryId.TryParse(approveRes.MemoryId, out _)
            && SpaceId.TryParse(approveRes.SpaceId, out _)
            && approveRes.Revision == 1L
            && approveRes.VerificationState == VerificationState.OwnerConfirmed
            && approveRes.ReplacesWordingOfRevision is null,
            "合成样例：审批通过响应签发权威 mem_、revision=1、owner_confirmed 与 replacesWordingOfRevision 字段");

        // 3. 受限召回请求与受限来源脱敏响应
        var recallReq = Deserialize<MemoryRecallRequest>(contractsDir, "memory-recall-request.valid.json", jsonOpts);
        ctx.AssertTrue(
            recallReq.SpaceIds is { Count: 1 } && SpaceId.TryParse(recallReq.SpaceIds[0], out _)
            && recallReq.Lifecycle is null
            && recallReq.WorkingGroup is null,
            "合成样例：显式召回请求 spaceIds 含合法 spc_<32hex> 且支持可选 lifecycle/workingGroup");

        var byId = Deserialize<MemoryRecallRequest>(contractsDir, "memory-recall-by-id-request.v1.json", jsonOpts);
        ctx.AssertTrue(MemoryId.TryParse(byId.MemoryId, out _) && byId.Limit == 1 && !byId.IncludeSourceRefs
            && recallReq.MemoryId is null && !JsonSerializer.SerializeToElement(recallReq, jsonOpts).TryGetProperty("memoryId", out _),
            "按 ID 召回契约可选，旧请求序列化不新增空筛选字段");

        var recallRes = Deserialize<MemoryRecallResponse>(contractsDir, "memory-recall-response.restricted-source.valid.json", jsonOpts);
        ctx.AssertEqual(1, recallRes.TotalCount, "合成样例：受限召回返回 1 条有效结论");
        ctx.AssertEqual(RecallRecordKind.ActualRecallDelivery, recallRes.RecordKind, "合成样例：受限召回 recordKind 标明 actual_recall_delivery");
        var recallItem = recallRes.Items[0];
        ctx.AssertTrue(
            MemoryId.TryParse(recallItem.MemoryId, out _)
            && SpaceId.TryParse(recallItem.SpaceId, out _)
            && recallItem.Revision == 1L
            && recallItem.SubjectKind == MemorySubjectKind.Project
            && recallItem.SubjectKey == "apollo"
            && recallItem.HasScheduledUpdate
            && !recallItem.HasPendingCompetingProposal
            && !recallItem.HasConfirmedFactConflict
            && recallItem.VerificationState == VerificationState.OwnerConfirmed,
            "合成样例：召回条目含合法 mem_/spc_、主体标注、V1 生效、双布尔冲突标记与未来计划标记");
        ctx.AssertTrue(
            recallItem.Sources.Count == 1
            && SourceRefId.TryParse(recallItem.Sources[0].SourceId, out _)
            && recallItem.Sources[0].Availability == SourceAvailability.Restricted
            && recallItem.Sources[0].ExcerptShareMode == ExcerptShareMode.OwnerOnly
            && recallItem.Sources[0].Excerpt is null
            && recallItem.Sources[0].LocatorRedactedLabel is null,
            "合成样例：结论可读但 owner_only 原文受限，availability=restricted 且 excerpt/locator 为 null");

        // 4. 回滚预览响应（不复活已撤销权限，默认取消未生效未来计划）
        var rollbackPreview = Deserialize<MemoryRollbackPreviewResponse>(contractsDir, "memory-rollback-preview-response.valid.json", jsonOpts);
        ctx.AssertTrue(
            MemoryId.TryParse(rollbackPreview.MemoryId, out _)
            && rollbackPreview.WillCreateRevision == 3L
            && rollbackPreview.PendingScheduledRevisionsToCancel.SequenceEqual(new[] { 2L })
            && !rollbackPreview.PermissionsRestored,
            "合成样例：回滚预览显式列出待取消未来计划 [2] 并明示 permissionsRestored=false");

        // 5. Canonical JSON v1（正交 schemaVersion + 服务端/客户端来源分离 + 只追加修订链与纠错继承截断）
        var canonical = Deserialize<CanonicalMemoryItemDto>(contractsDir, "memory-item-canonical.v1.json", jsonOpts);
        ctx.AssertTrue(
            canonical.SchemaVersion == 1
            && MemoryId.TryParse(canonical.MemoryId, out _)
            && SpaceId.TryParse(canonical.SpaceId, out _)
            && canonical.Revisions.Count == 3
            && canonical.Revisions.All(r => !string.IsNullOrWhiteSpace(r.ServerProvenance.CorrelationId)),
            "合成样例：Canonical JSON v1 携带独立 schemaVersion=1、服务端 serverProvenance 与 3 条只追加修订");
        ctx.AssertTrue(
            canonical.Revisions[1].ChangeKind == RevisionChangeKind.FactChange
            && canonical.Revisions[1].SupersedesRevision == 1L
            && canonical.Revisions[2].ChangeKind == RevisionChangeKind.Correction
            && canonical.Revisions[2].InvalidatesRevision == 2L
            && canonical.Revisions[2].SupersedesRevision == 1L,
            "合成样例：Canonical 修订链体现 V2 替代 V1 与 V3 纠错 V2 自动继承前序 supersedesRevision=1");

        // 6. 409 / 422 / 403 结构化错误样例
        var conflict = Deserialize<MemoryRevisionConflictResponse>(contractsDir, "memory-revision-conflict.409.json", jsonOpts);
        ctx.AssertTrue(
            conflict.ErrorCode == "REVISION_CONFLICT"
            && MemoryId.TryParse(conflict.MemoryId, out _)
            && ProposalId.TryParse(conflict.ProposalId, out _)
            && conflict.CurrentRevision > conflict.ExpectedRevision
            && !string.IsNullOrWhiteSpace(conflict.CurrentStatement),
            "合成样例：409 REVISION_CONFLICT 含完整修订号对照与当前正文以保留审核草稿");

        var dupErr = Deserialize<MemoryContractErrorResponse>(contractsDir, "memory-recall-reject-duplicate-space.422.json", jsonOpts);
        ctx.AssertTrue(
            dupErr.ErrorCode == "DUPLICATE_IDENTIFIER"
            && SpaceId.TryParse(dupErr.DuplicateIdentifier, out _),
            "合成样例：422 DUPLICATE_IDENTIFIER 明确拒绝重复 SpaceId（绝不静默去重）");

        var spaceDenied = Deserialize<MemoryContractErrorResponse>(contractsDir, "memory-recall-reject-space-access-denied.403.json", jsonOpts);
        ctx.AssertTrue(
            spaceDenied.ErrorCode == "SPACE_ACCESS_DENIED" && spaceDenied.SpaceId is null,
            "合成样例：403 SPACE_ACCESS_DENIED 使用防枚举统一错误码，不泄露具体未授权/不存在空间差异");

        var sourceDenied = Deserialize<MemoryContractErrorResponse>(contractsDir, "memory-cross-space-reject-source-denied.403.json", jsonOpts);
        ctx.AssertTrue(
            sourceDenied.ErrorCode == "SOURCE_ACCESS_DENIED" && sourceDenied.RequiredCapability == MemoryCapabilities.SourceRead,
            "合成样例：403 SOURCE_ACCESS_DENIED 明确拦截无权跨空间或受限原文引用");

        // 6b. MEM-15 多级记忆目录契约样例校验
        var folderRecallReq = Deserialize<MemoryRecallRequest>(contractsDir, "memory-recall-folder-subtree-request.valid.json", jsonOpts);
        ctx.AssertTrue(
            folderRecallReq.SpaceIds is { Count: 1 }
            && SpaceId.TryParse(folderRecallReq.SpaceIds[0], out _)
            && MemoryFolderId.TryParse(folderRecallReq.FolderId, out _)
            && folderRecallReq.FolderScope == MemoryFolderScopeMode.Subtree,
            "合成样例：目录子树召回请求携带合法 spc_ / fld_ 标识与 folderScope=subtree");

        var folderNotEmptyErr = Deserialize<MemoryContractErrorResponse>(contractsDir, "memory-folder-not-empty.409.json", jsonOpts);
        ctx.AssertTrue(
            folderNotEmptyErr.ErrorCode == MemoryContractErrorCodes.FolderNotEmpty
            && SpaceId.TryParse(folderNotEmptyErr.SpaceId, out _)
            && MemoryFolderId.TryParse(folderNotEmptyErr.FolderId, out _),
            "合成样例：409 FOLDER_NOT_EMPTY 结构化拒绝非空文件夹删除");

        var folderRevConflict = Deserialize<MemoryRevisionConflictResponse>(contractsDir, "memory-folder-revision-conflict.409.json", jsonOpts);
        ctx.AssertTrue(
            folderRevConflict.ErrorCode == MemoryContractErrorCodes.FolderRevisionConflict
            && MemoryFolderId.TryParse(folderRevConflict.FolderId, out _)
            && MemoryFolderId.TryParse(folderRevConflict.CurrentFolderId, out _)
            && folderRevConflict.CurrentRevision > folderRevConflict.ExpectedRevision,
            "合成样例：409 FOLDER_REVISION_CONFLICT 返回目录乐观并发冲突对照信息");

        var canonicalV2 = Deserialize<CanonicalMemoryItemDto>(contractsDir, "memory-item-canonical.v2.json", jsonOpts);
        ctx.AssertTrue(
            canonicalV2.SchemaVersion == 2
            && MemoryId.TryParse(canonicalV2.MemoryId, out _)
            && SpaceId.TryParse(canonicalV2.SpaceId, out _)
            && MemoryFolderId.TryParse(canonicalV2.FolderId, out _),
            "合成样例：Canonical JSON v2 携带合法 folderId (fld_<32hex>) 且兼容严格反序列化");

        // 6c. MEM-16 / ADR-011 独立可选标题与短期关闭时间戳契约样例校验
        var canonicalV3 = Deserialize<CanonicalMemoryItemDto>(contractsDir, "memory-item-canonical.v3.json", jsonOpts);
        ctx.AssertTrue(
            canonicalV3.SchemaVersion == 3
            && MemoryId.TryParse(canonicalV3.MemoryId, out _)
            && canonicalV3.ClosedAtUtc.HasValue
            && canonicalV3.Revisions.Count == 1
            && canonicalV3.Revisions[0].DisplayTitle == "本周例会临时改周四",
            "合成样例：Canonical JSON v3 携带修订级 displayTitle 与短期 closedAtUtc 且兼容严格反序列化");

        var approveTitleTriStateOmit = JsonSerializer.Deserialize<ApproveMemoryProposalRequest>(
            """{"reviewTicketId":"revt_019c0000000070008000000000000703","changeKind":"wording_fix","derivationMode":"owner_standalone_conclusion"}""",
            jsonOpts);
        var approveTitleTriStateClear = JsonSerializer.Deserialize<ApproveMemoryProposalRequest>(
            """{"reviewTicketId":"revt_019c0000000070008000000000000704","changeKind":"wording_fix","derivationMode":"owner_standalone_conclusion","editedDisplayTitle":null}""",
            jsonOpts);
        var approveTitleTriStateFlag = JsonSerializer.Deserialize<ApproveMemoryProposalRequest>(
            """{"reviewTicketId":"revt_019c0000000070008000000000000705","changeKind":"wording_fix","derivationMode":"owner_standalone_conclusion","clearDisplayTitle":true}""",
            jsonOpts);
        ctx.AssertTrue(
            approveTitleTriStateOmit is { HasEditedDisplayTitle: false, ClearDisplayTitle: false }
            && approveTitleTriStateClear is { HasEditedDisplayTitle: true, EditedDisplayTitle: null, ClearDisplayTitle: false }
            && approveTitleTriStateFlag is { HasEditedDisplayTitle: false, ClearDisplayTitle: true },
            "MEM-16 契约三态：ApproveMemoryProposalRequest 严格区分省略标题、显式 null 清空与 clearDisplayTitle=true");

        // 7. R7-01 与 C1.5 审批正反用例、合法可省略字段与严格 snake_case 反序列化守卫
        // 7a. 审批两种合法派生方式 + wording_fix + 缺省 excerptShareMode 仅允许保守回落 owner_only
        var approveSourceBound = JsonSerializer.Deserialize<ApproveMemoryProposalRequest>(
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"fact_change","derivationMode":"source_bound_derivation","excerptShareMode":"owner_only","reviewNote":"受源权限约束"}""",
            jsonOpts);
        ctx.AssertTrue(
            approveSourceBound is not null
            && approveSourceBound.ReviewTicketId == "revt_019c0000000070008000000000000701"
            && approveSourceBound.ChangeKind == RevisionChangeKind.FactChange
            && approveSourceBound.DerivationMode == DerivationMode.SourceBoundDerivation
            && approveSourceBound.ExcerptShareMode == ExcerptShareMode.OwnerOnly,
            "R7-01 正向：审批显式传入 reviewTicketId 与 source_bound_derivation 正确解析");

        var approveDefaultShare = JsonSerializer.Deserialize<ApproveMemoryProposalRequest>(
            """{"reviewTicketId":"revt_019c0000000070008000000000000702","changeKind":"wording_fix","derivationMode":"owner_standalone_conclusion"}""",
            jsonOpts);
        ctx.AssertTrue(
            approveDefaultShare is not null
            && approveDefaultShare.ChangeKind == RevisionChangeKind.WordingFix
            && approveDefaultShare.DerivationMode == DerivationMode.OwnerStandaloneConclusion
            && approveDefaultShare.ExcerptShareMode == ExcerptShareMode.OwnerOnly
            && approveDefaultShare.EditedStatement is null,
            "R7-01 / C1.5 正向：审批提供必选 reviewTicketId/wording_fix/derivationMode 并省略 excerptShareMode 时唯一保守回落为 owner_only");

        // 7b. 合法可省略字段（特别是泛搜省略 spaceIds、工作组三元坐标省略 ownerPrincipalId 与来源省略 excerptShareMode）
        var panRecallMinimal = JsonSerializer.Deserialize<MemoryRecallRequest>("""{"query":"周二"}""", jsonOpts);
        var panRecallEmptyObj = JsonSerializer.Deserialize<MemoryRecallRequest>("""{}""", jsonOpts);
        var wgRecall = JsonSerializer.Deserialize<MemoryRecallRequest>(
            """{"lifecycle":"short_term","workingGroup":{"spaceId":"spc_019c000000007000800000000000a001","workingGroupKey":"sprint-12"}}""",
            jsonOpts);
        ctx.AssertTrue(
            panRecallMinimal is { Query: "周二", SpaceIds: null, OnlyOwnerConfirmed: false, IncludeSourceRefs: false, Limit: 20 }
            && panRecallEmptyObj is { Query: null, SpaceIds: null, Limit: 20 }
            && wgRecall is { Lifecycle: MemoryLifecycle.ShortTerm, WorkingGroup.SpaceId: "spc_019c000000007000800000000000a001", WorkingGroup.OwnerPrincipalId: null, WorkingGroup.WorkingGroupKey: "sprint-12" },
            "R7-01 / C1.5 兼容性正向：MemoryRecallRequest 合法支持泛搜省略 spaceIds 与 WorkingGroupRefDto 坐标筛选");

        // C1.5 新增契约（批量审批、预览、轻量召回留痕 12 项、关闭工作组、ServerProvenance.CredentialId）严格 JSON 往返核验
        var previewReq = JsonSerializer.Deserialize<MemoryPreviewAsPrincipalRequest>(
            """{"targetPrincipalId":"agt_019c0000000070008000000000000002","targetCredentialId":"cred_abc123","workingGroup":{"spaceId":"spc_019c000000007000800000000000a001","ownerPrincipalId":"agt_019c0000000070008000000000000002","workingGroupKey":"wg-1"},"includeSourceRefs":true}""",
            jsonOpts);
        var previewRespJson = JsonSerializer.Serialize(new MemoryPreviewAsPrincipalResponse(
            RecallRecordKind.SimulatedPreview,
            "agt_019c0000000070008000000000000002",
            PreviewScopeKind.SpecificCredential,
            "cred_abc123",
            "phone-key",
            CredentialExpiresBeforeFactAsOf: false,
            CredentialExpiresAtUtc: null,
            TotalCount: 0,
            Items: Array.Empty<MemoryRecallItemDto>(),
            UncertainStartItems: Array.Empty<MemoryRecallItemDto>()), jsonOpts);
        var previewRespBack = JsonSerializer.Deserialize<MemoryPreviewAsPrincipalResponse>(previewRespJson, jsonOpts);
        ctx.AssertTrue(
            previewReq is { TargetCredentialId: "cred_abc123", WorkingGroup.OwnerPrincipalId: "agt_019c0000000070008000000000000002" }
            && previewRespBack is { RecordKind: RecallRecordKind.SimulatedPreview, PreviewScopeKind: PreviewScopeKind.SpecificCredential, ResolvedCredentialId: "cred_abc123" },
            "C1.5 契约正向：MemoryPreviewAsPrincipalRequest/Response 与 simulated_preview/specific_credential 严格 JSON 往返通过");

        var recallLogDto = new MemoryRecallLogItemDto(
            RecallLogId.NewId().Value,
            "corr_c15_trace_1",
            DateTimeOffset.Parse("2026-12-22T12:00:00Z"),
            "agt_019c0000000070008000000000000002",
            "Agent",
            "cred_phone_1",
            "spc_019c000000007000800000000000a001",
            "mem_019c0000000070008000000000000301",
            1,
            RecallProjectionKind.ConclusionOnly,
            RecallDeliveryOutcome.ServerWriteCompleted,
            RecallTraceabilityLevel.ExactRevisionPointer);
        var recallLogJson = JsonSerializer.Serialize(recallLogDto, jsonOpts);
        using (var recallLogDoc = JsonDocument.Parse(recallLogJson))
        {
            var propNames = recallLogDoc.RootElement.EnumerateObject().Select(p => p.Name).ToHashSet(StringComparer.Ordinal);
            ctx.AssertTrue(
                propNames.Count == 12
                && propNames.Contains("logId")
                && propNames.Contains("correlationId")
                && propNames.Contains("calledAtUtc")
                && propNames.Contains("principalId")
                && propNames.Contains("principalKind")
                && propNames.Contains("credentialId")
                && propNames.Contains("spaceId")
                && propNames.Contains("memoryId")
                && propNames.Contains("revision")
                && propNames.Contains("projectionKind")
                && propNames.Contains("deliveryOutcome")
                && propNames.Contains("traceabilityLevel")
                && !propNames.Contains("statement")
                && !propNames.Contains("excerpt")
                && !propNames.Contains("query"),
                "C1.5 契约正向：MemoryRecallLogItemDto 严格满足 12 项零正文召回留痕字段定义");
        }

        var batchReq = JsonSerializer.Deserialize<BatchApproveProposalsRequest>(
            """{"items":[{"proposalId":"prop_019c0000000070008000000000000201","approval":{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":"owner_standalone_conclusion"}}]}""",
            jsonOpts);
        var closeWgReq = JsonSerializer.Deserialize<CloseWorkingGroupRequest>("""{"closeReason":"closed_by_actor"}""", jsonOpts);
        ctx.AssertTrue(
            batchReq is { Items.Count: 1 }
            && closeWgReq is { CloseReason: ShortTermInvalidationReason.ClosedByActor, OwnerPrincipalId: null },
            "C1.5 契约正向：BatchApproveProposalsRequest 与 CloseWorkingGroupRequest 严格反序列化通过");

        // R11-03 回归：CreateMemoryProposalRequest 复用完整 WorkingGroupRefDto（禁止旧裸键 workingGroupKey 并存）
        var createProposalNode = JsonNode.Parse(File.ReadAllText(Path.Combine(contractsDir, "memory-proposal-create-request.valid.json")))!.AsObject();
        createProposalNode["lifecycle"] = "short_term";
        createProposalNode.Remove("workingGroupKey");
        createProposalNode["workingGroup"] = new JsonObject
        {
            ["spaceId"] = "spc_019c000000007000800000000000a001",
            ["ownerPrincipalId"] = "agt_019c0000000070008000000000000002",
            ["workingGroupKey"] = "W1"
        };
        var createWithWgParsed = false;
        CreateMemoryProposalRequest? parsedCreateWithWg = null;
        try
        {
            parsedCreateWithWg = createProposalNode.Deserialize<CreateMemoryProposalRequest>(jsonOpts);
            createWithWgParsed = parsedCreateWithWg is { WorkingGroup.SpaceId: "spc_019c000000007000800000000000a001", WorkingGroup.OwnerPrincipalId: "agt_019c0000000070008000000000000002", WorkingGroup.WorkingGroupKey: "W1" };
        }
        catch (JsonException)
        {
            createWithWgParsed = false;
        }
        ctx.AssertTrue(createWithWgParsed, "R11-03 正向：CreateMemoryProposalRequest 接受完整 workingGroup 三元坐标（含 spaceId/ownerPrincipalId/workingGroupKey）");

        // R11-03 坐标解析契约校验（外层与组空间一致、Owner 必传归属、非 Owner 绑定自身/拒他人）
        var wgSpaceA = new SpaceId("spc_019c000000007000800000000000a001");
        var wgSpaceB = new SpaceId("spc_019c000000007000800000000000a002");
        var ownerPrincipal = new Principal("owner:primary", PrincipalKind.Owner);
        var agt1Principal = new Principal("agt_019c0000000070008000000000000002", PrincipalKind.Agent);
        var agt2Id = "agt_019c0000000070008000000000000003";

        var wgOwnerOk = WorkingGroupCoordinateValidator.TryResolveForProposal(
            ownerPrincipal, wgSpaceA, parsedCreateWithWg!.WorkingGroup!, out var wgOwnerRes, out _);
        var wgOwnerMissing = WorkingGroupCoordinateValidator.TryResolveForProposal(
            ownerPrincipal, wgSpaceA, new WorkingGroupRefDto { SpaceId = wgSpaceA.Value, OwnerPrincipalId = null, WorkingGroupKey = "W1" }, out _, out var wgOwnerMissingReason);
        var wgAgentSelfOmit = WorkingGroupCoordinateValidator.TryResolveForProposal(
            agt1Principal, wgSpaceA, new WorkingGroupRefDto { SpaceId = wgSpaceA.Value, OwnerPrincipalId = null, WorkingGroupKey = "W1" }, out var wgAgentSelfRes, out _);
        var wgAgentOtherDeny = WorkingGroupCoordinateValidator.TryResolveForProposal(
            agt1Principal, wgSpaceA, new WorkingGroupRefDto { SpaceId = wgSpaceA.Value, OwnerPrincipalId = agt2Id, WorkingGroupKey = "W1" }, out _, out var wgAgentOtherReason);
        var wgSpaceMismatch = WorkingGroupCoordinateValidator.TryResolveForProposal(
            ownerPrincipal, wgSpaceB, parsedCreateWithWg.WorkingGroup!, out _, out var wgMismatchReason);

        ctx.AssertTrue(
            wgOwnerOk && wgOwnerRes == new ResolvedWorkingGroupCoordinate(wgSpaceA, agt1Principal.PrincipalId, "W1")
            && !wgOwnerMissing && wgOwnerMissingReason == MemoryRejectReason.WorkingGroupOwnerRequired
            && wgAgentSelfOmit && wgAgentSelfRes == new ResolvedWorkingGroupCoordinate(wgSpaceA, agt1Principal.PrincipalId, "W1")
            && !wgAgentOtherDeny && wgAgentOtherReason == MemoryRejectReason.Unauthorized
            && !wgSpaceMismatch && wgMismatchReason == MemoryRejectReason.WorkingGroupSpaceMismatch,
            "R11-03 坐标契约校验：外层/组空间一致、Owner 显式归属（缺失拒 WorkingGroupOwnerRequired）、非 Owner 绑定自身且传他人拒 Unauthorized");

        var createProposalBareKeyNode = JsonNode.Parse(File.ReadAllText(Path.Combine(contractsDir, "memory-proposal-create-request.valid.json")))!.AsObject();
        createProposalBareKeyNode["lifecycle"] = "short_term";
        createProposalBareKeyNode.Remove("workingGroup");
        createProposalBareKeyNode["workingGroupKey"] = "W1";
        var bareWorkingGroupKeyRejected = false;
        try
        {
            _ = createProposalBareKeyNode.Deserialize<CreateMemoryProposalRequest>(jsonOpts);
        }
        catch (JsonException)
        {
            bareWorkingGroupKeyRejected = true;
        }
        ctx.AssertTrue(bareWorkingGroupKeyRejected, "R11-03 负向：CreateMemoryProposalRequest 严格拒绝已移除的旧裸键 workingGroupKey（杜绝两套冲突坐标并存）");

        AssertJsonRejected<WorkingGroupRefDto>(
            ctx,
            """{"spaceId":null,"workingGroupKey":"W1"}""",
            jsonOpts,
            "R11-03 负向：WorkingGroupRefDto 拒绝 spaceId=null");

        AssertJsonRejected<WorkingGroupRefDto>(
            ctx,
            """{"spaceId":"spc_019c000000007000800000000000a001","workingGroupKey":null}""",
            jsonOpts,
            "R11-03 负向：WorkingGroupRefDto 拒绝 workingGroupKey=null");

        AssertJsonRejected<WorkingGroupRefDto>(
            ctx,
            """{"spaceId":"spc_019c000000007000800000000000a001","workingGroupKey":"   "}""",
            jsonOpts,
            "R11-03 负向：WorkingGroupRefDto 拒绝空白 workingGroupKey");

        // ServerProvenance.CredentialId 正反向核验（Cookie 省略向后兼容；Bearer 携带 credentialId；非法空白拒绝）
        var provWithoutCred = new ServerProvenance("http-web", "OwnCoreCookie", "corr_1");
        var provWithCred = new ServerProvenance("http-api", "AgentBearer", "corr_2", "cred_019c0000000070008000000000000001");
        var provNoCredJson = JsonSerializer.Serialize(provWithoutCred, jsonOpts);
        var provWithCredJson = JsonSerializer.Serialize(provWithCred, jsonOpts);
        var provBadCredRejected = false;
        try { _ = new ServerProvenance("http-api", "AgentBearer", "corr_3", "  "); } catch (ArgumentException) { provBadCredRejected = true; }
        ctx.AssertTrue(
            !provNoCredJson.Contains("credentialId", StringComparison.Ordinal)
            && provWithCredJson.Contains("\"credentialId\":\"cred_019c0000000070008000000000000001\"", StringComparison.Ordinal)
            && JsonSerializer.Deserialize<ServerProvenance>(provNoCredJson, jsonOpts)?.CredentialId is null
            && JsonSerializer.Deserialize<ServerProvenance>(provWithCredJson, jsonOpts)?.CredentialId == "cred_019c0000000070008000000000000001"
            && provBadCredRejected,
            "C1.5 契约正反：ServerProvenance.CredentialId 在 Cookie 态省略兼容旧样例、Bearer 态精确往返、非法空白构造拒绝");

        var sourceDefaultShare = JsonSerializer.Deserialize<ProposalSourceInputDto>(
            """{"sourceSpaceId":"spc_019c000000007000800000000000a001","sourceKind":"synthetic_message"}""",
            jsonOpts);
        ctx.AssertTrue(
            sourceDefaultShare is not null && sourceDefaultShare.ExcerptShareMode == ExcerptShareMode.OwnerOnly,
            "R7-01 兼容性正向：ProposalSourceInputDto 省略 excerptShareMode 时唯一保守回落为 owner_only");

        // 7c. R7-01 与 C1.5 审批负向：缺必选字段（含 reviewTicketId）、空对象、null、非契约拼写、已退役枚举、数字枚举、未知字段全部拒绝
        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"expectedLatestRevision":null,"changeKind":"initial","derivationMode":"owner_standalone_conclusion","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "C1.5 负向：审批缺失必选 reviewTicketId 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":null,"changeKind":"initial","derivationMode":"owner_standalone_conclusion","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "C1.5 负向：审批 reviewTicketId=null 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","expectedLatestRevision":null,"changeKind":"initial","editedStatement":"修改正文","excerptShareMode":"owner_only","reviewNote":"缺 derivationMode"}""",
            jsonOpts,
            "R7-01 负向：审批缺失 derivationMode 被拒绝（绝不以枚举零值代替主人决定）");

        // 直接从正式样例 JSON 节点删除 derivationMode 与 reviewTicketId 复现复审场景（确保 JsonNode.Deserialize 同口径 Fail-Closed）
        var approveFixtureNode = JsonNode.Parse(File.ReadAllText(Path.Combine(contractsDir, "memory-proposal-approve-request.valid.json")))!.AsObject();
        approveFixtureNode.Remove("derivationMode");
        var fixtureNodeRejected = false;
        try
        {
            _ = approveFixtureNode.Deserialize<ApproveMemoryProposalRequest>(jsonOpts);
        }
        catch (JsonException)
        {
            fixtureNodeRejected = true;
        }
        ctx.AssertTrue(fixtureNodeRejected, "R7-01 负向复现：从正式审批样例 JsonObject 删除 derivationMode 后 Deserialize 拒绝");

        var approveFixtureNoTicket = JsonNode.Parse(File.ReadAllText(Path.Combine(contractsDir, "memory-proposal-approve-request.valid.json")))!.AsObject();
        approveFixtureNoTicket.Remove("reviewTicketId");
        var fixtureTicketRejected = false;
        try { _ = approveFixtureNoTicket.Deserialize<ApproveMemoryProposalRequest>(jsonOpts); } catch (JsonException) { fixtureTicketRejected = true; }
        ctx.AssertTrue(fixtureTicketRejected, "C1.5 负向复现：从正式审批样例 JsonObject 删除 reviewTicketId 后 Deserialize 拒绝");

        // C1.5 退役枚举字符串拒绝
        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"metadata_edit","derivationMode":"owner_standalone_conclusion"}""",
            jsonOpts,
            "C1.5 负向：已由 wording_fix 替代的旧枚举 metadata_edit 被严格拒绝");

        AssertJsonRejected<MemoryRecallRequest>(
            ctx,
            """{"lifecycle":"temporary"}""",
            jsonOpts,
            "C1.5 负向：已退役生命周期枚举 temporary 被严格拒绝");

        AssertJsonRejected<MemoryRecallRequest>(
            ctx,
            """{"lifecycle":"working"}""",
            jsonOpts,
            "C1.5 负向：已退役生命周期枚举 working 被严格拒绝");

        AssertJsonRejected<CreateMemoryProposalRequest>(
            ctx,
            """{"spaceId":"spc_019c000000007000800000000000a001","proposalKind":"create","memoryKind":"inference","lifecycle":"long_term","statement":"x","originKind":"agent_inferred"}""",
            jsonOpts,
            "C1.5 负向：已退役记忆类型枚举 inference 被严格拒绝");

        AssertJsonRejected<CreateMemoryProposalRequest>(
            ctx,
            """{}""",
            jsonOpts,
            "R7-01 负向：提议请求空对象 {} 因缺少必选字段被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","derivationMode":"source_bound_derivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：审批缺失 changeKind 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{}""",
            jsonOpts,
            "R7-01 负向：审批空对象 {} 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":null,"excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：审批 derivationMode=null 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":null,"derivationMode":"source_bound_derivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：审批 changeKind=null 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":"source_bound_derivation","excerptShareMode":null}""",
            jsonOpts,
            "R7-01 负向：审批 excerptShareMode=null 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":"OwnerStandaloneConclusion","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 PascalCase 枚举值 'OwnerStandaloneConclusion'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"Initial","derivationMode":"source_bound_derivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 PascalCase 枚举值 'Initial'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":"sourceBoundDerivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 camelCase 枚举值 'sourceBoundDerivation'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":"OWNER_STANDALONE_CONCLUSION","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝全大写枚举值 'OWNER_STANDALONE_CONCLUSION'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":"source-bound-derivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 kebab-case 枚举值 'source-bound-derivation'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":"owner_standalone_conclusion","excerptShareMode":"OwnerOnly"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 PascalCase 分享模式 'OwnerOnly'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":2,"excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：审批拒绝数字枚举 derivationMode=2");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"reviewTicketId":"revt_019c0000000070008000000000000701","changeKind":"initial","derivationMode":"source_bound_derivation","unknownField":true}""",
            jsonOpts,
            "R7-01 负向：审批拒绝未知多余字段 unknownField");

        AssertJsonRejected<MemoryRollbackPreviewRequest>(
            ctx,
            """{}""",
            jsonOpts,
            "R7-01 负向：回滚预览请求缺失必选 targetRevision ({}) 被拒绝");

        var undefinedSerializeRejected = false;
        try
        {
            _ = JsonSerializer.Serialize(new ApproveMemoryProposalRequest
            {
                ReviewTicketId = "revt_019c0000000070008000000000000701",
                ChangeKind = RevisionChangeKind.Initial,
                DerivationMode = default
            }, jsonOpts);
        }
        catch (JsonException)
        {
            undefinedSerializeRejected = true;
        }
        ctx.AssertTrue(undefinedSerializeRejected, "R7-01 负向：序列化未定义枚举零值 default(DerivationMode) 被保守拒绝");

        // 7d. 其他请求严格反序列化负向样例（错误字段、旧契约字段、大小写漂移、非法枚举、数字枚举全部 Fail-Closed）
        AssertJsonRejected<MemoryRecallRequest>(
            ctx,
            """{"query":"周二","spaceIds":null,"onlyOwnerConfirmed":false,"includeSourceRefs":false,"knowledgeAsOfUtc":null,"factAsOfUtc":null,"includeUnknownStart":false,"limit":10,"unknownExtraField":123}""",
            jsonOpts,
            "负向反序列化：拒绝未映射未知字段 unknownExtraField");

        AssertJsonRejected<MemoryRecallRequest>(
            ctx,
            """{"query":"周二","selectedBlockIds":["blk_11111111222243338444555555555551"],"onlyOwnerConfirmed":false,"includeSourceRefs":false,"knowledgeAsOfUtc":null,"factAsOfUtc":null,"includeUnknownStart":false,"limit":10}""",
            jsonOpts,
            "负向反序列化：拒绝已退役旧块字段 selectedBlockIds");

        AssertJsonRejected<ProposalSourceInputDto>(
            ctx,
            """{"sourceId":null,"sourceSpaceId":"spc_019c000000007000800000000000a001","visibilityPolicy":"owner_only","sourceKind":"synthetic_message","locatorRedactedLabel":null,"excerpt":null}""",
            jsonOpts,
            "负向反序列化：拒绝已由 excerptShareMode 取代的旧字段 visibilityPolicy");

        AssertJsonRejected<MemoryRollbackPreviewRequest>(
            ctx,
            """{"TargetRevision":1}""",
            jsonOpts,
            "负向反序列化：大小写敏感拒绝 PascalCase 错误字段名 TargetRevision");

        AssertJsonRejected<ProposalSourceInputDto>(
            ctx,
            """{"sourceId":null,"sourceSpaceId":"spc_019c000000007000800000000000a001","excerptShareMode":"public_all","sourceKind":"synthetic_message","locatorRedactedLabel":null,"excerpt":null}""",
            jsonOpts,
            "负向反序列化：拒绝非法枚举值 excerptShareMode='public_all'");

        AssertJsonRejected<ProposalSourceInputDto>(
            ctx,
            """{"sourceId":null,"sourceSpaceId":"spc_019c000000007000800000000000a001","excerptShareMode":0,"sourceKind":"synthetic_message","locatorRedactedLabel":null,"excerpt":null}""",
            jsonOpts,
            "负向反序列化：严格禁止整数枚举值 excerptShareMode=0");
    }

    private static void VerifyIdentifiersAndVersions(VerifierContext ctx)
    {
        var mem = MemoryId.NewId();
        var spc = SpaceId.NewId();
        var fld = MemoryFolderId.NewId();
        var prop = ProposalId.NewId();
        var src = SourceRefId.NewId();
        var gnt = SpaceGrantId.NewId();
        var prg = PurgeLedgerEntryId.NewId();
        var rcl = RecallLogId.NewId();
        var revt = ReviewTicketId.NewId();

        ctx.AssertTrue(
            mem.IsValid && spc.IsValid && fld.IsValid && prop.IsValid && src.IsValid && gnt.IsValid && prg.IsValid && rcl.IsValid && revt.IsValid
            && MemoryId.TryParse(mem.Value, out _)
            && SpaceId.TryParse(spc.Value, out _)
            && MemoryFolderId.TryParse(fld.Value, out _)
            && ProposalId.TryParse(prop.Value, out _)
            && SourceRefId.TryParse(src.Value, out _)
            && SpaceGrantId.TryParse(gnt.Value, out _)
            && PurgeLedgerEntryId.TryParse(prg.Value, out _)
            && RecallLogId.TryParse(rcl.Value, out _)
            && ReviewTicketId.TryParse(revt.Value, out _),
            "强类型 ID 正向：mem_/spc_/fld_/prop_/src_/gnt_/prg_/rcl_/revt_ 生成与解析全部通过 32 位小写十六进制校验");

        // 负向：错前缀、大写、短串、已退役前缀、default 结构体全部拒绝
        ctx.AssertTrue(
            !MemoryId.TryParse(spc.Value, out _)
            && !SpaceId.TryParse(mem.Value, out _)
            && !SpaceId.TryParse(fld.Value, out _)
            && !MemoryFolderId.TryParse(spc.Value, out _)
            && !MemoryFolderId.TryParse("fld_" + new string('A', 32), out _)
            && !MemoryFolderId.TryParse("fld_short", out _)
            && !RecallLogId.TryParse(revt.Value, out _)
            && !ReviewTicketId.TryParse(rcl.Value, out _)
            && !RecallLogId.TryParse("rcl_" + new string('A', 32), out _)
            && !ReviewTicketId.TryParse("revt_short", out _)
            && !MemoryId.TryParse("mem_" + new string('A', 32), out _)
            && !MemoryId.TryParse("mem_short", out _)
            && !SpaceId.TryParse("prv_22222222333344448555666666666661", out _)
            && !SourceRefId.TryParse("blk_11111111222243338444555555555551", out _)
            && !default(MemoryId).IsValid
            && !default(SpaceId).IsValid
            && !default(MemoryFolderId).IsValid
            && !default(ProposalId).IsValid
            && !default(SourceRefId).IsValid
            && !default(SpaceGrantId).IsValid
            && !default(PurgeLedgerEntryId).IsValid
            && !default(RecallLogId).IsValid
            && !default(ReviewTicketId).IsValid,
            "强类型 ID 负向：错前缀、大写十六进制、短串、已退役 prv_/blk_ 及 default 结构体均被严格拒绝");

        var mem2 = MemoryId.NewId();
        var promotedOk = IdentifierListValidator.TryValidateDistinctPromotedFromRefs(
            new[]
            {
                new MemoryRevisionRefDto { MemoryId = mem.Value, Revision = 1 },
                new MemoryRevisionRefDto { MemoryId = mem2.Value, Revision = 2 }
            },
            out var promotedList,
            out _,
            out _);
        var promotedDup = IdentifierListValidator.TryValidateDistinctPromotedFromRefs(
            new[]
            {
                new MemoryRevisionRefDto { MemoryId = mem.Value, Revision = 1 },
                new MemoryRevisionRefDto { MemoryId = mem.Value, Revision = 1 }
            },
            out _,
            out var promotedDupReason,
            out _);
        var promotedSameMemDiffRev = IdentifierListValidator.TryValidateDistinctPromotedFromRefs(
            new[]
            {
                new MemoryRevisionRefDto { MemoryId = mem.Value, Revision = 1 },
                new MemoryRevisionRefDto { MemoryId = mem.Value, Revision = 2 }
            },
            out _,
            out var promotedSameMemReason,
            out _);
        var promotedBadRev = IdentifierListValidator.TryValidateDistinctPromotedFromRefs(
            new[] { new MemoryRevisionRefDto { MemoryId = mem.Value, Revision = 0 } },
            out _,
            out var promotedBadRevReason,
            out _);
        ctx.AssertTrue(
            promotedOk && promotedList.Length == 2
            && !promotedDup && promotedDupReason == MemoryRejectReason.DuplicateIdentifier
            && !promotedSameMemDiffRev && promotedSameMemReason == MemoryRejectReason.DuplicateIdentifier
            && !promotedBadRev && promotedBadRevReason == MemoryRejectReason.InvalidRevision,
            "C1.5 promotedFromRefs 校验器：放行不同记忆修订引用、拒绝重复 MemoryId 与非法 revision<=0 (InvalidRevision)");

        var revZeroRejected = false;
        try { _ = new ContentRevision(0); } catch (ArgumentOutOfRangeException) { revZeroRejected = true; }
        var defaultNextRejected = false;
        try { _ = default(ContentRevision).Next(); } catch (InvalidOperationException) { defaultNextRejected = true; }
        var schemaZeroRejected = false;
        try { _ = new ContentSchemaVersion(0); } catch (ArgumentOutOfRangeException) { schemaZeroRejected = true; }

        ctx.AssertTrue(
            revZeroRejected && defaultNextRejected && !default(ContentRevision).IsValid && schemaZeroRejected && !default(ContentSchemaVersion).IsValid,
            "正交版本守卫：拒绝 ContentRevision(0)、default(ContentRevision).Next() 与 ContentSchemaVersion(0)");

        ctx.AssertTrue(
            !RevisionChangeKind.CancelScheduled.IsContentBearing()
            && !default(RevisionChangeKind).IsContentBearing()
            && !((RevisionChangeKind)99).IsContentBearing()
            && RevisionChangeKind.Initial.IsContentBearing()
            && RevisionChangeKind.WordingFix.IsContentBearing()
            && RevisionChangeKind.Correction.IsContentBearing()
            && RevisionChangeKind.Rollback.IsContentBearing(),
            "修订语义守卫：区分纯控制事件 cancel_scheduled、未定义枚举值与内容承载修订（含 wording_fix）");
    }

    private static void VerifyCapabilityCatalogAndAccessContext(VerifierContext ctx)
    {
        ctx.AssertTrue(
            typeof(AccessContext).GetConstructors(BindingFlags.Public | BindingFlags.Instance).Length == 0,
            "AccessContext 无公开构造器，业务模块无法自行伪造身份");

        // 1. 无启用业务模块时，宿主能力目录仅含 4 项 system.*，绝不含硬编码 memory.*
        var emptyCatalog = TrustedCapabilityCatalog.BuildFromEnabledDescriptors(Array.Empty<ModuleDescriptor>());
        ctx.AssertTrue(
            emptyCatalog.AllRegisteredCapabilities.Count == 4
            && emptyCatalog.OwnerAutoGrantedCapabilities.SetEquals(new[]
            {
                SystemCapabilities.CapabilitiesRead,
                SystemCapabilities.DiagnosticsRead,
                SystemCapabilities.BackupExecute,
                SystemCapabilities.IdentitiesManage
            })
            && emptyCatalog.AgentGrantableCapabilities.SetEquals(new[] { SystemCapabilities.CapabilitiesRead })
            && !emptyCatalog.IsKnown(MemoryCapabilities.Read),
            "能力目录基线：无启用业务模块时仅注册 system.*，Owner 专属系统能力不向 Agent 开放且无硬编码 memory.*");

        var disabledMemGrant = emptyCatalog.ValidateGrant(PrincipalKind.Owner, new[] { MemoryCapabilities.Read });
        ctx.AssertTrue(
            !disabledMemGrant.IsValid && disabledMemGrant.RejectReason == CapabilityGrantRejectReason.UnknownOrDisabledCapability,
            "能力目录未启用模块拦截：memory 未启用时授予 memory.read 返回 UnknownOrDisabledCapability");

        // 2. 启用模拟 memory 模块（附带 1 项 OwnerAutoGrant=false 能力验证“声明不等于授权”）
        const string memoryOptInCap = "memory.maintenance.inspect";
        var memoryDescriptor = new ModuleDescriptor(
            MemoryCapabilities.ModuleId,
            "0.2.0",
            "2.0",
            declaredFeatures: new[] { "memory.core" },
            declaredCapabilities: MemoryCapabilities.AllDeclarations.Add(
                new CapabilityDeclaration(memoryOptInCap, ownerAutoGrant: false, agentGrantable: false)));

        var catalogWithMemory = TrustedCapabilityCatalog.BuildFromEnabledDescriptors(new[] { memoryDescriptor });
        ctx.AssertTrue(
            catalogWithMemory.IsKnown(memoryOptInCap)
            && !catalogWithMemory.OwnerAutoGrantedCapabilities.Contains(memoryOptInCap)
            && catalogWithMemory.OwnerAutoGrantedCapabilities.Contains(MemoryCapabilities.Read)
            && catalogWithMemory.OwnerAutoGrantedCapabilities.Contains(MemoryCapabilities.Purge),
            "能力目录声明与授权分离：OwnerAutoGrant=false 已登记目录但不自动授予 Owner");

        ctx.AssertTrue(
            catalogWithMemory.AgentGrantableCapabilities.SetEquals(new[]
            {
                SystemCapabilities.CapabilitiesRead,
                MemoryCapabilities.Read,
                MemoryCapabilities.Propose,
                MemoryCapabilities.HistoryRead,
                MemoryCapabilities.SourceRead,
                MemoryCapabilities.Export
            }),
            "能力目录 Agent 白名单：由宿主动态汇总系统与已启用模块生成，永久排除全部 Owner 专属操作");

        // 3. 负向授权校验：Owner 专属能力绝不向 Agent / RestrictedTest 开放；重复/未知/非法能力全部 Fail-Closed
        foreach (var ownerOnlyCap in new[]
        {
            SystemCapabilities.DiagnosticsRead,
            SystemCapabilities.BackupExecute,
            SystemCapabilities.IdentitiesManage,
            MemoryCapabilities.Review,
            MemoryCapabilities.SpaceManage,
            MemoryCapabilities.Purge
        })
        {
            var agentDeny = catalogWithMemory.ValidateGrant(PrincipalKind.Agent, new[] { ownerOnlyCap });
            var testDeny = catalogWithMemory.ValidateGrant(PrincipalKind.RestrictedTest, new[] { ownerOnlyCap });
            ctx.AssertTrue(
                !agentDeny.IsValid && agentDeny.RejectReason == CapabilityGrantRejectReason.ForbiddenForPrincipalKind
                && !testDeny.IsValid && testDeny.RejectReason == CapabilityGrantRejectReason.ForbiddenForPrincipalKind,
                $"能力目录越权拦截：Owner 专属能力 '{ownerOnlyCap}' 严禁授予 Agent 与 RestrictedTest");
        }

        var dupCapDeny = catalogWithMemory.ValidateGrant(PrincipalKind.Agent, new[] { MemoryCapabilities.Read, MemoryCapabilities.Read });
        ctx.AssertTrue(
            !dupCapDeny.IsValid && dupCapDeny.RejectReason == CapabilityGrantRejectReason.DuplicateCapability,
            "能力目录重复校验：重复能力项被明确拒绝（绝不静默去重）");

        var unknownCapDeny = catalogWithMemory.ValidateGrant(PrincipalKind.Agent, new[] { "unknown.cap" });
        ctx.AssertTrue(
            !unknownCapDeny.IsValid && unknownCapDeny.RejectReason == CapabilityGrantRejectReason.UnknownOrDisabledCapability,
            "能力目录未知能力拦截：未注册能力名 Fail-Closed 拒绝");

        var badFmtCapDeny = catalogWithMemory.ValidateGrant(PrincipalKind.Owner, new[] { "Memory..Read" });
        ctx.AssertTrue(
            !badFmtCapDeny.IsValid && badFmtCapDeny.RejectReason == CapabilityGrantRejectReason.InvalidCapabilityName,
            "能力目录格式拦截：非法大小写或双点号能力名 Fail-Closed 拒绝");

        // 4. 多凭据能力上限交集（Identity ∩ CredentialCeiling）
        var effectiveAgent = catalogWithMemory.EvaluateAgentEffectiveCapabilities(
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose, MemoryCapabilities.HistoryRead },
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose });
        ctx.AssertTrue(
            effectiveAgent.IsValid
            && effectiveAgent.GrantedCapabilities.SetEquals(new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose }),
            "能力目录凭据上限交集：Agent 有效能力严格等于 Identity ∩ CredentialCeiling");

        var escalatedCeiling = catalogWithMemory.EvaluateAgentEffectiveCapabilities(
            new[] { MemoryCapabilities.Read },
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Review });
        ctx.AssertTrue(
            !escalatedCeiling.IsValid && escalatedCeiling.RejectReason == CapabilityGrantRejectReason.ForbiddenForPrincipalKind,
            "能力目录凭据上限拦截：凭据上限夹带 Owner 专属 memory.review 立即 Fail-Closed 拒绝");

        // 5. 直接注册层防卫深度负例（重复、跨命名空间、冒充 system.*、保留模块 ID）
        AssertCatalogThrows(
            ctx,
            new[]
            {
                new ModuleDescriptor(
                    "ext-beta", "0.1.0", "1.0",
                    declaredCapabilities: new[] { new CapabilityDeclaration("system.backup.execute", true, false) })
            },
            "能力目录防卫深度：模块试图声明 system.* 能力被直接拒绝");

        AssertCatalogThrows(
            ctx,
            new[]
            {
                new ModuleDescriptor(
                    "ext-beta", "0.1.0", "1.0",
                    declaredCapabilities: new[] { new CapabilityDeclaration("memory.read", true, true) })
            },
            "能力目录防卫深度：模块越界声明他模块命名空间能力被直接拒绝");

        AssertCatalogThrows(
            ctx,
            new[]
            {
                new ModuleDescriptor(
                    "ext-beta", "0.1.0", "1.0",
                    declaredCapabilities: new[]
                    {
                        new CapabilityDeclaration("ext-beta.read", true, true),
                        new CapabilityDeclaration("ext-beta.read", true, true)
                    })
            },
            "能力目录防卫深度：同模块重复声明相同能力被直接拒绝");

        AssertCatalogThrows(
            ctx,
            new[] { new ModuleDescriptor("system", "0.1.0", "1.0") },
            "能力目录防卫深度：保留模块 ID 'system' 被直接拒绝");

        // 6. AccessContext 不可变冻结与单调收窄
        var spcA = SpaceId.NewId();
        var spcB = SpaceId.NewId();
        var mutableCaps = new List<string> { MemoryCapabilities.Read, MemoryCapabilities.Propose };
        var ownerCtx = HostAccessContextBridge.CreateCatalogValidatedAuthenticated(
            catalogWithMemory,
            new Principal("owner:primary", PrincipalKind.Owner),
            "host",
            mutableCaps,
            ResourceScope.AllOwned,
            new ServerProvenance("http-web", "OwnCoreCookie", "corr_test"));

        mutableCaps.Add(MemoryCapabilities.Purge);
        ctx.AssertTrue(!ownerCtx.HasCapability(MemoryCapabilities.Purge),
            "AccessContext 防御性冻结：修改调用方原集合不影响已构造权限");

        var narrowed = HostAccessContextBridge.NarrowForDownstream(
            ownerCtx,
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Purge },
            ResourceScope.Explicit(new[] { spcA.Value }));

        ctx.AssertEqual(PrincipalKind.Owner, narrowed.Principal.Kind, "单调收窄保留原始 Principal");
        ctx.AssertTrue(narrowed.HasCapability(MemoryCapabilities.Read), "单调收窄保留交集能力");
        ctx.AssertTrue(!narrowed.HasCapability(MemoryCapabilities.Purge), "单调收窄绝不可通过请求扩大能力");
        ctx.AssertTrue(!narrowed.HasCapability(MemoryCapabilities.Propose), "单调收窄移除非目标能力");
        ctx.AssertTrue(narrowed.AllowsResource(spcA.Value) && !narrowed.AllowsResource(spcB.Value),
            "单调收窄将资源范围限定在指定 spcA");

        var reExpanded = HostAccessContextBridge.NarrowForDownstream(
            narrowed,
            "memory",
            new[] { MemoryCapabilities.Read },
            ResourceScope.AllOwned);
        ctx.AssertTrue(!reExpanded.AllowsResource(spcB.Value), "二次收窄绝不可重新扩大资源范围");

        // 7. V-M15-01A：三态 ResourceScope 构造不变量、9 组合交集真值表与“非法主体-模式在 Intersect 之前拒绝”
        var modeZeroRejected = false;
        try { _ = new ResourceScope((ResourceScopeMode)0, Array.Empty<string>()); } catch (ArgumentOutOfRangeException) { modeZeroRejected = true; }
        var ownerWithIdsRejected = false;
        try { _ = new ResourceScope(ResourceScopeMode.OwnerAllOwned, new[] { spcA.Value }); } catch (ArgumentException) { ownerWithIdsRejected = true; }
        var unresWithIdsRejected = false;
        try { _ = new ResourceScope(ResourceScopeMode.UnrestrictedByHost, new[] { spcA.Value }); } catch (ArgumentException) { unresWithIdsRejected = true; }
        ctx.AssertTrue(
            modeZeroRejected && ownerWithIdsRejected && unresWithIdsRejected
            && ResourceScope.Empty.Mode == ResourceScopeMode.ExplicitSet
            && ResourceScope.Empty.IsExplicitEmpty
            && !ResourceScope.Empty.AllowsResource(spcA.Value)
            && ResourceScope.UnrestrictedByHost.Mode == ResourceScopeMode.UnrestrictedByHost
            && !ResourceScope.UnrestrictedByHost.AllowAllOwnedByPrincipal
            && ResourceScope.UnrestrictedByHost.AllowsResource(spcA.Value),
            "V-M15-01A 构造不变量：拒绝非法 Mode=0 与非 ExplicitSet 夹带 ID，区分 Empty(ExplicitSet ∅) 与 UnrestrictedByHost");

        // 9 组合交集真值表（合法 7 组合 + 跨族 OwnerAllOwned × UnrestrictedByHost 双向抛异常）
        var expA = ResourceScope.Explicit(new[] { spcA.Value });
        var expAB = ResourceScope.Explicit(new[] { spcA.Value, spcB.Value });
        var crossFamily1 = false;
        try { _ = ResourceScope.AllOwned.Intersect(ResourceScope.UnrestrictedByHost); } catch (InvalidOperationException) { crossFamily1 = true; }
        var crossFamily2 = false;
        try { _ = ResourceScope.UnrestrictedByHost.Intersect(ResourceScope.AllOwned); } catch (InvalidOperationException) { crossFamily2 = true; }
        ctx.AssertTrue(
            ResourceScope.AllOwned.Intersect(ResourceScope.AllOwned).Mode == ResourceScopeMode.OwnerAllOwned
            && ResourceScope.AllOwned.Intersect(expA).AllowedResourceIds.SetEquals(new[] { spcA.Value })
            && expA.Intersect(ResourceScope.AllOwned).AllowedResourceIds.SetEquals(new[] { spcA.Value })
            && ResourceScope.UnrestrictedByHost.Intersect(ResourceScope.UnrestrictedByHost).Mode == ResourceScopeMode.UnrestrictedByHost
            && ResourceScope.UnrestrictedByHost.Intersect(expA).AllowedResourceIds.SetEquals(new[] { spcA.Value })
            && expA.Intersect(ResourceScope.UnrestrictedByHost).AllowedResourceIds.SetEquals(new[] { spcA.Value })
            && expAB.Intersect(expA).AllowedResourceIds.SetEquals(new[] { spcA.Value })
            && expA.Intersect(ResourceScope.Empty).IsExplicitEmpty
            && crossFamily1 && crossFamily2,
            "V-M15-01A 交集真值表：7 组同族交集结果精确且跨族 OwnerAllOwned × UnrestrictedByHost 双向拒绝");

        // 非法主体-模式组合必须在任何 Intersect 之前拦截（含已收窄的 Owner 仍禁传入 UnrestrictedByHost）
        var illegalPairs = new (string Label, Action Attempt)[]
        {
            ("Owner + UnrestrictedByHost (Create)", () => HostAccessContextBridge.CreateAuthenticated(
                new Principal("owner:primary", PrincipalKind.Owner), "memory", new[] { MemoryCapabilities.Read },
                ResourceScope.UnrestrictedByHost, new ServerProvenance("http-web", "OwnCoreCookie", "c1"))),
            ("Agent + OwnerAllOwned (Create)", () => HostAccessContextBridge.CreateAuthenticated(
                new Principal("agt_019c0000000070008000000000000002", PrincipalKind.Agent), "memory", new[] { MemoryCapabilities.Read },
                ResourceScope.AllOwned, new ServerProvenance("http-api", "AgentBearer", "c2"))),
            ("Service + OwnerAllOwned (Create)", () => HostAccessContextBridge.CreateAuthenticated(
                new Principal("svc:memory", PrincipalKind.Service), "memory", new[] { MemoryCapabilities.Read },
                ResourceScope.AllOwned, new ServerProvenance("internal", "HostService", "c3"))),
            ("RestrictedTest + OwnerAllOwned (Create)", () => HostAccessContextBridge.CreateAuthenticated(
                new Principal("test:restricted", PrincipalKind.RestrictedTest), "memory", new[] { MemoryCapabilities.Read },
                ResourceScope.AllOwned, new ServerProvenance("http-api", "RestrictedTestBearer", "c4"))),
            ("RestrictedTest + UnrestrictedByHost (Create)", () => HostAccessContextBridge.CreateAuthenticated(
                new Principal("test:restricted", PrincipalKind.RestrictedTest), "memory", new[] { MemoryCapabilities.Read },
                ResourceScope.UnrestrictedByHost, new ServerProvenance("http-api", "RestrictedTestBearer", "c5"))),
            ("Owner(已收窄 ExplicitSet) + UnrestrictedByHost (Narrow 前置拒绝)", () => HostAccessContextBridge.NarrowForDownstream(
                narrowed, "memory", new[] { MemoryCapabilities.Read }, ResourceScope.UnrestrictedByHost)),
            ("Agent + OwnerAllOwned (Narrow 前置拒绝)", () =>
            {
                var agt = HostAccessContextBridge.CreateAuthenticated(
                    new Principal("agt_019c0000000070008000000000000002", PrincipalKind.Agent), "memory", new[] { MemoryCapabilities.Read },
                    ResourceScope.Explicit(new[] { spcA.Value }), new ServerProvenance("http-api", "AgentBearer", "c6"));
                _ = HostAccessContextBridge.NarrowForDownstream(agt, "memory", new[] { MemoryCapabilities.Read }, ResourceScope.AllOwned);
            })
        };
        foreach (var (label, attempt) in illegalPairs)
        {
            var rejected = false;
            try { attempt(); } catch (ArgumentException) { rejected = true; }
            ctx.AssertTrue(rejected, $"V-M15-01A 非法主体-模式前置拒绝：{label}");
        }
    }

    private static void VerifySpaceAndSourceAuthorizationPolicy(VerifierContext ctx)
    {
        var spcO = new SpaceId("spc_019c0000000070008000000000000001");
        var spcX = new SpaceId("spc_019c000000007000800000000000a001");
        var spcY = new SpaceId("spc_019c000000007000800000000000a002");
        var src1 = new SourceRefId("src_019c0000000070008000000000000401");
        var mem1 = new MemoryId("mem_019c0000000070008000000000000301");

        // 1. 四态 spaceIds 校验与重复 ID 全链路拒绝（绝不静默去重）
        var wildcardOk = MemorySpaceRequestScope.TryCreate(null, out var wildcardScope, out _, out _);
        ctx.AssertTrue(wildcardOk && wildcardScope is { IsWildcardAuthorizedOnly: true },
            "空间请求范围：省略 spaceIds=null 解析为泛搜模式");

        var emptyOk = MemorySpaceRequestScope.TryCreate(Array.Empty<string>(), out _, out var emptyReason, out _);
        ctx.AssertTrue(!emptyOk && emptyReason == MemoryRejectReason.EmptySpaceSelection,
            "空间请求范围：显式空数组 spaceIds=[] 拒绝 EmptySpaceSelection");

        var dupSpaceOk = MemorySpaceRequestScope.TryCreate(new[] { spcX.Value, spcX.Value }, out _, out var dupReason, out var dupOffender);
        ctx.AssertTrue(!dupSpaceOk && dupReason == MemoryRejectReason.DuplicateIdentifier && dupOffender == spcX.Value,
            "空间请求范围：重复 SpaceId 明确拒绝 DuplicateIdentifier，绝不静默去重");

        var badSpaceOk = MemorySpaceRequestScope.TryCreate(new[] { "spc_short" }, out _, out var badReason, out _);
        ctx.AssertTrue(!badSpaceOk && badReason == MemoryRejectReason.InvalidIdentifier,
            "空间请求范围：非法缩略 SpaceId 明确拒绝 InvalidIdentifier");

        var dupSrcOk = IdentifierListValidator.TryValidateDistinctSourceRefIds(new[] { src1.Value, src1.Value }, out _, out var dupSrcReason, out _);
        var dupMemOk = IdentifierListValidator.TryValidateDistinctMemoryIds(new[] { mem1.Value, mem1.Value }, out _, out var dupMemReason, out _);
        ctx.AssertTrue(
            !dupSrcOk && dupSrcReason == MemoryRejectReason.DuplicateIdentifier
            && !dupMemOk && dupMemReason == MemoryRejectReason.DuplicateIdentifier,
            "标识列表校验器：重复 SourceRefId 与 MemoryId 均明确拒绝，绝不静默去重");

        // 2. 服务端空间授权范围防错构造
        var defaultSpaceGrantRejected = false;
        try { _ = new MemorySpacePermission(default, true, false, false, false, false); } catch (ArgumentException) { defaultSpaceGrantRejected = true; }
        var dupSpaceGrantRejected = false;
        try
        {
            _ = MemorySpaceAuthorizationScope.ForPrincipalGrants(
                "agt_019c0000000070008000000000000002",
                new[]
                {
                    new MemorySpacePermission(spcX, true, false, false, false, false),
                    new MemorySpacePermission(spcX, true, true, false, false, false)
                });
        }
        catch (ArgumentException)
        {
            dupSpaceGrantRejected = true;
        }
        ctx.AssertTrue(defaultSpaceGrantRejected && dupSpaceGrantRejected,
            "服务端空间授权范围：拒绝 default(SpaceId) 与同一主体重复空间授权行");

        // 3. 构造 Owner 与受限 Agent 上下文及服务端 Grant
        var ownerCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal("owner:primary", PrincipalKind.Owner),
            "memory",
            MemoryCapabilities.AllDeclarations.Select(d => d.Name),
            ResourceScope.AllOwned,
            new ServerProvenance("http-web", "OwnCoreCookie", "corr_owner"));
        var ownerScope = MemorySpaceAuthorizationScope.ForOwner("owner:primary");

        const string agentAId = "agt_019c0000000070008000000000000002";
        const string agentBId = "agt_019c0000000070008000000000000003";

        // Agent A 凭据仅含 memory.read + memory.propose（不含 memory.history.read 与 memory.source.read），宿主态为 UnrestrictedByHost
        var agentACtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentAId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose },
            ResourceScope.UnrestrictedByHost,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_a", "cred_agent_a_1"));

        var agentAGrant = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            agentAId,
            new[]
            {
                new MemorySpacePermission(spcX, canRead: true, canPropose: true, canReadHistory: true, canReadSource: true, canExport: false)
            });

        // Agent B 凭据含 memory.read + memory.source.read，在 spcX 与 spcY 均有读与读源权（无 spcO 权）
        var agentBCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentBId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.SourceRead },
            ResourceScope.UnrestrictedByHost,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_b", "cred_agent_b_1"));

        var agentBGrant = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            agentBId,
            new[]
            {
                new MemorySpacePermission(spcX, canRead: true, canPropose: false, canReadHistory: false, canReadSource: true, canExport: false),
                new MemorySpacePermission(spcY, canRead: true, canPropose: false, canReadHistory: false, canReadSource: true, canExport: false)
            });

        MemorySpaceRequestScope.TryCreate(new[] { spcX.Value }, out var reqX, out _, out _);
        MemorySpaceRequestScope.TryCreate(new[] { spcX.Value, spcY.Value }, out var reqXY, out _, out _);

        // 3a. Owner 主动操作、单调收窄拦截与 R7-02 全空间 vs 空范围四组对照
        var ownerEval = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(ownerCtx, MemoryAccessOperation.Recall, reqX!, ownerScope);
        ctx.AssertTrue(
            ownerEval.IsAuthorized
            && ownerEval.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && ownerEval.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcX })
            && !ownerEval.HasNoAuthorizedSpaces,
            "空间授权策略：Owner 显式读取 spcX 通过并标记 ExplicitSet([spcX])");

        // R7-02 组 1：未收窄全量 Owner 泛搜 -> 明确标记 AllOwned（非空集，HasNoAuthorizedSpaces=false）
        var fullOwnerWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(ownerCtx, MemoryAccessOperation.Recall, wildcardScope!, ownerScope);
        ctx.AssertTrue(
            fullOwnerWildcard.IsAuthorized
            && fullOwnerWildcard.SpaceScopeMode == AuthorizedSpaceScopeMode.AllOwned
            && fullOwnerWildcard.EffectiveAuthorizedSpaceIds.IsEmpty
            && !fullOwnerWildcard.HasNoAuthorizedSpaces,
            "R7-02 组 1（全量 Owner 泛搜）：明确标记 SpaceScopeMode=AllOwned 且 HasNoAuthorizedSpaces=false");

        // R7-02 组 2：收窄无匹配 Owner（空 ResourceScope 或仅含非空间资源 ID）-> 明确标记 ExplicitSet([]) 且 HasNoAuthorizedSpaces=true（绝不解释为全库）
        var narrowedEmptyOwnerCtx = HostAccessContextBridge.NarrowForDownstream(
            ownerCtx,
            "memory",
            new[] { MemoryCapabilities.Read },
            ResourceScope.Empty);
        var narrowedEmptyOwnerWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedEmptyOwnerCtx, MemoryAccessOperation.Recall, wildcardScope!, ownerScope);
        ctx.AssertTrue(
            narrowedEmptyOwnerWildcard.IsAuthorized
            && narrowedEmptyOwnerWildcard.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && narrowedEmptyOwnerWildcard.EffectiveAuthorizedSpaceIds.IsEmpty
            && narrowedEmptyOwnerWildcard.HasNoAuthorizedSpaces,
            "R7-02 组 2a（收窄空范围 Owner）：明确标记 ExplicitSet([]) 且 HasNoAuthorizedSpaces=true，绝不解释为全库");

        var narrowedNonSpaceOwnerCtx = HostAccessContextBridge.NarrowForDownstream(
            ownerCtx,
            "memory",
            new[] { MemoryCapabilities.Read },
            ResourceScope.Explicit(new[] { mem1.Value }));
        var narrowedNonSpaceOwnerWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedNonSpaceOwnerCtx, MemoryAccessOperation.Recall, wildcardScope!, ownerScope);
        ctx.AssertTrue(
            narrowedNonSpaceOwnerWildcard.IsAuthorized
            && narrowedNonSpaceOwnerWildcard.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && narrowedNonSpaceOwnerWildcard.EffectiveAuthorizedSpaceIds.IsEmpty
            && narrowedNonSpaceOwnerWildcard.HasNoAuthorizedSpaces,
            "R7-02 组 2b（收窄无合法空间匹配 Owner）：明确标记 ExplicitSet([]) 且 HasNoAuthorizedSpaces=true，绝不解释为全库");

        var narrowedOwnerCtx = HostAccessContextBridge.NarrowForDownstream(
            ownerCtx,
            "memory",
            new[] { MemoryCapabilities.Read },
            ResourceScope.Explicit(new[] { spcX.Value }));
        var narrowedOwnerWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedOwnerCtx, MemoryAccessOperation.Recall, wildcardScope!, ownerScope);
        ctx.AssertTrue(
            narrowedOwnerWildcard.IsAuthorized
            && narrowedOwnerWildcard.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && narrowedOwnerWildcard.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcX })
            && !narrowedOwnerWildcard.HasNoAuthorizedSpaces,
            "R7-02 组 2c（收窄有效空间 Owner）：明确标记 ExplicitSet([spcX])");

        var narrowedOwnerDenyY = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedOwnerCtx, MemoryAccessOperation.Recall, reqXY!, ownerScope);
        ctx.AssertTrue(
            !narrowedOwnerDenyY.IsAuthorized
            && narrowedOwnerDenyY.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && narrowedOwnerDenyY.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && narrowedOwnerDenyY.HasNoAuthorizedSpaces,
            "空间授权策略：经 AccessContext.Scope 单调收窄后即使 Owner 也无法越界读取 spcY");

        // R7-02 组 3 + V-M15-01A：UnrestrictedByHost 且零模块授权的 Agent -> 绝不等于全库，泛搜返 ExplicitSet([]) 且显式返 SpaceAccessDenied
        const string agentZeroId = "agt_019c0000000070008000000000000009";
        var agentZeroCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentZeroId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read },
            ResourceScope.UnrestrictedByHost,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_zero", "cred_agent_zero"));
        var agentZeroGrant = MemorySpaceAuthorizationScope.ForPrincipalGrants(agentZeroId, Array.Empty<MemorySpacePermission>());
        var agentZeroWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentZeroCtx, MemoryAccessOperation.Recall, wildcardScope!, agentZeroGrant);
        var agentZeroExplicit = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentZeroCtx, MemoryAccessOperation.Recall, reqX!, agentZeroGrant);
        ctx.AssertTrue(
            agentZeroWildcard.IsAuthorized
            && agentZeroWildcard.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && agentZeroWildcard.EffectiveAuthorizedSpaceIds.IsEmpty
            && agentZeroWildcard.HasNoAuthorizedSpaces
            && !agentZeroExplicit.IsAuthorized
            && agentZeroExplicit.RejectReason == MemoryRejectReason.SpaceAccessDenied,
            "R7-02 组 3a / V-M15-01A（UnrestrictedByHost + 零模块授权 Agent）：泛搜返 ExplicitSet([]) 且显式返 SpaceAccessDenied，绝不放行全库");

        var agentProposeOnlyGrant = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            agentZeroId,
            new[] { new MemorySpacePermission(spcX, canRead: false, canPropose: true, canReadHistory: false, canReadSource: false, canExport: false) });
        var agentNoReadWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentZeroCtx, MemoryAccessOperation.Recall, wildcardScope!, agentProposeOnlyGrant);
        ctx.AssertTrue(
            agentNoReadWildcard.IsAuthorized
            && agentNoReadWildcard.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && agentNoReadWildcard.EffectiveAuthorizedSpaceIds.IsEmpty
            && agentNoReadWildcard.HasNoAuthorizedSpaces,
            "R7-02 组 3b（仅有写无读权 Agent 泛搜）：明确标记 ExplicitSet([]) 且 HasNoAuthorizedSpaces=true");

        // 3b. 受限主体防冒用 Owner 范围 + 防跨主体 Grant 错配
        var spoofOwner = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(
            agentACtx, MemoryAccessOperation.Recall, reqX!, MemorySpaceAuthorizationScope.ForOwner(agentAId));
        ctx.AssertTrue(!spoofOwner.IsAuthorized && spoofOwner.RejectReason == MemoryRejectReason.Unauthorized,
            "空间授权策略：非 Owner 主体严禁冒用 IsOwnerFullScope");

        var crossPrincipal = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(
            agentACtx, MemoryAccessOperation.Recall, reqX!, agentBGrant);
        ctx.AssertTrue(!crossPrincipal.IsAuthorized && crossPrincipal.RejectReason == MemoryRejectReason.Unauthorized,
            "空间授权策略：跨主体错配 Grant（Agent A 持 Agent B 授权对象）严格拒绝 Unauthorized");

        // 3c. 显式混合范围整次拒绝 vs R7-02 组 4 有限授权泛搜限定有权集
        var agentAMixed = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentACtx, MemoryAccessOperation.Recall, reqXY!, agentAGrant);
        ctx.AssertTrue(!agentAMixed.IsAuthorized && agentAMixed.RejectReason == MemoryRejectReason.SpaceAccessDenied,
            "空间授权策略：显式混合范围 [spcX, spcY] 含未授权空间时整次拒绝 SpaceAccessDenied（零部分返回）");

        var agentAWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentACtx, MemoryAccessOperation.Recall, wildcardScope!, agentAGrant);
        ctx.AssertTrue(
            agentAWildcard.IsAuthorized
            && agentAWildcard.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && agentAWildcard.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcX })
            && !agentAWildcard.HasNoAuthorizedSpaces,
            "R7-02 组 4（有限授权 Agent 泛搜）：明确标记 ExplicitSet([spcX]) 且 HasNoAuthorizedSpaces=false");

        var agentAWildcardWrite = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentACtx, MemoryAccessOperation.Propose, wildcardScope!, agentAGrant);
        ctx.AssertTrue(!agentAWildcardWrite.IsAuthorized && agentAWildcardWrite.RejectReason == MemoryRejectReason.EmptySpaceSelection,
            "空间授权策略：写/提议操作禁止省略 spaceIds 泛选");

        // 3d. 能力上限 ∩ 空间授权叠加（R6-04 完整算例）
        var agentAHistoryDenied = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentACtx, MemoryAccessOperation.ReadHistory, reqX!, agentAGrant);
        ctx.AssertTrue(
            !agentAHistoryDenied.IsAuthorized
            && agentAHistoryDenied.RejectReason == MemoryRejectReason.ForbiddenCapability
            && agentAHistoryDenied.MissingCapability == MemoryCapabilities.HistoryRead,
            "空间授权算例：空间有 can_read_history 但凭据缺 memory.history.read 时返回 ForbiddenCapability");

        var agentBProposeDenied = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentBCtx, MemoryAccessOperation.Propose, reqX!, agentBGrant);
        ctx.AssertTrue(
            !agentBProposeDenied.IsAuthorized && agentBProposeDenied.RejectReason == MemoryRejectReason.ForbiddenCapability,
            "空间授权算例：Agent B 缺 memory.propose 能力时被拒绝");

        var agentBWithProposeCapCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentBId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose },
            ResourceScope.UnrestrictedByHost,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_b2", "cred_agent_b_2"));
        var agentBNoSpacePropose = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentBWithProposeCapCtx, MemoryAccessOperation.Propose, reqX!, agentBGrant);
        ctx.AssertTrue(
            !agentBNoSpacePropose.IsAuthorized && agentBNoSpacePropose.RejectReason == MemoryRejectReason.SpaceAccessDenied,
            "空间授权算例：凭据有 memory.propose 但空间 can_propose=false 时拒绝 SpaceAccessDenied");

        // 3e. Owner 专属操作拒绝 Agent
        foreach (var ownerOp in new[] { MemoryAccessOperation.Review, MemoryAccessOperation.ManageSpace, MemoryAccessOperation.Purge })
        {
            var opDeny = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentACtx, ownerOp, reqX!, agentAGrant);
            ctx.AssertTrue(
                !opDeny.IsAuthorized && opDeny.RejectReason == MemoryRejectReason.OwnerOnlyOperationForbidden,
                $"空间授权策略：Owner 专属操作 '{ownerOp}' 严禁 Agent 执行");
        }

        // 4. 原文与结论分离（R6-04 V4-1 / V4-4 / V4-6 契约验证）
        // 4a. 默认 owner_only：Owner 可见，即使同空间拥有 can_read_source + memory.source.read 的 Agent 仍返回 Restricted
        ctx.AssertEqual(
            SourceAvailability.Visible,
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(ownerCtx, spcX, spcX, ExcerptShareMode.OwnerOnly, SourceStatus.Active, ownerScope),
            "原文分离（V4-4a）：owner_only 下 Owner 可见原文摘录");
        ctx.AssertEqual(
            SourceAvailability.Restricted,
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentBCtx, spcX, spcX, ExcerptShareMode.OwnerOnly, SourceStatus.Active, agentBGrant),
            "原文分离（V4-4a）：默认 owner_only 下即使 Agent 有空间读源权与 memory.source.read 仍返 Restricted");

        // 4b. 显式扩大为 source_space_members -> 可见；缺 memory.source.read 的 Agent A 仍 Restricted
        ctx.AssertEqual(
            SourceAvailability.Visible,
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentBCtx, spcX, spcX, ExcerptShareMode.SourceSpaceMembers, SourceStatus.Active, agentBGrant),
            "原文分离（V4-4b）：Owner 显式开放 source_space_members 后有权 Agent B 可见原文");
        ctx.AssertEqual(
            SourceAvailability.Restricted,
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentACtx, spcX, spcX, ExcerptShareMode.SourceSpaceMembers, SourceStatus.Active, agentAGrant),
            "原文分离：缺凭据能力 memory.source.read 的 Agent A 即使空间开放仍返 Restricted");

        // 4c. 一源两目标（V4-1）：src_S 属 spcO，仅批准链接 (M_X in spcX) 为 target_space_members，而 (M_Y in spcY) 保持 owner_only
        ctx.AssertEqual(
            SourceAvailability.Visible,
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentBCtx, spcO, spcX, ExcerptShareMode.TargetSpaceMembers, SourceStatus.Active, agentBGrant),
            "原文分离（V4-1）：单链接显式批准 target_space_members 时 spcX 读者可见摘录");
        ctx.AssertEqual(
            SourceAvailability.Restricted,
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentBCtx, spcO, spcY, ExcerptShareMode.OwnerOnly, SourceStatus.Active, agentBGrant),
            "原文分离（V4-1）：同源另一链接 (M_Y in spcY) 仍独立保持 owner_only，不连带放开");

        // 4d. 来源已删除/已清除一律返 Deleted，绝不伪造可见
        ctx.AssertTrue(
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(ownerCtx, spcX, spcX, ExcerptShareMode.OwnerOnly, SourceStatus.Deleted, ownerScope) == SourceAvailability.Deleted
            && MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentBCtx, spcX, spcX, ExcerptShareMode.SourceSpaceMembers, SourceStatus.Purged, agentBGrant) == SourceAvailability.Deleted,
            "原文分离：已删除或已清除来源对所有主体统一返回 SourceAvailability.Deleted");

        // 4e. 跨主体错配在原文与派生结论判定中同样 Fail-Closed
        ctx.AssertEqual(
            SourceAvailability.Restricted,
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentBCtx, spcX, spcX, ExcerptShareMode.SourceSpaceMembers, SourceStatus.Active, agentAGrant),
            "原文分离防错配：Agent B 持 Agent A 授权对象时 Fail-Closed 返回 Restricted");

        // 4f. 派生结论可见性（V4-6）与 R7-01 未定义枚举值保守拒绝
        ctx.AssertTrue(
            !MemorySpaceAuthorizationPolicy.EvaluateDerivedConclusionVisibility(agentBCtx, spcX, spcO, DerivationMode.SourceBoundDerivation, agentBGrant)
            && MemorySpaceAuthorizationPolicy.EvaluateDerivedConclusionVisibility(agentBCtx, spcX, spcO, DerivationMode.OwnerStandaloneConclusion, agentBGrant),
            "派生结论分离（V4-6）：无源空间 spcO 读权时 source_bound_derivation 不可见，而 owner_standalone_conclusion 按目标空间可读");

        ctx.AssertTrue(
            !MemorySpaceAuthorizationPolicy.EvaluateDerivedConclusionVisibility(ownerCtx, spcX, spcO, default, ownerScope)
            && !MemorySpaceAuthorizationPolicy.EvaluateDerivedConclusionVisibility(ownerCtx, spcX, spcO, (DerivationMode)99, ownerScope)
            && !MemorySpaceAuthorizationPolicy.EvaluateDerivedConclusionVisibility(agentBCtx, spcX, spcO, default, agentBGrant)
            && !MemorySpaceAuthorizationPolicy.EvaluateDerivedConclusionVisibility(agentBCtx, spcX, spcO, (DerivationMode)99, agentBGrant),
            "R7-01 派生判定保守拒绝：default(DerivationMode)=0 与未定义值 (DerivationMode)99 对 Owner 与 Agent 一律返回 false");

        ctx.AssertTrue(
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(ownerCtx, spcX, spcX, (ExcerptShareMode)99, SourceStatus.Active, ownerScope) == SourceAvailability.Restricted
            && MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentBCtx, spcX, spcX, (ExcerptShareMode)99, SourceStatus.Active, agentBGrant) == SourceAvailability.Restricted
            && MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(ownerCtx, spcX, spcX, ExcerptShareMode.OwnerOnly, (SourceStatus)99, ownerScope) == SourceAvailability.Restricted,
            "R7-01 摘录判定保守拒绝：未定义 ExcerptShareMode 或 SourceStatus 一律返回 Restricted");

        // 4g. 实施提醒前置守卫：摘录可见判定须要求读者具备目标记忆可读权（缺 can_read 或 memory.read 一律 Restricted）
        const string agentNoReadId = "agt_019c0000000070008000000000000008";
        var agentSourceOnlyGrant = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            agentNoReadId,
            new[]
            {
                new MemorySpacePermission(spcX, canRead: false, canPropose: false, canReadHistory: false, canReadSource: true, canExport: false)
            });
        var agentWithReadAndSourceCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentNoReadId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.SourceRead },
            ResourceScope.UnrestrictedByHost,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_noread", "cred_noread"));
        var agentSourceCapOnlyCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentBId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.SourceRead },
            ResourceScope.UnrestrictedByHost,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_srconly", "cred_srconly"));

        ctx.AssertTrue(
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentWithReadAndSourceCtx, spcX, spcX, ExcerptShareMode.SourceSpaceMembers, SourceStatus.Active, agentSourceOnlyGrant) == SourceAvailability.Restricted
            && MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentWithReadAndSourceCtx, spcX, spcX, ExcerptShareMode.TargetSpaceMembers, SourceStatus.Active, agentSourceOnlyGrant) == SourceAvailability.Restricted
            && MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentSourceCapOnlyCtx, spcX, spcX, ExcerptShareMode.SourceSpaceMembers, SourceStatus.Active, agentBGrant) == SourceAvailability.Restricted,
            "摘录前置守卫：目标空间缺 can_read 或上下文缺 memory.read 时即使具备读源权限也返回 Restricted");

        // 5. V-M15-02A / B / C / D：公共空间按操作隔离、Deny/显式行/宿主空集优先级、Service 最小实测链与 Owner 专用分支保护
        var spcPub = new SpaceId("spc_019c000000007000800000000000b001");
        MemorySpaceRequestScope.TryCreate(new[] { spcPub.Value }, out var reqPub, out _, out _);

        // 5a. V-M15-02A：公共空间按操作严格隔离（Agent 仅持 memory.read 只能 Recall；即使持 history/source/export 能力仍拒 ReadHistory/ReadSourceExcerpt/Export）
        var agentAllReadCapsCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentZeroId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.HistoryRead, MemoryCapabilities.SourceRead, MemoryCapabilities.Export },
            ResourceScope.UnrestrictedByHost,
            new ServerProvenance("http-api", "AgentBearer", "corr_pub_read", "cred_pub_1"));
        var commonOnlyScope = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            agentZeroId,
            Array.Empty<MemorySpacePermission>(),
            allMembersCommonSpaceIds: new[] { spcPub });

        var pubRecallOk = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentAllReadCapsCtx, MemoryAccessOperation.Recall, reqPub!, commonOnlyScope);
        var pubWildcardOk = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentAllReadCapsCtx, MemoryAccessOperation.Recall, wildcardScope!, commonOnlyScope);
        var pubProposeNoCap = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentAllReadCapsCtx, MemoryAccessOperation.Propose, reqPub!, commonOnlyScope);
        var pubHistoryDeny = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentAllReadCapsCtx, MemoryAccessOperation.ReadHistory, reqPub!, commonOnlyScope);
        var pubSourceDeny = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentAllReadCapsCtx, MemoryAccessOperation.ReadSourceExcerpt, reqPub!, commonOnlyScope);
        var pubExportDeny = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentAllReadCapsCtx, MemoryAccessOperation.Export, reqPub!, commonOnlyScope);
        var pubReviewDeny = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentAllReadCapsCtx, MemoryAccessOperation.Review, reqPub!, commonOnlyScope);
        ctx.AssertTrue(
            pubRecallOk.IsAuthorized && pubRecallOk.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcPub })
            && pubWildcardOk.IsAuthorized && pubWildcardOk.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcPub })
            && !pubProposeNoCap.IsAuthorized && pubProposeNoCap.RejectReason == MemoryRejectReason.ForbiddenCapability
            && !pubHistoryDeny.IsAuthorized && pubHistoryDeny.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && !pubSourceDeny.IsAuthorized && pubSourceDeny.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && !pubExportDeny.IsAuthorized && pubExportDeny.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && !pubReviewDeny.IsAuthorized && pubReviewDeny.RejectReason == MemoryRejectReason.OwnerOnlyOperationForbidden,
            "V-M15-02A：公共空间无显式行仅放行 Recall（缺 memory.propose 拒 ForbiddenCapability），绝不放行 ReadHistory/ReadSourceExcerpt/Export/Review");

        var agentWithProposeAndCommon = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentZeroId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose },
            ResourceScope.UnrestrictedByHost,
            new ServerProvenance("http-api", "AgentBearer", "corr_pub_prop", "cred_pub_2"));
        var pubProposeOk = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentWithProposeAndCommon, MemoryAccessOperation.Propose, reqPub!, commonOnlyScope);
        ctx.AssertTrue(
            pubProposeOk.IsAuthorized && pubProposeOk.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcPub }),
            "V-M15-02A：Agent 具备 memory.propose 时公共空间无显式行放行 Propose");

        // 5b. V-M15-02B：优先级（Host ExplicitSet(∅) / 非包含 > Explicit Deny > Explicit Allow[含 canRead=false] > 无显式行公共默认）
        var badDenyWithTrueRejected = false;
        try { _ = new MemorySpacePermission(spcPub, canRead: true, canPropose: false, canReadHistory: false, canReadSource: false, canExport: false, effect: SpaceGrantEffect.Deny); }
        catch (ArgumentException) { badDenyWithTrueRejected = true; }
        ctx.AssertTrue(badDenyWithTrueRejected, "V-M15-02B 构造不变量：Effect=Deny 时不允许任何 Can*=true");

        var hostDenyAllAgentCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentZeroId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose },
            ResourceScope.Empty,
            new ServerProvenance("http-api", "AgentBearer", "corr_pub_empty", "cred_pub_empty"));
        var hostDenyAllWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(hostDenyAllAgentCtx, MemoryAccessOperation.Recall, wildcardScope!, commonOnlyScope);
        var hostDenyAllExplicit = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(hostDenyAllAgentCtx, MemoryAccessOperation.Recall, reqPub!, commonOnlyScope);
        ctx.AssertTrue(
            hostDenyAllWildcard.IsAuthorized && hostDenyAllWildcard.HasNoAuthorizedSpaces
            && !hostDenyAllExplicit.IsAuthorized && hostDenyAllExplicit.RejectReason == MemoryRejectReason.SpaceAccessDenied,
            "V-M15-02B：Host ExplicitSet(∅) 全拒绝优先于公共空间默认可见");

        var hostOnlyXAgentCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentZeroId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read },
            ResourceScope.Explicit(new[] { spcX.Value }),
            new ServerProvenance("http-api", "AgentBearer", "corr_pub_onlyx", "cred_pub_x"));
        ctx.AssertTrue(
            !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(hostOnlyXAgentCtx, MemoryAccessOperation.Recall, reqPub!, commonOnlyScope).IsAuthorized,
            "V-M15-02B：Host ExplicitSet([spcX]) 收窄优先于公共空间 spcPub");

        var explicitAllowNoReadScope = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            agentZeroId,
            new[] { new MemorySpacePermission(spcPub, canRead: false, canPropose: true, canReadHistory: false, canReadSource: false, canExport: false, effect: SpaceGrantEffect.Allow) },
            allMembersCommonSpaceIds: new[] { spcPub });
        ctx.AssertTrue(
            !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentWithProposeAndCommon, MemoryAccessOperation.Recall, reqPub!, explicitAllowNoReadScope).IsAuthorized
            && MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentWithProposeAndCommon, MemoryAccessOperation.Recall, wildcardScope!, explicitAllowNoReadScope).HasNoAuthorizedSpaces
            && MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentWithProposeAndCommon, MemoryAccessOperation.Propose, reqPub!, explicitAllowNoReadScope).IsAuthorized,
            "V-M15-02B：显式 Allow(canRead=false, canPropose=true) 覆盖公共默认（Recall 拒绝、Propose 放行）");

        var explicitDenyScope = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            agentZeroId,
            new[] { MemorySpacePermission.Deny(spcPub) },
            allMembersCommonSpaceIds: new[] { spcPub });
        ctx.AssertTrue(
            !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentWithProposeAndCommon, MemoryAccessOperation.Recall, reqPub!, explicitDenyScope).IsAuthorized
            && !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentWithProposeAndCommon, MemoryAccessOperation.Propose, reqPub!, explicitDenyScope).IsAuthorized
            && MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentWithProposeAndCommon, MemoryAccessOperation.Recall, wildcardScope!, explicitDenyScope).HasNoAuthorizedSpaces
            && MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentWithProposeAndCommon, MemoryAccessOperation.Recall, reqPub!, commonOnlyScope).IsAuthorized,
            "V-M15-02B：显式 Deny 行拒绝公共空间 Recall/Propose，移除 Deny 后恢复无显式行公共默认");

        // 5c. V-M15-02C：TrustedServiceContextIssuer 最小实测链 + RestrictedTest 绝不享受公共默认
        var svcMemDescriptor = new ModuleDescriptor(
            MemoryCapabilities.ModuleId, "0.2.0", "2.0",
            declaredCapabilities: MemoryCapabilities.AllDeclarations);
        var svcDisabledDescriptor = new ModuleDescriptor(
            "disabled-mod", "0.1.0", "1.0",
            declaredCapabilities: new[] { new CapabilityDeclaration("disabled-mod.read", true, true) });
        var svcPlan = ModuleBootstrapper.BuildPlan(
            new IOwnCoreModuleDescriptorProvider[]
            {
                new StubModuleDescriptorProvider(svcMemDescriptor),
                new StubModuleDescriptorProvider(svcDisabledDescriptor)
            },
            new Dictionary<string, bool> { [MemoryCapabilities.ModuleId] = true, ["disabled-mod"] = false });
        var svcCatalog = TrustedCapabilityCatalog.BuildFromEnabledDescriptors(new[] { svcMemDescriptor });
        var svcIssuer = new TrustedServiceContextIssuer(svcPlan, svcCatalog);

        var svcCtx = svcIssuer.IssueForEnabledModule(
            MemoryCapabilities.ModuleId,
            new[] { MemoryCapabilities.Read, MemoryCapabilities.HistoryRead },
            ResourceScope.UnrestrictedByHost,
            "corr_svc_1");
        var svcCommonScope = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            svcCtx.Principal.PrincipalId, Array.Empty<MemorySpacePermission>(), allMembersCommonSpaceIds: new[] { spcPub });
        var svcDenyScope = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            svcCtx.Principal.PrincipalId, new[] { MemorySpacePermission.Deny(spcPub) }, allMembersCommonSpaceIds: new[] { spcPub });
        ctx.AssertTrue(
            svcCtx.Principal.PrincipalId == "svc:memory"
            && svcCtx.Principal.Kind == PrincipalKind.Service
            && svcCtx.CallerModule == "memory"
            && MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(svcCtx, MemoryAccessOperation.Recall, reqPub!, svcCommonScope).IsAuthorized
            && !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(svcCtx, MemoryAccessOperation.ReadHistory, reqPub!, svcCommonScope).IsAuthorized
            && !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(svcCtx, MemoryAccessOperation.Recall, reqPub!, svcDenyScope).IsAuthorized,
            "V-M15-02C：TrustedServiceContextIssuer 签发的已启用模块 Service 上下文在公共空间仅获 Recall 默认且受 Deny 覆盖、拒 ReadHistory");

        var svcOwnerCapDenied = false;
        try { _ = svcIssuer.IssueForEnabledModule(MemoryCapabilities.ModuleId, new[] { MemoryCapabilities.Review }, ResourceScope.UnrestrictedByHost, "c"); }
        catch (InvalidOperationException) { svcOwnerCapDenied = true; }
        var svcDisabledDenied = false;
        try { _ = svcIssuer.IssueForEnabledModule("disabled-mod", new[] { SystemCapabilities.CapabilitiesRead }, ResourceScope.UnrestrictedByHost, "c"); }
        catch (InvalidOperationException) { svcDisabledDenied = true; }
        var svcSpoofCallerDenied = false;
        try { _ = svcIssuer.IssueForEnabledModule(MemoryCapabilities.ModuleId, new[] { MemoryCapabilities.Read }, ResourceScope.UnrestrictedByHost, "c", callerModuleOverride: "other-mod"); }
        catch (InvalidOperationException) { svcSpoofCallerDenied = true; }
        var svcOwnerScopeDenied = false;
        try { _ = svcIssuer.IssueForEnabledModule(MemoryCapabilities.ModuleId, new[] { MemoryCapabilities.Read }, ResourceScope.AllOwned, "c"); }
        catch (ArgumentException) { svcOwnerScopeDenied = true; }
        ctx.AssertTrue(
            svcOwnerCapDenied && svcDisabledDenied && svcSpoofCallerDenied && svcOwnerScopeDenied,
            "V-M15-02C 负向：Service 签发器拒绝 Owner 专属能力、未启用模块、冒充 CallerModule 与 OwnerAllOwned 范围");

        var restrictedTestCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal("test:restricted", PrincipalKind.RestrictedTest),
            "memory",
            new[] { MemoryCapabilities.Read },
            ResourceScope.Explicit(new[] { spcPub.Value }),
            new ServerProvenance("http-api", "RestrictedTestBearer", "corr_rtest"));
        var restrictedTestCommonScope = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            "test:restricted", Array.Empty<MemorySpacePermission>(), allMembersCommonSpaceIds: new[] { spcPub });
        ctx.AssertTrue(
            !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(restrictedTestCtx, MemoryAccessOperation.Recall, reqPub!, restrictedTestCommonScope).IsAuthorized
            && MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(restrictedTestCtx, MemoryAccessOperation.Recall, wildcardScope!, restrictedTestCommonScope).HasNoAuthorizedSpaces,
            "V-M15-02C 负向：RestrictedTest 主体在无显式授权行时绝不享受公共空间默认可见");

        // 5d. V-M15-02D：Owner 专用分支完整保留（含公共空间存在时，已收窄 Owner 绝不被公共空间反向放大）
        var ownerDedicatedScope = MemorySpaceAuthorizationScope.ForOwner("owner:primary");
        var ownerNonFullWithCommon = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            "owner:primary",
            new[] { new MemorySpacePermission(spcX, true, false, false, false, false) },
            allMembersCommonSpaceIds: new[] { spcPub });
        var ownerFullWithCommon = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(ownerCtx, MemoryAccessOperation.Recall, wildcardScope!, ownerDedicatedScope);
        var ownerNarrowXWithCommonPub = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedOwnerCtx, MemoryAccessOperation.Recall, reqPub!, ownerDedicatedScope);
        var ownerNarrowXWithCommonWild = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedOwnerCtx, MemoryAccessOperation.Recall, wildcardScope!, ownerDedicatedScope);
        var ownerEmptyWithCommonWild = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedEmptyOwnerCtx, MemoryAccessOperation.Recall, wildcardScope!, ownerDedicatedScope);
        var ownerEmptyWithCommonPub = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedEmptyOwnerCtx, MemoryAccessOperation.Recall, reqPub!, ownerDedicatedScope);
        var ownerGrantNoCommonWiden = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedOwnerCtx, MemoryAccessOperation.Recall, reqPub!, ownerNonFullWithCommon);
        ctx.AssertTrue(
            ownerDedicatedScope.AllMembersCommonSpaceIds.Count == 0
            && ownerFullWithCommon.IsAuthorized && ownerFullWithCommon.SpaceScopeMode == AuthorizedSpaceScopeMode.AllOwned && !ownerFullWithCommon.HasNoAuthorizedSpaces
            && !ownerNarrowXWithCommonPub.IsAuthorized && ownerNarrowXWithCommonPub.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && ownerNarrowXWithCommonWild.IsAuthorized && ownerNarrowXWithCommonWild.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcX })
            && ownerEmptyWithCommonWild.IsAuthorized && ownerEmptyWithCommonWild.HasNoAuthorizedSpaces
            && !ownerEmptyWithCommonPub.IsAuthorized && ownerEmptyWithCommonPub.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && !ownerGrantNoCommonWiden.IsAuthorized && ownerGrantNoCommonWiden.RejectReason == MemoryRejectReason.SpaceAccessDenied,
            "V-M15-02D：Owner 专用分支完整保留，ExplicitSet([spcX]) 与 ExplicitSet([]) 均不被公共空间 spcPub 反向放大");

        // 5e. M15-03 契约与预览策略同源性核验（EvaluatePreviewSpaceRequest 仅 Owner+memory.review 可调，与真实 Agent 凭据判定严格一致）
        var phoneBounds = new EffectivePrincipalBoundsSnapshot(
            new Principal(agentZeroId, PrincipalKind.Agent),
            new[] { MemoryCapabilities.Read },
            ResourceScope.Explicit(new[] { spcPub.Value }),
            "cred_phone");
        var laptopBounds = new EffectivePrincipalBoundsSnapshot(
            new Principal(agentZeroId, PrincipalKind.Agent),
            new[] { MemoryCapabilities.Read },
            ResourceScope.UnrestrictedByHost,
            "cred_laptop");
        var dualKeyGrant = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            agentZeroId,
            new[] { new MemorySpacePermission(spcX, canRead: true, canPropose: false, canReadHistory: false, canReadSource: false, canExport: false) },
            allMembersCommonSpaceIds: new[] { spcPub });

        var previewNonOwner = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(agentACtx, phoneBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var ownerNoReviewCtx = HostAccessContextBridge.NarrowForDownstream(ownerCtx, "memory", new[] { MemoryCapabilities.Read }, ResourceScope.AllOwned);
        var previewNoReviewCap = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerNoReviewCtx, phoneBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var previewPhone = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerCtx, phoneBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var previewLaptop = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerCtx, laptopBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var realPhoneCtx = HostAccessContextBridge.CreateAuthenticated(phoneBounds.Principal, "memory", phoneBounds.EffectiveCapabilities, phoneBounds.Scope, new ServerProvenance("http-api", "AgentBearer", "c_ph", "cred_phone"));
        var realLaptopCtx = HostAccessContextBridge.CreateAuthenticated(laptopBounds.Principal, "memory", laptopBounds.EffectiveCapabilities, laptopBounds.Scope, new ServerProvenance("http-api", "AgentBearer", "c_lp", "cred_laptop"));
        var realPhoneEval = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(realPhoneCtx, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var realLaptopEval = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(realLaptopCtx, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        ctx.AssertTrue(
            !previewNonOwner.IsAuthorized && previewNonOwner.RejectReason == MemoryRejectReason.OwnerOnlyOperationForbidden
            && !previewNoReviewCap.IsAuthorized && previewNoReviewCap.RejectReason == MemoryRejectReason.ForbiddenCapability
            && previewPhone.IsAuthorized && previewPhone.EffectiveAuthorizedSpaceIds.SequenceEqual(realPhoneEval.EffectiveAuthorizedSpaceIds)
            && previewPhone.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcPub })
            && previewLaptop.IsAuthorized && previewLaptop.EffectiveAuthorizedSpaceIds.SequenceEqual(realLaptopEval.EffectiveAuthorizedSpaceIds)
            && previewLaptop.EffectiveAuthorizedSpaceIds.OrderBy(s => s.Value).SequenceEqual(new[] { spcX, spcPub }.OrderBy(s => s.Value)),
            "M15-03 契约与预览策略：EvaluatePreviewSpaceRequest 仅 Owner+memory.review 可调，且同 Agent 双凭据预览结果与真实鉴权判定逐项一致");

        // 5f. R11-02 成对回归：预览结果不得超出查看者（Owner）自身资源范围上限，也不得超出目标凭据授权
        var ownerFullPreviewCtx = HostAccessContextBridge.NarrowForDownstream(
            ownerCtx, "memory", new[] { MemoryCapabilities.Read, MemoryCapabilities.Review }, ResourceScope.AllOwned);
        var ownerOnlyXPreviewCtx = HostAccessContextBridge.NarrowForDownstream(
            ownerCtx, "memory", new[] { MemoryCapabilities.Read, MemoryCapabilities.Review }, ResourceScope.Explicit(new[] { spcX.Value }));
        var ownerEmptyPreviewCtx = HostAccessContextBridge.NarrowForDownstream(
            ownerCtx, "memory", new[] { MemoryCapabilities.Read, MemoryCapabilities.Review }, ResourceScope.Empty);

        MemorySpaceRequestScope.TryCreate(new[] { spcX.Value, spcPub.Value }, out var reqXPub, out _, out _);

        // 对照 1：全量 Owner 保持与真实目标 100% 一致（泛搜 laptop=2 项、显式 phone[spcPub]=允许）
        var fullPreviewLaptopWild = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerFullPreviewCtx, laptopBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var fullPreviewPhonePub = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerFullPreviewCtx, phoneBounds, MemoryAccessOperation.Recall, reqPub!, dualKeyGrant);
        ctx.AssertTrue(
            fullPreviewLaptopWild.IsAuthorized
            && fullPreviewLaptopWild.EffectiveAuthorizedSpaceIds.OrderBy(s => s.Value).SequenceEqual(new[] { spcX, spcPub }.OrderBy(s => s.Value))
            && fullPreviewPhonePub.IsAuthorized
            && fullPreviewPhonePub.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcPub }),
            "R11-02 对照（全量 Owner）：泛搜预览笔记本=2 项、显式预览手机 spcPub=允许，与真实目标完全一致");

        // 对照 2：收窄为 [spcX] 的 Owner 预览（泛搜仅可展示交集；显式越界 spcPub 或混合 [spcX, spcPub] 整体拒绝；仍受目标上限约束）
        var onlyXPreviewLaptopWild = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerOnlyXPreviewCtx, laptopBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var onlyXPreviewPhoneWild = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerOnlyXPreviewCtx, phoneBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var onlyXPreviewPhonePub = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerOnlyXPreviewCtx, phoneBounds, MemoryAccessOperation.Recall, reqPub!, dualKeyGrant);
        var onlyXPreviewLaptopPub = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerOnlyXPreviewCtx, laptopBounds, MemoryAccessOperation.Recall, reqPub!, dualKeyGrant);
        var onlyXPreviewLaptopMixed = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerOnlyXPreviewCtx, laptopBounds, MemoryAccessOperation.Recall, reqXPub!, dualKeyGrant);
        var onlyXPreviewLaptopX = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerOnlyXPreviewCtx, laptopBounds, MemoryAccessOperation.Recall, reqX!, dualKeyGrant);
        var onlyXPreviewPhoneX = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerOnlyXPreviewCtx, phoneBounds, MemoryAccessOperation.Recall, reqX!, dualKeyGrant);

        ctx.AssertTrue(
            onlyXPreviewLaptopWild.IsAuthorized
            && onlyXPreviewLaptopWild.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && onlyXPreviewLaptopWild.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcX })
            && onlyXPreviewPhoneWild.IsAuthorized
            && onlyXPreviewPhoneWild.HasNoAuthorizedSpaces,
            "R11-02 收窄 Owner([spcX]) 泛搜预览：预览笔记本收敛为 [spcX]（1 项）、预览手机收敛为空集（0 项）");

        ctx.AssertTrue(
            !onlyXPreviewPhonePub.IsAuthorized && onlyXPreviewPhonePub.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && !onlyXPreviewLaptopPub.IsAuthorized && onlyXPreviewLaptopPub.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && !onlyXPreviewLaptopMixed.IsAuthorized && onlyXPreviewLaptopMixed.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && onlyXPreviewLaptopX.IsAuthorized && onlyXPreviewLaptopX.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcX })
            && !onlyXPreviewPhoneX.IsAuthorized && onlyXPreviewPhoneX.RejectReason == MemoryRejectReason.SpaceAccessDenied,
            "R11-02 收窄 Owner([spcX]) 显式预览：越界 spcPub 与混合 [spcX, spcPub] 整体拒绝 SpaceAccessDenied，合规 spcX 仍受目标凭据上限约束");

        // 对照 3：空集 Owner(ExplicitSet([])) 预览（泛搜恒为空集；任意显式空间均拒绝 SpaceAccessDenied）
        var emptyPreviewLaptopWild = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerEmptyPreviewCtx, laptopBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var emptyPreviewPhoneWild = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerEmptyPreviewCtx, phoneBounds, MemoryAccessOperation.Recall, wildcardScope!, dualKeyGrant);
        var emptyPreviewPhonePub = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerEmptyPreviewCtx, phoneBounds, MemoryAccessOperation.Recall, reqPub!, dualKeyGrant);
        var emptyPreviewLaptopX = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(ownerEmptyPreviewCtx, laptopBounds, MemoryAccessOperation.Recall, reqX!, dualKeyGrant);

        ctx.AssertTrue(
            emptyPreviewLaptopWild.IsAuthorized && emptyPreviewLaptopWild.HasNoAuthorizedSpaces
            && emptyPreviewPhoneWild.IsAuthorized && emptyPreviewPhoneWild.HasNoAuthorizedSpaces
            && !emptyPreviewPhonePub.IsAuthorized && emptyPreviewPhonePub.RejectReason == MemoryRejectReason.SpaceAccessDenied
            && !emptyPreviewLaptopX.IsAuthorized && emptyPreviewLaptopX.RejectReason == MemoryRejectReason.SpaceAccessDenied,
            "R11-02 空集 Owner([]) 预览：泛搜均返回空集（0 项），显式预览 spcPub/spcX 全部拒绝 SpaceAccessDenied");
    }

    private static void VerifyModuleDependencyGraph(VerifierContext ctx)
    {
        // 非法路径穿越 ModuleId 必须被构造期拒绝
        var traversalRejected = false;
        try
        {
            _ = new ModuleDescriptor("../evil", "0.1.0", "1.0");
        }
        catch (ArgumentException)
        {
            traversalRejected = true;
        }
        ctx.AssertTrue(traversalRejected, "模块图校验：非法路径穿越 ModuleId 被构造期拒绝");

        // 去业务化中性示例模块（不再暗示 Blog 强依赖 Memory）
        var coreAlpha = new ModuleDescriptor(
            "core-alpha",
            "0.1.0",
            "1.0",
            declaredFeatures: new[] { "core-alpha.base" },
            declaredCapabilities: new[] { new CapabilityDeclaration("core-alpha.read", true, true) });
        var extBeta = new ModuleDescriptor(
            "ext-beta",
            "0.1.0",
            "1.0",
            dependencies: new[] { new ModuleDependency("core-alpha", "1.0", required: true) },
            declaredFeatures: new[] { "ext-beta.view" },
            declaredCapabilities: new[] { new CapabilityDeclaration("ext-beta.view", true, true) });

        var ok = ModuleGraphValidator.ValidateAndOrder(
            new[] { extBeta, coreAlpha },
            new Dictionary<string, bool> { ["core-alpha"] = true, ["ext-beta"] = true });
        ctx.AssertTrue(
            ok.IsValid && ok.EnabledActivationOrder.Select(m => m.ModuleId).SequenceEqual(new[] { "core-alpha", "ext-beta" }),
            "模块图校验：按依赖拓扑序输出 [core-alpha, ext-beta]");

        var extDisabled = ModuleGraphValidator.ValidateAndOrder(
            new[] { extBeta, coreAlpha },
            new Dictionary<string, bool> { ["core-alpha"] = true, ["ext-beta"] = false });
        ctx.AssertTrue(
            extDisabled.IsValid
            && extDisabled.EnabledActivationOrder.Select(m => m.ModuleId).SequenceEqual(new[] { "core-alpha" })
            && extDisabled.DisabledModules.Select(m => m.ModuleId).SequenceEqual(new[] { "ext-beta" }),
            "模块图校验：禁用 ext-beta 后启用集为 [core-alpha]、禁用集为 [ext-beta]");

        var disabledDep = ModuleGraphValidator.ValidateAndOrder(
            new[] { extBeta, coreAlpha },
            new Dictionary<string, bool> { ["core-alpha"] = false, ["ext-beta"] = true });
        ctx.AssertTrue(
            !disabledDep.IsValid && disabledDep.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.RequiredDependencyDisabled),
            "模块图校验：启用模块依赖已禁用模块被明确拒绝（绝不静默启用）");

        var dup = ModuleGraphValidator.ValidateAndOrder(
            new[] { coreAlpha, coreAlpha },
            new Dictionary<string, bool> { ["core-alpha"] = true });
        ctx.AssertTrue(
            !dup.IsValid && dup.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.DuplicateModuleId),
            "模块图校验：重复 ModuleId 被明确拒绝");

        var reservedMod = ModuleGraphValidator.ValidateAndOrder(
            new[] { new ModuleDescriptor("system", "0.1.0", "1.0") },
            new Dictionary<string, bool> { ["system"] = true });
        ctx.AssertTrue(
            !reservedMod.IsValid && reservedMod.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.ReservedModuleId),
            "模块图校验：保留模块 ID 'system' 被明确拒绝");

        var selfDep = ModuleGraphValidator.ValidateAndOrder(
            new[] { new ModuleDescriptor("solo", "0.1.0", "1.0", new[] { new ModuleDependency("solo", "1.0") }) },
            new Dictionary<string, bool> { ["solo"] = true });
        ctx.AssertTrue(
            !selfDep.IsValid && selfDep.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.SelfDependency),
            "模块图校验：自依赖被明确拒绝");

        var dupDep = ModuleGraphValidator.ValidateAndOrder(
            new[]
            {
                coreAlpha,
                new ModuleDescriptor(
                    "dup-dep",
                    "0.1.0",
                    "1.0",
                    new[] { new ModuleDependency("core-alpha", "1.0"), new ModuleDependency("core-alpha", "1.0") })
            },
            new Dictionary<string, bool> { ["core-alpha"] = true, ["dup-dep"] = true });
        ctx.AssertTrue(
            !dupDep.IsValid && dupDep.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.DuplicateDependency),
            "模块图校验：重复依赖声明被明确拒绝");

        var modA = new ModuleDescriptor("a", "0.1.0", "1.0", new[] { new ModuleDependency("b", "1.0") });
        var modB = new ModuleDescriptor("b", "0.1.0", "1.0", new[] { new ModuleDependency("a", "1.0") });
        var cycle = ModuleGraphValidator.ValidateAndOrder(
            new[] { modA, modB },
            new Dictionary<string, bool> { ["a"] = true, ["b"] = true });
        ctx.AssertTrue(
            !cycle.IsValid && cycle.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.CircularDependency),
            "模块图校验：循环依赖被明确拒绝");

        var missingDep = ModuleGraphValidator.ValidateAndOrder(
            new[] { extBeta },
            new Dictionary<string, bool> { ["ext-beta"] = true });
        ctx.AssertTrue(
            !missingDep.IsValid && missingDep.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.MissingRequiredDependency),
            "模块图校验：缺失必需依赖被明确拒绝");

        var extNeedsV2 = new ModuleDescriptor(
            "ext-beta",
            "0.2.0",
            "1.0",
            dependencies: new[] { new ModuleDependency("core-alpha", "2.0", required: true) });
        var verMismatch = ModuleGraphValidator.ValidateAndOrder(
            new[] { coreAlpha, extNeedsV2 },
            new Dictionary<string, bool> { ["core-alpha"] = true, ["ext-beta"] = true });
        ctx.AssertTrue(
            !verMismatch.IsValid && verMismatch.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.IncompatibleContractVersion),
            "模块图校验：跨主版本契约不兼容被明确拒绝");

        var unknownCfg = ModuleGraphValidator.ValidateAndOrder(
            new[] { coreAlpha },
            new Dictionary<string, bool> { ["core-alpha"] = true, ["typo-mod"] = true });
        ctx.AssertTrue(
            !unknownCfg.IsValid && unknownCfg.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.UnknownConfiguredModule),
            "模块图校验：配置中未知/拼错的模块名被明确拒绝");

        // ADR-009 新增：能力声明越界命名空间与重复能力校验
        var crossNsMod = new ModuleDescriptor(
            "ext-beta",
            "0.1.0",
            "1.0",
            declaredCapabilities: new[]
            {
                new CapabilityDeclaration("core-alpha.read", true, true),
                new CapabilityDeclaration("system.diagnostics.read", true, false)
            });
        var crossNsResult = ModuleGraphValidator.ValidateAndOrder(
            new[] { coreAlpha, crossNsMod },
            new Dictionary<string, bool> { ["core-alpha"] = true, ["ext-beta"] = true });
        ctx.AssertTrue(
            !crossNsResult.IsValid
            && crossNsResult.Errors.Count(e => e.Code == ModuleGraphValidationErrorCode.InvalidCapabilityNamespace) == 2,
            "模块图校验：拦截模块声明他模块命名空间或 system.* 能力");

        var dupCapMod = new ModuleDescriptor(
            "ext-beta",
            "0.1.0",
            "1.0",
            declaredCapabilities: new[]
            {
                new CapabilityDeclaration("ext-beta.view", true, true),
                new CapabilityDeclaration("ext-beta.view", true, true)
            });
        var dupCapResult = ModuleGraphValidator.ValidateAndOrder(
            new[] { dupCapMod },
            new Dictionary<string, bool> { ["ext-beta"] = true });
        ctx.AssertTrue(
            !dupCapResult.IsValid
            && dupCapResult.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.DuplicateDeclaredCapability),
            "模块图校验：拦截模块重复声明同一能力");
    }

    private static T Deserialize<T>(string dir, string fileName, JsonSerializerOptions opts)
    {
        var path = Path.Combine(dir, fileName);
        var json = File.ReadAllText(path);
        return JsonSerializer.Deserialize<T>(json, opts)
               ?? throw new InvalidOperationException($"Failed to deserialize contract fixture: {fileName}");
    }

    private static void AssertJsonRejected<T>(VerifierContext ctx, string json, JsonSerializerOptions opts, string description)
    {
        var rejected = false;
        try
        {
            _ = JsonSerializer.Deserialize<T>(json, opts);
        }
        catch (JsonException)
        {
            rejected = true;
        }

        ctx.AssertTrue(rejected, description);
    }

    private static void AssertCatalogThrows(VerifierContext ctx, IEnumerable<ModuleDescriptor> descriptors, string description)
    {
        var thrown = false;
        try
        {
            _ = TrustedCapabilityCatalog.BuildFromEnabledDescriptors(descriptors);
        }
        catch (CapabilityCatalogException)
        {
            thrown = true;
        }

        ctx.AssertTrue(thrown, description);
    }

    private sealed class StubModuleDescriptorProvider(ModuleDescriptor descriptor) : IOwnCoreModuleDescriptorProvider
    {
        public ModuleDescriptor Descriptor { get; } = descriptor;
    }
}
