using System.Reflection;
using System.Text.Json;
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
        Console.WriteLine("=== Suite: contracts (严格零漂移合成样例 + 不可变上下文 + 主体强绑定授权 + 模块图校验) ===");

        VerifySharedFixtures(ctx);
        VerifyAccessContextImmutabilityAndNarrowing(ctx);
        VerifySelectionAndAuthorizationSeparation(ctx);
        VerifyModuleDependencyGraph(ctx);
    }

    private static void VerifySharedFixtures(VerifierContext ctx)
    {
        var contractsDir = Path.Combine(ctx.RepoRoot, "docs", "contracts");
        // 开启严格反序列化：大小写敏感 + 严禁未映射字段静默丢弃
        var jsonOpts = new JsonSerializerOptions
        {
            PropertyNameCaseInsensitive = false,
            UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
        };

        var createReq = Deserialize<CreateMemoryEntryRequest>(contractsDir, "memory-entry-create-request.valid.json", jsonOpts);
        ctx.AssertEqual(2, createReq.Blocks.Count, "合成样例：新建请求包含 2 个段落块");
        ctx.AssertTrue(
            createReq.Blocks.All(b => ClientTempBlockId.TryParse(b.ClientTempId, out _)),
            "合成样例：新建请求全部 clientTempId 符合正式 tmp_<32hex> 格式（零缩写占位符）");

        var createRes = Deserialize<CreateMemoryEntryResponse>(contractsDir, "memory-entry-create-response.valid.json", jsonOpts);
        ctx.AssertTrue(IdentifierFormat.IsValidPrefixedHex(createRes.EntryId, IdentifierFormat.MemoryEntryPrefix),
            "合成样例：entryId 符合正式 mem_<32hex> 格式");
        ctx.AssertEqual(1L, createRes.Revision, "合成样例：初始修订号为 1");
        ctx.AssertEqual(2, createRes.BlockIdMappings.Count, "合成样例：返回 2 条 clientTempId -> blk_ 映射");
        ctx.AssertTrue(createRes.Blocks.All(b => BlockId.TryParse(b.BlockId, out _)),
            "合成样例：全部权威 blockId 符合正式 blk_<32hex> 格式");

        var canonical = Deserialize<CanonicalMemoryEntryDto>(contractsDir, "memory-entry-canonical.v1.json", jsonOpts);
        ctx.AssertEqual(1, canonical.SchemaVersion, "合成样例：Canonical JSON 携带独立 schemaVersion=1");
        ctx.AssertTrue(!string.IsNullOrWhiteSpace(canonical.ServerProvenance.CorrelationId),
            "合成样例：Canonical JSON 区分服务端 serverProvenance 与客户端 clientOrigin");

        var conflict = Deserialize<RevisionConflictResponse>(contractsDir, "memory-entry-update-conflict.409.json", jsonOpts);
        ctx.AssertEqual("REVISION_CONFLICT", conflict.ErrorCode, "合成样例：过期修订冲突返回 REVISION_CONFLICT");
        ctx.AssertTrue(conflict.CurrentRevision > conflict.ExpectedRevision, "合成样例：conflict 中 currentRevision > expectedRevision");

        var previewReq = Deserialize<CreateBlogPreviewRequest>(contractsDir, "blog-preview-create-request.valid.json", jsonOpts);
        ctx.AssertEqual(1, previewReq.SelectedBlockIds.Count, "合成样例：预览请求明确选择 1 个块");
        ctx.AssertTrue(BlockId.TryParse(previewReq.SelectedBlockIds[0], out _), "合成样例：预览请求 selectedBlockId 符合正式 blk_ 格式");

        var previewRes = Deserialize<CreateBlogPreviewResponse>(contractsDir, "blog-preview-create-response.valid.json", jsonOpts);
        ctx.AssertTrue(PreviewId.TryParse(previewRes.PreviewId, out _),
            "合成样例：私有预览 previewId 使用 prv_<32hex>（非 pub_）");
        ctx.AssertTrue(previewRes.PreviewUrl.StartsWith("/api/blog/previews/prv_", StringComparison.Ordinal),
            "合成样例：私有预览 URL 位于鉴权 /api/blog/previews/ 路径下，非 public/");
        ctx.AssertEqual(1, previewRes.ApprovedBlocks.Count,
            "合成样例：统一预览 POST 响应同时包含元数据与 1 个获准块 approvedBlocks");
        var serializedPreview = JsonSerializer.Serialize(previewRes);
        ctx.AssertTrue(serializedPreview.Contains("PUBLIC-EXAMPLE", StringComparison.Ordinal)
                       && !serializedPreview.Contains("PRIVATE-CANARY", StringComparison.Ordinal),
            "合成样例：预览响应含获准块内容且不含未选块内容");

        var stale = Deserialize<RevisionConflictResponse>(contractsDir, "blog-preview-stale-revision.409.json", jsonOpts);
        ctx.AssertEqual("SOURCE_REVISION_STALE", stale.ErrorCode, "合成样例：预览过期修订明确拒绝 SOURCE_REVISION_STALE");

        var dupErr = Deserialize<ProjectionErrorResponse>(contractsDir, "memory-projection-reject-duplicate-block.422.json", jsonOpts);
        ctx.AssertEqual("DUPLICATE_BLOCK_ID", dupErr.ErrorCode, "合成样例：重复 BlockId 统一拒绝 DUPLICATE_BLOCK_ID");

        var scopeErr = Deserialize<ProjectionErrorResponse>(contractsDir, "memory-projection-reject-unauthorized-block.403.json", jsonOpts);
        ctx.AssertEqual("BLOCK_OUT_OF_AUTHORIZED_SCOPE", scopeErr.ErrorCode, "合成样例：受限主体越界块拒绝 BLOCK_OUT_OF_AUTHORIZED_SCOPE");
    }

    private static void VerifyAccessContextImmutabilityAndNarrowing(VerifierContext ctx)
    {
        ctx.AssertTrue(
            typeof(AccessContext).GetConstructors(BindingFlags.Public | BindingFlags.Instance).Length == 0,
            "AccessContext 无公开构造器，业务模块无法自行伪造身份");

        var entryA = IdentifierFormat.NewMemoryEntryId();
        var entryB = IdentifierFormat.NewMemoryEntryId();

        var mutableCaps = new List<string> { OwnCoreCapabilities.MemoryProjectionRead, OwnCoreCapabilities.BlogPreviewCreate };
        var ownerCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal("owner:primary", PrincipalKind.Owner),
            "host",
            mutableCaps,
            ResourceScope.AllOwned,
            new ServerProvenance("http-web", "OwnCoreCookie", "corr_test"));

        mutableCaps.Add(OwnCoreCapabilities.MemoryWrite);
        ctx.AssertTrue(!ownerCtx.HasCapability(OwnCoreCapabilities.MemoryWrite),
            "AccessContext 防御性冻结：修改调用方原集合不影响已构造权限");

        var narrowed = HostAccessContextBridge.NarrowForDownstream(
            ownerCtx,
            "host-orchestrator",
            new[] { OwnCoreCapabilities.MemoryProjectionRead, OwnCoreCapabilities.MemoryWrite },
            new ResourceScope(new[] { entryA.Value }, allowAllOwnedByPrincipal: false));

        ctx.AssertEqual(PrincipalKind.Owner, narrowed.Principal.Kind, "单调收窄保留原始 Principal");
        ctx.AssertTrue(narrowed.HasCapability(OwnCoreCapabilities.MemoryProjectionRead), "单调收窄保留交集能力");
        ctx.AssertTrue(!narrowed.HasCapability(OwnCoreCapabilities.MemoryWrite), "单调收窄绝不可通过请求扩大能力");
        ctx.AssertTrue(!narrowed.HasCapability(OwnCoreCapabilities.BlogPreviewCreate), "单调收窄移除非目标能力");
        ctx.AssertTrue(narrowed.AllowsResource(entryA.Value) && !narrowed.AllowsResource(entryB.Value),
            "单调收窄将资源范围限定在指定 entryA");

        var reExpanded = HostAccessContextBridge.NarrowForDownstream(
            narrowed,
            "blog",
            new[] { OwnCoreCapabilities.MemoryProjectionRead },
            ResourceScope.AllOwned);
        ctx.AssertTrue(!reExpanded.AllowsResource(entryB.Value), "二次收窄绝不可重新扩大资源范围");
    }

    private static void VerifySelectionAndAuthorizationSeparation(VerifierContext ctx)
    {
        var entryId = new ResourceId("mem_019b3c4d5e6f7a8b9c0d1e2f3a4b5c6d");
        var rev1 = new ContentRevision(1);
        var rev2 = new ContentRevision(2);
        var blk1 = new BlockId("blk_11111111222243338444555555555551");
        var blk2 = new BlockId("blk_11111111222243338444555555555552");

        // 1. 统一拒绝空选择、默认修订 0、非法格式、重复 BlockId
        var emptyOk = MemorySelectionScope.TryCreate(entryId, rev1, Array.Empty<string>(), "blog.preview", true, out _, out var emptyReason, out _);
        ctx.AssertTrue(!emptyOk && emptyReason == ProjectionRejectReason.EmptySelection,
            "选段契约：空选择默认 Fail-Closed 拒绝");

        var defaultRevOk = MemorySelectionScope.TryCreate(entryId, default, new[] { blk1.Value }, "blog.preview", true, out _, out var defRevReason, out _);
        ctx.AssertTrue(!defaultRevOk && defRevReason == ProjectionRejectReason.RevisionNotFound,
            "选段契约：默认结构体 ContentRevision(0) 被明确拒绝");

        var dupOk = MemorySelectionScope.TryCreate(entryId, rev1, new[] { blk1.Value, blk1.Value }, "blog.preview", true, out _, out var dupReason, out var dupOffender);
        ctx.AssertTrue(!dupOk && dupReason == ProjectionRejectReason.DuplicateBlockSelection && dupOffender == blk1.Value,
            "选段契约：重复 BlockId 统一明确拒绝，绝不静默去重");

        var badFmtOk = MemorySelectionScope.TryCreate(entryId, rev1, new[] { "blk_short" }, "blog.preview", true, out _, out var badReason, out _);
        ctx.AssertTrue(!badFmtOk && badReason == ProjectionRejectReason.InvalidBlockIdentifier,
            "选段契约：非法缩略 BlockId 被明确拒绝");

        // 默认 BlockId 拒绝校验
        var defaultBlkRejected = false;
        try
        {
            _ = MemoryAuthorizedBlockScope.ForRestrictedPrincipalGrant("agent:reader", entryId, rev1, new[] { default(BlockId) });
        }
        catch (ArgumentException)
        {
            defaultBlkRejected = true;
        }
        ctx.AssertTrue(defaultBlkRejected, "授权范围契约：默认结构体 BlockId(null) 被明确拒绝");

        // 2. Owner 主动操作 vs 受限主体服务端独立授权范围（含 PrincipalId 强绑定防错配）
        var validSingleOk = MemorySelectionScope.TryCreate(entryId, rev1, new[] { blk1.Value }, "blog.preview", true, out var selOne, out _, out _);
        var validBothOk = MemorySelectionScope.TryCreate(entryId, rev1, new[] { blk1.Value, blk2.Value }, "blog.preview", true, out var selBoth, out _, out _);
        var validRev2Ok = MemorySelectionScope.TryCreate(entryId, rev2, new[] { blk1.Value }, "blog.preview", true, out var selRev2, out _, out _);
        ctx.AssertTrue(validSingleOk && validBothOk && validRev2Ok && selOne is not null && selBoth is not null && selRev2 is not null,
            "选段契约：合法请求选择范围构造成功");

        var ownerProjectionCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal("owner:primary", PrincipalKind.Owner),
            "host-orchestrator",
            new[] { OwnCoreCapabilities.MemoryProjectionRead },
            new ResourceScope(new[] { entryId.Value }, allowAllOwnedByPrincipal: false),
            new ServerProvenance("http-web", "OwnCoreCookie", "corr_owner"));

        var ownerEval = MemoryProjectionPolicy.Evaluate(
            ownerProjectionCtx,
            selOne!,
            MemoryAuthorizedBlockScope.ForOwnerProactiveOperation("owner:primary", entryId));
        ctx.AssertTrue(ownerEval.IsAuthorized, "授权策略：Owner 主动操作在其有效权限内选段通过");

        var restrictedCtx = HostAccessContextBridge.CreateAuthenticated(
            new Principal("agent:reader-a", PrincipalKind.RestrictedTest),
            "host-orchestrator",
            new[] { OwnCoreCapabilities.MemoryProjectionRead },
            new ResourceScope(new[] { entryId.Value }, allowAllOwnedByPrincipal: false),
            new ServerProvenance("http-api", "RestrictedTestToken", "corr_agent"));

        var serverGrantForA = MemoryAuthorizedBlockScope.ForRestrictedPrincipalGrant("agent:reader-a", entryId, rev1, new[] { blk1 });
        var serverGrantForB = MemoryAuthorizedBlockScope.ForRestrictedPrincipalGrant("agent:reader-b", entryId, rev1, new[] { blk1 });

        var restrictedOwnAttempt = MemoryProjectionPolicy.Evaluate(
            restrictedCtx, selOne!, MemoryAuthorizedBlockScope.ForOwnerProactiveOperation("agent:reader-a", entryId));
        ctx.AssertTrue(!restrictedOwnAttempt.IsAuthorized && restrictedOwnAttempt.RejectReason == ProjectionRejectReason.Unauthorized,
            "授权策略：受限主体严禁冒用 Owner 主动操作范围");

        var crossPrincipalGrant = MemoryProjectionPolicy.Evaluate(restrictedCtx, selOne!, serverGrantForB);
        ctx.AssertTrue(!crossPrincipalGrant.IsAuthorized && crossPrincipalGrant.RejectReason == ProjectionRejectReason.Unauthorized,
            "授权策略：授予其他 PrincipalId 的 Grant 被严格拒绝（防止受限主体间 Grant 错配）");

        var restrictedWithinGrant = MemoryProjectionPolicy.Evaluate(restrictedCtx, selOne!, serverGrantForA);
        ctx.AssertTrue(restrictedWithinGrant.IsAuthorized, "授权策略：受限主体在服务端授权块范围内选择通过");

        var restrictedExceedBlock = MemoryProjectionPolicy.Evaluate(restrictedCtx, selBoth!, serverGrantForA);
        ctx.AssertTrue(
            !restrictedExceedBlock.IsAuthorized
            && restrictedExceedBlock.RejectReason == ProjectionRejectReason.BlockOutOfAuthorizedScope
            && restrictedExceedBlock.UnauthorizedBlockIds.Contains(blk2.Value),
            "授权策略：受限主体申请加入未授权块被明确拒绝，请求不能自行扩大授权上限");

        var restrictedWrongRev = MemoryProjectionPolicy.Evaluate(restrictedCtx, selRev2!, serverGrantForA);
        ctx.AssertTrue(
            !restrictedWrongRev.IsAuthorized && restrictedWrongRev.RejectReason == ProjectionRejectReason.BlockOutOfAuthorizedScope,
            "授权策略：受限主体替换未授权修订号被明确拒绝");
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

        var memory = new ModuleDescriptor("memory", "0.1.0", "1.0", declaredFeatures: new[] { "memory.core" });
        var blog = new ModuleDescriptor(
            "blog",
            "0.1.0",
            "1.0",
            dependencies: new[] { new ModuleDependency("memory", "1.0", required: true) },
            declaredFeatures: new[] { "blog.preview" });

        var ok = ModuleGraphValidator.ValidateAndOrder(
            new[] { blog, memory },
            new Dictionary<string, bool> { ["memory"] = true, ["blog"] = true });
        ctx.AssertTrue(
            ok.IsValid && ok.EnabledActivationOrder.Select(m => m.ModuleId).SequenceEqual(new[] { "memory", "blog" }),
            "模块图校验：按依赖拓扑序输出 [memory, blog]");

        var blogDisabled = ModuleGraphValidator.ValidateAndOrder(
            new[] { blog, memory },
            new Dictionary<string, bool> { ["memory"] = true, ["blog"] = false });
        ctx.AssertTrue(
            blogDisabled.IsValid
            && blogDisabled.EnabledActivationOrder.Select(m => m.ModuleId).SequenceEqual(new[] { "memory" })
            && blogDisabled.DisabledModules.Select(m => m.ModuleId).SequenceEqual(new[] { "blog" }),
            "模块图校验：禁用 blog 后启用集为 [memory]、禁用集为 [blog]");

        var disabledDep = ModuleGraphValidator.ValidateAndOrder(
            new[] { blog, memory },
            new Dictionary<string, bool> { ["memory"] = false, ["blog"] = true });
        ctx.AssertTrue(
            !disabledDep.IsValid && disabledDep.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.RequiredDependencyDisabled),
            "模块图校验：启用模块依赖已禁用模块被明确拒绝（绝不静默启用）");

        var dup = ModuleGraphValidator.ValidateAndOrder(
            new[] { memory, memory },
            new Dictionary<string, bool> { ["memory"] = true });
        ctx.AssertTrue(
            !dup.IsValid && dup.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.DuplicateModuleId),
            "模块图校验：重复 ModuleId 被明确拒绝");

        var modA = new ModuleDescriptor("a", "0.1.0", "1.0", new[] { new ModuleDependency("b", "1.0") });
        var modB = new ModuleDescriptor("b", "0.1.0", "1.0", new[] { new ModuleDependency("a", "1.0") });
        var cycle = ModuleGraphValidator.ValidateAndOrder(
            new[] { modA, modB },
            new Dictionary<string, bool> { ["a"] = true, ["b"] = true });
        ctx.AssertTrue(
            !cycle.IsValid && cycle.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.CircularDependency),
            "模块图校验：循环依赖被明确拒绝");

        var missingDep = ModuleGraphValidator.ValidateAndOrder(
            new[] { blog },
            new Dictionary<string, bool> { ["blog"] = true });
        ctx.AssertTrue(
            !missingDep.IsValid && missingDep.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.MissingRequiredDependency),
            "模块图校验：缺失必需依赖被明确拒绝");

        // 新增契约版本不兼容、重复依赖项与未知配置模块校验
        var blogNeedsV2 = new ModuleDescriptor(
            "blog",
            "0.2.0",
            "1.0",
            dependencies: new[] { new ModuleDependency("memory", "2.0", required: true) });
        var verMismatch = ModuleGraphValidator.ValidateAndOrder(
            new[] { memory, blogNeedsV2 },
            new Dictionary<string, bool> { ["memory"] = true, ["blog"] = true });
        ctx.AssertTrue(
            !verMismatch.IsValid && verMismatch.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.IncompatibleContractVersion),
            "模块图校验：跨主版本契约不兼容被明确拒绝");

        var unknownCfg = ModuleGraphValidator.ValidateAndOrder(
            new[] { memory },
            new Dictionary<string, bool> { ["memory"] = true, ["typo-mod"] = true });
        ctx.AssertTrue(
            !unknownCfg.IsValid && unknownCfg.Errors.Any(e => e.Code == ModuleGraphValidationErrorCode.UnknownConfiguredModule),
            "模块图校验：配置中未知/拼错的模块名被明确拒绝");
    }

    private static T Deserialize<T>(string dir, string fileName, JsonSerializerOptions opts)
    {
        var path = Path.Combine(dir, fileName);
        var json = File.ReadAllText(path);
        return JsonSerializer.Deserialize<T>(json, opts)
               ?? throw new InvalidOperationException($"Failed to deserialize contract fixture: {fileName}");
    }
}
