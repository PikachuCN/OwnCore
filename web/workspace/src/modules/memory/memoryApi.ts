import { apiClient } from '../../shell/apiClient';
import type {
  ApproveMemoryProposalRequest,
  ApproveMemoryProposalResponse,
  CloseWorkingGroupRequest,
  CloseWorkingGroupResponse,
  CreateMemoryFolderRequest,
  CreateMemorySpaceRequest,
  HostIdentityItemDto,
  MemoryDirectoryTreeResponse,
  MemoryFolderViewDto,
  MemoryHistoryQueryRequest,
  MemoryHistoryQueryResponse,
  MemoryItemDetailResponse,
  MemoryPreviewAsPrincipalRequest,
  MemoryPreviewAsPrincipalResponse,
  MemoryRecallLogQueryEntryDto,
  MemoryRecallRequest,
  MemoryRecallResponse,
  MemorySpaceKind,
  MemorySpaceViewDto,
  MoveMemoryItemRequest,
  MoveMemoryItemResponse,
  OwnerAppendRevisionRequest,
  OwnerCreateMemoryItemRequest,
  OwnerMemoryItemResponse,
  PendingProposalCountResponse,
  PendingProposalSummaryResponse,
  ProposalFullReviewResponse,
  ProposalQueueItemDto,
  ProposalStatus,
  RejectMemoryProposalRequest,
  RejectMemoryProposalResponse,
  ReviewPreviewProposalRequest,
  SharedAudienceMode,
  ShortTermInvalidationReason,
  SpaceGrantViewDto,
  UpdateMemoryFolderRequest,
  UpdateMemorySpaceRequest,
  UpsertSpaceGrantRequest,
  WorkingGroupSummaryDto,
} from '../../shell/contracts';

export interface ExpectedSpaceAudiencePreconditionDto {
  readonly spaceKind: MemorySpaceKind;
  readonly sharedAudienceMode: SharedAudienceMode;
  readonly activeSpaceGrantIds?: readonly string[] | null;
  readonly expectedEffectiveReaderPrincipalIds?: readonly string[] | null;
}

export interface OwnerCreateMemoryItemWithAudienceGuardRequest
  extends OwnerCreateMemoryItemRequest {
  readonly expectedAudience?: ExpectedSpaceAudiencePreconditionDto | null;
}

/**
 * OwnCore.Memory 正式工作台客户端封装。
 * 复用 shell 唯一 apiClient（同源 HttpOnly Cookie + Antiforgery），绝不使用持久浏览器存储或打印私密记忆正文。
 */
export const memoryApi = {
  async listSpaces(includeArchived = false, signal?: AbortSignal): Promise<readonly MemorySpaceViewDto[]> {
    const query = includeArchived ? '?includeArchived=true' : '';
    const res = await apiClient.requestJson<{ readonly spaces: readonly MemorySpaceViewDto[] }>(
      `/api/memory/spaces${query}`,
      { method: 'GET', signal },
    );
    return res.spaces;
  },

  async createSpace(
    body: CreateMemorySpaceRequest,
    signal?: AbortSignal,
  ): Promise<MemorySpaceViewDto> {
    return apiClient.requestJson<MemorySpaceViewDto>('/api/memory/spaces', {
      method: 'POST',
      body,
      signal,
    });
  },

  async updateSpace(
    spaceId: string,
    body: UpdateMemorySpaceRequest,
    signal?: AbortSignal,
  ): Promise<MemorySpaceViewDto> {
    return apiClient.requestJson<MemorySpaceViewDto>(
      `/api/memory/spaces/${encodeURIComponent(spaceId)}`,
      { method: 'PATCH', body, signal },
    );
  },

  async listSpaceGrants(spaceId: string, signal?: AbortSignal): Promise<readonly SpaceGrantViewDto[]> {
    const res = await apiClient.requestJson<{
      readonly spaceId: string;
      readonly grants: readonly SpaceGrantViewDto[];
    }>(`/api/memory/spaces/${encodeURIComponent(spaceId)}/grants`, {
      method: 'GET',
      signal,
    });
    return res.grants;
  },

  async upsertSpaceGrant(
    spaceId: string,
    body: UpsertSpaceGrantRequest,
    signal?: AbortSignal,
  ): Promise<SpaceGrantViewDto> {
    return apiClient.requestJson<SpaceGrantViewDto>(
      `/api/memory/spaces/${encodeURIComponent(spaceId)}/grants`,
      { method: 'PUT', body, signal },
    );
  },

  async revokeSpaceGrant(
    spaceId: string,
    principalId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly spaceId: string; readonly principalId: string; readonly revoked: boolean }> {
    return apiClient.requestJson<{
      readonly spaceId: string;
      readonly principalId: string;
      readonly revoked: boolean;
    }>(
      `/api/memory/spaces/${encodeURIComponent(spaceId)}/grants/${encodeURIComponent(principalId)}`,
      { method: 'DELETE', signal },
    );
  },

  async getDirectoryTree(signal?: AbortSignal): Promise<MemoryDirectoryTreeResponse> {
    return apiClient.requestJson<MemoryDirectoryTreeResponse>('/api/memory/directory-tree', {
      method: 'GET',
      signal,
    });
  },

  async listSpaceFolders(
    spaceId: string,
    parentFolderId?: string | null,
    signal?: AbortSignal,
  ): Promise<readonly MemoryFolderViewDto[]> {
    const search = new URLSearchParams();
    if (parentFolderId !== undefined) {
      search.set('parentFolderId', parentFolderId ?? '');
    }
    const qs = search.toString();
    const res = await apiClient.requestJson<{
      readonly spaceId: string;
      readonly folders: readonly MemoryFolderViewDto[];
    }>(`/api/memory/spaces/${encodeURIComponent(spaceId)}/folders${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      signal,
    });
    return res.folders;
  },

  async createFolder(
    spaceId: string,
    body: CreateMemoryFolderRequest,
    signal?: AbortSignal,
  ): Promise<MemoryFolderViewDto> {
    return apiClient.requestJson<MemoryFolderViewDto>(
      `/api/memory/spaces/${encodeURIComponent(spaceId)}/folders`,
      { method: 'POST', body, signal },
    );
  },

  async updateFolder(
    spaceId: string,
    folderId: string,
    body: UpdateMemoryFolderRequest,
    signal?: AbortSignal,
  ): Promise<MemoryFolderViewDto> {
    return apiClient.requestJson<MemoryFolderViewDto>(
      `/api/memory/spaces/${encodeURIComponent(spaceId)}/folders/${encodeURIComponent(folderId)}`,
      { method: 'PATCH', body, signal },
    );
  },

  async deleteEmptyFolder(
    spaceId: string,
    folderId: string,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<{ readonly spaceId: string; readonly folderId: string; readonly deleted: boolean }> {
    const qs = `?expectedRevision=${encodeURIComponent(String(expectedRevision))}`;
    return apiClient.requestJson<{
      readonly spaceId: string;
      readonly folderId: string;
      readonly deleted: boolean;
    }>(
      `/api/memory/spaces/${encodeURIComponent(spaceId)}/folders/${encodeURIComponent(folderId)}${qs}`,
      { method: 'DELETE', signal },
    );
  },

  async moveItem(
    memoryId: string,
    body: MoveMemoryItemRequest,
    signal?: AbortSignal,
  ): Promise<MoveMemoryItemResponse> {
    return apiClient.requestJson<MoveMemoryItemResponse>(
      `/api/memory/items/${encodeURIComponent(memoryId)}/move`,
      { method: 'POST', body, signal },
    );
  },

  async recall(body: MemoryRecallRequest, signal?: AbortSignal): Promise<MemoryRecallResponse> {
    return apiClient.requestJson<MemoryRecallResponse>('/api/memory/recall', {
      method: 'POST',
      body,
      signal,
    });
  },

  async previewAsPrincipal(
    body: MemoryPreviewAsPrincipalRequest,
    signal?: AbortSignal,
  ): Promise<MemoryPreviewAsPrincipalResponse> {
    return apiClient.requestJson<MemoryPreviewAsPrincipalResponse>('/api/memory/preview-as-principal', {
      method: 'POST',
      body,
      signal,
    });
  },

  async listRecallLogs(
    params?: { readonly principalId?: string; readonly memoryId?: string; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<readonly MemoryRecallLogQueryEntryDto[]> {
    const search = new URLSearchParams();
    if (params?.principalId) {
      search.set('principalId', params.principalId);
    }
    if (params?.memoryId) {
      search.set('memoryId', params.memoryId);
    }
    if (params?.limit !== undefined) {
      search.set('limit', String(params.limit));
    }
    const qs = search.toString();
    const res = await apiClient.requestJson<{ readonly logs: readonly MemoryRecallLogQueryEntryDto[] }>(
      `/api/memory/recall-logs${qs ? `?${qs}` : ''}`,
      { method: 'GET', signal },
    );
    return res.logs;
  },

  async listHostIdentities(signal?: AbortSignal): Promise<readonly HostIdentityItemDto[]> {
    const res = await apiClient.listHostIdentities(signal);
    return res.identities;
  },

  async createItem(
    body: OwnerCreateMemoryItemWithAudienceGuardRequest,
    signal?: AbortSignal,
  ): Promise<OwnerMemoryItemResponse> {
    return apiClient.requestJson<OwnerMemoryItemResponse>('/api/memory/items', {
      method: 'POST',
      body,
      signal,
    });
  },

  async appendRevision(
    memoryId: string,
    body: OwnerAppendRevisionRequest,
    signal?: AbortSignal,
  ): Promise<OwnerMemoryItemResponse> {
    return apiClient.requestJson<OwnerMemoryItemResponse>(
      `/api/memory/items/${encodeURIComponent(memoryId)}/revisions`,
      { method: 'POST', body, signal },
    );
  },

  async verifyItem(memoryId: string, signal?: AbortSignal): Promise<OwnerMemoryItemResponse> {
    return apiClient.requestJson<OwnerMemoryItemResponse>(
      `/api/memory/items/${encodeURIComponent(memoryId)}/verify`,
      { method: 'POST', signal },
    );
  },

  async getItemDetail(
    memoryId: string, signal?: AbortSignal,
    { includePromotedFromRefs = false, includeRevisions = true } = {},
  ): Promise<MemoryItemDetailResponse> {
    const params = new URLSearchParams();
    if (includePromotedFromRefs) params.set('includePromotedFromRefs', 'true');
    if (!includeRevisions) params.set('includeRevisions', 'false');
    const query = params.size ? `?${params}` : '';
    return apiClient.requestJson<MemoryItemDetailResponse>(
      `/api/memory/items/${encodeURIComponent(memoryId)}${query}`,
      { method: 'GET', signal },
    );
  },

  async closeShortTermItem(
    memoryId: string,
    reason: ShortTermInvalidationReason,
    signal?: AbortSignal,
  ): Promise<{ readonly memoryId: string; readonly closed: boolean; readonly reason: ShortTermInvalidationReason }> {
    return apiClient.requestJson<{
      readonly memoryId: string;
      readonly closed: boolean;
      readonly reason: ShortTermInvalidationReason;
    }>(`/api/memory/items/${encodeURIComponent(memoryId)}/close`, {
      method: 'POST',
      body: { reason },
      signal,
    });
  },

  async listSpaceWorkingGroups(
    spaceId: string,
    signal?: AbortSignal,
  ): Promise<readonly WorkingGroupSummaryDto[]> {
    const res = await apiClient.requestJson<{
      readonly spaceId: string;
      readonly workingGroups: readonly WorkingGroupSummaryDto[];
    }>(`/api/memory/spaces/${encodeURIComponent(spaceId)}/working-groups`, {
      method: 'GET',
      signal,
    });
    return res.workingGroups;
  },

  async closeWorkingGroup(
    spaceId: string,
    workingGroupKey: string,
    body: CloseWorkingGroupRequest,
    signal?: AbortSignal,
  ): Promise<CloseWorkingGroupResponse> {
    return apiClient.requestJson<CloseWorkingGroupResponse>(
      `/api/memory/spaces/${encodeURIComponent(spaceId)}/working-groups/${encodeURIComponent(workingGroupKey)}/close`,
      { method: 'POST', body, signal },
    );
  },

  async queryHistory(
    body: MemoryHistoryQueryRequest,
    signal?: AbortSignal,
  ): Promise<MemoryHistoryQueryResponse> {
    return apiClient.requestJson<MemoryHistoryQueryResponse>('/api/memory/history/query', {
      method: 'POST',
      body,
      signal,
    });
  },

  async softDeleteSource(
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly sourceId: string; readonly deleted: boolean }> {
    return apiClient.requestJson<{ readonly sourceId: string; readonly deleted: boolean }>(
      `/api/memory/sources/${encodeURIComponent(sourceId)}`,
      { method: 'DELETE', signal },
    );
  },

  async getPendingCount(signal: AbortSignal): Promise<number> {
    const result = await apiClient.requestJson<PendingProposalCountResponse>(
      '/api/memory/proposals/pending-count', { method: 'GET', signal },
    );
    if (!Number.isSafeInteger(result?.count) || result.count < 0) {
      throw new Error('INVALID_PENDING_COUNT');
    }
    return result.count;
  },

  async getPendingSummary(signal: AbortSignal): Promise<PendingProposalSummaryResponse> {
    const result = await apiClient.requestJson<PendingProposalSummaryResponse>(
      '/api/memory/proposals/pending-summary', { method: 'GET', signal },
    );
    const first = result?.first;
    if (!Number.isSafeInteger(result?.count) || result.count < 0 ||
        (result.count === 0 ? first !== null :
          typeof first?.statement !== 'string' || typeof first.spaceId !== 'string' ||
          typeof first.submittedByPrincipalId !== 'string')) {
      throw new Error('INVALID_PENDING_SUMMARY');
    }
    return result;
  },

  async listProposals(
    params?: { readonly spaceId?: string; readonly status?: ProposalStatus },
    signal?: AbortSignal,
  ): Promise<readonly ProposalQueueItemDto[]> {
    const search = new URLSearchParams();
    if (params?.spaceId) {
      search.set('spaceId', params.spaceId);
    }
    if (params?.status) {
      search.set('status', params.status);
    }
    const qs = search.toString();
    const res = await apiClient.requestJson<{ readonly proposals: readonly ProposalQueueItemDto[] }>(
      `/api/memory/proposals${qs ? `?${qs}` : ''}`,
      { method: 'GET', signal },
    );
    return res.proposals;
  },

  async getProposalFullReview(
    proposalId: string,
    signal?: AbortSignal,
  ): Promise<ProposalFullReviewResponse> {
    return apiClient.requestJson<ProposalFullReviewResponse>(
      `/api/memory/proposals/${encodeURIComponent(proposalId)}/full-review`,
      { method: 'GET', signal },
    );
  },

  async previewProposalReview(
    proposalId: string,
    body: ReviewPreviewProposalRequest,
    signal?: AbortSignal,
  ): Promise<ProposalFullReviewResponse> {
    return apiClient.requestJson<ProposalFullReviewResponse>(
      `/api/memory/proposals/${encodeURIComponent(proposalId)}/review-preview`,
      { method: 'POST', body, signal },
    );
  },

  async approveProposal(
    proposalId: string,
    body: ApproveMemoryProposalRequest,
    signal?: AbortSignal,
  ): Promise<ApproveMemoryProposalResponse> {
    return apiClient.requestJson<ApproveMemoryProposalResponse>(
      `/api/memory/proposals/${encodeURIComponent(proposalId)}/approve`,
      { method: 'POST', body, signal },
    );
  },

  async rejectProposal(
    proposalId: string,
    body: RejectMemoryProposalRequest,
    signal?: AbortSignal,
  ): Promise<RejectMemoryProposalResponse> {
    return apiClient.requestJson<RejectMemoryProposalResponse>(
      `/api/memory/proposals/${encodeURIComponent(proposalId)}/reject`,
      { method: 'POST', body, signal },
    );
  },
};
