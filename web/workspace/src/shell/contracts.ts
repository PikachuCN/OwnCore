/**
 * 与 docs/contracts/ 及后端 OwnCore.Memory.Contracts v2（C1.5 校准）严格对齐的共享契约类型。
 * 所有标识格式必须符合正式规范（mem_ / spc_ / prop_ / src_ / gnt_ / prg_ / rcl_ / revt_ + 32 位小写十六进制）。
 */

export type LocaleCode = 'zh-CN' | 'en-US';

export type MemorySpaceKind = 'owner_private' | 'agent_private' | 'shared';
export type SharedAudienceMode = 'explicit_grants' | 'all_enabled_members';
export type SpaceGrantEffect = 'allow' | 'deny';
export type SpaceWritePolicy = 'manual_review' | 'auto_accept_new_only';
export type MemoryKind = 'fact' | 'preference' | 'decision' | 'event' | 'context' | 'experience';
export type MemoryLifecycle = 'short_term' | 'long_term';
export type MemoryLifecycleStatus = 'active' | 'inactive_expired' | 'archived' | 'purged';
export type MemorySubjectKind = 'owner' | 'person' | 'agent' | 'project' | 'module' | 'general';
export type ShortTermInvalidationReason = 'expired' | 'task_completed' | 'task_canceled' | 'superseded' | 'closed_by_actor';
export type FactCardinality = 'single' | 'multi';
export type VerificationState = 'auto_accepted' | 'owner_confirmed';
export type MemoryOriginKind = 'owner_statement' | 'agent_inferred' | 'tool_verified' | 'imported';
export type RevisionChangeKind =
  | 'initial'
  | 'fact_change'
  | 'correction'
  | 'rollback'
  | 'postpone_scheduled'
  | 'cancel_scheduled'
  | 'backfill'
  | 'wording_fix';
export type ProposalKind = 'create' | 'fact_change' | 'correction' | 'postpone_scheduled' | 'cancel_scheduled';
export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'superseded';
export type ProposalRiskLevel = 'normal' | 'high_conflict' | 'high_cross_space';
export type TimePrecision = 'exact_utc' | 'date' | 'month' | 'year' | 'unknown';
export type ValidityCertainty = 'confirmed_after_recorded' | 'unknown_start_prior_to_record';
export type SourceStatus = 'active' | 'deleted' | 'purged';
export type SourceAvailability = 'visible' | 'restricted' | 'deleted';
export type ExcerptShareMode = 'owner_only' | 'source_space_members' | 'target_space_members';
export type DerivationMode = 'owner_standalone_conclusion' | 'source_bound_derivation';
export type RecallRecordKind = 'simulated_preview' | 'actual_recall_delivery';
export type RecallDeliveryOutcome = 'selected_not_confirmed' | 'server_write_completed' | 'client_aborted_or_write_failed';
export type RecallTraceabilityLevel = 'exact_revision_pointer' | 'partial_projected';
export type RecallProjectionKind = 'conclusion_only' | 'conclusion_with_sources' | 'uncertain_start_conclusion';
export type PreviewScopeKind = 'identity_ceiling' | 'specific_credential';
export type ReviewViewLevel = 'card' | 'full_effective';
export type BatchApprovalItemStatus = 'approved' | 'rejected';
export type MemoryFolderScopeMode = 'direct' | 'subtree';

export interface ServerProvenance {
  readonly channel: string;
  readonly authScheme: string;
  readonly correlationId: string;
  readonly credentialId?: string | null;
}

export interface WorkingGroupRefDto {
  readonly spaceId: string;
  readonly ownerPrincipalId?: string | null;
  readonly workingGroupKey: string;
}

export interface MemoryRevisionRefDto {
  readonly memoryId: string;
  readonly revision: number;
}

export interface ClientOriginDeclaration {
  readonly originChannel?: string | null;
  readonly entryPoint?: string | null;
}

export interface FuzzyTimeValueDto {
  readonly raw: string | null;
  readonly precision: TimePrecision;
}

export interface PostHocAuditDto {
  readonly laterRetractedByRevision: number;
  readonly retractedAtUtc: string;
}

export interface ProposalSourceInputDto {
  readonly sourceId?: string | null;
  readonly sourceSpaceId: string;
  /** 缺省时服务端唯一安全默认值为 'owner_only'；显式 null 将被拒绝。 */
  readonly excerptShareMode?: ExcerptShareMode;
  readonly sourceKind: string;
  readonly locatorRedactedLabel?: string | null;
  readonly excerpt?: string | null;
}

export interface MemorySourceViewDto {
  readonly sourceId: string;
  readonly availability: SourceAvailability;
  readonly excerptShareMode: ExcerptShareMode;
  readonly locatorRedactedLabel: string | null;
  readonly excerpt: string | null;
}

export interface CreateMemoryProposalRequest {
  readonly spaceId: string;
  readonly targetMemoryId?: string | null;
  readonly baseRevision?: number | null;
  readonly proposalKind: ProposalKind;
  readonly memoryKind: MemoryKind;
  readonly lifecycle: MemoryLifecycle;
  readonly subjectKind?: MemorySubjectKind;
  readonly subjectKey?: string | null;
  readonly workingGroup?: WorkingGroupRefDto | null;
  readonly expiresAtUtc?: string | null;
  readonly promotedFromRefs?: readonly MemoryRevisionRefDto[];
  readonly factKey?: string | null;
  readonly factCardinality?: FactCardinality;
  readonly displayTitle?: string | null;
  readonly statement: string;
  readonly details?: string | null;
  readonly originKind: MemoryOriginKind;
  readonly toolEvidenceRef?: string | null;
  readonly proposedValidFrom?: FuzzyTimeValueDto | null;
  readonly proposedValidTo?: FuzzyTimeValueDto | null;
  readonly clientOrigin?: ClientOriginDeclaration | null;
  readonly sources?: readonly ProposalSourceInputDto[];
}

export interface CreateMemoryProposalResponse {
  readonly proposalId: string;
  readonly spaceId: string;
  readonly status: ProposalStatus;
  readonly riskLevel: ProposalRiskLevel;
  readonly conflictReason: string | null;
  readonly verificationState: VerificationState | null;
  readonly resultingMemoryId: string | null;
  readonly resultingRevision: number | null;
  readonly submittedByPrincipalId: string;
  readonly submittedAtUtc: string;
  readonly requiresExpandedReview?: boolean;
  readonly mandatoryExpandReasons?: readonly string[] | null;
  readonly conflictGroupKey?: string | null;
  readonly cardReviewTicketId?: string | null;
}

export interface ApproveMemoryProposalRequest {
  readonly reviewTicketId: string;
  readonly expectedLatestRevision?: number | null;
  readonly changeKind: RevisionChangeKind;
  readonly editedDisplayTitle?: string | null;
  readonly clearDisplayTitle?: boolean;
  readonly editedStatement?: string | null;
  readonly editedDetails?: string | null;
  readonly validFrom?: FuzzyTimeValueDto | null;
  readonly validTo?: FuzzyTimeValueDto | null;
  readonly derivationMode: DerivationMode;
  /** 缺省时服务端唯一安全默认值为 'owner_only'；显式 null 将被拒绝。 */
  readonly excerptShareMode?: ExcerptShareMode;
  readonly reviewNote?: string | null;
}

export interface ApproveMemoryProposalResponse {
  readonly proposalId: string;
  readonly proposalStatus: ProposalStatus;
  readonly memoryId: string;
  readonly spaceId: string;
  readonly revision: number;
  readonly changeKind: RevisionChangeKind;
  readonly verificationState: VerificationState;
  readonly invalidatesRevision: number | null;
  readonly supersedesRevision: number | null;
  readonly cancelsRevision: number | null;
  readonly recordedAtUtc: string;
  readonly replacesWordingOfRevision?: number | null;
}

export interface BatchApproveProposalItemDto {
  readonly proposalId: string;
  readonly approval: ApproveMemoryProposalRequest;
}

export interface BatchApproveProposalsRequest {
  readonly items: readonly BatchApproveProposalItemDto[];
}

export interface BatchApproveProposalItemResultDto {
  readonly proposalId: string;
  readonly status: BatchApprovalItemStatus;
  readonly errorCode?: string;
  readonly staleReasons?: readonly string[];
  readonly resultingMemoryId?: string;
  readonly resultingRevision?: number;
}

export interface BatchApproveProposalsResponse {
  readonly results: readonly BatchApproveProposalItemResultDto[];
}

export interface MemoryRecallRequest {
  readonly memoryId?: string | null;
  readonly query?: string | null;
  readonly spaceIds?: readonly string[] | null;
  readonly folderId?: string | null;
  readonly folderScope?: MemoryFolderScopeMode | null;
  readonly lifecycle?: MemoryLifecycle | null;
  readonly workingGroup?: WorkingGroupRefDto | null;
  readonly onlyOwnerConfirmed?: boolean;
  readonly includeSourceRefs?: boolean;
  readonly knowledgeAsOfUtc?: string | null;
  readonly factAsOfUtc?: string | null;
  readonly includeUnknownStart?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface MemoryRecallItemDto {
  readonly memoryId: string;
  readonly revision: number;
  readonly spaceId: string;
  readonly memoryKind: MemoryKind;
  readonly lifecycle: MemoryLifecycle;
  readonly subjectKind: MemorySubjectKind;
  readonly subjectKey: string | null;
  readonly workingGroupKey: string | null;
  readonly expiresAtUtc: string | null;
  readonly factKey: string | null;
  readonly statement: string;
  readonly verificationState: VerificationState;
  readonly originKind: MemoryOriginKind;
  readonly derivationMode: DerivationMode;
  readonly validFrom: FuzzyTimeValueDto;
  readonly validTo: FuzzyTimeValueDto | null;
  readonly isApproximateBound: boolean;
  readonly validityCertainty: ValidityCertainty;
  readonly recordedAtUtc: string;
  readonly hasScheduledUpdate: boolean;
  readonly hasPendingCompetingProposal: boolean;
  readonly hasConfirmedFactConflict: boolean;
  readonly postHocAudit: PostHocAuditDto | null;
  readonly sources: readonly MemorySourceViewDto[];
  readonly folderId?: string | null;
  readonly displayTitle?: string | null;
}

export interface MemoryRecallResponse {
  readonly totalCount: number;
  readonly items: readonly MemoryRecallItemDto[];
  readonly uncertainStartItems: readonly MemoryRecallItemDto[];
  readonly recordKind?: RecallRecordKind;
}

export interface MemoryPreviewAsPrincipalRequest {
  readonly targetPrincipalId: string;
  readonly targetCredentialId?: string | null;
  readonly query?: string | null;
  readonly memoryId?: string | null;
  readonly spaceIds?: readonly string[] | null;
  readonly folderId?: string | null;
  readonly folderScope?: MemoryFolderScopeMode | null;
  readonly lifecycle?: MemoryLifecycle | null;
  readonly workingGroup?: WorkingGroupRefDto | null;
  readonly onlyOwnerConfirmed?: boolean;
  readonly includeSourceRefs?: boolean;
  readonly knowledgeAsOfUtc?: string | null;
  readonly factAsOfUtc?: string | null;
  readonly includeUnknownStart?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface MemoryPreviewAsPrincipalResponse {
  readonly recordKind: RecallRecordKind;
  readonly targetPrincipalId: string;
  readonly previewScopeKind: PreviewScopeKind;
  readonly resolvedCredentialId: string | null;
  readonly resolvedCredentialLabel: string | null;
  readonly credentialExpiresBeforeFactAsOf: boolean;
  readonly credentialExpiresAtUtc: string | null;
  readonly totalCount: number;
  readonly items: readonly MemoryRecallItemDto[];
  readonly uncertainStartItems: readonly MemoryRecallItemDto[];
}

export interface MemoryRecallLogItemDto {
  readonly logId: string;
  readonly correlationId: string;
  readonly calledAtUtc: string;
  readonly principalId: string;
  readonly principalKind: string;
  readonly credentialId: string | null;
  readonly spaceId: string;
  readonly memoryId: string;
  readonly revision: number;
  readonly projectionKind: RecallProjectionKind;
  readonly deliveryOutcome: RecallDeliveryOutcome;
  readonly traceabilityLevel: RecallTraceabilityLevel;
}

export interface MemoryRecallLogQueryEntryDto {
  readonly log: MemoryRecallLogItemDto;
  readonly currentMemoryStatus: MemoryLifecycleStatus | null;
  readonly resolvedStatement: string | null;
  readonly effectiveTraceabilityLevel: RecallTraceabilityLevel;
  readonly sources: readonly MemorySourceViewDto[];
}

export interface CloseWorkingGroupRequest {
  readonly ownerPrincipalId?: string | null;
  readonly closeReason: ShortTermInvalidationReason;
}

export interface CloseWorkingGroupResponse {
  readonly spaceId: string;
  readonly ownerPrincipalId: string;
  readonly workingGroupKey: string;
  readonly closeReason: ShortTermInvalidationReason;
  readonly alreadyClosed: boolean;
  readonly affectedCount: number;
  readonly closedAtUtc: string;
}

export interface MemoryRollbackPreviewRequest {
  readonly targetRevision: number;
}

export interface MemoryRollbackPreviewResponse {
  readonly memoryId: string;
  readonly targetRevision: number;
  readonly currentLatestRevision: number;
  readonly willCreateRevision: number;
  readonly pendingScheduledRevisionsToCancel: readonly number[];
  readonly permissionsRestored: boolean;
}

export interface CanonicalMemoryRevisionDto {
  readonly revision: number;
  readonly baseRevision: number | null;
  readonly changeKind: RevisionChangeKind;
  readonly supersedesRevision: number | null;
  readonly invalidatesRevision: number | null;
  readonly cancelsRevision: number | null;
  readonly restoredFromRevision: number | null;
  readonly statement: string | null;
  readonly details: string | null;
  readonly reason: string | null;
  readonly verificationState: VerificationState;
  readonly originKind: MemoryOriginKind;
  readonly validFrom: FuzzyTimeValueDto | null;
  readonly validTo: FuzzyTimeValueDto | null;
  readonly recordedAtUtc: string;
  readonly actorPrincipalId: string;
  readonly reviewerPrincipalId: string | null;
  readonly serverProvenance: ServerProvenance;
  readonly clientOrigin: ClientOriginDeclaration | null;
  readonly replacesWordingOfRevision?: number | null;
  readonly displayTitle?: string | null;
}

export interface CanonicalMemoryItemDto {
  readonly schemaVersion: number;
  readonly memoryId: string;
  readonly spaceId: string;
  readonly memoryKind: MemoryKind;
  readonly lifecycle: MemoryLifecycle;
  readonly factKey: string | null;
  readonly factCardinality: FactCardinality;
  readonly recallEnabled: boolean;
  readonly lifecycleStatus: MemoryLifecycleStatus;
  readonly createdAtUtc: string;
  readonly createdByPrincipalId: string;
  readonly revisions: readonly CanonicalMemoryRevisionDto[];
  readonly subjectKind?: MemorySubjectKind;
  readonly subjectKey?: string | null;
  readonly workingGroupKey?: string | null;
  readonly workingGroupOwnerPrincipalId?: string | null;
  readonly expiresAtUtc?: string | null;
  readonly invalidationReason?: ShortTermInvalidationReason | null;
  readonly folderId?: string | null;
  readonly closedAtUtc?: string | null;
}

export interface MemoryRevisionConflictResponse {
  readonly errorCode: string;
  readonly message: string;
  readonly memoryId?: string;
  readonly proposalId?: string;
  readonly expectedRevision?: number;
  readonly currentRevision?: number;
  readonly currentStatement?: string;
}

export type HostResourceRestrictionMode = 'owner_all_owned' | 'unrestricted_by_host' | 'explicit_set';
export type AgentResourceRestrictionMode = 'unrestricted_by_host' | 'explicit_set';

export interface HostEffectiveResourceScopeDto {
  readonly mode: AgentResourceRestrictionMode;
  readonly resourceIds: readonly string[];
}

export interface HostWideningAffectedCredentialDto {
  readonly credentialId: string;
  readonly label: string;
  readonly tokenPrefix: string;
  readonly expiresAtUtc: string | null;
  readonly effectiveBefore: HostEffectiveResourceScopeDto;
  readonly effectiveAfter: HostEffectiveResourceScopeDto;
}

export interface SystemCapabilitiesResponse {
  readonly principalId?: string;
  readonly principalKind: string;
  readonly credentialId?: string | null;
  readonly workspaceDisplayName?: string | null;
  readonly resourceScopeMode?: HostResourceRestrictionMode;
  readonly allowAllOwnedResources?: boolean;
  readonly allowedResourceIds?: readonly string[];
  readonly enabledModules: readonly string[];
  readonly disabledModules: readonly string[];
  readonly activeFeatures: readonly string[];
  readonly grantedCapabilities: readonly string[];
  readonly developerMode?: boolean;
}

export type HostCredentialStatus = 'active' | 'expired' | 'revoked';

export interface HostCredentialSummaryDto {
  readonly credentialId: string;
  readonly principalId: string;
  readonly label: string;
  readonly tokenPrefix: string;
  readonly status: HostCredentialStatus;
  readonly capabilityCeiling: readonly string[];
  readonly effectiveCapabilities: readonly string[];
  readonly resourceScopeIds: readonly string[] | null;
  readonly effectiveResourceMode: AgentResourceRestrictionMode;
  readonly effectiveResourceIds: readonly string[];
  readonly expiresAtUtc: string | null;
  readonly revokedAtUtc: string | null;
  readonly rotatedFromCredentialId: string | null;
  readonly createdAtUtc: string;
  readonly lastUsedAtUtc: string | null;
}

export interface HostModuleAuthSummaryDto {
  readonly moduleId: string;
  readonly enabled: boolean;
  readonly activeGrantCount: number | null;
  readonly summaryLabel: string | null;
}

export interface HostIdentityItemDto {
  readonly principalId: string;
  readonly principalKind: string;
  readonly displayName: string;
  readonly roleTag: string | null;
  readonly isEnabled: boolean;
  readonly identityVersion: number;
  readonly allowedCapabilities: readonly string[];
  readonly effectiveCapabilities: readonly string[];
  readonly resourceRestrictionMode: HostResourceRestrictionMode;
  readonly allowedResourceIds: readonly string[];
  readonly createdAtUtc: string;
  readonly updatedAtUtc: string;
  readonly credentials: readonly HostCredentialSummaryDto[];
  readonly moduleAuthorizationSummaries: readonly HostModuleAuthSummaryDto[];
}

export interface HostIdentitiesListResponse {
  readonly sourceInstanceId: string;
  readonly calendarTimezone: string;
  readonly availableAgentCapabilities: readonly string[];
  readonly enabledModules: readonly string[];
  readonly disabledModules: readonly string[];
  readonly identities: readonly HostIdentityItemDto[];
}

export interface CreateAgentIdentityRequestDto {
  readonly displayName: string;
  readonly roleTag?: string | null;
  readonly allowedCapabilities: readonly string[];
  readonly resourceRestrictionMode: AgentResourceRestrictionMode;
  readonly allowedResourceIds?: readonly string[] | null;
}

export interface UpdateAgentIdentityRequestDto {
  readonly displayName?: string;
  readonly roleTag?: string | null;
  readonly allowedCapabilities?: readonly string[];
  readonly resourceRestrictionMode?: AgentResourceRestrictionMode;
  readonly allowedResourceIds?: readonly string[] | null;
  readonly isEnabled?: boolean;
  readonly wideningConfirmationDigest?: string | null;
}

export interface IssueAgentCredentialRequestDto {
  readonly label: string;
  readonly capabilityCeiling: readonly string[];
  readonly resourceScopeIds?: readonly string[] | null;
  readonly expiresAtUtc?: string | null;
}

export interface IssuedAgentCredentialResponseDto {
  readonly credentialId: string;
  readonly principalId: string;
  readonly label: string;
  readonly tokenPrefix: string;
  readonly plainTextTokenOnce: string;
  readonly capabilityCeiling: readonly string[];
  readonly resourceScopeIds: readonly string[] | null;
  readonly expiresAtUtc: string | null;
  readonly createdAtUtc: string;
}

export interface RotateAgentCredentialRequestDto {
  readonly label?: string;
  readonly capabilityCeiling?: readonly string[];
  readonly resourceScopeIds?: readonly string[] | null;
  readonly expiresAtUtc?: string | null;
}

export interface RotatedAgentCredentialResponseDto extends IssuedAgentCredentialResponseDto {
  readonly rotatedFromCredentialId: string;
  readonly revokedCredentialId: string;
  readonly revokedAtUtc: string;
}

export interface RevokedAgentCredentialResponseDto {
  readonly revoked: boolean;
  readonly credentialId: string;
  readonly principalId: string;
  readonly revokedAtUtc: string;
  readonly alreadyRevoked: boolean;
}

export interface MemorySpaceViewDto {
  readonly spaceId: string;
  readonly spaceKind: MemorySpaceKind;
  readonly sharedAudienceMode: SharedAudienceMode;
  readonly ownerPrincipalId: string | null;
  readonly displayName: string;
  readonly writePolicy: SpaceWritePolicy;
  readonly sensitivityLevel: string;
  readonly isArchived: boolean;
  readonly createdAtUtc: string;
  readonly updatedAtUtc: string;
  readonly iconKey?: string | null;
}

export interface CreateMemorySpaceRequest {
  readonly spaceKind: MemorySpaceKind;
  readonly sharedAudienceMode?: SharedAudienceMode;
  readonly ownerPrincipalId?: string | null;
  readonly displayName: string;
  readonly writePolicy?: SpaceWritePolicy | null;
  readonly sensitivityLevel?: string | null;
  readonly iconKey?: string | null;
}

export interface UpdateMemorySpaceRequest {
  readonly displayName?: string | null;
  readonly sharedAudienceMode?: SharedAudienceMode | null;
  readonly writePolicy?: SpaceWritePolicy | null;
  readonly sensitivityLevel?: string | null;
  readonly isArchived?: boolean | null;
  readonly iconKey?: string | null;
}

export interface SpaceGrantViewDto {
  readonly grantId: string;
  readonly spaceId: string;
  readonly principalId: string;
  readonly accessEffect: SpaceGrantEffect;
  readonly canRead: boolean;
  readonly canPropose: boolean;
  readonly canReadHistory: boolean;
  readonly canReadSource: boolean;
  readonly canExport: boolean;
  readonly grantedByPrincipalId: string;
  readonly grantedAtUtc: string;
}

export interface UpsertSpaceGrantRequest {
  readonly principalId: string;
  readonly accessEffect: SpaceGrantEffect;
  readonly canRead: boolean;
  readonly canPropose: boolean;
  readonly canReadHistory: boolean;
  readonly canReadSource: boolean;
  readonly canExport: boolean;
}

export interface OwnerCreateMemoryItemRequest {
  readonly spaceId: string;
  readonly folderId?: string | null;
  readonly memoryKind: MemoryKind;
  readonly lifecycle: MemoryLifecycle;
  readonly subjectKind?: MemorySubjectKind;
  readonly subjectKey?: string | null;
  readonly workingGroup?: WorkingGroupRefDto | null;
  readonly expiresAtUtc?: string | null;
  readonly factKey?: string | null;
  readonly factCardinality?: FactCardinality;
  readonly derivationMode?: DerivationMode;
  readonly displayTitle?: string | null;
  readonly statement: string;
  readonly details?: string | null;
  readonly reason?: string | null;
  readonly originKind?: MemoryOriginKind;
  readonly validFrom?: FuzzyTimeValueDto | null;
  readonly validTo?: FuzzyTimeValueDto | null;
  readonly sources?: readonly ProposalSourceInputDto[];
  readonly promotedFromRefs?: readonly MemoryRevisionRefDto[];
}

export interface OwnerAppendRevisionRequest {
  readonly expectedLatestRevision: number;
  readonly changeKind: RevisionChangeKind;
  readonly targetRevision?: number | null;
  readonly displayTitle?: string | null;
  readonly clearDisplayTitle?: boolean;
  readonly statement: string;
  readonly details?: string | null;
  readonly reason?: string | null;
  readonly validFrom?: FuzzyTimeValueDto | null;
  readonly validTo?: FuzzyTimeValueDto | null;
  readonly derivationMode?: DerivationMode | null;
  readonly excerptShareMode?: ExcerptShareMode | null;
}

export interface CreatedSourceLinkDto {
  readonly sourceId: string;
  readonly linkId: string;
  readonly excerptShareMode: ExcerptShareMode;
}

export interface OwnerMemoryItemResponse {
  readonly memoryId: string;
  readonly spaceId: string;
  readonly revision: number;
  readonly changeKind: RevisionChangeKind;
  readonly verificationState: VerificationState;
  readonly supersedesRevision: number | null;
  readonly invalidatesRevision: number | null;
  readonly replacesWordingOfRevision: number | null;
  readonly recordedAtUtc: string;
  readonly sources: readonly CreatedSourceLinkDto[];
  readonly folderId?: string | null;
  readonly displayTitle?: string | null;
}

export interface CreateMemoryFolderRequest {
  readonly displayName: string;
  readonly parentFolderId?: string | null;
  readonly sortOrder?: number;
  readonly iconKey?: string | null;
}

export interface UpdateMemoryFolderRequest {
  readonly expectedRevision: number;
  readonly displayName?: string | null;
  readonly parentFolderId?: string | null;
  readonly targetSpaceId?: string | null;
  readonly sortOrder?: number | null;
  readonly iconKey?: string | null;
}

export interface MoveMemoryItemRequest {
  readonly expectedFolderId: string | null;
  readonly targetFolderId: string | null;
  readonly targetSpaceId?: string | null;
}

export interface MoveMemoryItemResponse {
  readonly memoryId: string;
  readonly spaceId: string;
  readonly previousFolderId: string | null;
  readonly folderId: string | null;
  readonly movedAtUtc: string;
}

export interface MemoryFolderViewDto {
  readonly folderId: string;
  readonly spaceId: string;
  readonly parentFolderId: string | null;
  readonly displayName: string;
  readonly sortOrder: number;
  readonly revision: number;
  readonly directMemoryCount: number;
  readonly subtreeMemoryCount: number;
  readonly childFolderCount: number;
  readonly associatedRecordCount: number;
  readonly createdAtUtc: string;
  readonly updatedAtUtc: string;
  readonly iconKey?: string | null;
}

export interface MemorySpaceDirectorySummaryDto {
  readonly spaceId: string;
  readonly directMemoryCount: number;
  readonly subtreeMemoryCount: number;
  readonly childFolderCount: number;
  readonly iconKey?: string | null;
}

export interface MemoryDirectoryTreeResponse {
  readonly rootEffectiveCount: number;
  readonly spaces: readonly MemorySpaceDirectorySummaryDto[];
  readonly folders: readonly MemoryFolderViewDto[];
}

export interface PendingProposalCountResponse {
  readonly count: number;
}

export interface PendingProposalPreviewDto {
  readonly statement: string;
  readonly submittedByPrincipalId: string;
  readonly spaceId: string;
}

export interface PendingProposalSummaryResponse extends PendingProposalCountResponse {
  readonly first: PendingProposalPreviewDto | null;
}

export interface ProposalQueueItemDto {
  readonly proposalId: string;
  readonly spaceId: string;
  readonly targetMemoryId: string | null;
  readonly baseRevision: number | null;
  readonly proposalKind: ProposalKind;
  readonly status: ProposalStatus;
  readonly riskLevel: ProposalRiskLevel;
  readonly conflictReason: string | null;
  readonly conflictGroupKey: string | null;
  readonly memoryKind: MemoryKind;
  readonly lifecycle: MemoryLifecycle;
  readonly subjectKind: MemorySubjectKind;
  readonly subjectKey: string | null;
  readonly workingGroupKey: string | null;
  readonly workingGroupOwnerPrincipalId: string | null;
  readonly factKey: string | null;
  readonly factCardinality: FactCardinality;
  readonly statement: string;
  readonly details: string | null;
  readonly originKind: MemoryOriginKind;
  readonly proposedValidFrom: FuzzyTimeValueDto;
  readonly proposedValidTo: FuzzyTimeValueDto | null;
  readonly submittedByPrincipalId: string;
  readonly submittedAtUtc: string;
  readonly requiresExpandedReview: boolean;
  readonly mandatoryExpandReasons: readonly string[];
  readonly defaultChangeKind: RevisionChangeKind;
  readonly defaultDerivationMode: DerivationMode;
  readonly defaultExcerptShareMode: ExcerptShareMode;
  readonly cardReviewTicketId: string | null;
  readonly displayTitle?: string | null;
}

export interface ProposalPromotionPreviewDto {
  readonly sourceMemoryId: string;
  readonly sourceRevision: number;
  readonly sourceLifecycleStatus: MemoryLifecycleStatus | null;
  readonly isSourceRetracted: boolean;
}

export interface ProposalFullReviewResponse {
  readonly proposalId: string;
  readonly spaceId: string;
  readonly spaceDisplayName: string;
  readonly sharedAudienceMode: SharedAudienceMode;
  readonly sensitivityLevel: string;
  readonly activeGrantCount: number;
  readonly viewLevel: ReviewViewLevel;
  readonly reviewTicketId: string;
  readonly ticketExpiresAtUtc: string;
  readonly requiresExpandedReview: boolean;
  readonly mandatoryExpandReasons: readonly string[];
  readonly effectiveChangeKind: RevisionChangeKind;
  readonly effectiveStatement: string;
  readonly effectiveDetails: string | null;
  readonly effectiveValidFrom: FuzzyTimeValueDto;
  readonly effectiveValidTo: FuzzyTimeValueDto | null;
  readonly effectiveDerivationMode: DerivationMode;
  readonly effectiveExcerptShareMode: ExcerptShareMode;
  readonly targetMemoryId: string | null;
  readonly targetLatestRevision: number | null;
  readonly targetCurrentStatement: string | null;
  readonly competingProposalIds: readonly string[];
  readonly sources: readonly MemorySourceViewDto[];
  readonly promotions: readonly ProposalPromotionPreviewDto[];
  readonly effectiveDisplayTitle?: string | null;
}

export interface ReviewPreviewProposalRequest {
  readonly changeKind: RevisionChangeKind;
  readonly editedDisplayTitle?: string | null;
  readonly clearDisplayTitle?: boolean;
  readonly editedStatement?: string | null;
  readonly editedDetails?: string | null;
  readonly validFrom?: FuzzyTimeValueDto | null;
  readonly validTo?: FuzzyTimeValueDto | null;
  readonly derivationMode: DerivationMode;
  readonly excerptShareMode?: ExcerptShareMode;
  readonly reviewNote?: string | null;
}

export interface RejectMemoryProposalRequest {
  readonly reviewNote?: string | null;
}

export interface RejectMemoryProposalResponse {
  readonly proposalId: string;
  readonly status: ProposalStatus;
  readonly reviewedAtUtc: string;
}

export interface WorkingGroupSummaryDto {
  readonly spaceId: string;
  readonly ownerPrincipalId: string;
  readonly workingGroupKey: string;
  readonly isClosed: boolean;
  readonly closeReason: ShortTermInvalidationReason | null;
  readonly closedAtUtc: string | null;
  readonly activeShortTermCount: number;
  readonly totalShortTermCount: number;
}

export interface MemoryRevisionDetailDto {
  readonly revision: number;
  readonly baseRevision: number | null;
  readonly changeKind: RevisionChangeKind;
  readonly displayTitle?: string | null;
  readonly statement: string | null;
  readonly details: string | null;
  readonly reason: string | null;
  readonly verificationState: VerificationState;
  readonly originKind: MemoryOriginKind;
  readonly validFrom: FuzzyTimeValueDto;
  readonly validTo: FuzzyTimeValueDto | null;
  readonly recordedAtUtc: string;
  readonly actorPrincipalId: string;
  readonly reviewerPrincipalId: string | null;
  readonly supersedesRevision: number | null;
  readonly invalidatesRevision: number | null;
  readonly replacesWordingOfRevision: number | null;
  readonly isCurrentEffective: boolean;
  readonly isRetracted: boolean;
  readonly isWordingReplaced: boolean;
}

export interface MemoryItemDetailResponse {
  readonly memoryId: string;
  readonly spaceId: string;
  readonly folderId: string | null;
  readonly memoryKind: MemoryKind;
  readonly lifecycle: MemoryLifecycle;
  readonly subjectKind: MemorySubjectKind;
  readonly subjectKey: string | null;
  readonly workingGroupKey: string | null;
  readonly workingGroupOwnerPrincipalId: string | null;
  readonly workingGroupClosed: boolean;
  readonly workingGroupCloseReason: ShortTermInvalidationReason | null;
  readonly workingGroupClosedAtUtc: string | null;
  readonly factKey: string | null;
  readonly factCardinality: FactCardinality;
  readonly derivationMode: DerivationMode;
  readonly lifecycleStatus: MemoryLifecycleStatus;
  readonly invalidationReason: ShortTermInvalidationReason | null;
  readonly expiresAtUtc: string | null;
  readonly closedAtUtc: string | null;
  readonly isExpiredAtNow: boolean;
  readonly createdAtUtc: string;
  readonly createdByPrincipalId: string;
  readonly calendarTimezone: string;
  readonly canReadHistory: boolean;
  readonly currentRevision: number;
  readonly displayTitle?: string | null;
  readonly statement: string;
  readonly details: string | null;
  readonly reason: string | null;
  readonly verificationState: VerificationState;
  readonly originKind: MemoryOriginKind;
  readonly validFrom: FuzzyTimeValueDto;
  readonly validTo: FuzzyTimeValueDto | null;
  readonly recordedAtUtc: string;
  readonly sources: readonly MemorySourceViewDto[];
  readonly revisions: readonly MemoryRevisionDetailDto[];
  readonly promotedFromRefs?: readonly MemoryRevisionRefDto[];
}

export interface MemoryHistoryQueryRequest {
  readonly query?: string | null;
  readonly spaceIds?: readonly string[] | null;
  readonly folderId?: string | null;
  readonly folderScope?: MemoryFolderScopeMode | null;
  readonly statusFilter?: 'ended' | 'all';
  readonly includeSourceRefs?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface MemoryHistoryItemSummaryDto {
  readonly memoryId: string;
  readonly spaceId: string;
  readonly folderId: string | null;
  readonly latestRevision: number;
  readonly revisionCount: number;
  readonly displayTitle?: string | null;
  readonly statement: string;
  readonly memoryKind: MemoryKind;
  readonly lifecycle: MemoryLifecycle;
  readonly lifecycleStatus: MemoryLifecycleStatus;
  readonly invalidationReason: ShortTermInvalidationReason | null;
  readonly expiresAtUtc: string | null;
  readonly closedAtUtc: string | null;
  readonly isExpiredAtNow: boolean;
  readonly workingGroupKey: string | null;
  readonly workingGroupOwnerPrincipalId: string | null;
  readonly verificationState: VerificationState;
  readonly originKind: MemoryOriginKind;
  readonly validFrom: FuzzyTimeValueDto;
  readonly validTo: FuzzyTimeValueDto | null;
  readonly recordedAtUtc: string;
  readonly sources: readonly MemorySourceViewDto[];
}

export interface MemoryHistoryQueryResponse {
  readonly totalCount: number;
  readonly calendarTimezone: string;
  readonly items: readonly MemoryHistoryItemSummaryDto[];
}

export interface ApiErrorPayload {
  readonly errorCode: string;
  readonly message: string;
  readonly memoryId?: string;
  readonly proposalId?: string;
  readonly spaceId?: string;
  readonly folderId?: string;
  readonly expectedFolderId?: string;
  readonly currentFolderId?: string;
  readonly sourceId?: string;
  readonly expectedRevision?: number;
  readonly currentRevision?: number;
  readonly currentStatement?: string;
  readonly staleReasons?: readonly string[];
  readonly duplicateIdentifier?: string;
  readonly invalidIdentifier?: string;
  readonly requiredCapability?: string;
  readonly identityVersion?: number;
  readonly wideningConfirmationDigest?: string | null;
  readonly targetResourceRestrictionMode?: AgentResourceRestrictionMode;
  readonly targetAllowedResourceIds?: readonly string[];
  readonly affectedCredentials?: readonly HostWideningAffectedCredentialDto[];
}
