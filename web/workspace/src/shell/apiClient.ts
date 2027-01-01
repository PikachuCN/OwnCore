import type {
  ApiErrorPayload,
  CreateAgentIdentityRequestDto,
  HostIdentitiesListResponse,
  IssueAgentCredentialRequestDto,
  IssuedAgentCredentialResponseDto,
  RevokedAgentCredentialResponseDto,
  RotateAgentCredentialRequestDto,
  RotatedAgentCredentialResponseDto,
  SystemCapabilitiesResponse,
  UpdateAgentIdentityRequestDto,
} from './contracts';

export class OwnCoreApiError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly payload: ApiErrorPayload | null;

  constructor(status: number, errorCode: string, message: string, payload: ApiErrorPayload | null = null) {
    super(message);
    this.name = 'OwnCoreApiError';
    this.status = status;
    this.errorCode = errorCode;
    this.payload = payload;
  }
}

interface AntiforgeryTokenResponse {
  readonly headerName: string;
  readonly requestToken: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * 原生 Fetch 客户端：统一处理同源 Cookie、Antiforgery、超时取消与结构化错误。
 * 绝不在 localStorage 存放长期凭证，绝不在日志中打印私人记忆正文。
 */
export class OwnCoreApiClient {
  private csrfHeaderName = 'X-CSRF-TOKEN';
  private csrfToken: string | null = null;
  private readonly accessListeners = new Set<() => void>();

  onAccessDenied(listener: () => void) {
    this.accessListeners.add(listener);
    return () => { this.accessListeners.delete(listener); };
  }

  async ensureAntiforgeryToken(signal?: AbortSignal): Promise<void> {
    if (this.csrfToken) {
      return;
    }

    const res = await this.rawRequest<AntiforgeryTokenResponse>('/api/auth/antiforgery', {
      method: 'GET',
      signal,
    });
    this.csrfHeaderName = res.headerName;
    this.csrfToken = res.requestToken;
  }

  clearClientState(): void {
    this.csrfToken = null;
  }

  async unlock(credential: string, signal?: AbortSignal): Promise<{ authenticated: boolean; principalKind: string }> {
    // 防止 Login CSRF：解锁请求前先获取 Antiforgery 令牌
    await this.ensureAntiforgeryToken(signal);
    const result = await this.rawRequest<{ authenticated: boolean; principalKind: string }>('/api/auth/unlock', {
      method: 'POST',
      body: JSON.stringify({ credential }),
      requireCsrf: true,
      signal,
    });
    // 解锁后刷新与新会话绑定的 Antiforgery 令牌
    this.csrfToken = null;
    await this.ensureAntiforgeryToken(signal);
    return result;
  }

  async logout(signal?: AbortSignal): Promise<void> {
    await this.ensureAntiforgeryToken(signal);
    await this.rawRequest<{ loggedOut: boolean }>('/api/auth/logout', {
      method: 'POST',
      requireCsrf: true,
      signal,
    });
    this.clearClientState();
  }

  async getCapabilities(signal?: AbortSignal): Promise<SystemCapabilitiesResponse> {
    return this.rawRequest<SystemCapabilitiesResponse>('/api/system/capabilities', {
      method: 'GET',
      signal,
    });
  }

  async getDiagnostics(
    signal?: AbortSignal,
  ): Promise<{
    readonly instanceName: string;
    readonly principalKind: string;
    readonly developerMode?: boolean;
  }> {
    return this.rawRequest<{
      readonly instanceName: string;
      readonly principalKind: string;
      readonly developerMode?: boolean;
    }>('/api/system/diagnostics', {
      method: 'GET',
      signal,
    });
  }

  async listHostIdentities(signal?: AbortSignal): Promise<HostIdentitiesListResponse> {
    return this.requestJson<HostIdentitiesListResponse>('/api/host/identities', {
      method: 'GET',
      signal,
    });
  }

  async createAgentIdentity(
    body: CreateAgentIdentityRequestDto,
    signal?: AbortSignal,
  ): Promise<{ principalId: string }> {
    return this.requestJson<{ principalId: string }>('/api/host/identities', {
      method: 'POST',
      body,
      signal,
    });
  }

  async updateAgentIdentity(
    principalId: string,
    body: UpdateAgentIdentityRequestDto,
    signal?: AbortSignal,
  ): Promise<{ principalId: string }> {
    return this.requestJson<{ principalId: string }>(
      `/api/host/identities/${encodeURIComponent(principalId)}`,
      {
        method: 'PATCH',
        body,
        signal,
      },
    );
  }

  async setAgentIdentityEnabled(
    principalId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<{ principalId: string; isEnabled: boolean }> {
    const action = enabled ? 'enable' : 'disable';
    return this.requestJson<{ principalId: string; isEnabled: boolean }>(
      `/api/host/identities/${encodeURIComponent(principalId)}/${action}`,
      {
        method: 'POST',
        signal,
      },
    );
  }

  async issueAgentCredential(
    principalId: string,
    body: IssueAgentCredentialRequestDto,
    signal?: AbortSignal,
  ): Promise<IssuedAgentCredentialResponseDto> {
    return this.requestJson<IssuedAgentCredentialResponseDto>(
      `/api/host/identities/${encodeURIComponent(principalId)}/credentials`,
      {
        method: 'POST',
        body,
        signal,
      },
    );
  }

  async rotateAgentCredential(
    principalId: string,
    credentialId: string,
    body?: RotateAgentCredentialRequestDto,
    signal?: AbortSignal,
  ): Promise<RotatedAgentCredentialResponseDto> {
    return this.requestJson<RotatedAgentCredentialResponseDto>(
      `/api/host/identities/${encodeURIComponent(principalId)}/credentials/${encodeURIComponent(credentialId)}/rotate`,
      {
        method: 'POST',
        body: body ?? {},
        signal,
      },
    );
  }

  async revokeAgentCredential(
    principalId: string,
    credentialId: string,
    signal?: AbortSignal,
  ): Promise<RevokedAgentCredentialResponseDto> {
    return this.requestJson<RevokedAgentCredentialResponseDto>(
      `/api/host/identities/${encodeURIComponent(principalId)}/credentials/${encodeURIComponent(credentialId)}/revoke`,
      {
        method: 'POST',
        signal,
      },
    );
  }

  async requestJson<T>(
    path: string,
    options: {
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      body?: unknown;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<T> {
    const isStateChanging = options.method !== 'GET';
    if (isStateChanging) {
      await this.ensureAntiforgeryToken(options.signal);
    }

    return this.rawRequest<T>(path, {
      method: options.method,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      requireCsrf: isStateChanging,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  }

  async putBinary<T>(path: string, file: Blob, signal?: AbortSignal): Promise<T> {
    await this.ensureAntiforgeryToken(signal);
    return this.rawRequest<T>(path, {
      method: 'PUT', body: file, requireCsrf: true, signal, timeoutMs: 600_000,
    });
  }

  private async rawRequest<T>(
    path: string,
    options: {
      method: string;
      body?: string | Blob;
      requireCsrf?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<T> {
    options.signal?.throwIfAborted();
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (options.body !== undefined) {
        headers['Content-Type'] = typeof options.body === 'string' ? 'application/json' : 'application/octet-stream';
      }
      if (options.requireCsrf && this.csrfToken) {
        headers[this.csrfHeaderName] = this.csrfToken;
      }

      const response = await fetch(path, {
        method: options.method,
        credentials: 'same-origin',
        headers,
        body: options.body,
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        for (const listener of this.accessListeners) listener();
      }
      const contentType = response.headers.get('content-type') ?? '';
      const isJson = contentType.includes('application/json');
      const parsed = isJson ? ((await response.json()) as unknown) : null;

      if (!response.ok) {
        const errPayload = parsed as ApiErrorPayload | null;
        const code = errPayload?.errorCode ?? `HTTP_${response.status}`;
        if (response.status === 401 || (response.status === 403 && code === 'ANTIFORGERY_FAILED')) {
          this.csrfToken = null;
        }
        throw new OwnCoreApiError(
          response.status,
          code,
          errPayload?.message ?? `Request failed with status ${response.status}.`,
          errPayload,
        );
      }

      return parsed as T;
    } finally {
      window.clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

export const apiClient = new OwnCoreApiClient();
