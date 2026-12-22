using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// OwnCore.Memory 引擎无关 Canonical JSON v1 结构化导出与干净空库导入参与者（同时实现跨库主体引用核对）。
/// 严格排除瞬态表（review_confirm_tickets 与 idempotency_records），导入后确定性全量重建 memory_effective_timeline。
/// </summary>
internal sealed class MemoryExportParticipant : IModuleExportParticipant, IModulePrincipalReferenceReader
{
    public const int CurrentExportSchemaVersion = 1;

    private static readonly JsonSerializerOptions StrictExportJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        WriteIndented = true
    };

    private readonly IModuleSqlExecutor<MemoryStorageMarker>? _cleanStoreExecutor;

    public MemoryExportParticipant(IModuleSqlExecutor<MemoryStorageMarker>? cleanStoreExecutor = null)
    {
        _cleanStoreExecutor = cleanStoreExecutor;
    }

    public string ModuleId => MemoryCapabilities.ModuleId;

    public async Task ExportFromSnapshotAsync(
        IModuleReadOnlySnapshotReader snapshotReader,
        Stream utf8JsonOutput,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(snapshotReader);
        ArgumentNullException.ThrowIfNull(utf8JsonOutput);

        var spaces = await snapshotReader.QueryAsync(
            "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces ORDER BY space_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSpaceDto(
                r.GetString(0), r.GetString(1), r.GetString(2),
                r.IsDBNull(3) ? null : r.GetString(3), r.GetString(4), r.GetString(5),
                r.GetString(6), r.GetInt64(7) != 0, r.GetString(8), r.GetString(9)),
            ct).ConfigureAwait(false);

        var grants = await snapshotReader.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants ORDER BY grant_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSpaceGrantDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                r.GetInt64(4) != 0, r.GetInt64(5) != 0, r.GetInt64(6) != 0, r.GetInt64(7) != 0, r.GetInt64(8) != 0,
                r.GetString(9), r.GetString(10), r.IsDBNull(11) ? null : r.GetString(11)),
            ct).ConfigureAwait(false);

        var factKeyPolicies = await snapshotReader.QueryAsync(
            "SELECT space_id, subject_kind, subject_key, fact_key, authoritative_cardinality, locked_by_owner, updated_at_utc FROM fact_key_policies ORDER BY space_id ASC, subject_kind ASC, subject_key ASC, fact_key ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportFactKeyPolicyDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                r.GetString(4), r.GetInt64(5) != 0, r.GetString(6)),
            ct).ConfigureAwait(false);

        var items = await snapshotReader.QueryAsync(
            SqliteMemoryRepository.SelectItemColumns + " FROM memory_items ORDER BY memory_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportMemoryItemDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                r.GetString(4), r.IsDBNull(5) ? null : r.GetString(5),
                r.IsDBNull(6) ? null : r.GetString(6), r.IsDBNull(7) ? null : r.GetString(7),
                r.IsDBNull(8) ? null : r.GetString(8), r.GetString(9), r.GetString(10),
                r.GetInt64(11) != 0, r.GetString(12),
                r.IsDBNull(13) ? null : r.GetString(13), r.IsDBNull(14) ? null : r.GetString(14),
                r.GetString(15), r.GetString(16)),
            ct).ConfigureAwait(false);

        var revisions = await snapshotReader.QueryAsync(
            SqliteMemoryRepository.SelectRevisionColumns + " FROM memory_revisions ORDER BY memory_id ASC, revision ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportMemoryRevisionDto(
                r.GetString(0), r.GetInt64(1), r.IsDBNull(2) ? null : r.GetInt64(2), r.GetString(3),
                r.IsDBNull(4) ? null : r.GetInt64(4), r.IsDBNull(5) ? null : r.GetInt64(5),
                r.IsDBNull(6) ? null : r.GetInt64(6), r.IsDBNull(7) ? null : r.GetInt64(7),
                r.IsDBNull(8) ? null : r.GetInt64(8), r.IsDBNull(9) ? null : r.GetString(9),
                r.IsDBNull(10) ? null : r.GetString(10), r.IsDBNull(11) ? null : r.GetString(11),
                r.GetString(12), r.GetString(13), r.IsDBNull(14) ? null : r.GetString(14),
                r.IsDBNull(15) ? null : r.GetString(15), r.GetString(16), r.IsDBNull(17) ? null : r.GetString(17),
                r.IsDBNull(18) ? null : r.GetString(18), r.IsDBNull(19) ? null : r.GetString(19),
                r.IsDBNull(20) ? null : r.GetString(20), r.GetString(21), r.GetString(22),
                r.IsDBNull(23) ? null : r.GetString(23), r.GetString(24), r.IsDBNull(25) ? null : r.GetString(25)),
            ct).ConfigureAwait(false);

        var sources = await snapshotReader.QueryAsync(
            SqliteMemoryRepository.SelectSourceRefColumns + " FROM source_refs ORDER BY source_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSourceRefDto(
                r.GetString(0), r.GetString(1), r.GetString(2),
                r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetString(4),
                r.IsDBNull(5) ? null : r.GetString(5), r.GetString(6), r.GetString(7), r.GetString(8)),
            ct).ConfigureAwait(false);

        var proposals = await snapshotReader.QueryAsync(
            SqliteMemoryRepository.SelectProposalColumns + " FROM memory_proposals ORDER BY proposal_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportMemoryProposalDto(
                r.GetString(0), r.GetInt32(1), r.GetString(2), r.IsDBNull(3) ? null : r.GetString(3),
                r.IsDBNull(4) ? null : r.GetInt64(4), r.GetString(5), r.GetString(6), r.GetString(7),
                r.IsDBNull(8) ? null : r.GetString(8), r.IsDBNull(9) ? null : r.GetString(9),
                r.GetString(10), r.GetString(11), r.GetString(12), r.IsDBNull(13) ? null : r.GetString(13),
                r.IsDBNull(14) ? null : r.GetString(14), r.IsDBNull(15) ? null : r.GetString(15),
                r.IsDBNull(16) ? null : r.GetString(16), r.IsDBNull(17) ? null : r.GetString(17),
                r.GetString(18), r.GetString(19), r.IsDBNull(20) ? null : r.GetString(20),
                r.GetString(21), r.IsDBNull(22) ? null : r.GetString(22),
                r.IsDBNull(23) ? null : r.GetString(23), r.GetString(24),
                r.IsDBNull(25) ? null : r.GetString(25), r.IsDBNull(26) ? null : r.GetString(26),
                r.GetInt64(27) != 0, r.GetString(28), r.GetString(29), r.GetString(30),
                r.IsDBNull(31) ? null : r.GetString(31), r.IsDBNull(32) ? null : r.GetString(32),
                r.IsDBNull(33) ? null : r.GetString(33), r.IsDBNull(34) ? null : r.GetString(34),
                r.IsDBNull(35) ? null : r.GetInt64(35), r.GetString(36), r.IsDBNull(37) ? null : r.GetString(37)),
            ct).ConfigureAwait(false);

        var sourceLinks = await snapshotReader.QueryAsync(
            SqliteMemoryRepository.SelectSourceLinkColumns + " FROM memory_source_links ORDER BY link_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSourceLinkDto(
                r.GetString(0), r.GetString(1), r.GetString(2),
                r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetInt64(4),
                r.IsDBNull(5) ? null : r.GetString(5), r.GetString(6), r.GetString(7),
                r.IsDBNull(8) ? null : r.GetString(8), r.IsDBNull(9) ? null : r.GetString(9)),
            ct).ConfigureAwait(false);

        var promotionLinks = await snapshotReader.QueryAsync(
            "SELECT promotion_link_id, source_memory_id, source_revision, target_memory_id, target_proposal_id, created_at_utc FROM memory_promotion_links ORDER BY promotion_link_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportPromotionLinkDto(
                r.GetString(0), r.GetString(1), r.GetInt64(2),
                r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetString(4), r.GetString(5)),
            ct).ConfigureAwait(false);

        var closures = await snapshotReader.QueryAsync(
            "SELECT space_id, owner_principal_id, working_group_key, close_reason, closed_by_principal_id, closed_at_utc FROM working_group_closures ORDER BY space_id ASC, owner_principal_id ASC, working_group_key ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportWorkingGroupClosureDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetString(4), r.GetString(5)),
            ct).ConfigureAwait(false);

        var suppressedClaims = await snapshotReader.QueryAsync(
            "SELECT suppression_id, space_id, normalized_claim_key, source_id, reason, origin_event_id, created_at_utc, created_by_principal_id FROM suppressed_claims ORDER BY suppression_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSuppressedClaimDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.IsDBNull(3) ? null : r.GetString(3),
                r.GetString(4), r.GetString(5), r.GetString(6), r.GetString(7)),
            ct).ConfigureAwait(false);

        var recallLogs = await snapshotReader.QueryAsync(
            "SELECT log_id, correlation_id, called_at_utc, principal_id, principal_kind, credential_id, space_id, memory_id, revision, projection_kind, delivery_outcome, traceability_level FROM memory_recall_logs ORDER BY called_at_utc ASC, log_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportRecallLogDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetString(4),
                r.IsDBNull(5) ? null : r.GetString(5), r.GetString(6), r.GetString(7), r.GetInt64(8),
                r.GetString(9), r.GetString(10), r.GetString(11)),
            ct).ConfigureAwait(false);

        var doc = new CanonicalMemoryExportDocument(
            Module: MemoryCapabilities.ModuleId,
            SchemaVersion: CurrentExportSchemaVersion,
            Spaces: spaces,
            SpaceGrants: grants,
            FactKeyPolicies: factKeyPolicies,
            MemoryItems: items,
            MemoryRevisions: revisions,
            SourceRefs: sources,
            MemoryProposals: proposals,
            MemorySourceLinks: sourceLinks,
            MemoryPromotionLinks: promotionLinks,
            WorkingGroupClosures: closures,
            SuppressedClaims: suppressedClaims,
            MemoryRecallLogs: recallLogs);

        ValidateExportDocument(doc);
        await JsonSerializer.SerializeAsync(utf8JsonOutput, doc, StrictExportJsonOptions, ct).ConfigureAwait(false);
    }

    public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(utf8JsonInput);
        if (_cleanStoreExecutor is null)
        {
            throw new InvalidOperationException("Clean-store SQL executor is required to import OwnCore.Memory canonical JSON.");
        }

        CanonicalMemoryExportDocument doc;
        try
        {
            doc = await JsonSerializer.DeserializeAsync<CanonicalMemoryExportDocument>(
                utf8JsonInput,
                StrictExportJsonOptions,
                ct).ConfigureAwait(false)
                ?? throw new InvalidOperationException("Memory canonical JSON export deserialized to null.");
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException($"Corrupted OwnCore.Memory canonical JSON export: {ex.Message}", ex);
        }

        ValidateExportDocument(doc);

        await _cleanStoreExecutor.ExecuteInTransactionAsync(async (session, token) =>
        {
            var existingSpaces = Convert.ToInt64(await session.ExecuteScalarAsync("SELECT COUNT(*) FROM memory_spaces;", Array.Empty<SqlParam>(), token).ConfigureAwait(false));
            if (existingSpaces > 0)
            {
                throw new InvalidOperationException("Refusing to import OwnCore.Memory canonical JSON into a non-empty memory store.");
            }

            foreach (var s in doc.Spaces)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_spaces (space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc)
                    VALUES (@id, @kind, @aud, @owner, @name, @wp, @sens, @arch, @cat, @uat);
                    """,
                    new[]
                    {
                        new SqlParam("@id", s.SpaceId), new SqlParam("@kind", s.SpaceKind), new SqlParam("@aud", s.SharedAudienceMode),
                        new SqlParam("@owner", s.OwnerPrincipalId), new SqlParam("@name", s.DisplayName), new SqlParam("@wp", s.WritePolicy),
                        new SqlParam("@sens", s.SensitivityLevel), new SqlParam("@arch", s.IsArchived ? 1 : 0),
                        new SqlParam("@cat", s.CreatedAtUtc), new SqlParam("@uat", s.UpdatedAtUtc)
                    }, token).ConfigureAwait(false);
            }

            foreach (var g in doc.SpaceGrants)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO space_grants (grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc)
                    VALUES (@gid, @sid, @pid, @eff, @r, @p, @h, @s, @e, @by, @at, @rev);
                    """,
                    new[]
                    {
                        new SqlParam("@gid", g.GrantId), new SqlParam("@sid", g.SpaceId), new SqlParam("@pid", g.PrincipalId),
                        new SqlParam("@eff", g.AccessEffect), new SqlParam("@r", g.CanRead ? 1 : 0), new SqlParam("@p", g.CanPropose ? 1 : 0),
                        new SqlParam("@h", g.CanReadHistory ? 1 : 0), new SqlParam("@s", g.CanReadSource ? 1 : 0), new SqlParam("@e", g.CanExport ? 1 : 0),
                        new SqlParam("@by", g.GrantedByPrincipalId), new SqlParam("@at", g.GrantedAtUtc), new SqlParam("@rev", g.RevokedAtUtc)
                    }, token).ConfigureAwait(false);
            }

            foreach (var p in doc.FactKeyPolicies)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO fact_key_policies (space_id, subject_kind, subject_key, fact_key, authoritative_cardinality, locked_by_owner, updated_at_utc)
                    VALUES (@sid, @sk, @skey, @fk, @card, @locked, @uat);
                    """,
                    new[]
                    {
                        new SqlParam("@sid", p.SpaceId), new SqlParam("@sk", p.SubjectKind), new SqlParam("@skey", p.SubjectKey),
                        new SqlParam("@fk", p.FactKey), new SqlParam("@card", p.AuthoritativeCardinality),
                        new SqlParam("@locked", p.LockedByOwner ? 1 : 0), new SqlParam("@uat", p.UpdatedAtUtc)
                    }, token).ConfigureAwait(false);
            }

            foreach (var m in doc.MemoryItems)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_items (memory_id, space_id, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality, derivation_mode, recall_enabled, lifecycle_status, invalidation_reason, expires_at_utc, created_at_utc, created_by_principal_id)
                    VALUES (@mid, @sid, @mk, @lc, @sk, @skey, @wgk, @wgo, @fk, @fc, @dm, @re, @ls, @ir, @exp, @cat, @cby);
                    """,
                    new[]
                    {
                        new SqlParam("@mid", m.MemoryId), new SqlParam("@sid", m.SpaceId), new SqlParam("@mk", m.MemoryKind),
                        new SqlParam("@lc", m.Lifecycle), new SqlParam("@sk", m.SubjectKind), new SqlParam("@skey", m.SubjectKey),
                        new SqlParam("@wgk", m.WorkingGroupKey), new SqlParam("@wgo", m.WorkingGroupOwnerPrincipalId),
                        new SqlParam("@fk", m.FactKey), new SqlParam("@fc", m.FactCardinality), new SqlParam("@dm", m.DerivationMode),
                        new SqlParam("@re", m.RecallEnabled ? 1 : 0), new SqlParam("@ls", m.LifecycleStatus),
                        new SqlParam("@ir", m.InvalidationReason), new SqlParam("@exp", m.ExpiresAtUtc),
                        new SqlParam("@cat", m.CreatedAtUtc), new SqlParam("@cby", m.CreatedByPrincipalId)
                    }, token).ConfigureAwait(false);
            }

            var revisionsByMemory = new Dictionary<string, List<MemoryRevisionRecord>>(StringComparer.Ordinal);
            foreach (var rv in doc.MemoryRevisions)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_revisions (memory_id, revision, base_revision, change_kind, supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision, statement, details, reason, verification_state, origin_kind, tool_evidence_ref, valid_from_raw, valid_from_precision, valid_from_bound_utc, valid_to_raw, valid_to_precision, valid_to_bound_utc, recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json)
                    VALUES (@mid, @rev, @base, @ck, @sup, @inv, @can, @res, @repw, @stmt, @det, @rsn, @vs, @ok, @ter, @vfr, @vfp, @vfb, @vtr, @vtp, @vtb, @rec, @act, @rvw, @spj, @coj);
                    """,
                    new[]
                    {
                        new SqlParam("@mid", rv.MemoryId), new SqlParam("@rev", rv.Revision), new SqlParam("@base", rv.BaseRevision),
                        new SqlParam("@ck", rv.ChangeKind), new SqlParam("@sup", rv.SupersedesRevision), new SqlParam("@inv", rv.InvalidatesRevision),
                        new SqlParam("@can", rv.CancelsRevision), new SqlParam("@res", rv.RestoredFromRevision), new SqlParam("@repw", rv.ReplacesWordingOfRevision),
                        new SqlParam("@stmt", rv.Statement), new SqlParam("@det", rv.Details), new SqlParam("@rsn", rv.Reason),
                        new SqlParam("@vs", rv.VerificationState), new SqlParam("@ok", rv.OriginKind), new SqlParam("@ter", rv.ToolEvidenceRef),
                        new SqlParam("@vfr", rv.ValidFromRaw), new SqlParam("@vfp", rv.ValidFromPrecision), new SqlParam("@vfb", rv.ValidFromBoundUtc),
                        new SqlParam("@vtr", rv.ValidToRaw), new SqlParam("@vtp", rv.ValidToPrecision), new SqlParam("@vtb", rv.ValidToBoundUtc),
                        new SqlParam("@rec", rv.RecordedAtUtc), new SqlParam("@act", rv.ActorPrincipalId), new SqlParam("@rvw", rv.ReviewerPrincipalId),
                        new SqlParam("@spj", rv.ServerProvenanceJson), new SqlParam("@coj", rv.ClientOriginJson)
                    }, token).ConfigureAwait(false);

                var parsedRev = new MemoryRevisionRecord(
                    rv.MemoryId, rv.Revision, rv.BaseRevision,
                    MemoryWireHelpers.ParseWire<RevisionChangeKind>(rv.ChangeKind),
                    rv.SupersedesRevision, rv.InvalidatesRevision, rv.CancelsRevision, rv.RestoredFromRevision, rv.ReplacesWordingOfRevision,
                    rv.Statement, rv.Details, rv.Reason,
                    MemoryWireHelpers.ParseWire<VerificationState>(rv.VerificationState),
                    MemoryWireHelpers.ParseWire<MemoryOriginKind>(rv.OriginKind),
                    rv.ToolEvidenceRef,
                    rv.ValidFromRaw, MemoryWireHelpers.ParseWire<TimePrecision>(rv.ValidFromPrecision),
                    rv.ValidFromBoundUtc is null ? null : MemoryWireHelpers.ParseUtc(rv.ValidFromBoundUtc),
                    rv.ValidToRaw, rv.ValidToPrecision is null ? null : MemoryWireHelpers.ParseWire<TimePrecision>(rv.ValidToPrecision),
                    rv.ValidToBoundUtc is null ? null : MemoryWireHelpers.ParseUtc(rv.ValidToBoundUtc),
                    MemoryWireHelpers.ParseUtc(rv.RecordedAtUtc),
                    rv.ActorPrincipalId, rv.ReviewerPrincipalId,
                    JsonSerializer.Deserialize<ServerProvenance>(rv.ServerProvenanceJson, MemoryWireHelpers.StrictJsonOptions)!,
                    rv.ClientOriginJson is null ? null : JsonSerializer.Deserialize<ClientOriginDeclaration>(rv.ClientOriginJson, MemoryWireHelpers.StrictJsonOptions));

                if (!revisionsByMemory.TryGetValue(rv.MemoryId, out var list))
                {
                    list = new List<MemoryRevisionRecord>();
                    revisionsByMemory[rv.MemoryId] = list;
                }

                list.Add(parsedRev);
            }

            // 确定性全量重建派生表 memory_effective_timeline（零重叠验证）
            var writeCtx = new SqliteMemoryWriteContext(session);
            foreach (var (memId, revList) in revisionsByMemory)
            {
                MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(revList, memId);
                var entries = MemoryTimelineEngine.BuildDerivedTimelineEntries(revList);
                await writeCtx.ReplaceEffectiveTimelineAsync(memId, entries, token).ConfigureAwait(false);
            }

            foreach (var src in doc.SourceRefs)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO source_refs (source_id, source_space_id, source_kind, locator_redacted_label, locator_uri, excerpt, captured_at_utc, status, created_by_principal_id)
                    VALUES (@id, @sid, @kind, @lbl, @uri, @exc, @cap, @st, @by);
                    """,
                    new[]
                    {
                        new SqlParam("@id", src.SourceId), new SqlParam("@sid", src.SourceSpaceId), new SqlParam("@kind", src.SourceKind),
                        new SqlParam("@lbl", src.LocatorRedactedLabel), new SqlParam("@uri", src.LocatorUri), new SqlParam("@exc", src.Excerpt),
                        new SqlParam("@cap", src.CapturedAtUtc), new SqlParam("@st", src.Status), new SqlParam("@by", src.CreatedByPrincipalId)
                    }, token).ConfigureAwait(false);
            }

            foreach (var pr in doc.MemoryProposals)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_proposals (proposal_id, proposal_version, space_id, target_memory_id, base_revision, proposal_kind, status, risk_level, conflict_reason, conflict_group_key, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, expires_at_utc, fact_key, fact_cardinality, statement, details, origin_kind, tool_evidence_ref, proposed_valid_from_raw, proposed_valid_from_precision, proposed_valid_to_raw, proposed_valid_to_precision, requires_expanded_review, mandatory_expand_reasons_json, submitted_by_principal_id, submitted_at_utc, reviewed_by_principal_id, reviewed_at_utc, review_note, resulting_memory_id, resulting_revision, server_provenance_json, client_origin_json)
                    VALUES (@pid, @pver, @sid, @tmid, @brev, @pk, @st, @rl, @cr, @cgk, @mk, @lc, @sk, @skey, @wgk, @wgo, @exp, @fk, @fc, @stmt, @det, @ok, @ter, @vfr, @vfp, @vtr, @vtp, @reqe, @reasons, @sby, @sat, @rby, @rat, @rnote, @rmid, @rrev, @spj, @coj);
                    """,
                    new[]
                    {
                        new SqlParam("@pid", pr.ProposalId), new SqlParam("@pver", pr.ProposalVersion), new SqlParam("@sid", pr.SpaceId),
                        new SqlParam("@tmid", pr.TargetMemoryId), new SqlParam("@brev", pr.BaseRevision), new SqlParam("@pk", pr.ProposalKind),
                        new SqlParam("@st", pr.Status), new SqlParam("@rl", pr.RiskLevel), new SqlParam("@cr", pr.ConflictReason),
                        new SqlParam("@cgk", pr.ConflictGroupKey), new SqlParam("@mk", pr.MemoryKind), new SqlParam("@lc", pr.Lifecycle),
                        new SqlParam("@sk", pr.SubjectKind), new SqlParam("@skey", pr.SubjectKey), new SqlParam("@wgk", pr.WorkingGroupKey),
                        new SqlParam("@wgo", pr.WorkingGroupOwnerPrincipalId), new SqlParam("@exp", pr.ExpiresAtUtc),
                        new SqlParam("@fk", pr.FactKey), new SqlParam("@fc", pr.FactCardinality), new SqlParam("@stmt", pr.Statement),
                        new SqlParam("@det", pr.Details), new SqlParam("@ok", pr.OriginKind), new SqlParam("@ter", pr.ToolEvidenceRef),
                        new SqlParam("@vfr", pr.ProposedValidFromRaw), new SqlParam("@vfp", pr.ProposedValidFromPrecision),
                        new SqlParam("@vtr", pr.ProposedValidToRaw), new SqlParam("@vtp", pr.ProposedValidToPrecision),
                        new SqlParam("@reqe", pr.RequiresExpandedReview ? 1 : 0), new SqlParam("@reasons", pr.MandatoryExpandReasonsJson),
                        new SqlParam("@sby", pr.SubmittedByPrincipalId), new SqlParam("@sat", pr.SubmittedAtUtc),
                        new SqlParam("@rby", pr.ReviewedByPrincipalId), new SqlParam("@rat", pr.ReviewedAtUtc),
                        new SqlParam("@rnote", pr.ReviewNote), new SqlParam("@rmid", pr.ResultingMemoryId),
                        new SqlParam("@rrev", pr.ResultingRevision), new SqlParam("@spj", pr.ServerProvenanceJson),
                        new SqlParam("@coj", pr.ClientOriginJson)
                    }, token).ConfigureAwait(false);
            }

            foreach (var sl in doc.MemorySourceLinks)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_source_links (link_id, source_id, target_space_id, memory_id, revision, proposal_id, excerpt_share_mode, derivation_mode, share_approved_by_principal_id, share_approved_at_utc)
                    VALUES (@lid, @src, @tsp, @mid, @rev, @pid, @esm, @dm, @aby, @aat);
                    """,
                    new[]
                    {
                        new SqlParam("@lid", sl.LinkId), new SqlParam("@src", sl.SourceId), new SqlParam("@tsp", sl.TargetSpaceId),
                        new SqlParam("@mid", sl.MemoryId), new SqlParam("@rev", sl.Revision), new SqlParam("@pid", sl.ProposalId),
                        new SqlParam("@esm", sl.ExcerptShareMode), new SqlParam("@dm", sl.DerivationMode),
                        new SqlParam("@aby", sl.ShareApprovedByPrincipalId), new SqlParam("@aat", sl.ShareApprovedAtUtc)
                    }, token).ConfigureAwait(false);
            }

            foreach (var pl in doc.MemoryPromotionLinks)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_promotion_links (promotion_link_id, source_memory_id, source_revision, target_memory_id, target_proposal_id, created_at_utc)
                    VALUES (@id, @sm, @sr, @tm, @tp, @cat);
                    """,
                    new[]
                    {
                        new SqlParam("@id", pl.PromotionLinkId), new SqlParam("@sm", pl.SourceMemoryId), new SqlParam("@sr", pl.SourceRevision),
                        new SqlParam("@tm", pl.TargetMemoryId), new SqlParam("@tp", pl.TargetProposalId), new SqlParam("@cat", pl.CreatedAtUtc)
                    }, token).ConfigureAwait(false);
            }

            foreach (var wc in doc.WorkingGroupClosures)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO working_group_closures (space_id, owner_principal_id, working_group_key, close_reason, closed_by_principal_id, closed_at_utc)
                    VALUES (@sid, @opid, @wgk, @cr, @cby, @cat);
                    """,
                    new[]
                    {
                        new SqlParam("@sid", wc.SpaceId), new SqlParam("@opid", wc.OwnerPrincipalId), new SqlParam("@wgk", wc.WorkingGroupKey),
                        new SqlParam("@cr", wc.CloseReason), new SqlParam("@cby", wc.ClosedByPrincipalId), new SqlParam("@cat", wc.ClosedAtUtc)
                    }, token).ConfigureAwait(false);
            }

            foreach (var sc in doc.SuppressedClaims)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO suppressed_claims (suppression_id, space_id, normalized_claim_key, source_id, reason, origin_event_id, created_at_utc, created_by_principal_id)
                    VALUES (@id, @sid, @ck, @src, @rsn, @oe, @cat, @cby);
                    """,
                    new[]
                    {
                        new SqlParam("@id", sc.SuppressionId), new SqlParam("@sid", sc.SpaceId), new SqlParam("@ck", sc.NormalizedClaimKey),
                        new SqlParam("@src", sc.SourceId), new SqlParam("@rsn", sc.Reason), new SqlParam("@oe", sc.OriginEventId),
                        new SqlParam("@cat", sc.CreatedAtUtc), new SqlParam("@cby", sc.CreatedByPrincipalId)
                    }, token).ConfigureAwait(false);
            }

            foreach (var rl in doc.MemoryRecallLogs)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_recall_logs (log_id, correlation_id, called_at_utc, principal_id, principal_kind, credential_id, space_id, memory_id, revision, projection_kind, delivery_outcome, traceability_level)
                    VALUES (@lid, @cid, @cat, @pid, @pk, @cred, @sid, @mid, @rev, @proj, @outc, @tr);
                    """,
                    new[]
                    {
                        new SqlParam("@lid", rl.LogId), new SqlParam("@cid", rl.CorrelationId), new SqlParam("@cat", rl.CalledAtUtc),
                        new SqlParam("@pid", rl.PrincipalId), new SqlParam("@pk", rl.PrincipalKind), new SqlParam("@cred", rl.CredentialId),
                        new SqlParam("@sid", rl.SpaceId), new SqlParam("@mid", rl.MemoryId), new SqlParam("@rev", rl.Revision),
                        new SqlParam("@proj", rl.ProjectionKind), new SqlParam("@outc", rl.DeliveryOutcome), new SqlParam("@tr", rl.TraceabilityLevel)
                    }, token).ConfigureAwait(false);
            }

            return 0;
        }, ct).ConfigureAwait(false);
    }

    public async Task<IReadOnlySet<string>> ReadReferencedPrincipalIdsAsync(
        IModuleReadOnlySnapshotReader snapshotReader,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(snapshotReader);
        var referenced = new HashSet<string>(StringComparer.Ordinal);

        var grantPrincipals = await snapshotReader.QueryAsync(
            "SELECT DISTINCT principal_id FROM space_grants WHERE revoked_at_utc IS NULL;",
            Array.Empty<SqlParam>(),
            r => r.GetString(0),
            ct).ConfigureAwait(false);
        foreach (var pid in grantPrincipals)
        {
            if (ShouldValidateInHostIdentity(pid))
            {
                referenced.Add(pid);
            }
        }

        var spaceOwners = await snapshotReader.QueryAsync(
            "SELECT DISTINCT owner_principal_id FROM memory_spaces WHERE is_archived = 0 AND owner_principal_id IS NOT NULL;",
            Array.Empty<SqlParam>(),
            r => r.GetString(0),
            ct).ConfigureAwait(false);
        foreach (var pid in spaceOwners)
        {
            if (ShouldValidateInHostIdentity(pid))
            {
                referenced.Add(pid);
            }
        }

        return referenced;
    }

    private static bool ShouldValidateInHostIdentity(string principalId) =>
        !string.IsNullOrWhiteSpace(principalId)
        && !principalId.StartsWith("svc:", StringComparison.Ordinal)
        && !string.Equals(principalId, "owner:primary", StringComparison.Ordinal);

    private static void ValidateExportDocument(CanonicalMemoryExportDocument doc)
    {
        if (!string.Equals(doc.Module, MemoryCapabilities.ModuleId, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"Expected module '{MemoryCapabilities.ModuleId}', got '{doc.Module}'.");
        }

        if (doc.SchemaVersion != CurrentExportSchemaVersion)
        {
            throw new InvalidOperationException($"Unsupported OwnCore.Memory export schemaVersion '{doc.SchemaVersion}'.");
        }

        var spaceIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var s in doc.Spaces)
        {
            if (!SpaceId.TryParse(s.SpaceId, out _) || !spaceIds.Add(s.SpaceId))
            {
                throw new InvalidOperationException($"Invalid or duplicate spaceId '{s.SpaceId}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<MemorySpaceKind>(s.SpaceKind);
            _ = MemoryWireHelpers.ParseWire<SharedAudienceMode>(s.SharedAudienceMode);
            _ = MemoryWireHelpers.ParseWire<SpaceWritePolicy>(s.WritePolicy);
            _ = MemoryWireHelpers.ParseUtc(s.CreatedAtUtc);
            _ = MemoryWireHelpers.ParseUtc(s.UpdatedAtUtc);
        }

        foreach (var g in doc.SpaceGrants)
        {
            if (!SpaceGrantId.TryParse(g.GrantId, out _) || !spaceIds.Contains(g.SpaceId))
            {
                throw new InvalidOperationException($"Invalid grantId or missing space reference '{g.GrantId}' -> '{g.SpaceId}'.");
            }

            var eff = MemoryWireHelpers.ParseWire<SpaceGrantEffect>(g.AccessEffect);
            if (eff == SpaceGrantEffect.Deny && (g.CanRead || g.CanPropose || g.CanReadHistory || g.CanReadSource || g.CanExport))
            {
                throw new InvalidOperationException($"Contradictory Deny grant '{g.GrantId}' has true permission flags.");
            }
        }

        var itemIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in doc.MemoryItems)
        {
            if (!MemoryId.TryParse(m.MemoryId, out _) || !itemIds.Add(m.MemoryId) || !spaceIds.Contains(m.SpaceId))
            {
                throw new InvalidOperationException($"Invalid memory item '{m.MemoryId}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<MemoryKind>(m.MemoryKind);
            _ = MemoryWireHelpers.ParseWire<MemoryLifecycle>(m.Lifecycle);
            _ = MemoryWireHelpers.ParseWire<MemorySubjectKind>(m.SubjectKind);
            _ = MemoryWireHelpers.ParseWire<FactCardinality>(m.FactCardinality);
            _ = MemoryWireHelpers.ParseWire<DerivationMode>(m.DerivationMode);
            _ = MemoryWireHelpers.ParseWire<MemoryLifecycleStatus>(m.LifecycleStatus);
        }

        foreach (var r in doc.MemoryRevisions)
        {
            if (!itemIds.Contains(r.MemoryId) || r.Revision < 1)
            {
                throw new InvalidOperationException($"Invalid memory revision '{r.MemoryId}@{r.Revision}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<RevisionChangeKind>(r.ChangeKind);
            _ = MemoryWireHelpers.ParseWire<VerificationState>(r.VerificationState);
            _ = MemoryWireHelpers.ParseWire<MemoryOriginKind>(r.OriginKind);
            _ = MemoryWireHelpers.ParseWire<TimePrecision>(r.ValidFromPrecision);
            _ = MemoryWireHelpers.ParseUtc(r.RecordedAtUtc);
        }

        foreach (var rl in doc.MemoryRecallLogs)
        {
            if (!RecallLogId.TryParse(rl.LogId, out _) || rl.Revision < 1)
            {
                throw new InvalidOperationException($"Invalid recall log entry '{rl.LogId}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<RecallProjectionKind>(rl.ProjectionKind);
            _ = MemoryWireHelpers.ParseWire<RecallDeliveryOutcome>(rl.DeliveryOutcome);
            _ = MemoryWireHelpers.ParseWire<RecallTraceabilityLevel>(rl.TraceabilityLevel);
            _ = MemoryWireHelpers.ParseUtc(rl.CalledAtUtc);
        }
    }

    private sealed record CanonicalMemoryExportDocument(
        string Module,
        int SchemaVersion,
        IReadOnlyList<ExportSpaceDto> Spaces,
        IReadOnlyList<ExportSpaceGrantDto> SpaceGrants,
        IReadOnlyList<ExportFactKeyPolicyDto> FactKeyPolicies,
        IReadOnlyList<ExportMemoryItemDto> MemoryItems,
        IReadOnlyList<ExportMemoryRevisionDto> MemoryRevisions,
        IReadOnlyList<ExportSourceRefDto> SourceRefs,
        IReadOnlyList<ExportMemoryProposalDto> MemoryProposals,
        IReadOnlyList<ExportSourceLinkDto> MemorySourceLinks,
        IReadOnlyList<ExportPromotionLinkDto> MemoryPromotionLinks,
        IReadOnlyList<ExportWorkingGroupClosureDto> WorkingGroupClosures,
        IReadOnlyList<ExportSuppressedClaimDto> SuppressedClaims,
        IReadOnlyList<ExportRecallLogDto> MemoryRecallLogs);

    private sealed record ExportSpaceDto(string SpaceId, string SpaceKind, string SharedAudienceMode, string? OwnerPrincipalId, string DisplayName, string WritePolicy, string SensitivityLevel, bool IsArchived, string CreatedAtUtc, string UpdatedAtUtc);
    private sealed record ExportSpaceGrantDto(string GrantId, string SpaceId, string PrincipalId, string AccessEffect, bool CanRead, bool CanPropose, bool CanReadHistory, bool CanReadSource, bool CanExport, string GrantedByPrincipalId, string GrantedAtUtc, string? RevokedAtUtc);
    private sealed record ExportFactKeyPolicyDto(string SpaceId, string SubjectKind, string SubjectKey, string FactKey, string AuthoritativeCardinality, bool LockedByOwner, string UpdatedAtUtc);
    private sealed record ExportMemoryItemDto(string MemoryId, string SpaceId, string MemoryKind, string Lifecycle, string SubjectKind, string? SubjectKey, string? WorkingGroupKey, string? WorkingGroupOwnerPrincipalId, string? FactKey, string FactCardinality, string DerivationMode, bool RecallEnabled, string LifecycleStatus, string? InvalidationReason, string? ExpiresAtUtc, string CreatedAtUtc, string CreatedByPrincipalId);
    private sealed record ExportMemoryRevisionDto(string MemoryId, long Revision, long? BaseRevision, string ChangeKind, long? SupersedesRevision, long? InvalidatesRevision, long? CancelsRevision, long? RestoredFromRevision, long? ReplacesWordingOfRevision, string? Statement, string? Details, string? Reason, string VerificationState, string OriginKind, string? ToolEvidenceRef, string? ValidFromRaw, string ValidFromPrecision, string? ValidFromBoundUtc, string? ValidToRaw, string? ValidToPrecision, string? ValidToBoundUtc, string RecordedAtUtc, string ActorPrincipalId, string? ReviewerPrincipalId, string ServerProvenanceJson, string? ClientOriginJson);
    private sealed record ExportSourceRefDto(string SourceId, string SourceSpaceId, string SourceKind, string? LocatorRedactedLabel, string? LocatorUri, string? Excerpt, string CapturedAtUtc, string Status, string CreatedByPrincipalId);
    private sealed record ExportMemoryProposalDto(string ProposalId, int ProposalVersion, string SpaceId, string? TargetMemoryId, long? BaseRevision, string ProposalKind, string Status, string RiskLevel, string? ConflictReason, string? ConflictGroupKey, string MemoryKind, string Lifecycle, string SubjectKind, string? SubjectKey, string? WorkingGroupKey, string? WorkingGroupOwnerPrincipalId, string? ExpiresAtUtc, string? FactKey, string FactCardinality, string Statement, string? Details, string OriginKind, string? ToolEvidenceRef, string? ProposedValidFromRaw, string ProposedValidFromPrecision, string? ProposedValidToRaw, string? ProposedValidToPrecision, bool RequiresExpandedReview, string MandatoryExpandReasonsJson, string SubmittedByPrincipalId, string SubmittedAtUtc, string? ReviewedByPrincipalId, string? ReviewedAtUtc, string? ReviewNote, string? ResultingMemoryId, long? ResultingRevision, string ServerProvenanceJson, string? ClientOriginJson);
    private sealed record ExportSourceLinkDto(string LinkId, string SourceId, string TargetSpaceId, string? MemoryId, long? Revision, string? ProposalId, string ExcerptShareMode, string DerivationMode, string? ShareApprovedByPrincipalId, string? ShareApprovedAtUtc);
    private sealed record ExportPromotionLinkDto(string PromotionLinkId, string SourceMemoryId, long SourceRevision, string? TargetMemoryId, string? TargetProposalId, string CreatedAtUtc);
    private sealed record ExportWorkingGroupClosureDto(string SpaceId, string OwnerPrincipalId, string WorkingGroupKey, string CloseReason, string ClosedByPrincipalId, string ClosedAtUtc);
    private sealed record ExportSuppressedClaimDto(string SuppressionId, string SpaceId, string NormalizedClaimKey, string? SourceId, string Reason, string OriginEventId, string CreatedAtUtc, string CreatedByPrincipalId);
    private sealed record ExportRecallLogDto(string LogId, string CorrelationId, string CalledAtUtc, string PrincipalId, string PrincipalKind, string? CredentialId, string SpaceId, string MemoryId, long Revision, string ProjectionKind, string DeliveryOutcome, string TraceabilityLevel);
}
