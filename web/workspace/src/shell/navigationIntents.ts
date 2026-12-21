/**
 * 跨模块导航意图契约（由工作台 shell 唯一维护）。
 * 严禁跨模块传递整篇记忆记录、正文摘录或认证凭据；仅允许传递无害资源定位标识，
 * 真实内容与权限校验完全由服务端可信边界执行。
 */
export interface MemorySpaceAccessIntent {
  readonly spaceId: string;
  readonly principalId?: string;
}

export type WorkspaceNavigationIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'memory-space-access'; readonly payload: MemorySpaceAccessIntent };
