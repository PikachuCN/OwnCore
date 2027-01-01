using System.Text.Json;
using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// Canonical JSON v1/v2 干净空库导入器（拒绝非空库、严格按拓扑序恢复多级文件夹并重建派生表 memory_effective_timeline）。
/// </summary>
internal static class MemoryCleanStoreImporter
{
    public static async Task ImportAsync(
        IModuleSqlExecutor<MemoryStorageMarker> cleanStoreExecutor,
        Stream utf8JsonInput,
        CancellationToken ct = default)
    {
        CanonicalMemoryExportDocument doc;
        try
        {
            doc = await JsonSerializer.DeserializeAsync<CanonicalMemoryExportDocument>(
                utf8JsonInput,
                MemoryExportSchema.StrictExportJsonOptions,
                ct).ConfigureAwait(false)
                ?? throw new InvalidOperationException("Memory canonical JSON export deserialized to null.");
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException($"Corrupted OwnCore.Memory canonical JSON export: {ex.Message}", ex);
        }

        MemoryExportSchema.ValidateDocument(doc);

        await cleanStoreExecutor.ExecuteInTransactionAsync(async (session, token) =>
        {
            var existingSpaces = Convert.ToInt64(await session.ExecuteScalarAsync("SELECT COUNT(*) FROM memory_spaces;", Array.Empty<SqlParam>(), token).ConfigureAwait(false));
            if (existingSpaces > 0)
            {
                throw new InvalidOperationException("Refusing to import OwnCore.Memory canonical JSON into a non-empty memory store.");
            }

            await MemoryModule.Settings.ImportAsync(session, doc.SchemaVersion, doc.Settings, token);
            await ImportSpacesFoldersAndItemsAsync(session, doc, token).ConfigureAwait(false);
            await ImportProposalsAndAuditAsync(session, doc, token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);
    }

    private static async Task ImportSpacesFoldersAndItemsAsync(ISqlTransactionSession session, CanonicalMemoryExportDocument doc, CancellationToken token)
    {
        foreach (var s in doc.Spaces)
        {
            await session.ExecuteNonQueryAsync("""
                INSERT INTO memory_spaces (space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc, icon_key)
                VALUES (@id, @kind, @aud, @owner, @name, @wp, @sens, @arch, @cat, @uat, @icon);
                """,
                new[]
                {
                    new SqlParam("@id", s.SpaceId), new SqlParam("@kind", s.SpaceKind), new SqlParam("@aud", s.SharedAudienceMode),
                    new SqlParam("@owner", s.OwnerPrincipalId), new SqlParam("@name", s.DisplayName), new SqlParam("@wp", s.WritePolicy),
                    new SqlParam("@sens", s.SensitivityLevel), new SqlParam("@arch", s.IsArchived ? 1 : 0),
                    new SqlParam("@cat", s.CreatedAtUtc), new SqlParam("@uat", s.UpdatedAtUtc),
                    new SqlParam("@icon", s.IconKey)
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

        if (doc.Folders is { Count: > 0 })
        {
            var orderedFolders = MemoryExportSchema.OrderFoldersTopologically(doc.Folders);
            foreach (var f in orderedFolders)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_folders (folder_id, space_id, parent_folder_id, display_name, normalized_name, sort_order, revision, created_at_utc, updated_at_utc, created_by_principal_id, icon_key)
                    VALUES (@fid, @sid, @pid, @name, @norm, @ord, @rev, @cat, @uat, @cby, @icon);
                    """,
                    new[]
                    {
                        new SqlParam("@fid", f.FolderId),
                        new SqlParam("@sid", f.SpaceId),
                        new SqlParam("@pid", f.ParentFolderId),
                        new SqlParam("@name", f.DisplayName),
                        new SqlParam("@norm", f.NormalizedName),
                        new SqlParam("@ord", f.SortOrder),
                        new SqlParam("@rev", f.Revision),
                        new SqlParam("@cat", f.CreatedAtUtc),
                        new SqlParam("@uat", f.UpdatedAtUtc),
                        new SqlParam("@cby", f.CreatedByPrincipalId),
                        new SqlParam("@icon", f.IconKey)
                    }, token).ConfigureAwait(false);
            }
        }

        foreach (var m in doc.MemoryItems)
        {
            await session.ExecuteNonQueryAsync("""
                INSERT INTO memory_items (memory_id, space_id, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality, derivation_mode, recall_enabled, lifecycle_status, invalidation_reason, expires_at_utc, created_at_utc, created_by_principal_id, folder_id, closed_at_utc)
                VALUES (@mid, @sid, @mk, @lc, @sk, @skey, @wgk, @wgo, @fk, @fc, @dm, @re, @ls, @ir, @exp, @cat, @cby, @fid, @clat);
                """,
                new[]
                {
                    new SqlParam("@mid", m.MemoryId), new SqlParam("@sid", m.SpaceId), new SqlParam("@mk", m.MemoryKind),
                    new SqlParam("@lc", m.Lifecycle), new SqlParam("@sk", m.SubjectKind), new SqlParam("@skey", m.SubjectKey),
                    new SqlParam("@wgk", m.WorkingGroupKey), new SqlParam("@wgo", m.WorkingGroupOwnerPrincipalId),
                    new SqlParam("@fk", m.FactKey), new SqlParam("@fc", m.FactCardinality), new SqlParam("@dm", m.DerivationMode),
                    new SqlParam("@re", m.RecallEnabled ? 1 : 0), new SqlParam("@ls", m.LifecycleStatus),
                    new SqlParam("@ir", m.InvalidationReason), new SqlParam("@exp", m.ExpiresAtUtc),
                    new SqlParam("@cat", m.CreatedAtUtc), new SqlParam("@cby", m.CreatedByPrincipalId),
                    new SqlParam("@fid", m.FolderId), new SqlParam("@clat", m.ClosedAtUtc)
                }, token).ConfigureAwait(false);
        }

        var revisionsByMemory = new Dictionary<string, List<MemoryRevisionRecord>>(StringComparer.Ordinal);
        foreach (var rv in doc.MemoryRevisions)
        {
            await session.ExecuteNonQueryAsync("""
                INSERT INTO memory_revisions (memory_id, revision, base_revision, change_kind, supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision, statement, details, reason, verification_state, origin_kind, tool_evidence_ref, valid_from_raw, valid_from_precision, valid_from_bound_utc, valid_to_raw, valid_to_precision, valid_to_bound_utc, recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json, display_title)
                VALUES (@mid, @rev, @base, @ck, @sup, @inv, @can, @res, @repw, @stmt, @det, @rsn, @vs, @ok, @ter, @vfr, @vfp, @vfb, @vtr, @vtp, @vtb, @rec, @act, @rvw, @spj, @coj, @dtitle);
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
                    new SqlParam("@spj", rv.ServerProvenanceJson), new SqlParam("@coj", rv.ClientOriginJson),
                    new SqlParam("@dtitle", rv.DisplayTitle)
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
                rv.ClientOriginJson is null ? null : JsonSerializer.Deserialize<ClientOriginDeclaration>(rv.ClientOriginJson, MemoryWireHelpers.StrictJsonOptions),
                rv.DisplayTitle);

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
    }

    private static async Task ImportProposalsAndAuditAsync(ISqlTransactionSession session, CanonicalMemoryExportDocument doc, CancellationToken token)
    {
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
                INSERT INTO memory_proposals (proposal_id, proposal_version, space_id, target_memory_id, base_revision, proposal_kind, status, risk_level, conflict_reason, conflict_group_key, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, expires_at_utc, fact_key, fact_cardinality, statement, details, origin_kind, tool_evidence_ref, proposed_valid_from_raw, proposed_valid_from_precision, proposed_valid_to_raw, proposed_valid_to_precision, requires_expanded_review, mandatory_expand_reasons_json, submitted_by_principal_id, submitted_at_utc, reviewed_by_principal_id, reviewed_at_utc, review_note, resulting_memory_id, resulting_revision, server_provenance_json, client_origin_json, display_title)
                VALUES (@pid, @pver, @sid, @tmid, @brev, @pk, @st, @rl, @cr, @cgk, @mk, @lc, @sk, @skey, @wgk, @wgo, @exp, @fk, @fc, @stmt, @det, @ok, @ter, @vfr, @vfp, @vtr, @vtp, @reqe, @reasons, @sby, @sat, @rby, @rat, @rnote, @rmid, @rrev, @spj, @coj, @dtitle);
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
                    new SqlParam("@coj", pr.ClientOriginJson), new SqlParam("@dtitle", pr.DisplayTitle)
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

        if (doc.FolderAuditLogs is { Count: > 0 })
        {
            foreach (var al in doc.FolderAuditLogs)
            {
                await session.ExecuteNonQueryAsync("""
                    INSERT INTO memory_folder_audit_logs (audit_id, correlation_id, occurred_at_utc, actor_principal_id, space_id, action_kind, target_id, from_folder_id, to_folder_id, target_revision)
                    VALUES (@aid, @cid, @at, @act, @sid, @kind, @tid, @from, @to, @rev);
                    """,
                    new[]
                    {
                        new SqlParam("@aid", al.AuditId),
                        new SqlParam("@cid", al.CorrelationId),
                        new SqlParam("@at", al.OccurredAtUtc),
                        new SqlParam("@act", al.ActorPrincipalId),
                        new SqlParam("@sid", al.SpaceId),
                        new SqlParam("@kind", al.ActionKind),
                        new SqlParam("@tid", al.TargetId),
                        new SqlParam("@from", al.FromFolderId),
                        new SqlParam("@to", al.ToFolderId),
                        new SqlParam("@rev", al.TargetRevision)
                    }, token).ConfigureAwait(false);
            }
        }
    }
}
