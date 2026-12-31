import { apiClient, OwnCoreApiError } from '../../shell/apiClient';
import type { DocumentText } from './editor/markdown';

export interface Receipt { articleId: string; revision: number; savedAtUtc: string }
export interface Summary extends Receipt { title: string }
export type Content = DocumentText;
export interface Draft extends Summary, Content {}
export interface InitialCategory { categoryId: string; expectedTreeVersion: number }
export interface Editor extends Content { id: string; base?: Draft; folder?: InitialCategory }
export interface Attempt extends Content { id: string; expectedRevision: number; copy: boolean; folder?: InitialCategory }

const api = '/api/blog/v1/drafts';
export const errorIs = (error: unknown, status: number) => error instanceof OwnCoreApiError && error.status === status;
export const folderChanged = (error: unknown) => error instanceof OwnCoreApiError &&
  (error.errorCode === 'CATEGORY_NOT_FOUND' || error.errorCode === 'LIBRARY_CONFLICT');
export const denied = (error: unknown) => error instanceof OwnCoreApiError &&
  (error.status === 401 || error.status === 403 || error.errorCode === 'NOT_FOUND' || error.errorCode === 'DRAFT_NOT_FOUND');
export const same = (value: Content, other?: Content) =>
  value.title === (other?.title ?? '') && value.markdown === (other?.markdown ?? '');
export const editDraft = (row: Draft): Editor => ({ id: row.articleId, base: row, title: row.title, markdown: row.markdown });

export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return 'art_' + Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
}

export function validate(value: Content): 'titleRequired' | 'titleLength' | 'bodyLength' | 'invalid' | undefined {
  if (!value.title.trim()) return 'titleRequired';
  if (value.title.length > 200) return 'titleLength';
  if (value.markdown.length > 262144) return 'bodyLength';
  if (/[\p{Cc}\u2028\u2029]/u.test(value.title) || value.markdown.includes('\0')) return 'invalid';
}

export async function historyPage(id: string, signal: AbortSignal, before?: number) {
  const path = api + '/' + id + '/revisions' + (before ? '/before/' + before : '');
  const { items } = await apiClient.requestJson<{ items: Summary[] }>(path, { method: 'GET', signal });
  if (!items.length || items.some((item, i) => item.articleId !== id || item.revision < 1 ||
    item.revision !== (before ? before - 1 : items[0]!.revision) - i)) throw new Error('Invalid history page');
  return items;
}

export async function readDraft(id: string, signal: AbortSignal, revision?: number) {
  const row = await apiClient.requestJson<Draft>(api + '/' + id + (revision ? '/revisions/' + revision : ''),
    { method: 'GET', signal });
  if (row.articleId !== id || (revision !== undefined && row.revision !== revision))
    throw new Error('Mismatched revision');
  return row;
}

// A timeout can mean that the server committed but the receipt was lost. Read by ID
// before retrying. Never match by title or silently advance over someone else's write.
export async function reconcile(attempt: Attempt, signal: AbortSignal): Promise<Draft | undefined> {
  try {
    const head = await readDraft(attempt.id, signal);
    if (head.revision === attempt.expectedRevision) return;
    if (head.revision === attempt.expectedRevision + 1 && same(head, attempt)) return head;
    throw new OwnCoreApiError(409, 'REVISION_CONFLICT', 'Concurrent edit');
  } catch (error) {
    if (!attempt.expectedRevision && error instanceof OwnCoreApiError && error.errorCode === 'DRAFT_NOT_FOUND') return;
    throw error;
  }
}

export async function writeDraft(attempt: Attempt, signal: AbortSignal): Promise<Draft> {
  const { id, title, markdown, expectedRevision, folder } = attempt;
  const draft = { title, markdown, expectedRevision };
  const path = folder ? '/api/blog/v2/library/articles/' + id : api + '/' + id;
  const receipt = await apiClient.requestJson<Receipt>(path, {
    method: expectedRevision ? 'PUT' : 'POST', signal, body: folder ? { draft, folder } : draft,
  });
  if (receipt.articleId !== id || receipt.revision !== expectedRevision + 1) throw new Error('Mismatched save receipt');
  return { ...receipt, title, markdown };
}
