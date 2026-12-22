/**
 * 与 docs/contracts/ 及后端 OwnCore.Memory.Contracts v2 严格对齐的共享契约类型。
 * 所有标识格式必须符合正式规范（mem_ / spc_ / prop_ / src_ / gnt_ / prg_ + 32 位小写十六进制）。
 */

export type LocaleCode = 'zh-CN' | 'en-US';

export type MemorySpaceKind = 'owner_private' | 'agent_private' | 'shared';
export type SpaceWritePolicy = 'manual_review' | 'auto_accept_new_only';
export type MemoryKind = 'fact' | 'preference' | 'decision' | 'event' | 'context' | 'experience' | 'inference';
export type MemoryLifecycle = 'temporary' | 'working' | 'long_term';
export type MemoryLifecycleStatus = 'active' | 'archived' | 'purged';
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
  | 'metadata_edit';
export type ProposalKind = 'create' | 'fact_change' | 'correction' | 'postpone_scheduled' | 'cancel_scheduled';
export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'superseded';
export type ProposalRiskLevel = 'normal' | 'high_conflict' | 'high_cross_space';
export type TimePrecision = 'exact_utc' | 'date' | 'month' | 'year' | 'unknown';
export type ValidityCertainty = 'confirmed_after_recorded' | 'unknown_start_prior_to_record';
export type SourceStatus = 'active' | 'deleted' | 'purged';
export type SourceAvailability = 'visible' | 'restricted' | 'deleted';
export type ExcerptShareMode = 'owner_only' | 'source_space_members' | 'target_space_members';
export type DerivationMode = 'owner_standalone_conclusion' | 'source_bound_derivation';

export interface ServerProvenance {
  readonly channel: string;
  readonly authScheme: string;
  readonly correlationId: string;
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
  readonly factKey?: string | null;
  readonly factCardinality?: FactCardinality;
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
}

export interface ApproveMemoryProposalRequest {
  readonly expectedLatestRevision?: number | null;
  readonly changeKind: RevisionChangeKind;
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
}

export interface MemoryRecallRequest {
  readonly query?: string | null;
  readonly spaceIds?: readonly string[] | null;
  readonly onlyOwnerConfirmed?: boolean;
  readonly includeSourceRefs?: boolean;
  readonly knowledgeAsOfUtc?: string | null;
  readonly factAsOfUtc?: string | null;
  readonly includeUnknownStart?: boolean;
  readonly limit?: number;
}

export interface MemoryRecallItemDto {
  readonly memoryId: string;
  readonly revision: number;
  readonly spaceId: string;
  readonly memoryKind: MemoryKind;
  readonly lifecycle: MemoryLifecycle;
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
  readonly postHocAudit: PostHocAuditDto | null;
  readonly sources: readonly MemorySourceViewDto[];
}

export interface MemoryRecallResponse {
  readonly totalCount: number;
  readonly items: readonly MemoryRecallItemDto[];
  readonly uncertainStartItems: readonly MemoryRecallItemDto[];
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

export interface SystemCapabilitiesResponse {
  readonly principalId?: string;
  readonly principalKind: string;
  readonly allowAllOwnedResources?: boolean;
  readonly allowedResourceIds?: readonly string[];
  readonly enabledModules: readonly string[];
  readonly disabledModules: readonly string[];
  readonly activeFeatures: readonly string[];
  readonly grantedCapabilities: readonly string[];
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
  readonly allowedCapabilities: readonly string[];
  readonly effectiveCapabilities: readonly string[];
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
  readonly allowedResourceIds: readonly string[];
}

export interface UpdateAgentIdentityRequestDto {
  readonly displayName?: string;
  readonly roleTag?: string | null;
  readonly allowedCapabilities?: readonly string[];
  readonly allowedResourceIds?: readonly string[];
  readonly isEnabled?: boolean;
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

export interface ApiErrorPayload {
  readonly errorCode: string;
  readonly message: string;
  readonly memoryId?: string;
  readonly proposalId?: string;
  readonly spaceId?: string;
  readonly sourceId?: string;
  readonly expectedRevision?: number;
  readonly currentRevision?: number;
  readonly currentStatement?: string;
  readonly duplicateIdentifier?: string;
  readonly invalidIdentifier?: string;
  readonly requiredCapability?: string;
}
