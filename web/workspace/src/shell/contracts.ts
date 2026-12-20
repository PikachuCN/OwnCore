/**
 * 与 docs/contracts/ 及后端 OwnCore.Memory.Contracts 严格对齐的共享契约类型。
 * 所有标识格式必须符合正式规范（mem_ / blk_ / prv_ / tmp_ + 32 位小写十六进制）。
 */

export type LocaleCode = 'zh-CN' | 'en-US';

export interface ClientOriginDeclaration {
  readonly originChannel?: string | null;
  readonly entryPoint?: string | null;
}

export interface ParagraphBlockData {
  readonly text: string;
}

export interface MemoryBlockDto {
  readonly blockId: string;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly data: Record<string, unknown>;
}

export interface MemoryBlockInputDto {
  readonly clientTempId: string | null;
  readonly blockId: string | null;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly data: Record<string, unknown>;
}

export interface BlockIdMappingDto {
  readonly clientTempId: string;
  readonly blockId: string;
}

export interface CreateMemoryEntryRequest {
  readonly clientOrigin?: ClientOriginDeclaration;
  readonly blocks: readonly MemoryBlockInputDto[];
}

export interface CreateMemoryEntryResponse {
  readonly entryId: string;
  readonly revision: number;
  readonly schemaVersion: number;
  readonly createdAtUtc: string;
  readonly updatedAtUtc: string;
  readonly blockIdMappings: readonly BlockIdMappingDto[];
  readonly blocks: readonly MemoryBlockDto[];
}

export interface RevisionConflictResponse {
  readonly errorCode: string;
  readonly message: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly currentRevision: number;
}

export interface CreateBlogPreviewRequest {
  readonly title: string;
  readonly slug: string;
  readonly sourceEntryId: string;
  readonly sourceRevision: number;
  readonly selectedBlockIds: readonly string[];
  readonly uiConfirmIntent: boolean;
}

export interface CreateBlogPreviewResponse {
  readonly previewId: string;
  readonly previewUrl: string;
  readonly title: string;
  readonly slug: string;
  readonly sourceEntryId: string;
  readonly sourceRevision: number;
  readonly selectedBlockIds: readonly string[];
  readonly approvedBlocks: readonly MemoryBlockDto[];
  readonly createdAtUtc: string;
}

export interface SystemCapabilitiesResponse {
  readonly principalKind: string;
  readonly enabledModules: readonly string[];
  readonly disabledModules: readonly string[];
  readonly activeFeatures: readonly string[];
  readonly grantedCapabilities: readonly string[];
}

export interface ApiErrorPayload {
  readonly errorCode: string;
  readonly message: string;
  readonly entryId?: string;
  readonly expectedRevision?: number;
  readonly currentRevision?: number;
  readonly duplicateBlockId?: string;
  readonly unauthorizedBlockIds?: readonly string[];
}
