import { apiClient, OwnCoreApiError } from '../../../shell/apiClient';
import type { SortDirection } from '../../../shell/ui/dataListModel';
import { denied } from '../draftApi';

export interface Query {
  page: number; pageSize: number; search: string; categoryId: string | null;
  includeDescendants: boolean; tag: string | null; keyword: string | null;
  status: string; sort: string; direction: SortDirection; locateId: string | null;
}
export const initialQuery: Query = {
  page: 1, pageSize: 20, search: '', categoryId: null, includeDescendants: true, tag: null, keyword: null,
  status: 'all', sort: 'updated', direction: 'desc', locateId: null,
};
export interface Stamp { articleId: string; revision: number; version: number; workVersion: number }
export interface ArticleRow extends Stamp {
  title: string; categoryId: string | null; tags: string[]; createdAtUtc: string; updatedAtUtc: string;
  selectedRevision: number | null;
}
export interface Page {
  page: number; pageSize: number; total: number; locatedPage: number | null; catalogVersion: number; items: ArticleRow[];
}
export interface Category { categoryId: string; name: string; parentId: string | null; count: number; icon: string | null }
export interface Term { value: string; count: number }
export interface Catalog {
  version: number; treeVersion: number; total: number; uncategorized: number;
  categories: Category[]; tags: Term[]; keywords: Term[];
}
export interface Author { kind: 'owner' | 'custom' | 'agent'; displayName: string; principalId: string | null }
export interface Fields {
  author: Author | null;
  categoryId: string | null; tags: string[]; keywords: string[]; excerpt: string;
  slug: string; permalink: string; dateUtc: string | null;
}
export interface Properties extends Fields, Stamp {
  treeVersion: number; createdAtUtc: string; updatedAtUtc: string;
  selectedRevision: number | null; selectedVersion: number | null; hasUnversionedChanges: boolean; versionTitle: string | null;
}
export type CategoryAction = 'create' | 'rename' | 'move' | 'merge' | 'remove' | 'icon';
interface CategoryChange {
  action: CategoryAction; expectedCatalogVersion: number; categoryId: string | null; parentId: string | null; name: string | null; icon?: string | null;
}
interface TermChange { kind: 'tag' | 'keyword'; value: string; replacement: string | null; expectedCatalogVersion: number }
interface BatchChange {
  action: 'move' | 'addTags'; expectedTreeVersion: number; categoryId: string | null; tags: string[]; items: Stamp[];
}
export interface Receipt { affected: number; categoryId: string | null }
export interface FileDownload { fileName: string; content: string }

const root = '/api/blog/v2/library';
const article = (id: string) => root + '/articles/' + encodeURIComponent(id);
const send = <T>(path: string, method: 'GET' | 'POST' | 'PUT', signal: AbortSignal, body?: unknown) =>
  apiClient.requestJson<T>(path, { method, signal, body });

export const library = {
  async query(query: Query, signal: AbortSignal) {
    const page = await send<Page>(root + '/query', 'POST', signal, query);
    if (page.pageSize !== query.pageSize || page.page !== Math.min(query.page, Math.max(1, Math.ceil(page.total / page.pageSize)))
      || page.items.length !== Math.min(page.pageSize, page.total - (page.page - 1) * page.pageSize)
      || new Set(page.items.map(row => row.articleId)).size !== page.items.length) throw new Error('Invalid article page');
    return page;
  },
  authors: (signal: AbortSignal) => send<Author[]>('/api/blog/v3/authors', 'GET', signal),
  catalog: (signal: AbortSignal) => send<Catalog>(root + '/catalog', 'GET', signal),
  category: (body: CategoryChange, signal: AbortSignal) => send<Receipt>(root + '/categories', 'POST', signal, body),
  term: (body: TermChange, signal: AbortSignal) => send<Receipt>(root + '/terms', 'POST', signal, body),
  batch: (body: BatchChange, signal: AbortSignal) => send<Receipt>(root + '/batch', 'POST', signal, body),
  detail: (id: string, signal: AbortSignal) => send<Properties>(article(id), 'GET', signal),
  update: (base: Properties, fields: Fields, signal: AbortSignal) =>
    send<Properties>(article(base.articleId), 'PUT', signal, {
      ...fields, author: fields.author ?? { kind: 'none', displayName: '', principalId: null },
      expectedVersion: base.version, expectedTreeVersion: base.treeVersion,
    }),
  select: (base: Properties, selected: boolean, signal: AbortSignal) =>
    send<Properties>(article(base.articleId) + '/selection', 'PUT', signal, {
      expectedRevision: base.revision, expectedVersion: base.version, selected,
    }),
  download: (base: Properties, source: 'draft' | 'selection', replaceHeader: boolean, signal: AbortSignal) =>
    send<FileDownload>(article(base.articleId) + '/export', 'POST', signal, {
      expectedRevision: source === 'draft' ? base.revision : base.selectedRevision,
      expectedVersion: base.version, source, replaceHeader,
    }),
};

export function libraryError(error: unknown, revoke: () => void): string {
  if (denied(error)) { revoke(); return ''; }
  return error instanceof OwnCoreApiError ? error.errorCode : 'OFFLINE';
}
