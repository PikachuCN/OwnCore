import { apiClient } from '../../shell/apiClient';
import type {
  ApproveMemoryProposalRequest,
  ApproveMemoryProposalResponse,
  CreateMemorySpaceRequest,
  MemoryPreviewAsPrincipalRequest,
  MemoryPreviewAsPrincipalResponse,
  MemoryRecallLogQueryEntryDto,
  MemoryRecallRequest,
  MemoryRecallResponse,
  MemorySpaceViewDto,
  OwnerAppendRevisionRequest,
  OwnerCreateMemoryItemRequest,
  OwnerMemoryItemResponse,
  ProposalFullReviewResponse,
  ProposalQueueItemDto,
  ProposalStatus,
  RejectMemoryProposalRequest,
  RejectMemoryProposalResponse,
  ReviewPreviewProposalRequest,
  SpaceGrantViewDto,
  UpdateMemorySpaceRequest,
  UpsertSpaceGrantRequest,
} from '../../shell/contracts';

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

  async createItem(
    body: OwnerCreateMemoryItemRequest,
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

  async softDeleteSource(
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly sourceId: string; readonly deleted: boolean }> {
    return apiClient.requestJson<{ readonly sourceId: string; readonly deleted: boolean }>(
      `/api/memory/sources/${encodeURIComponent(sourceId)}`,
      { method: 'DELETE', signal },
    );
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
