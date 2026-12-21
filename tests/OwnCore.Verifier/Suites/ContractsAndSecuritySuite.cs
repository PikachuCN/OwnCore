using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using OwnCore.Core.Modules;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Host.Security;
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
            propReq.Sources.Count == 1
            && SpaceId.TryParse(propReq.Sources[0].SourceSpaceId, out _)
            && propReq.Sources[0].ExcerptShareMode == ExcerptShareMode.OwnerOnly,
            "合成样例：提议来源携带合法 sourceSpaceId 且默认 excerptShareMode 为 owner_only");

        var propRes = Deserialize<CreateMemoryProposalResponse>(contractsDir, "memory-proposal-create-response.valid.json", jsonOpts);
        ctx.AssertTrue(
            ProposalId.TryParse(propRes.ProposalId, out _) && SpaceId.TryParse(propRes.SpaceId, out _),
            "合成样例：提议响应 proposalId (prop_) 与 spaceId (spc_) 符合正式格式");
        ctx.AssertTrue(
            propRes.Status == ProposalStatus.Pending
            && propRes.RiskLevel == ProposalRiskLevel.Normal
            && propRes.ResultingMemoryId is null,
            "合成样例：共享空间默认提议进入 pending 且未直接生成生效记忆");

        // 2. Owner 审核确认请求/响应（来源与审核分离）
        var approveReq = Deserialize<ApproveMemoryProposalRequest>(contractsDir, "memory-proposal-approve-request.valid.json", jsonOpts);
        ctx.AssertTrue(
            approveReq.ChangeKind == RevisionChangeKind.Initial
            && approveReq.DerivationMode == DerivationMode.OwnerStandaloneConclusion
            && approveReq.ExcerptShareMode == ExcerptShareMode.OwnerOnly,
            "合成样例：Owner 审批显式区分结论独立性与原文 owner_only 分享策略");

        var approveRes = Deserialize<ApproveMemoryProposalResponse>(contractsDir, "memory-proposal-approve-response.valid.json", jsonOpts);
        ctx.AssertTrue(
            ProposalId.TryParse(approveRes.ProposalId, out _)
            && MemoryId.TryParse(approveRes.MemoryId, out _)
            && SpaceId.TryParse(approveRes.SpaceId, out _)
            && approveRes.Revision == 1L
            && approveRes.VerificationState == VerificationState.OwnerConfirmed,
            "合成样例：审批通过响应签发权威 mem_、revision=1 与 owner_confirmed 验证态");

        // 3. 受限召回请求与受限来源脱敏响应
        var recallReq = Deserialize<MemoryRecallRequest>(contractsDir, "memory-recall-request.valid.json", jsonOpts);
        ctx.AssertTrue(
            recallReq.SpaceIds is { Count: 1 } && SpaceId.TryParse(recallReq.SpaceIds[0], out _),
            "合成样例：显式召回请求 spaceIds 含合法 spc_<32hex>");

        var recallRes = Deserialize<MemoryRecallResponse>(contractsDir, "memory-recall-response.restricted-source.valid.json", jsonOpts);
        ctx.AssertEqual(1, recallRes.TotalCount, "合成样例：受限召回返回 1 条有效结论");
        var recallItem = recallRes.Items[0];
        ctx.AssertTrue(
            MemoryId.TryParse(recallItem.MemoryId, out _)
            && SpaceId.TryParse(recallItem.SpaceId, out _)
            && recallItem.Revision == 1L
            && recallItem.HasScheduledUpdate
            && recallItem.VerificationState == VerificationState.OwnerConfirmed,
            "合成样例：召回条目含合法 mem_/spc_、V1 生效与未来计划标记 hasScheduledUpdate=true");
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

        // 7. R7-01 审批正反用例、合法可省略字段与严格 snake_case 反序列化守卫
        // 7a. 审批两种合法派生方式 + 缺省 excerptShareMode 仅允许保守回落 owner_only
        var approveSourceBound = JsonSerializer.Deserialize<ApproveMemoryProposalRequest>(
            """{"changeKind":"fact_change","derivationMode":"source_bound_derivation","excerptShareMode":"owner_only","reviewNote":"受源权限约束"}""",
            jsonOpts);
        ctx.AssertTrue(
            approveSourceBound is not null
            && approveSourceBound.ChangeKind == RevisionChangeKind.FactChange
            && approveSourceBound.DerivationMode == DerivationMode.SourceBoundDerivation
            && approveSourceBound.ExcerptShareMode == ExcerptShareMode.OwnerOnly,
            "R7-01 正向：审批显式传入 source_bound_derivation 正确解析");

        var approveDefaultShare = JsonSerializer.Deserialize<ApproveMemoryProposalRequest>(
            """{"changeKind":"initial","derivationMode":"owner_standalone_conclusion"}""",
            jsonOpts);
        ctx.AssertTrue(
            approveDefaultShare is not null
            && approveDefaultShare.ChangeKind == RevisionChangeKind.Initial
            && approveDefaultShare.DerivationMode == DerivationMode.OwnerStandaloneConclusion
            && approveDefaultShare.ExcerptShareMode == ExcerptShareMode.OwnerOnly
            && approveDefaultShare.EditedStatement is null,
            "R7-01 正向：审批提供必选 changeKind/derivationMode 并省略 excerptShareMode 时唯一保守回落为 owner_only");

        // 7b. 合法可省略字段（特别是泛搜省略 spaceIds 与来源省略 excerptShareMode）
        var panRecallMinimal = JsonSerializer.Deserialize<MemoryRecallRequest>("""{"query":"周二"}""", jsonOpts);
        var panRecallEmptyObj = JsonSerializer.Deserialize<MemoryRecallRequest>("""{}""", jsonOpts);
        ctx.AssertTrue(
            panRecallMinimal is { Query: "周二", SpaceIds: null, OnlyOwnerConfirmed: false, IncludeSourceRefs: false, Limit: 20 }
            && panRecallEmptyObj is { Query: null, SpaceIds: null, Limit: 20 },
            "R7-01 兼容性正向：MemoryRecallRequest 合法支持省略 spaceIds 发起泛搜");

        var sourceDefaultShare = JsonSerializer.Deserialize<ProposalSourceInputDto>(
            """{"sourceSpaceId":"spc_019c000000007000800000000000a001","sourceKind":"synthetic_message"}""",
            jsonOpts);
        ctx.AssertTrue(
            sourceDefaultShare is not null && sourceDefaultShare.ExcerptShareMode == ExcerptShareMode.OwnerOnly,
            "R7-01 兼容性正向：ProposalSourceInputDto 省略 excerptShareMode 时唯一保守回落为 owner_only");

        // 7c. R7-01 审批负向：缺必选字段、空对象、null、非契约拼写（PascalCase/camelCase/大写/短横线）、数字枚举、未知字段全部拒绝
        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"expectedLatestRevision":null,"changeKind":"initial","editedStatement":"修改正文","excerptShareMode":"owner_only","reviewNote":"缺 derivationMode"}""",
            jsonOpts,
            "R7-01 负向：审批缺失 derivationMode 被拒绝（绝不以枚举零值代替主人决定）");

        // 直接从正式样例 JSON 节点删除 derivationMode 复现复审场景（确保 JsonNode.Deserialize 同口径 Fail-Closed）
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

        AssertJsonRejected<CreateMemoryProposalRequest>(
            ctx,
            """{}""",
            jsonOpts,
            "R7-01 负向：提议请求空对象 {} 因缺少必选字段被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"derivationMode":"source_bound_derivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：审批缺失 changeKind 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{}""",
            jsonOpts,
            "R7-01 负向：审批空对象 {} 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":null,"excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：审批 derivationMode=null 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":null,"derivationMode":"source_bound_derivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：审批 changeKind=null 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":"source_bound_derivation","excerptShareMode":null}""",
            jsonOpts,
            "R7-01 负向：审批 excerptShareMode=null 被拒绝");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":"OwnerStandaloneConclusion","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 PascalCase 枚举值 'OwnerStandaloneConclusion'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"Initial","derivationMode":"source_bound_derivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 PascalCase 枚举值 'Initial'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":"sourceBoundDerivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 camelCase 枚举值 'sourceBoundDerivation'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":"OWNER_STANDALONE_CONCLUSION","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝全大写枚举值 'OWNER_STANDALONE_CONCLUSION'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":"source-bound-derivation","excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 kebab-case 枚举值 'source-bound-derivation'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":"owner_standalone_conclusion","excerptShareMode":"OwnerOnly"}""",
            jsonOpts,
            "R7-01 负向：精确 snake_case 策略拒绝 PascalCase 分享模式 'OwnerOnly'");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":2,"excerptShareMode":"owner_only"}""",
            jsonOpts,
            "R7-01 负向：审批拒绝数字枚举 derivationMode=2");

        AssertJsonRejected<ApproveMemoryProposalRequest>(
            ctx,
            """{"changeKind":"initial","derivationMode":"source_bound_derivation","unknownField":true}""",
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
        var prop = ProposalId.NewId();
        var src = SourceRefId.NewId();
        var gnt = SpaceGrantId.NewId();
        var prg = PurgeLedgerEntryId.NewId();

        ctx.AssertTrue(
            mem.IsValid && spc.IsValid && prop.IsValid && src.IsValid && gnt.IsValid && prg.IsValid
            && MemoryId.TryParse(mem.Value, out _)
            && SpaceId.TryParse(spc.Value, out _)
            && ProposalId.TryParse(prop.Value, out _)
            && SourceRefId.TryParse(src.Value, out _)
            && SpaceGrantId.TryParse(gnt.Value, out _)
            && PurgeLedgerEntryId.TryParse(prg.Value, out _),
            "强类型 ID 正向：mem_/spc_/prop_/src_/gnt_/prg_ 生成与解析全部通过 32 位小写十六进制校验");

        // 负向：错前缀、大写、短串、已退役前缀、default 结构体全部拒绝
        ctx.AssertTrue(
            !MemoryId.TryParse(spc.Value, out _)
            && !SpaceId.TryParse(mem.Value, out _)
            && !MemoryId.TryParse("mem_" + new string('A', 32), out _)
            && !MemoryId.TryParse("mem_short", out _)
            && !SpaceId.TryParse("prv_22222222333344448555666666666661", out _)
            && !SourceRefId.TryParse("blk_11111111222243338444555555555551", out _)
            && !default(MemoryId).IsValid
            && !default(SpaceId).IsValid
            && !default(ProposalId).IsValid
            && !default(SourceRefId).IsValid
            && !default(SpaceGrantId).IsValid
            && !default(PurgeLedgerEntryId).IsValid,
            "强类型 ID 负向：错前缀、大写十六进制、短串、已退役 prv_/blk_ 及 default 结构体均被严格拒绝");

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
            && RevisionChangeKind.Correction.IsContentBearing()
            && RevisionChangeKind.Rollback.IsContentBearing(),
            "修订语义守卫：区分纯控制事件 cancel_scheduled、未定义枚举值与内容承载修订");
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
            new ResourceScope(new[] { spcA.Value }, allowAllOwnedByPrincipal: false));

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

        // Agent A 凭据仅含 memory.read + memory.propose（不含 memory.history.read 与 memory.source.read）
        var agentACtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentAId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose },
            ResourceScope.AllOwned,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_a"));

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
            ResourceScope.AllOwned,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_b"));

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
            new ResourceScope(new[] { mem1.Value }, allowAllOwnedByPrincipal: false));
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
            new ResourceScope(new[] { spcX.Value }, allowAllOwnedByPrincipal: false));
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

        // R7-02 组 3：空授权 Agent 泛搜 -> 明确标记 ExplicitSet([]) 且 HasNoAuthorizedSpaces=true
        const string agentZeroId = "agt_019c0000000070008000000000000009";
        var agentZeroCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentZeroId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.Read },
            ResourceScope.AllOwned,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_zero"));
        var agentZeroGrant = MemorySpaceAuthorizationScope.ForPrincipalGrants(agentZeroId, Array.Empty<MemorySpacePermission>());
        var agentZeroWildcard = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(agentZeroCtx, MemoryAccessOperation.Recall, wildcardScope!, agentZeroGrant);
        ctx.AssertTrue(
            agentZeroWildcard.IsAuthorized
            && agentZeroWildcard.SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet
            && agentZeroWildcard.EffectiveAuthorizedSpaceIds.IsEmpty
            && agentZeroWildcard.HasNoAuthorizedSpaces,
            "R7-02 组 3a（零授权 Agent 泛搜）：明确标记 ExplicitSet([]) 且 HasNoAuthorizedSpaces=true，绝不与 AllOwned 混淆");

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
            ResourceScope.AllOwned,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_b2"));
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
            ResourceScope.AllOwned,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_noread"));
        var agentSourceCapOnlyCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal(agentBId, PrincipalKind.Agent),
            "memory",
            new[] { MemoryCapabilities.SourceRead },
            ResourceScope.AllOwned,
            new ServerProvenance("http-api", "AgentBearer", "corr_agent_srconly"));

        ctx.AssertTrue(
            MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentWithReadAndSourceCtx, spcX, spcX, ExcerptShareMode.SourceSpaceMembers, SourceStatus.Active, agentSourceOnlyGrant) == SourceAvailability.Restricted
            && MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentWithReadAndSourceCtx, spcX, spcX, ExcerptShareMode.TargetSpaceMembers, SourceStatus.Active, agentSourceOnlyGrant) == SourceAvailability.Restricted
            && MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(agentSourceCapOnlyCtx, spcX, spcX, ExcerptShareMode.SourceSpaceMembers, SourceStatus.Active, agentBGrant) == SourceAvailability.Restricted,
            "摘录前置守卫：目标空间缺 can_read 或上下文缺 memory.read 时即使具备读源权限也返回 Restricted");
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
}
