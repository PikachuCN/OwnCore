using System.Data;
using System.Text.Json;
using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// SQLite 查询列名常量、参数拼装与只读行映射辅助（无连接状态、无写入逻辑）。
/// </summary>
internal static class SqliteMemoryRecordMappers
{
    public const string SelectItemColumnsV1 =
        "SELECT memory_id, space_id, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality, derivation_mode, recall_enabled, lifecycle_status, invalidation_reason, expires_at_utc, created_at_utc, created_by_principal_id";

    public const string SelectItemColumnsV2 =
        SelectItemColumnsV1 + ", folder_id";

    public const string SelectItemColumns =
        SelectItemColumnsV2 + ", closed_at_utc";

    public const string SelectSpaceColumnsV3 =
        "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc";

    public const string SelectSpaceColumns =
        SelectSpaceColumnsV3 + ", icon_key";

    public const string SelectFolderColumnsV3 =
        "SELECT folder_id, space_id, parent_folder_id, display_name, normalized_name, sort_order, revision, created_at_utc, updated_at_utc, created_by_principal_id";

    public const string SelectFolderColumns =
        SelectFolderColumnsV3 + ", icon_key";

    public const string SelectFolderAuditLogColumns =
        "SELECT audit_id, correlation_id, occurred_at_utc, actor_principal_id, space_id, action_kind, target_id, from_folder_id, to_folder_id, target_revision";

    public const string SelectRevisionColumnsV2 =
        "SELECT memory_id, revision, base_revision, change_kind, supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision, statement, details, reason, verification_state, origin_kind, tool_evidence_ref, valid_from_raw, valid_from_precision, valid_from_bound_utc, valid_to_raw, valid_to_precision, valid_to_bound_utc, recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json";

    public const string SelectRevisionColumns =
        SelectRevisionColumnsV2 + ", display_title";

    public const string SelectSourceRefColumns =
        "SELECT source_id, source_space_id, source_kind, locator_redacted_label, locator_uri, excerpt, captured_at_utc, status, created_by_principal_id";

    public const string SelectSourceLinkColumns =
        "SELECT link_id, source_id, target_space_id, memory_id, revision, proposal_id, excerpt_share_mode, derivation_mode, share_approved_by_principal_id, share_approved_at_utc";

    public const string SelectProposalColumnsV2 =
        "SELECT proposal_id, proposal_version, space_id, target_memory_id, base_revision, proposal_kind, status, risk_level, conflict_reason, conflict_group_key, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, expires_at_utc, fact_key, fact_cardinality, statement, details, origin_kind, tool_evidence_ref, proposed_valid_from_raw, proposed_valid_from_precision, proposed_valid_to_raw, proposed_valid_to_precision, requires_expanded_review, mandatory_expand_reasons_json, submitted_by_principal_id, submitted_at_utc, reviewed_by_principal_id, reviewed_at_utc, review_note, resulting_memory_id, resulting_revision, server_provenance_json, client_origin_json";

    public const string SelectProposalColumns =
        SelectProposalColumnsV2 + ", display_title";

    public static (string? Sql, IReadOnlyList<SqlParam> Params) BuildListItemsQuery(
        IReadOnlyCollection<string>? spaceIds,
        bool includeNonActive)
    {
        if (spaceIds is not null && spaceIds.Count == 0)
        {
            return (null, Array.Empty<SqlParam>());
        }

        var clauses = new List<string> { includeNonActive ? "lifecycle_status != 'purged'" : "lifecycle_status = 'active'" };
        var parameters = new List<SqlParam>();
        if (spaceIds is not null)
        {
            var (inClause, inParams) = BuildInParams("sp", spaceIds);
            clauses.Add($"space_id IN ({inClause})");
            parameters.AddRange(inParams);
        }

        return (SelectItemColumns + " FROM memory_items WHERE " + string.Join(" AND ", clauses) + " ORDER BY created_at_utc ASC, memory_id ASC;", parameters);
    }

    public static (string Sql, IReadOnlyList<SqlParam> Params) BuildRecallLogsQuery(
        string? principalId,
        string? memoryId,
        string? correlationId,
        int limit)
    {
        var clauses = new List<string>();
        var parameters = new List<SqlParam>();
        if (!string.IsNullOrWhiteSpace(principalId))
        {
            clauses.Add("principal_id = @pid");
            parameters.Add(new SqlParam("@pid", principalId));
        }

        if (!string.IsNullOrWhiteSpace(memoryId))
        {
            clauses.Add("memory_id = @mid");
            parameters.Add(new SqlParam("@mid", memoryId));
        }

        if (!string.IsNullOrWhiteSpace(correlationId))
        {
            clauses.Add("correlation_id = @cid");
            parameters.Add(new SqlParam("@cid", correlationId));
        }

        parameters.Add(new SqlParam("@lim", Math.Clamp(limit, 1, 500)));
        var where = clauses.Count > 0 ? " WHERE " + string.Join(" AND ", clauses) : string.Empty;
        return (
            "SELECT log_id, correlation_id, called_at_utc, principal_id, principal_kind, credential_id, space_id, memory_id, revision, projection_kind, delivery_outcome, traceability_level FROM memory_recall_logs"
            + where + " ORDER BY called_at_utc DESC, log_id DESC LIMIT @lim;",
            parameters);
    }

    public static (string InClause, List<SqlParam> Params) BuildInParams(string prefix, IReadOnlyCollection<string> values)
    {
        var names = new List<string>(values.Count);
        var parameters = new List<SqlParam>(values.Count);
        var idx = 0;
        foreach (var v in values)
        {
            var name = $"@{prefix}{idx++}";
            names.Add(name);
            parameters.Add(new SqlParam(name, v));
        }

        return (string.Join(", ", names), parameters);
    }

    public static MemorySpaceRecord MapSpace(IDataRecord r) => new(
        SpaceId: r.GetString(0),
        SpaceKind: MemoryWireHelpers.ParseWire<MemorySpaceKind>(r.GetString(1)),
        SharedAudienceMode: MemoryWireHelpers.ParseWire<SharedAudienceMode>(r.GetString(2)),
        OwnerPrincipalId: r.IsDBNull(3) ? null : r.GetString(3),
        DisplayName: r.GetString(4),
        WritePolicy: MemoryWireHelpers.ParseWire<SpaceWritePolicy>(r.GetString(5)),
        SensitivityLevel: r.GetString(6),
        IsArchived: r.GetInt64(7) != 0,
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(8)),
        UpdatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(9)),
        IconKey: r.FieldCount > 10 && !r.IsDBNull(10)
            ? MemoryFolderIconCatalog.NormalizeReadIconKeyOrNull(r.GetString(10))
            : null);

    public static SpaceGrantRecord MapGrant(IDataRecord r) => new(
        GrantId: r.GetString(0),
        SpaceId: r.GetString(1),
        PrincipalId: r.GetString(2),
        AccessEffect: MemoryWireHelpers.ParseWire<SpaceGrantEffect>(r.GetString(3)),
        CanRead: r.GetInt64(4) != 0,
        CanPropose: r.GetInt64(5) != 0,
        CanReadHistory: r.GetInt64(6) != 0,
        CanReadSource: r.GetInt64(7) != 0,
        CanExport: r.GetInt64(8) != 0,
        GrantedByPrincipalId: r.GetString(9),
        GrantedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(10)),
        RevokedAtUtc: r.IsDBNull(11) ? null : MemoryWireHelpers.ParseUtc(r.GetString(11)));

    public static FactKeyPolicyRecord MapFactKeyPolicy(IDataRecord r) => new(
        SpaceId: r.GetString(0),
        SubjectKind: MemoryWireHelpers.ParseWire<MemorySubjectKind>(r.GetString(1)),
        SubjectKey: r.GetString(2),
        FactKey: r.GetString(3),
        AuthoritativeCardinality: MemoryWireHelpers.ParseWire<FactCardinality>(r.GetString(4)),
        LockedByOwner: r.GetInt64(5) != 0,
        UpdatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(6)));

    public static MemoryItemRecord MapItem(IDataRecord r) => new(
        MemoryId: r.GetString(0),
        SpaceId: r.GetString(1),
        MemoryKind: MemoryWireHelpers.ParseWire<MemoryKind>(r.GetString(2)),
        Lifecycle: MemoryWireHelpers.ParseWire<MemoryLifecycle>(r.GetString(3)),
        SubjectKind: MemoryWireHelpers.ParseWire<MemorySubjectKind>(r.GetString(4)),
        SubjectKey: r.IsDBNull(5) ? null : r.GetString(5),
        WorkingGroupKey: r.IsDBNull(6) ? null : r.GetString(6),
        WorkingGroupOwnerPrincipalId: r.IsDBNull(7) ? null : r.GetString(7),
        FactKey: r.IsDBNull(8) ? null : r.GetString(8),
        FactCardinality: MemoryWireHelpers.ParseWire<FactCardinality>(r.GetString(9)),
        DerivationMode: MemoryWireHelpers.ParseWire<DerivationMode>(r.GetString(10)),
        RecallEnabled: r.GetInt64(11) != 0,
        LifecycleStatus: MemoryWireHelpers.ParseWire<MemoryLifecycleStatus>(r.GetString(12)),
        InvalidationReason: r.IsDBNull(13) ? null : MemoryWireHelpers.ParseWire<ShortTermInvalidationReason>(r.GetString(13)),
        ExpiresAtUtc: r.IsDBNull(14) ? null : MemoryWireHelpers.ParseUtc(r.GetString(14)),
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(15)),
        CreatedByPrincipalId: r.GetString(16),
        FolderId: r.FieldCount > 17 && !r.IsDBNull(17) ? r.GetString(17) : null,
        ClosedAtUtc: r.FieldCount > 18 && !r.IsDBNull(18) ? MemoryWireHelpers.ParseUtc(r.GetString(18)) : null);

    public static MemoryFolderRecord MapFolder(IDataRecord r) => new(
        FolderId: r.GetString(0),
        SpaceId: r.GetString(1),
        ParentFolderId: r.IsDBNull(2) ? null : r.GetString(2),
        DisplayName: r.GetString(3),
        NormalizedName: r.GetString(4),
        SortOrder: r.GetInt32(5),
        Revision: r.GetInt64(6),
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(7)),
        UpdatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(8)),
        CreatedByPrincipalId: r.GetString(9),
        IconKey: r.FieldCount > 10 && !r.IsDBNull(10)
            ? MemoryFolderIconCatalog.NormalizeReadIconKeyOrNull(r.GetString(10))
            : null);

    public static MemoryFolderAuditLogRecord MapFolderAuditLog(IDataRecord r) => new(
        AuditId: r.GetString(0),
        CorrelationId: r.GetString(1),
        OccurredAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(2)),
        ActorPrincipalId: r.GetString(3),
        SpaceId: r.GetString(4),
        ActionKind: r.GetString(5),
        TargetId: r.GetString(6),
        FromFolderId: r.IsDBNull(7) ? null : r.GetString(7),
        ToFolderId: r.IsDBNull(8) ? null : r.GetString(8),
        TargetRevision: r.IsDBNull(9) ? null : r.GetInt64(9));

    public static MemoryRevisionRecord MapRevision(IDataRecord r) => new(
        MemoryId: r.GetString(0),
        Revision: r.GetInt64(1),
        BaseRevision: r.IsDBNull(2) ? null : r.GetInt64(2),
        ChangeKind: MemoryWireHelpers.ParseWire<RevisionChangeKind>(r.GetString(3)),
        SupersedesRevision: r.IsDBNull(4) ? null : r.GetInt64(4),
        InvalidatesRevision: r.IsDBNull(5) ? null : r.GetInt64(5),
        CancelsRevision: r.IsDBNull(6) ? null : r.GetInt64(6),
        RestoredFromRevision: r.IsDBNull(7) ? null : r.GetInt64(7),
        ReplacesWordingOfRevision: r.IsDBNull(8) ? null : r.GetInt64(8),
        Statement: r.IsDBNull(9) ? null : r.GetString(9),
        Details: r.IsDBNull(10) ? null : r.GetString(10),
        Reason: r.IsDBNull(11) ? null : r.GetString(11),
        VerificationState: MemoryWireHelpers.ParseWire<VerificationState>(r.GetString(12)),
        OriginKind: MemoryWireHelpers.ParseWire<MemoryOriginKind>(r.GetString(13)),
        ToolEvidenceRef: r.IsDBNull(14) ? null : r.GetString(14),
        ValidFromRaw: r.IsDBNull(15) ? null : r.GetString(15),
        ValidFromPrecision: MemoryWireHelpers.ParseWire<TimePrecision>(r.GetString(16)),
        ValidFromBoundUtc: r.IsDBNull(17) ? null : MemoryWireHelpers.ParseUtc(r.GetString(17)),
        ValidToRaw: r.IsDBNull(18) ? null : r.GetString(18),
        ValidToPrecision: r.IsDBNull(19) ? null : MemoryWireHelpers.ParseWire<TimePrecision>(r.GetString(19)),
        ValidToBoundUtc: r.IsDBNull(20) ? null : MemoryWireHelpers.ParseUtc(r.GetString(20)),
        RecordedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(21)),
        ActorPrincipalId: r.GetString(22),
        ReviewerPrincipalId: r.IsDBNull(23) ? null : r.GetString(23),
        ServerProvenance: JsonSerializer.Deserialize<ServerProvenance>(r.GetString(24), MemoryWireHelpers.StrictJsonOptions)!,
        ClientOrigin: r.IsDBNull(25) ? null : JsonSerializer.Deserialize<ClientOriginDeclaration>(r.GetString(25), MemoryWireHelpers.StrictJsonOptions),
        DisplayTitle: r.FieldCount > 26 && !r.IsDBNull(26) ? r.GetString(26) : null);

    public static SourceRefRecord MapSourceRef(IDataRecord r) => new(
        SourceId: r.GetString(0),
        SourceSpaceId: r.GetString(1),
        SourceKind: r.GetString(2),
        LocatorRedactedLabel: r.IsDBNull(3) ? null : r.GetString(3),
        LocatorUri: r.IsDBNull(4) ? null : r.GetString(4),
        Excerpt: r.IsDBNull(5) ? null : r.GetString(5),
        CapturedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(6)),
        Status: MemoryWireHelpers.ParseWire<SourceStatus>(r.GetString(7)),
        CreatedByPrincipalId: r.GetString(8));

    public static MemorySourceLinkRecord MapSourceLink(IDataRecord r) => new(
        LinkId: r.GetString(0),
        SourceId: r.GetString(1),
        TargetSpaceId: r.GetString(2),
        MemoryId: r.IsDBNull(3) ? null : r.GetString(3),
        Revision: r.IsDBNull(4) ? null : r.GetInt64(4),
        ProposalId: r.IsDBNull(5) ? null : r.GetString(5),
        ExcerptShareMode: MemoryWireHelpers.ParseWire<ExcerptShareMode>(r.GetString(6)),
        DerivationMode: MemoryWireHelpers.ParseWire<DerivationMode>(r.GetString(7)),
        ShareApprovedByPrincipalId: r.IsDBNull(8) ? null : r.GetString(8),
        ShareApprovedAtUtc: r.IsDBNull(9) ? null : MemoryWireHelpers.ParseUtc(r.GetString(9)));

    public static MemoryPromotionLinkRecord MapPromotionLink(IDataRecord r) => new(
        PromotionLinkId: r.GetString(0),
        SourceMemoryId: r.GetString(1),
        SourceRevision: r.GetInt64(2),
        TargetMemoryId: r.IsDBNull(3) ? null : r.GetString(3),
        TargetProposalId: r.IsDBNull(4) ? null : r.GetString(4),
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(5)));

    public static MemoryProposalRecord MapProposal(IDataRecord r) => new(
        ProposalId: r.GetString(0),
        ProposalVersion: r.GetInt32(1),
        SpaceId: r.GetString(2),
        TargetMemoryId: r.IsDBNull(3) ? null : r.GetString(3),
        BaseRevision: r.IsDBNull(4) ? null : r.GetInt64(4),
        ProposalKind: MemoryWireHelpers.ParseWire<ProposalKind>(r.GetString(5)),
        Status: MemoryWireHelpers.ParseWire<ProposalStatus>(r.GetString(6)),
        RiskLevel: MemoryWireHelpers.ParseWire<ProposalRiskLevel>(r.GetString(7)),
        ConflictReason: r.IsDBNull(8) ? null : r.GetString(8),
        ConflictGroupKey: r.IsDBNull(9) ? null : r.GetString(9),
        MemoryKind: MemoryWireHelpers.ParseWire<MemoryKind>(r.GetString(10)),
        Lifecycle: MemoryWireHelpers.ParseWire<MemoryLifecycle>(r.GetString(11)),
        SubjectKind: MemoryWireHelpers.ParseWire<MemorySubjectKind>(r.GetString(12)),
        SubjectKey: r.IsDBNull(13) ? null : r.GetString(13),
        WorkingGroupKey: r.IsDBNull(14) ? null : r.GetString(14),
        WorkingGroupOwnerPrincipalId: r.IsDBNull(15) ? null : r.GetString(15),
        ExpiresAtUtc: r.IsDBNull(16) ? null : MemoryWireHelpers.ParseUtc(r.GetString(16)),
        FactKey: r.IsDBNull(17) ? null : r.GetString(17),
        FactCardinality: MemoryWireHelpers.ParseWire<FactCardinality>(r.GetString(18)),
        Statement: r.GetString(19),
        Details: r.IsDBNull(20) ? null : r.GetString(20),
        OriginKind: MemoryWireHelpers.ParseWire<MemoryOriginKind>(r.GetString(21)),
        ToolEvidenceRef: r.IsDBNull(22) ? null : r.GetString(22),
        ProposedValidFromRaw: r.IsDBNull(23) ? null : r.GetString(23),
        ProposedValidFromPrecision: MemoryWireHelpers.ParseWire<TimePrecision>(r.GetString(24)),
        ProposedValidToRaw: r.IsDBNull(25) ? null : r.GetString(25),
        ProposedValidToPrecision: r.IsDBNull(26) ? null : MemoryWireHelpers.ParseWire<TimePrecision>(r.GetString(26)),
        RequiresExpandedReview: r.GetInt64(27) != 0,
        MandatoryExpandReasons: JsonSerializer.Deserialize<string[]>(r.GetString(28)) ?? Array.Empty<string>(),
        SubmittedByPrincipalId: r.GetString(29),
        SubmittedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(30)),
        ReviewedByPrincipalId: r.IsDBNull(31) ? null : r.GetString(31),
        ReviewedAtUtc: r.IsDBNull(32) ? null : MemoryWireHelpers.ParseUtc(r.GetString(32)),
        ReviewNote: r.IsDBNull(33) ? null : r.GetString(33),
        ResultingMemoryId: r.IsDBNull(34) ? null : r.GetString(34),
        ResultingRevision: r.IsDBNull(35) ? null : r.GetInt64(35),
        ServerProvenance: JsonSerializer.Deserialize<ServerProvenance>(r.GetString(36), MemoryWireHelpers.StrictJsonOptions)!,
        ClientOrigin: r.IsDBNull(37) ? null : JsonSerializer.Deserialize<ClientOriginDeclaration>(r.GetString(37), MemoryWireHelpers.StrictJsonOptions),
        DisplayTitle: r.FieldCount > 38 && !r.IsDBNull(38) ? r.GetString(38) : null);

    public static WorkingGroupClosureRecord MapClosure(IDataRecord r) => new(
        SpaceId: r.GetString(0),
        OwnerPrincipalId: r.GetString(1),
        WorkingGroupKey: r.GetString(2),
        CloseReason: MemoryWireHelpers.ParseWire<ShortTermInvalidationReason>(r.GetString(3)),
        ClosedByPrincipalId: r.GetString(4),
        ClosedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(5)));

    public static ReviewConfirmTicketRecord MapReviewTicket(IDataRecord r) => new(
        TicketId: r.GetString(0),
        ProposalId: r.GetString(1),
        ReviewerPrincipalId: r.GetString(2),
        ViewLevel: MemoryWireHelpers.ParseWire<ReviewViewLevel>(r.GetString(3)),
        BaseStateHash: r.GetString(4),
        FinalEffectiveHash: r.GetString(5),
        RequiresExpandedReview: r.GetInt64(6) != 0,
        IssuedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(7)),
        ExpiresAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(8)));

    public static IdempotencyRecord MapIdempotency(IDataRecord r) => new(
        PrincipalId: r.GetString(0),
        SpaceId: r.GetString(1),
        IdempotencyKey: r.GetString(2),
        RequestSha256: r.GetString(3),
        HttpStatus: r.GetInt32(4),
        TargetResourceKind: r.GetString(5),
        TargetResourceId: r.GetString(6),
        TargetRevision: r.IsDBNull(7) ? null : r.GetInt64(7),
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(8)),
        ExpiresAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(9)));

    public static MemoryRecallLogRecord MapRecallLog(IDataRecord r) => new(
        LogId: r.GetString(0),
        CorrelationId: r.GetString(1),
        CalledAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(2)),
        PrincipalId: r.GetString(3),
        PrincipalKind: r.GetString(4),
        CredentialId: r.IsDBNull(5) ? null : r.GetString(5),
        SpaceId: r.GetString(6),
        MemoryId: r.GetString(7),
        Revision: r.GetInt64(8),
        ProjectionKind: MemoryWireHelpers.ParseWire<RecallProjectionKind>(r.GetString(9)),
        DeliveryOutcome: MemoryWireHelpers.ParseWire<RecallDeliveryOutcome>(r.GetString(10)),
        TraceabilityLevel: MemoryWireHelpers.ParseWire<RecallTraceabilityLevel>(r.GetString(11)));
}
