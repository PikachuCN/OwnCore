import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { api } from './blog-browser.mjs';
import { library, meta } from './blog-scale.mjs';
import { expectStatus } from './topic-instance.mjs';

// Synthetic field notes shared by directory, layout and reading checks.
export async function seedResources(app, uploadToken) {
  app.initialize('--dataset', 'v3');
  const { roots, folders, records } = app.readLedger();
  const post = (route, data, status) => expectStatus(app.owner, 'POST', route, data, status);
  const { folderId } = await post('/api/storage/folders', { name: '河湾观察手记' });
  const names = [
    '春日步道的第一批访客', '雨后的湖滨植物', '栈桥边的白鹭', '散步路线与停靠点', '北岸的三处观景台',
    '松林里的鸟鸣', '整理一周的观察笔记', '五月的芦苇与风', '城郊骑行路线', '小满时节的河岸',
    '午后水面上的光', '冬日初雪', '穿过林间的旧路', '晴天和阴天的水色', '湖边的晚霞与落日',
  ];
  for (const folder of [null, folderId]) {
    const files = names.map((name, i) => {
      const originalName = (folder ? '河湾' : '随记') + ' · ' + name + (i === names.length - 2 ? '沿途观察记录'.repeat(8) : '') + '.txt';
      const body = Buffer.from((originalName + '\n记录风向和水位变化。\n').repeat(11 + i));
      return { originalName, body, byteLength: body.length, sha256: createHash('sha256').update(body).digest('hex') };
    });
    const url = '/api/storage/batches';
    const batch = await post(url, { folderId: folder, items: files.map(({ body, ...meta }) => meta) });
    for (const [index, item] of batch.items.entries()) {
      const response = await fetch(app.url + url + '/' + batch.batchId + '/items/' + item.itemId, {
        method: 'PUT', redirect: 'error', body: files[index].body,
        headers: { authorization: 'Bearer ' + uploadToken, 'content-type': 'application/octet-stream' },
      });
      assert.equal(response.status, 200);
      assert.ok((await response.json()).resourceId);
    }
  }

  const categories = [];
  for (const name of ['自然笔记', '读书摘记', '旅行手记']) {
    const result = await post(library + '/categories', {
      name, parentId: null, action: 'create', categoryId: null, expectedCatalogVersion: categories.length,
    });
    categories.push(result.categoryId);
  }
  const ids = [];
  for (const [i, name] of names.entries()) {
    const title = name + (i === names.length - 2 ? ' · ' + '沿岸植物分布与水色变化'.repeat(5) : '');
    const markdown = '## ' + name + '\n\n' + '天刚放晴，水边的芦苇随风摆动。沿着小径向北走，一只白鹭从柳树下飞过。'.repeat(4);
    const { articleId } = await post(api, { title, markdown, expectedRevision: 0 }, 201);
    ids.push(articleId);
    await expectStatus(app.owner, 'PUT', meta(articleId), {
      expectedTreeVersion: categories.length, expectedVersion: 1, categoryId: categories[i % 2 ? 0 : i % 3],
      tags: ['散步', i % 3 ? '湖畔' : '观察'], keywords: ['风景', '手记'], slug: '', permalink: '', excerpt: name, dateUtc: null,
    });
  }
  return { roots, folders, records, folderId, categoryId: categories[0], ids };
}

export async function openReadingList(ui, { roots, folders, records }) {
  await ui.shown('space-grid-tile-' + roots.writing);
  await ui.doubleClickTestId('space-grid-tile-' + roots.writing);
  for (const key of ['writing/个人文章', 'writing/个人文章/写作偏好']) {
    const button = 'subfolder-open-btn-' + folders[key];
    await ui.shown(button);
    await ui.click(button);
  }
  await ui.shown('memory-open-detail-' + records.T01);
}
