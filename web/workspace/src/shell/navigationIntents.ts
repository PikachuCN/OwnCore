/**
 * 跨模块导航意图契约（由工作台 shell 唯一维护）。
 * 严禁跨模块传递整篇记忆记录或正文内容；Memory 向 Blog 预览页仅传递标识元组，
 * 真实内容投影与权限校验完全由服务端可信编排器与 Memory 边界执行。
 */
export interface BlogPreviewSelectionIntent {
  readonly sourceEntryId: string;
  readonly sourceRevision: number;
  readonly selectedBlockIds: readonly string[];
}

export type WorkspaceNavigationIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'create-blog-preview'; readonly payload: BlogPreviewSelectionIntent };
