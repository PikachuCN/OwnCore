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

  constructor(status: number, errorCode: string, message: string, payload: ApiErrorPayload | null = null, readonly retrySeconds = 0) {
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
  private lifetime = new AbortController();
  private readonly expiredListeners = new Set<() => void>();

  onSessionExpired(listener: () => void) {
    this.expiredListeners.add(listener);
    return () => { this.expiredListeners.delete(listener); };
  }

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
    signal?.throwIfAborted();
    this.csrfHeaderName = res.headerName;
    this.csrfToken = res.requestToken;
  }

  clearClientState(): void {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.csrfToken = null;
  }

  async login(loginName: string, password: string, signal: AbortSignal): Promise<void> {
    this.clearClientState();
    await this.requestJson('/api/auth/login', { method: 'POST', body: { loginName, password }, signal });
    this.csrfToken = null;
    await this.ensureAntiforgeryToken(signal);
  }

  session(signal?: AbortSignal) {
    return this.requestJson<{ sessionVersion: string; expiresAtUtc: string; serverUtc: string }>(
      '/api/auth/session', { method: 'GET', signal });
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
    const lifetime = this.lifetime.signal;
    const isStateChanging = options.method !== 'GET';
    if (isStateChanging) {
      await this.ensureAntiforgeryToken(options.signal);
    }

    lifetime.throwIfAborted();
    return this.rawRequest<T>(path, {
      method: options.method,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      requireCsrf: isStateChanging,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  }

  async putBinary<T>(path: string, file: Blob, signal?: AbortSignal): Promise<T> {
    const lifetime = this.lifetime.signal;
    await this.ensureAntiforgeryToken(signal);
    lifetime.throwIfAborted();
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
    const lifetime = this.lifetime.signal;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });
    lifetime.addEventListener('abort', onExternalAbort, { once: true });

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
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers,
        body: options.body,
        signal: controller.signal,
      });

      const contentType = response.headers.get('content-type') ?? '';
      const isJson = contentType.includes('application/json');
      const parsed = isJson ? ((await response.json()) as unknown) : null;

      controller.signal.throwIfAborted();
      if (!response.ok) {
        const isProof = path.startsWith('/api/auth/') && options.method === 'POST';
        if (!isProof && (response.status === 401 || response.status === 403)) {
          for (const listener of this.accessListeners) listener();
          if (response.status === 401) for (const listener of this.expiredListeners) listener();
        }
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
          Number(response.headers.get("Retry-After")) || 0,
        );
      }

      return parsed as T;
    } finally {
      window.clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', onExternalAbort);
      lifetime.removeEventListener('abort', onExternalAbort);
    }
  }
}

export const apiClient = new OwnCoreApiClient();
