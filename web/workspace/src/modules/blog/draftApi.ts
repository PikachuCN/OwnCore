import { apiClient, OwnCoreApiError } from '../../shell/apiClient';
import type { DocumentText } from './editor/markdown';

export interface Receipt { articleId: string; revision: number; savedAtUtc: string }
export interface Summary extends Receipt { title: string }
export type Content = DocumentText;
export interface Draft extends Summary, Content {}
export interface InitialCategory { categoryId: string; expectedTreeVersion: number }
export interface WorkingDraft extends Draft { workVersion: number; hasUnversionedChanges: boolean }
export interface Editor extends Content { id: string; base?: WorkingDraft; folder?: InitialCategory }
export interface Attempt extends Content {
  id: string; expectedWorkVersion: number; revision: number; manual: boolean; copy: boolean; folder?: InitialCategory;
}

const api = '/api/blog/v1/drafts';
const working = '/api/blog/v3/drafts/';
export const errorIs = (error: unknown, status: number) => error instanceof OwnCoreApiError && error.status === status;
export const folderChanged = (error: unknown) => error instanceof OwnCoreApiError &&
  (error.errorCode === 'CATEGORY_NOT_FOUND' || error.errorCode === 'LIBRARY_CONFLICT');
export const denied = (error: unknown) => error instanceof OwnCoreApiError &&
  (error.status === 401 || error.status === 403 || error.errorCode === 'NOT_FOUND' || error.errorCode === 'DRAFT_NOT_FOUND');
export const same = (value: Content, other?: Content) =>
  value.title === (other?.title ?? '') && value.markdown === (other?.markdown ?? '');
export const editDraft = (row: WorkingDraft): Editor => ({ id: row.articleId, base: row, title: row.title, markdown: row.markdown });

export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return 'art_' + Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
}

export function validate(value: Content): 'titleRequired' | 'titleLength' | 'bodyLength' | 'invalid' | undefined {
  if (value.title.length > 200) return 'titleLength';
  if (value.markdown.length > 262144) return 'bodyLength';
  if (/[\p{Cc}\u2028\u2029]/u.test(value.title) || value.markdown.includes('\0')) return 'invalid';
  if (!value.title.trim()) return 'titleRequired';
}

export async function historyPage(id: string, signal: AbortSignal, before?: number) {
  const path = api + '/' + id + '/revisions' + (before ? '/before/' + before : '');
  const { items } = await apiClient.requestJson<{ items: Summary[] }>(path, { method: 'GET', signal });
  if ((before && !items.length) || items.some((item, i) => item.articleId !== id || item.revision < 1 ||
    item.revision !== (before ? before - 1 : items[0]!.revision) - i)) throw new Error('Invalid history page');
  return items;
}

export async function readVersion(id: string, signal: AbortSignal, revision: number) {
  const row = await apiClient.requestJson<Draft>(api + '/' + id + '/revisions/' + revision, { method: 'GET', signal });
  if (row.articleId !== id || row.revision !== revision) throw new Error('Mismatched revision');
  return row;
}

export async function readDraft(id: string, signal: AbortSignal) {
  const row = await apiClient.requestJson<WorkingDraft>(working + id, { method: 'GET', signal });
  if (row.articleId !== id || !Number.isInteger(row.workVersion) || !Number.isInteger(row.revision) ||
    row.workVersion < 1 || row.revision < 0 || row.revision > row.workVersion ||
    typeof row.hasUnversionedChanges !== 'boolean') throw new Error('Mismatched working copy');
  return row;
}

// A dropped response may follow a successful commit. Compare the exact working copy
// and permanent head before retrying the original ID and token.
export async function reconcile(attempt: Attempt, signal: AbortSignal): Promise<WorkingDraft | undefined> {
  try {
    const head = await readDraft(attempt.id, signal);
    if (head.workVersion === attempt.expectedWorkVersion) return;
    if (head.workVersion === attempt.expectedWorkVersion + 1 && same(head, attempt) &&
      (attempt.manual ? !head.hasUnversionedChanges &&
        (head.revision === attempt.revision + 1 || head.revision === attempt.revision) : head.revision === attempt.revision))
      return head;
    throw new OwnCoreApiError(409, 'REVISION_CONFLICT', 'Concurrent edit');
  } catch (error) {
    if (!attempt.expectedWorkVersion && error instanceof OwnCoreApiError && error.errorCode === 'DRAFT_NOT_FOUND') return;
    throw error;
  }
}

export async function writeDraft(attempt: Attempt, signal: AbortSignal): Promise<WorkingDraft> {
  const { id, title, markdown, expectedWorkVersion, revision, folder, manual } = attempt;
  const receipt = await apiClient.requestJson<Omit<WorkingDraft, 'title' | 'markdown'>>(
    working + id + (manual ? '/versions' : ''), {
      method: manual ? 'POST' : 'PUT', signal, body: { title, markdown, expectedWorkVersion, folder: folder ?? null },
    });
  if (receipt.articleId !== id || !Number.isInteger(receipt.workVersion) || receipt.workVersion < 1 ||
    (receipt.workVersion !== expectedWorkVersion && receipt.workVersion !== expectedWorkVersion + 1) ||
    (receipt.revision !== revision && (!manual || receipt.revision !== revision + 1)) ||
    typeof receipt.hasUnversionedChanges !== 'boolean' || (manual && (receipt.hasUnversionedChanges || receipt.revision < 1)))
    throw new Error('Mismatched save receipt');
  return { ...receipt, title, markdown };
}
