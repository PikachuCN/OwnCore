import {
  buildExplorerNodeIndex, resolveExplorerNodeIconKind, type ExplorerNodeDescriptor,
} from '../../../shell/ui/resourceExplorerModel';
import type { Catalog, Category, Fields, Stamp } from './api';
import type { Translate } from './labels';

export const rootKey = 'all';
export const unfiled = 'uncategorized';
export const stamp = ({ articleId, revision, version, workVersion }: Stamp): Stamp => ({ articleId, revision, version, workVersion });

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
    { nodeKey: rootKey, parentKey: null, label: root, hasChildren: true, iconKind: 'stack', itemCount: count(catalog.total),
      description: t('系统视图，汇集所有分类和未分类文章', 'System view of all posts, including uncategorized posts') },
    { nodeKey: unfiled, parentKey: rootKey, label: none, hasChildren: false, iconKind: 'tray', itemCount: count(catalog.uncategorized),
      description: t('系统视图，收纳尚未归类的文章', 'System view of posts without a category') },
    ...catalog.categories.map<ExplorerNodeDescriptor>(c => ({
      nodeKey: c.categoryId, parentKey: c.parentId ?? rootKey, label: c.name, hasChildren: parents.has(c.categoryId),
      iconKind: resolveExplorerNodeIconKind(c.icon, 'folder'), itemCount: count(counts.get(c.categoryId) ?? 0),
    })),
  ], rootKey);
  const options = [...paths].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  return { index, paths, counts, nodes, none, options };
}

export function fieldsOf(value: Fields): Fields {
  const { categoryId, tags, keywords, excerpt, slug, permalink, dateUtc, author } = value;
  return { categoryId, tags, keywords, excerpt, slug, permalink, dateUtc, author };
}

export function downloadFile(file: { fileName: string; content: string }) {
  const url = URL.createObjectURL(new Blob([file.content], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
