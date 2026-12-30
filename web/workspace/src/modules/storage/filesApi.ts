import { apiClient } from '../../shell/apiClient';

export interface Folder {
  folderId: string;
  name: string;
  parentId: string | null;
  iconKey: string | null;
  revision: number;
  fileCount: number;
}
export interface FileVersion {
  versionId: string;
  number: number;
  originalName: string;
  createdAtUtc: string;
  byteLength: number;
  sha256: string;
  restoredFromVersionId: string | null;
}
export interface Resource {
  resourceId: string;
  displayName: string;
  folderId: string | null;
  revision: number;
}
export interface FileSummary extends Resource { current: FileVersion }
export interface FileDetail extends Resource { versions: FileVersion[] }
export interface Stats {
  files: number;
  rootFiles: number;
  versions: number;
  bytes: number;
  maxFileBytes: number;
  maxBatchItems: number;
}
export interface Page<T> { items: T[]; totalCount: number; pageSize: number }
export interface BatchSummary {
  batchId: string;
  createdAtUtc: string;
  total: number;
  succeeded: number;
  failed: number;
}
export interface BatchItem {
  itemId: string;
  originalName: string;
  byteLength: number;
  expectedSha256: string | null;
  status: 'pending' | 'failed' | 'succeeded';
  errorCode: string | null;
  resourceId: string | null;
  versionId: string | null;
}
export interface SelectedFile {
  file: File;
  sha256: string | null; // 超限项仍须登记失败原因，但不读取其内容。
}
export interface ImportTarget {
  folderId: string | null;
  targetResourceId: string | null;
  expectedRevision: number | null;
}
export interface Batch extends ImportTarget {
  batchId: string;
  createdAtUtc: string;
  items: BatchItem[];
}

const base = '/api/storage';
const id = encodeURIComponent;
const read = <T>(path: string, signal?: AbortSignal) =>
  apiClient.requestJson<T>(base + path, { method: 'GET', signal });
const write = <T>(path: string, body: unknown, method: 'POST' | 'PATCH' = 'POST', signal?: AbortSignal) =>
  apiClient.requestJson<T>(base + path, { method, body, signal });

export const filesApi = {
  folders: (signal: AbortSignal) => read<Folder[]>('/folders', signal),
  saveFolder: (folder: Folder | null, name: string, parentId: string | null, iconKey: string | null) =>
    write<Omit<Folder, 'fileCount'>>(folder ? `/folders/${id(folder.folderId)}` : '/folders',
      { name, parentId, iconKey, expectedRevision: folder?.revision }, folder ? 'PATCH' : 'POST'),
  statistics: (signal: AbortSignal) => read<Stats>('/statistics', signal),
  list: (folderId: string | null, query: string, page: number, signal: AbortSignal) => query
    ? write<Page<FileSummary>>('/search', { query, page }, 'POST', signal)
    : read<Page<FileSummary>>(`/files?page=${page}${folderId ? '&folderId=' + id(folderId) : ''}`, signal),
  detail: (resourceId: string, signal?: AbortSignal) => read<FileDetail>(`/files/${id(resourceId)}`, signal),
  edit: (file: Resource, displayName: string, folderId: string | null) =>
    write<Resource>(`/files/${id(file.resourceId)}`, { displayName, folderId, expectedRevision: file.revision }, 'PATCH'),
  restore: (file: Resource, versionId: string) =>
    write<FileVersion>(`/files/${id(file.resourceId)}/restore`, { versionId, expectedRevision: file.revision }),
  startBatch: (files: SelectedFile[], target: ImportTarget, signal: AbortSignal) =>
    write<Batch>('/batches', {
      ...target,
      items: files.map(({ file, sha256 }) => ({ originalName: file.name, byteLength: file.size, sha256 })),
    }, 'POST', signal),
  upload: (batchId: string, itemId: string, file: File, signal: AbortSignal) =>
    apiClient.putBinary<BatchItem>(`${base}/batches/${id(batchId)}/items/${id(itemId)}`, file, signal),
  batches: (page: number, signal: AbortSignal) => read<Page<BatchSummary>>(`/batches?page=${page}`, signal),
  batch: (batchId: string, signal?: AbortSignal) => read<Batch>(`/batches/${id(batchId)}`, signal),
  content: (resourceId: string, versionId: string) =>
    `${base}/files/${id(resourceId)}/versions/${id(versionId)}/content`,
};
