import { filesApi, type Folder, type ImportTarget } from './filesApi';

export function hasDigest(value: string | null): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export async function fileDigest(file: File, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!globalThis.crypto?.subtle) throw 'DIGEST_UNAVAILABLE';
  const worker = new Worker(new URL('./importDigest.worker.ts', import.meta.url), { type: 'module' });
  const cleanup = new AbortController();
  return new Promise<string>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { signal: cleanup.signal });
    worker.onerror = worker.onmessageerror = () => reject('DIGEST_FAILED');
    worker.onmessage = ({ data }: MessageEvent<string | null>) =>
      hasDigest(data) ? resolve(data) : reject('DIGEST_FAILED');
    worker.postMessage(file);
  }).finally(() => {
    cleanup.abort();
    worker.terminate();
  });
}

// 从批次记录的 ID 解析整条路径，缺失的目录不能显示成根目录。
function ancestors(folders: Folder[], folderId: string | null) {
  const byId = new Map(folders.map((folder) => [folder.folderId, folder]));
  const path: Folder[] = [];
  while (folderId !== null) {
    const folder = byId.get(folderId);
    if (!folder || path.includes(folder)) throw 'STORAGE_NOT_FOUND';
    path.unshift(folder);
    folderId = folder.parentId;
  }
  return path;
}

export async function readDestination(
  { targetResourceId, folderId, expectedRevision }: ImportTarget,
  signal: AbortSignal,
) {
  const [file, folders] = await Promise.all([
    targetResourceId === null ? null : filesApi.detail(targetResourceId, signal),
    filesApi.folders(signal),
  ]);
  if (targetResourceId !== null && (!file || file.resourceId !== targetResourceId || !file.versions[0])) {
    throw 'STORAGE_NOT_FOUND';
  }
  return {
    file,
    path: ancestors(folders, file ? file.folderId : folderId),
    stale: file !== null && file.revision !== expectedRevision,
  };
}

export type Destination = Awaited<ReturnType<typeof readDestination>>;

export function sameDestination(before: Destination, after: Destination) {
  return !before.stale && !after.stale && before.file?.resourceId === after.file?.resourceId
    && before.file?.revision === after.file?.revision
    && before.path.length === after.path.length && before.path.every((folder, i) =>
      folder.folderId === after.path[i]?.folderId && folder.revision === after.path[i]?.revision);
}
