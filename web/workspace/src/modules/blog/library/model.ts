import {
  buildExplorerNodeIndex, type ExplorerNodeDescriptor,
} from '../../../shell/ui/resourceExplorerModel';
import type { Catalog, Category, Fields, Stamp } from './api';
import type { Translate } from './labels';

export const rootKey = 'all';
export const unfiled = 'uncategorized';
export const stamp = ({ articleId, revision, version }: Stamp): Stamp => ({ articleId, revision, version });

export function hierarchy(catalog: Catalog, t: Translate) {
  const nodes = new Map(catalog.categories.map(c => [c.categoryId, c]));
  const counts = new Map<string, number>();
  const paths = new Map<string, string>();
  const parents = new Set(catalog.categories.map(c => c.parentId));
  for (const item of nodes.values()) {
    const names: string[] = [];
    let cursor: Category | undefined = item;
    while (cursor && names.length < 16) {
      counts.set(cursor.categoryId, (counts.get(cursor.categoryId) ?? 0) + item.count);
      names.unshift(cursor.name);
      cursor = cursor.parentId ? nodes.get(cursor.parentId) : undefined;
    }
    paths.set(item.categoryId, names.join(' / '));
  }
  const count = (n: number) => ({ kind: 'known' as const, count: n });
  const root = t('全部文章', 'All posts');
  const none = t('未分类', 'Uncategorized');
  const index = buildExplorerNodeIndex([
    { nodeKey: rootKey, parentKey: null, label: root, hasChildren: true, iconKind: 'library', itemCount: count(catalog.total) },
    { nodeKey: unfiled, parentKey: rootKey, label: none, hasChildren: false, iconKind: 'folder-private', itemCount: count(catalog.uncategorized) },
    ...catalog.categories.map<ExplorerNodeDescriptor>(c => ({
      nodeKey: c.categoryId, parentKey: c.parentId ?? rootKey, label: c.name, hasChildren: parents.has(c.categoryId),
      iconKind: 'folder', itemCount: count(counts.get(c.categoryId) ?? 0),
    })),
  ], rootKey);
  const options = [...paths].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  return { index, paths, counts, nodes, none, options };
}

export function fieldsOf(value: Fields): Fields {
  const { categoryId, tags, keywords, excerpt, slug, permalink, dateUtc } = value;
  return { categoryId, tags, keywords, excerpt, slug, permalink, dateUtc };
}

export function localDate(value: string | null) {
  if (!value) return '';
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function downloadFile(file: { fileName: string; content: string }) {
  const url = URL.createObjectURL(new Blob([file.content], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
