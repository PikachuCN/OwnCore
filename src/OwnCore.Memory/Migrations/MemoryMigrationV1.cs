using OwnCore.Hosting.Storage;

namespace OwnCore.Memory.Migrations;

/// <summary>
/// data/memory/memory.db V1 物理表结构迁移（单库隔离、零跨库 ATTACH、零持久化 is_scheduled_future）。
/// </summary>
internal sealed class MemoryMigrationV1 : IModuleMigration
{
    public DbMigrationVersion Version => new(1);

    public string Description => "Create OwnCore.Memory V1 schema (spaces, grants, items, immutable revisions, timeline, proposals, sources, promotions, working-group closures, suppression, review tickets, idempotency, recall logs)";

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        var statements = new[]
        {
            """
            CREATE TABLE memory_spaces (
                space_id TEXT PRIMARY KEY,
                space_kind TEXT NOT NULL,
                shared_audience_mode TEXT NOT NULL,
                owner_principal_id TEXT NULL,
                display_name TEXT NOT NULL,
                write_policy TEXT NOT NULL,
                sensitivity_level TEXT NOT NULL,
                is_archived INTEGER NOT NULL DEFAULT 0,
                created_at_utc TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL
            );
            """,
            """
            CREATE TABLE space_grants (
                grant_id TEXT PRIMARY KEY,
                space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                principal_id TEXT NOT NULL,
                access_effect TEXT NOT NULL,
                can_read INTEGER NOT NULL,
                can_propose INTEGER NOT NULL,
                can_read_history INTEGER NOT NULL,
                can_read_source INTEGER NOT NULL,
                can_export INTEGER NOT NULL,
                granted_by_principal_id TEXT NOT NULL,
                granted_at_utc TEXT NOT NULL,
                revoked_at_utc TEXT NULL
            );
            """,
            """
            CREATE UNIQUE INDEX ux_space_grants_active
                ON space_grants(space_id, principal_id)
                WHERE revoked_at_utc IS NULL;
            """,
            """
            CREATE INDEX ix_space_grants_principal
                ON space_grants(principal_id)
                WHERE revoked_at_utc IS NULL;
            """,
            """
            CREATE TABLE fact_key_policies (
                space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                subject_kind TEXT NOT NULL,
                subject_key TEXT NOT NULL,
                fact_key TEXT NOT NULL,
                authoritative_cardinality TEXT NOT NULL,
                locked_by_owner INTEGER NOT NULL DEFAULT 0,
                updated_at_utc TEXT NOT NULL,
                PRIMARY KEY (space_id, subject_kind, subject_key, fact_key)
            );
            """,
            """
            CREATE TABLE memory_items (
                memory_id TEXT PRIMARY KEY,
                space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                memory_kind TEXT NOT NULL,
                lifecycle TEXT NOT NULL,
                subject_kind TEXT NOT NULL,
                subject_key TEXT NULL,
                working_group_key TEXT NULL,
                working_group_owner_principal_id TEXT NULL,
                fact_key TEXT NULL,
                fact_cardinality TEXT NOT NULL,
                derivation_mode TEXT NOT NULL,
                recall_enabled INTEGER NOT NULL DEFAULT 1,
                lifecycle_status TEXT NOT NULL,
                invalidation_reason TEXT NULL,
                expires_at_utc TEXT NULL,
                created_at_utc TEXT NOT NULL,
                created_by_principal_id TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX ix_memory_items_space_status
                ON memory_items(space_id, lifecycle_status, recall_enabled);
            """,
            """
            CREATE INDEX ix_memory_items_working_group
                ON memory_items(space_id, working_group_owner_principal_id, working_group_key)
                WHERE working_group_key IS NOT NULL;
            """,
            """
            CREATE TABLE memory_revisions (
                memory_id TEXT NOT NULL REFERENCES memory_items(memory_id),
                revision INTEGER NOT NULL,
                base_revision INTEGER NULL,
                change_kind TEXT NOT NULL,
                supersedes_revision INTEGER NULL,
                invalidates_revision INTEGER NULL,
                cancels_revision INTEGER NULL,
                restored_from_revision INTEGER NULL,
                replaces_wording_of_revision INTEGER NULL,
                statement TEXT NULL,
                details TEXT NULL,
                reason TEXT NULL,
                verification_state TEXT NOT NULL,
                origin_kind TEXT NOT NULL,
                tool_evidence_ref TEXT NULL,
                valid_from_raw TEXT NULL,
                valid_from_precision TEXT NOT NULL,
                valid_from_bound_utc TEXT NULL,
                valid_to_raw TEXT NULL,
                valid_to_precision TEXT NULL,
                valid_to_bound_utc TEXT NULL,
                recorded_at_utc TEXT NOT NULL,
                actor_principal_id TEXT NOT NULL,
                reviewer_principal_id TEXT NULL,
                server_provenance_json TEXT NOT NULL,
                client_origin_json TEXT NULL,
                PRIMARY KEY (memory_id, revision)
            );
            """,
            """
            CREATE TABLE memory_effective_timeline (
                memory_id TEXT NOT NULL REFERENCES memory_items(memory_id),
                revision INTEGER NOT NULL,
                effective_from_utc TEXT NULL,
                effective_to_utc TEXT NULL,
                is_approximate_bound INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (memory_id, revision)
            );
            """,
            """
            CREATE TABLE source_refs (
                source_id TEXT PRIMARY KEY,
                source_space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                source_kind TEXT NOT NULL,
                locator_redacted_label TEXT NULL,
                locator_uri TEXT NULL,
                excerpt TEXT NULL,
                captured_at_utc TEXT NOT NULL,
                status TEXT NOT NULL,
                created_by_principal_id TEXT NOT NULL
            );
            """,
            """
            CREATE TABLE memory_proposals (
                proposal_id TEXT PRIMARY KEY,
                proposal_version INTEGER NOT NULL DEFAULT 1,
                space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                target_memory_id TEXT NULL REFERENCES memory_items(memory_id),
                base_revision INTEGER NULL,
                proposal_kind TEXT NOT NULL,
                status TEXT NOT NULL,
                risk_level TEXT NOT NULL,
                conflict_reason TEXT NULL,
                conflict_group_key TEXT NULL,
                memory_kind TEXT NOT NULL,
                lifecycle TEXT NOT NULL,
                subject_kind TEXT NOT NULL,
                subject_key TEXT NULL,
                working_group_key TEXT NULL,
                working_group_owner_principal_id TEXT NULL,
                expires_at_utc TEXT NULL,
                fact_key TEXT NULL,
                fact_cardinality TEXT NOT NULL,
                statement TEXT NOT NULL,
                details TEXT NULL,
                origin_kind TEXT NOT NULL,
                tool_evidence_ref TEXT NULL,
                proposed_valid_from_raw TEXT NULL,
                proposed_valid_from_precision TEXT NOT NULL,
                proposed_valid_to_raw TEXT NULL,
                proposed_valid_to_precision TEXT NULL,
                requires_expanded_review INTEGER NOT NULL DEFAULT 0,
                mandatory_expand_reasons_json TEXT NOT NULL DEFAULT '[]',
                submitted_by_principal_id TEXT NOT NULL,
                submitted_at_utc TEXT NOT NULL,
                reviewed_by_principal_id TEXT NULL,
                reviewed_at_utc TEXT NULL,
                review_note TEXT NULL,
                resulting_memory_id TEXT NULL,
                resulting_revision INTEGER NULL,
                server_provenance_json TEXT NOT NULL,
                client_origin_json TEXT NULL
            );
            """,
            """
            CREATE INDEX ix_memory_proposals_space_status
                ON memory_proposals(space_id, status, submitted_at_utc DESC);
            """,
            """
            CREATE TABLE memory_source_links (
                link_id TEXT PRIMARY KEY,
                source_id TEXT NOT NULL REFERENCES source_refs(source_id),
                target_space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                memory_id TEXT NULL REFERENCES memory_items(memory_id),
                revision INTEGER NULL,
                proposal_id TEXT NULL REFERENCES memory_proposals(proposal_id),
                excerpt_share_mode TEXT NOT NULL DEFAULT 'owner_only',
                derivation_mode TEXT NOT NULL DEFAULT 'source_bound_derivation',
                share_approved_by_principal_id TEXT NULL,
                share_approved_at_utc TEXT NULL
            );
            """,
            """
            CREATE INDEX ix_memory_source_links_memory
                ON memory_source_links(memory_id, revision);
            """,
            """
            CREATE INDEX ix_memory_source_links_proposal
                ON memory_source_links(proposal_id);
            """,
            """
            CREATE TABLE memory_promotion_links (
                promotion_link_id TEXT PRIMARY KEY,
                source_memory_id TEXT NOT NULL REFERENCES memory_items(memory_id),
                source_revision INTEGER NOT NULL,
                target_memory_id TEXT NULL REFERENCES memory_items(memory_id),
                target_proposal_id TEXT NULL REFERENCES memory_proposals(proposal_id),
                created_at_utc TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX ix_memory_promotion_links_proposal
                ON memory_promotion_links(target_proposal_id);
            """,
            """
            CREATE INDEX ix_memory_promotion_links_target_memory
                ON memory_promotion_links(target_memory_id);
            """,
            """
            CREATE TABLE working_group_closures (
                space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                owner_principal_id TEXT NOT NULL,
                working_group_key TEXT NOT NULL,
                close_reason TEXT NOT NULL,
                closed_by_principal_id TEXT NOT NULL,
                closed_at_utc TEXT NOT NULL,
                PRIMARY KEY (space_id, owner_principal_id, working_group_key)
            );
            """,
            """
            CREATE TABLE suppressed_claims (
                suppression_id TEXT PRIMARY KEY,
                space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                normalized_claim_key TEXT NOT NULL,
                source_id TEXT NULL,
                reason TEXT NOT NULL,
                origin_event_id TEXT NOT NULL,
                created_at_utc TEXT NOT NULL,
                created_by_principal_id TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX ix_suppressed_claims_lookup
                ON suppressed_claims(space_id, normalized_claim_key);
            """,
            """
            CREATE TABLE review_confirm_tickets (
                ticket_id TEXT PRIMARY KEY,
                proposal_id TEXT NOT NULL REFERENCES memory_proposals(proposal_id),
                reviewer_principal_id TEXT NOT NULL,
                view_level TEXT NOT NULL,
                base_state_hash TEXT NOT NULL,
                final_effective_hash TEXT NOT NULL,
                requires_expanded_review INTEGER NOT NULL,
                issued_at_utc TEXT NOT NULL,
                expires_at_utc TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX ix_review_confirm_tickets_proposal
                ON review_confirm_tickets(proposal_id, reviewer_principal_id);
            """,
            """
            CREATE TABLE idempotency_records (
                principal_id TEXT NOT NULL,
                space_id TEXT NOT NULL,
                idempotency_key TEXT NOT NULL,
                request_sha256 TEXT NOT NULL,
                http_status INTEGER NOT NULL,
                target_resource_kind TEXT NOT NULL,
                target_resource_id TEXT NOT NULL,
                target_revision INTEGER NULL,
                created_at_utc TEXT NOT NULL,
                expires_at_utc TEXT NOT NULL,
                PRIMARY KEY (principal_id, space_id, idempotency_key)
            );
            """,
            """
            CREATE TABLE memory_recall_logs (
                log_id TEXT PRIMARY KEY,
                correlation_id TEXT NOT NULL,
                called_at_utc TEXT NOT NULL,
                principal_id TEXT NOT NULL,
                principal_kind TEXT NOT NULL,
                credential_id TEXT NULL,
                space_id TEXT NOT NULL,
                memory_id TEXT NOT NULL,
                revision INTEGER NOT NULL,
                projection_kind TEXT NOT NULL,
                delivery_outcome TEXT NOT NULL,
                traceability_level TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX ix_memory_recall_logs_principal_time
                ON memory_recall_logs(principal_id, called_at_utc DESC);
            """,
            """
            CREATE INDEX ix_memory_recall_logs_memory_time
                ON memory_recall_logs(memory_id, called_at_utc DESC);
            """,
            """
            CREATE INDEX ix_memory_recall_logs_correlation
                ON memory_recall_logs(correlation_id);
            """
        };

        foreach (var sql in statements)
        {
            await session.ExecuteNonQueryAsync(sql, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
        }
    }
}
