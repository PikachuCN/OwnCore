import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveMemoryConcisePresentation, selectMemoryDetailVersion } from '../../web/workspace/src/modules/memory/memoryState.ts';

test('目录列表的摘要按 Unicode 字符截取，完整正文没有进入摘要', () => {
  const statement = '# 海边一日\r\n\r\n## 行前\r\n- ' + '风🌊'.repeat(80) + '\n\n## 返程\n末段';
  const result = deriveMemoryConcisePresentation({ displayTitle: '海边一日', statement });
  assert.equal(result.displayTitle, '海边一日');
  assert.ok(result.remainderPreview.startsWith('行前'));
  assert.ok(result.remainderPreview.endsWith('…'));
  assert.ok([...result.remainderPreview].length <= 96);
  assert.ok(result.remainderPreview.isWellFormed());
  assert.equal(result.remainderPreview.includes('末段'), false);
});

test('无独立标题时取 Markdown 首标题，保持旧短句与纯文本展示', () => {
  const present = (statement) => deriveMemoryConcisePresentation({ statement });
  assert.equal(present('\n## 阅读笔记\n\n记下问题。').displayTitle, '阅读笔记');
  assert.equal(present('## 阅读笔记\n\n记下问题。').remainderPreview, '记下问题。');
  assert.equal(present('海边一日。').isShortSingleSentence, true);
  assert.equal(present('海边一日。').remainderPreview, null);
  assert.equal(present('C# 示例').displayTitle, 'C# 示例');
  assert.equal(present('汉'.repeat(200)).remainderPreview.endsWith('…'), true);
});

const profile = () => import('../core/demo/portrait.mjs');
test('V3 对账，样例编号唯一，五个档案分区和归属明确，提炼仅引用同空间已有版本', async () => {
  const { buildPortrait, spaces } = await profile();
  const rows = buildPortrait('2026-12-29T13:55:00Z');
  assert.equal(rows.length, 120);
  assert.deepEqual(rows, buildPortrait('2026-12-29T13:55:00Z'));
  const byCode = new Map(rows.map((r) => [r.code, r]));
  assert.equal(byCode.size, 120);
  assert.equal(new Set(rows.map((r) => r.statement)).size, 120);
  for (const [type, count] of Object.entries({ T: 30, F: 30, E: 20, S: 20, H: 10, P: 10 })) {
    for (let i = 1; i <= count; i++) {
      const code = type + String(i).padStart(2, '0');
      const row = byCode.get(code);
      assert.ok(row && spaces[row.space] && row.path && row.title, code);
      if (type === 'T') {
        assert.ok(row.statement.includes('\n\n## ') && row.statement.length > 100, code);
      }
      if (type === 'E') assert.ok(row.statement.length > 55, code);
      if (type === 'P') assert.ok(spaces[row.space].agent, code);
      for (const source of row.from ?? []) {
        assert.equal(byCode.get(source)?.space, row.space);
        assert.ok(byCode.get(source).excerpt && !row.statement.includes(byCode.get(source).excerpt));
      }
    }
  }
  assert.equal(Object.keys(spaces).length, 5);
  assert.ok(rows.some((r) => r.code.startsWith('T') && r.from?.length >= 2));
  assert.ok(rows.some((r) => r.code.startsWith('P') && r.from?.length >= 2));
});

test('按东八区日历生成短事，跨周、跨年、闰日和近午夜的有效时间均确定可重放', async () => {
  const { buildPortrait } = await profile();
  for (const anchor of ['2026-12-31T15:59:59Z','2027-01-01T16:00:00Z','2028-02-29T03:00:00Z']) {
    const rows = buildPortrait(anchor);
    const short = rows.filter((r) => r.code.startsWith('S'));
    assert.ok(new Set(short.map((r) => r.expiresAtUtc)).size > 5);
    for (const row of rows.filter((r) => ['S','H'].includes(r.code[0]))) {
      assert.ok(Date.parse(row.validFrom) < Date.parse(row.expiresAtUtc), row.code);
      assert.equal(Date.parse(row.expiresAtUtc) > Date.parse(anchor), row.code.startsWith('S'));
      assert.ok(row.statement.includes('UTC+08:00') && /\d{4}-\d\d-\d\d/.test(row.statement));
    }
    const report = short.find((r) => r.title.includes('周报'));
    const due = new Date(report.expiresAtUtc);
    assert.equal(new Date(due.getTime() + 8 * 3600000 - 1).getUTCDay(), 4);
  }
});

test('历史时间点只取对应授权版本，当前行过期、错位或撤权后不混用列表里的原文', () => {
  const first = { revision: 1, statement: '# 初稿\n\n原始说明', displayTitle: '初稿', details: '背景', recordedAtUtc: '2026-01-01T00:00:00Z' };
  const second = { revision: 2, statement: '第二版', displayTitle: '新稿', details: null, recordedAtUtc: '2026-02-01T00:00:00Z' };
  const key = { memoryId: 'memory', spaceId: 'space', folderId: 'folder' };
  const selected = { ...key, ...first };
  const response = { ...key, ...second, currentRevision: 2, canReadHistory: true, revisions: [first, second] };
  const read = (mode, overrides = {}) => selectMemoryDetailVersion(selected, { ...response, ...overrides }, mode);
  assert.equal(read('as-of').statement, first.statement);
  assert.equal(read('as-of').details, first.details);
  assert.equal(read('current'), null);
  assert.equal(read('history'), null);
  assert.equal(read('as-of', { canReadHistory: false }), null);
  assert.equal(read('as-of', { revisions: [] }), null);
  for (const k of Object.keys(key)) assert.equal(read('as-of', { [k]: 'moved' }), null);
  assert.equal(selectMemoryDetailVersion({ ...key, ...second }, response, 'current').statement, second.statement);
  assert.equal(selectMemoryDetailVersion({ ...key, ...second }, { ...response, isExpiredAtNow: true }, 'current'), null);
  assert.equal(selectMemoryDetailVersion({ ...key, ...second, revision: 3 }, response, 'history').revision, 2);
});

test('导航仅依赖调用者给出的目录和问题，跨目录补查短期例外，再按稳定 ID 逐条读回', async () => {
  const { retrieve, termsOf } = await import('./lib/topic-retrieval.mjs');
  assert.deepEqual(termsOf('Ｌｕｎａｒ lunar journal'), ['lunar', 'journal']);
  const target = { spaceId: 'library', folderId: 'books', memoryId: 'manual', revision: 3,
    displayTitle: 'Lunar journal', statement: 'Keep a record of the moon.', lifecycle: 'long_term' };
  const override = { ...target, memoryId: 'revision', folderId: 'recent', lifecycle: 'short_term',
    displayTitle: 'Lunar journal update', statement: 'This month use blue paper.' };
  const direct = [];
  const request = async (method, path, body) => {
    if (method === 'GET' && path.endsWith('/spaces')) {
      return { spaces: [{ spaceId: 'library', displayName: 'Home' }] };
    }
    if (method === 'GET' && path.endsWith('/directory-tree')) {
      return { folders: [{ spaceId: 'library', folderId: 'books', displayName: 'Journal', directMemoryCount: 1 },
        { spaceId: 'library', folderId: 'recent', displayName: 'Recent', directMemoryCount: 1 }] };
    }
    assert.equal(method, 'POST');
    if (body.lifecycle) {
      assert.equal(body.lifecycle, 'short_term');
      return { items: [override], totalCount: 1 };
    }
    assert.deepEqual(body.spaceIds, ['library']);
    assert.equal(body.folderScope, 'direct');
    if (!body.memoryId) {
      assert.equal(body.folderId, 'books');
      return { items: [target], totalCount: 1 };
    }
    const item = [override, target].find((item) => item.memoryId === body.memoryId);
    assert.equal(body.folderId, item.folderId);
    direct.push(item.memoryId);
    return { items: [item], totalCount: 1 };
  };
  const result = await retrieve('Lunar journal', 'navigation', request);
  assert.deepEqual(direct, ['manual', 'revision']);
  assert.deepEqual(result.items, [target, override]);
  for (const update of [{ revision: 4 }, { folderId: 'new' }, { spaceId: 'other' }, null]) {
    await assert.rejects(retrieve('Lunar journal', 'navigation', (method, path, body) =>
      body?.memoryId === target.memoryId ? { items: update ? [{ ...target, ...update }] : [] } : request(method, path, body)),
    /Candidate unavailable/);
  }
});

test('没有关键词证据时允许空结果，拒绝时停止，不能隐式扩大范围', async () => {
  const { retrieve } = await import('./lib/topic-retrieval.mjs');
  const empty = await retrieve('lunar journal', 'keywords',
    () => ({ items: [{ memoryId: 'entry', displayTitle: 'Other', statement: 'journal' }], totalCount: 1 }));
  assert.deepEqual(empty.items, []);
  let calls = 0;
  await assert.rejects(retrieve('lunar journal', 'navigation', async () => {
    calls++;
    throw new Error('denied');
  }), /denied/);
  assert.equal(calls, 1);
});
