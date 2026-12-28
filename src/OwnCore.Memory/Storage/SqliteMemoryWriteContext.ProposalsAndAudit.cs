using System.Text.Json;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// 事务内仓储分部：候选提议、防复活抑制、短期审阅票据、幂等索引与 12 列召回留痕。
/// </summary>
internal sealed partial class SqliteMemoryWriteContext
{
    public async Task<MemoryProposalRecord?> GetProposalAsync(string proposalId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            SqliteMemoryRecordMappers.SelectProposalColumns + " FROM memory_proposals WHERE proposal_id = @pid;",
            new[] { new SqlParam("@pid", proposalId) },
            SqliteMemoryRecordMappers.MapProposal,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task<IReadOnlyList<MemoryProposalRecord>> ListProposalsAsync(string? spaceId, ProposalStatus? status, CancellationToken ct)
    {
        var clauses = new List<string>();
        var parameters = new List<SqlParam>();
        if (!string.IsNullOrWhiteSpace(spaceId))
        {
            clauses.Add("space_id = @sid");
            parameters.Add(new SqlParam("@sid", spaceId));
        }

        if (status.HasValue)
        {
            clauses.Add("status = @st");
            parameters.Add(new SqlParam("@st", MemoryWireHelpers.ToWire(status.Value)));
        }

        var where = clauses.Count > 0 ? " WHERE " + string.Join(" AND ", clauses) : string.Empty;
        return session.QueryAsync(
            SqliteMemoryRecordMappers.SelectProposalColumns + " FROM memory_proposals" + where + " ORDER BY submitted_at_utc ASC, proposal_id ASC;",
            parameters,
            SqliteMemoryRecordMappers.MapProposal,
            ct);
    }

    public Task<IReadOnlyList<MemoryProposalRecord>> ListPendingProposalsInSpacesAsync(IReadOnlyCollection<string>? spaceIds, CancellationToken ct)
    {
        if (spaceIds is not null && spaceIds.Count == 0)
        {
            return Task.FromResult<IReadOnlyList<MemoryProposalRecord>>(Array.Empty<MemoryProposalRecord>());
        }

        if (spaceIds is null)
        {
            return session.QueryAsync(
                SqliteMemoryRecordMappers.SelectProposalColumns + " FROM memory_proposals WHERE status = 'pending' ORDER BY submitted_at_utc ASC, proposal_id ASC;",
                Array.Empty<SqlParam>(),
                SqliteMemoryRecordMappers.MapProposal,
                ct);
        }

        var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("sp", spaceIds);
        return session.QueryAsync(
            SqliteMemoryRecordMappers.SelectProposalColumns + $" FROM memory_proposals WHERE status = 'pending' AND space_id IN ({inClause}) ORDER BY submitted_at_utc ASC, proposal_id ASC;",
            parameters,
            SqliteMemoryRecordMappers.MapProposal,
            ct);
    }

    public Task InsertProposalAsync(MemoryProposalRecord p, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO memory_proposals (
                proposal_id, proposal_version, space_id, target_memory_id, base_revision,
                proposal_kind, status, risk_level, conflict_reason, conflict_group_key,
                memory_kind, lifecycle, subject_kind, subject_key,
                working_group_key, working_group_owner_principal_id, expires_at_utc,
                fact_key, fact_cardinality, statement, details,
                origin_kind, tool_evidence_ref,
                proposed_valid_from_raw, proposed_valid_from_precision,
                proposed_valid_to_raw, proposed_valid_to_precision,
                requires_expanded_review, mandatory_expand_reasons_json,
                submitted_by_principal_id, submitted_at_utc,
                reviewed_by_principal_id, reviewed_at_utc, review_note,
                resulting_memory_id, resulting_revision,
                server_provenance_json, client_origin_json, display_title
            ) VALUES (
                @pid, @pver, @sid, @tmid, @brev,
                @pk, @st, @rl, @cr, @cgk,
                @mk, @lc, @sk, @skey,
                @wgk, @wgo, @exp,
                @fk, @fc, @stmt, @det,
                @ok, @ter,
                @vfr, @vfp,
                @vtr, @vtp,
                @reqe, @reasons,
                @sby, @sat,
                @rby, @rat, @rnote,
                @rmid, @rrev,
                @spj, @coj, @dtitle
            );
            """,
            new[]
            {
                new SqlParam("@pid", p.ProposalId),
                new SqlParam("@pver", p.ProposalVersion),
                new SqlParam("@sid", p.SpaceId),
                new SqlParam("@tmid", p.TargetMemoryId),
                new SqlParam("@brev", p.BaseRevision),
                new SqlParam("@pk", MemoryWireHelpers.ToWire(p.ProposalKind)),
                new SqlParam("@st", MemoryWireHelpers.ToWire(p.Status)),
                new SqlParam("@rl", MemoryWireHelpers.ToWire(p.RiskLevel)),
                new SqlParam("@cr", p.ConflictReason),
                new SqlParam("@cgk", p.ConflictGroupKey),
                new SqlParam("@mk", MemoryWireHelpers.ToWire(p.MemoryKind)),
                new SqlParam("@lc", MemoryWireHelpers.ToWire(p.Lifecycle)),
                new SqlParam("@sk", MemoryWireHelpers.ToWire(p.SubjectKind)),
                new SqlParam("@skey", p.SubjectKey),
                new SqlParam("@wgk", p.WorkingGroupKey),
                new SqlParam("@wgo", p.WorkingGroupOwnerPrincipalId),
                new SqlParam("@exp", p.ExpiresAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(p.ExpiresAtUtc.Value) : null),
                new SqlParam("@fk", p.FactKey),
                new SqlParam("@fc", MemoryWireHelpers.ToWire(p.FactCardinality)),
                new SqlParam("@stmt", p.Statement),
                new SqlParam("@det", p.Details),
                new SqlParam("@ok", MemoryWireHelpers.ToWire(p.OriginKind)),
                new SqlParam("@ter", p.ToolEvidenceRef),
                new SqlParam("@vfr", p.ProposedValidFromRaw),
                new SqlParam("@vfp", MemoryWireHelpers.ToWire(p.ProposedValidFromPrecision)),
                new SqlParam("@vtr", p.ProposedValidToRaw),
                new SqlParam("@vtp", p.ProposedValidToPrecision.HasValue ? MemoryWireHelpers.ToWire(p.ProposedValidToPrecision.Value) : null),
                new SqlParam("@reqe", p.RequiresExpandedReview ? 1 : 0),
                new SqlParam("@reasons", JsonSerializer.Serialize(p.MandatoryExpandReasons)),
                new SqlParam("@sby", p.SubmittedByPrincipalId),
                new SqlParam("@sat", MemoryWireHelpers.FormatUtc(p.SubmittedAtUtc)),
                new SqlParam("@rby", p.ReviewedByPrincipalId),
                new SqlParam("@rat", p.ReviewedAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(p.ReviewedAtUtc.Value) : null),
                new SqlParam("@rnote", p.ReviewNote),
                new SqlParam("@rmid", p.ResultingMemoryId),
                new SqlParam("@rrev", p.ResultingRevision),
                new SqlParam("@spj", JsonSerializer.Serialize(p.ServerProvenance, MemoryWireHelpers.StrictJsonOptions)),
                new SqlParam("@coj", p.ClientOrigin is null ? null : JsonSerializer.Serialize(p.ClientOrigin, MemoryWireHelpers.StrictJsonOptions)),
                new SqlParam("@dtitle", p.DisplayTitle)
            },
            ct);

    public Task UpdateProposalReviewResultAsync(
        string proposalId,
        ProposalStatus status,
        string reviewerPrincipalId,
        DateTimeOffset reviewedAtUtc,
        string? reviewNote,
        string? resultingMemoryId,
        long? resultingRevision,
        CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            UPDATE memory_proposals
            SET status = @st,
                proposal_version = proposal_version + 1,
                reviewed_by_principal_id = @rby,
                reviewed_at_utc = @rat,
                review_note = @rnote,
                resulting_memory_id = @rmid,
                resulting_revision = @rrev
            WHERE proposal_id = @pid;
            """,
            new[]
            {
                new SqlParam("@pid", proposalId),
                new SqlParam("@st", MemoryWireHelpers.ToWire(status)),
                new SqlParam("@rby", reviewerPrincipalId),
                new SqlParam("@rat", MemoryWireHelpers.FormatUtc(reviewedAtUtc)),
                new SqlParam("@rnote", reviewNote),
                new SqlParam("@rmid", resultingMemoryId),
                new SqlParam("@rrev", resultingRevision)
            },
            ct);

    public async Task<bool> HasSuppressedClaimAsync(string spaceId, string normalizedClaimKey, CancellationToken ct)
    {
        var count = Convert.ToInt64(await session.ExecuteScalarAsync(
            "SELECT COUNT(*) FROM suppressed_claims WHERE space_id = @sid AND normalized_claim_key = @ck;",
            new[] { new SqlParam("@sid", spaceId), new SqlParam("@ck", normalizedClaimKey) },
            ct).ConfigureAwait(false));
        return count > 0;
    }

    public Task InsertSuppressedClaimAsync(SuppressedClaimRecord c, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO suppressed_claims (
                suppression_id, space_id, normalized_claim_key, source_id, reason, origin_event_id, created_at_utc, created_by_principal_id
            ) VALUES (@id, @sid, @ck, @src, @rsn, @oe, @cat, @cby);
            """,
            new[]
            {
                new SqlParam("@id", c.SuppressionId),
                new SqlParam("@sid", c.SpaceId),
                new SqlParam("@ck", c.NormalizedClaimKey),
                new SqlParam("@src", c.SourceId),
                new SqlParam("@rsn", c.Reason),
                new SqlParam("@oe", c.OriginEventId),
                new SqlParam("@cat", MemoryWireHelpers.FormatUtc(c.CreatedAtUtc)),
                new SqlParam("@cby", c.CreatedByPrincipalId)
            },
            ct);

    public async Task<ReviewConfirmTicketRecord?> GetReviewTicketAsync(string ticketId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT ticket_id, proposal_id, reviewer_principal_id, view_level, base_state_hash, final_effective_hash, requires_expanded_review, issued_at_utc, expires_at_utc FROM review_confirm_tickets WHERE ticket_id = @tid;",
            new[] { new SqlParam("@tid", ticketId) },
            SqliteMemoryRecordMappers.MapReviewTicket,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task InsertReviewTicketAsync(ReviewConfirmTicketRecord t, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO review_confirm_tickets (
                ticket_id, proposal_id, reviewer_principal_id, view_level,
                base_state_hash, final_effective_hash, requires_expanded_review,
                issued_at_utc, expires_at_utc
            ) VALUES (@tid, @pid, @rpid, @vl, @bsh, @feh, @req, @iat, @eat);
            """,
            new[]
            {
                new SqlParam("@tid", t.TicketId),
                new SqlParam("@pid", t.ProposalId),
                new SqlParam("@rpid", t.ReviewerPrincipalId),
                new SqlParam("@vl", MemoryWireHelpers.ToWire(t.ViewLevel)),
                new SqlParam("@bsh", t.BaseStateHash),
                new SqlParam("@feh", t.FinalEffectiveHash),
                new SqlParam("@req", t.RequiresExpandedReview ? 1 : 0),
                new SqlParam("@iat", MemoryWireHelpers.FormatUtc(t.IssuedAtUtc)),
                new SqlParam("@eat", MemoryWireHelpers.FormatUtc(t.ExpiresAtUtc))
            },
            ct);

    public Task DeleteReviewTicketAsync(string ticketId, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "DELETE FROM review_confirm_tickets WHERE ticket_id = @tid;",
            new[] { new SqlParam("@tid", ticketId) },
            ct);

    public Task DeleteReviewTicketsForProposalAsync(string proposalId, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "DELETE FROM review_confirm_tickets WHERE proposal_id = @pid;",
            new[] { new SqlParam("@pid", proposalId) },
            ct);

    public Task DeleteExpiredReviewTicketsAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "DELETE FROM review_confirm_tickets WHERE expires_at_utc <= @now;",
            new[] { new SqlParam("@now", MemoryWireHelpers.FormatUtc(nowUtc)) },
            ct);

    public async Task<IdempotencyRecord?> GetIdempotencyRecordAsync(string principalId, string spaceId, string key, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT principal_id, space_id, idempotency_key, request_sha256, http_status, target_resource_kind, target_resource_id, target_revision, created_at_utc, expires_at_utc FROM idempotency_records WHERE principal_id = @pid AND space_id = @sid AND idempotency_key = @k;",
            new[]
            {
                new SqlParam("@pid", principalId),
                new SqlParam("@sid", spaceId),
                new SqlParam("@k", key)
            },
            SqliteMemoryRecordMappers.MapIdempotency,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task UpsertIdempotencyRecordAsync(IdempotencyRecord r, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO idempotency_records (
                principal_id, space_id, idempotency_key, request_sha256, http_status,
                target_resource_kind, target_resource_id, target_revision, created_at_utc, expires_at_utc
            ) VALUES (@pid, @sid, @k, @sha, @st, @rk, @rid, @rrev, @cat, @eat)
            ON CONFLICT(principal_id, space_id, idempotency_key) DO UPDATE SET
                request_sha256 = excluded.request_sha256,
                http_status = excluded.http_status,
                target_resource_kind = excluded.target_resource_kind,
                target_resource_id = excluded.target_resource_id,
                target_revision = excluded.target_revision,
                created_at_utc = excluded.created_at_utc,
                expires_at_utc = excluded.expires_at_utc;
            """,
            new[]
            {
                new SqlParam("@pid", r.PrincipalId),
                new SqlParam("@sid", r.SpaceId),
                new SqlParam("@k", r.IdempotencyKey),
                new SqlParam("@sha", r.RequestSha256),
                new SqlParam("@st", r.HttpStatus),
                new SqlParam("@rk", r.TargetResourceKind),
                new SqlParam("@rid", r.TargetResourceId),
                new SqlParam("@rrev", r.TargetRevision),
                new SqlParam("@cat", MemoryWireHelpers.FormatUtc(r.CreatedAtUtc)),
                new SqlParam("@eat", MemoryWireHelpers.FormatUtc(r.ExpiresAtUtc))
            },
            ct);

    public Task DeleteExpiredIdempotencyRecordsAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "DELETE FROM idempotency_records WHERE expires_at_utc <= @now;",
            new[] { new SqlParam("@now", MemoryWireHelpers.FormatUtc(nowUtc)) },
            ct);

    public async Task InsertRecallLogsAsync(IReadOnlyList<MemoryRecallLogRecord> logs, CancellationToken ct)
    {
        foreach (var l in logs)
        {
            await session.ExecuteNonQueryAsync("""
                INSERT INTO memory_recall_logs (
                    log_id, correlation_id, called_at_utc, principal_id, principal_kind, credential_id,
                    space_id, memory_id, revision, projection_kind, delivery_outcome, traceability_level
                ) VALUES (@lid, @cid, @cat, @pid, @pk, @cred, @sid, @mid, @rev, @proj, @outc, @tr);
                """,
                new[]
                {
                    new SqlParam("@lid", l.LogId),
                    new SqlParam("@cid", l.CorrelationId),
                    new SqlParam("@cat", MemoryWireHelpers.FormatUtc(l.CalledAtUtc)),
                    new SqlParam("@pid", l.PrincipalId),
                    new SqlParam("@pk", l.PrincipalKind),
                    new SqlParam("@cred", l.CredentialId),
                    new SqlParam("@sid", l.SpaceId),
                    new SqlParam("@mid", l.MemoryId),
                    new SqlParam("@rev", l.Revision),
                    new SqlParam("@proj", MemoryWireHelpers.ToWire(l.ProjectionKind)),
                    new SqlParam("@outc", MemoryWireHelpers.ToWire(l.DeliveryOutcome)),
                    new SqlParam("@tr", MemoryWireHelpers.ToWire(l.TraceabilityLevel))
                },
                ct).ConfigureAwait(false);
        }
    }

    public Task UpdateRecallLogDeliveryOutcomeAsync(string correlationId, RecallDeliveryOutcome outcome, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "UPDATE memory_recall_logs SET delivery_outcome = @outc WHERE correlation_id = @cid;",
            new[]
            {
                new SqlParam("@cid", correlationId),
                new SqlParam("@outc", MemoryWireHelpers.ToWire(outcome))
            },
            ct);

    public Task<IReadOnlyList<MemoryRecallLogRecord>> QueryRecallLogsAsync(
        string? principalId,
        string? memoryId,
        string? correlationId,
        int limit,
        CancellationToken ct)
    {
        var (sql, parameters) = SqliteMemoryRecordMappers.BuildRecallLogsQuery(principalId, memoryId, correlationId, limit);
        return session.QueryAsync(sql, parameters, SqliteMemoryRecordMappers.MapRecallLog, ct);
    }
}
