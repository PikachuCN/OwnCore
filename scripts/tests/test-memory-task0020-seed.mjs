import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

test('正式模式即使同名、标记俱全也不会被写入', () => withTopicInstance({ developerMode: false }, async (app) => {
  const res = app.seed();
  assert.notEqual(res.status, 0);
  assert.equal(fs.existsSync(app.ledger), false);
  assert.equal((await expectStatus(app.owner, 'POST', '/api/memory/recall', {})).totalCount, 0);
  assert.equal((await expectStatus(app.owner, 'GET', '/api/memory/spaces')).spaces.length, 1);
}));

test('已有未登记的工作区只保留，不能用续传或指定 V3 接管', () => withTopicInstance({}, async (app) => {
  const { spaces } = await expectStatus(app.owner, 'GET', '/api/memory/spaces');
  await expectStatus(app.owner, 'POST', '/api/memory/items', {
    spaceId: spaces.find((s) => s.sharedAudienceMode === 'all_enabled_members').spaceId,
    statement: '合成的既有工作区', memoryKind: 'context', lifecycle: 'long_term',
  }, 201);
  assert.notEqual(app.seed('--dataset', 'v3', '--force-resume').status, 0);
  assert.equal(fs.existsSync(app.ledger), false);
  assert.equal((await expectStatus(app.owner, 'POST', '/api/memory/recall', {})).totalCount, 1);
}));

test('默认 V3 对账、提炼版本和提议，重启不会重建已删除记录、回写旧正文或补发临时凭据', () =>
  withTopicInstance({}, async (app) => {
    const summary = app.initialize();
    assert.equal(summary.datasetVersion, 'v3');
    assert.equal(summary.pendingCorrections, 8);
    assert.deepEqual([summary.currentMemories, summary.endedMemories, summary.pendingProposalsCount,
      summary.activeAgentCredentialsRemaining], [100, 10, 10, 0]);
    const saved = app.readLedger();
    assert.equal(new Set(Object.values(saved.records)).size, 120);
    const ids = saved.records;
    const full = await expectStatus(app.owner, 'GET', '/api/memory/proposals/' + ids.P01 + '/full-review');
    assert.deepEqual(full.promotions.map((p) => [p.sourceMemoryId, p.sourceRevision]).sort(),
      [[ids.S01, 1], [ids.S02, 1]].sort());
    const get = (id) => expectStatus(app.owner, 'GET', '/api/memory/items/' + id);
    const derived = await get(ids.T25);
    assert.equal(derived.verificationState, 'auto_accepted');
    assert.deepEqual(derived.sources.map((r) => r.sourceId).sort(),
      (await Promise.all([get(ids.S16), get(ids.S17)])).flatMap((r) => r.sources.map((s) => s.sourceId)).sort());
    assert.equal(derived.sources.length, 2);
    assert.ok(derived.sources.every((s) => s.availability === 'visible' && s.excerpt && !derived.statement.includes(s.excerpt)));
    assert.equal(app.initialize('--verify-only').currentMemories, 100);

    const edited = '    记录已调整\n\n# 仅保留手工修改\n';
    await expectStatus(app.owner, 'POST', '/api/memory/items/' + ids.T02 + '/revisions',
      { expectedLatestRevision: 1, changeKind: 'correction', statement: edited }, 201);
    await expectStatus(app.owner, 'POST', '/api/memory/items/' + ids.F04 + '/purge');
    await app.restart();
    const current = app.initialize('--force-resume');
    assert.equal(current.alreadyCompleted, true);
    assert.equal(current.currentMemories, 99);
    assert.equal((await get(ids.T02)).statement, edited);
    assert.deepEqual(app.readLedger(), saved);
    assert.notEqual(app.seed('--verify-only').status, 0);
    const { identities } = await expectStatus(app.owner, 'GET', '/api/host/identities');
    assert.ok(identities.every((p) => p.credentials.every((c) => c.status !== 'active')));
  }));

test('已完成的 V2 实例原样保留，默认、显式 V3 和强制续传都不能重分区', () =>
  withTopicInstance({}, async (app) => {
    assert.equal(app.initialize('--dataset', 'v2').datasetVersion, 'v2');
    const before = app.readLedger();
    await app.restart();
    assert.equal(app.initialize().datasetVersion, 'v2');
    assert.equal(app.initialize('--dataset', 'v3', '--force-resume').currentMemories, 120);
    assert.deepEqual(before, app.readLedger());
    assert.equal(app.initialize('--dataset', 'v2', '--verify-only').totalMemories, 120);
  }));

test('V3 中断在签发样例凭据后，续传清理该凭据，沿用原时间、记录和来源，不追加重复条目', () =>
  withTopicInstance({}, async (app) => {
    const { seedPortrait } = await import('../core/demo/seed-v3.mjs');
    const interrupted = {
      async request(method, endpoint, body) {
        const res = await app.owner.request(method, endpoint, body);
        if (method === 'POST' && endpoint.endsWith('/credentials') && res.status === 201) {
          throw new Error('Simulated interruption');
        }
        return res;
      },
    };
    await assert.rejects(seedPortrait(interrupted, { instanceDir: app.instanceDir, baseUrl: app.url },
      null, (data) => fs.writeFileSync(app.ledger, JSON.stringify(data))), /Simulated interruption/);
    const initial = app.readLedger();
    assert.equal(initial.status, 'in_progress');
    const all = await expectStatus(app.owner, 'POST', '/api/memory/history/query',
      { statusFilter: 'all', limit: 200, includeSourceRefs: true });
    const credentials = async () =>
      (await expectStatus(app.owner, 'GET', '/api/host/identities')).identities.flatMap((p) => p.credentials);
    const remaining = (await credentials()).filter((c) => c.status === 'active');
    assert.equal(remaining.length, 1);
    await app.restart();
    assert.equal(app.initialize().currentMemories, 100);
    const final = app.readLedger();
    assert.equal(initial.startedAtUtc, final.startedAtUtc);
    assert.equal(new Set(Object.values(final.records)).size, 120);
    const memories = new Set(Object.values(final.records));
    const sources = new Set(Object.values(final.sourceIds));
    for (const item of all.items) {
      assert.ok(memories.has(item.memoryId));
      assert.ok(item.sources.every((s) => sources.has(s.sourceId)));
    }
    assert.equal((await credentials()).filter((c) => c.status === 'active').length, 0);
    assert.equal(app.initialize('--verify-only').currentMemories, 100);
  }));

test('缺少新实例标记、记录损坏或未知的 V3 状态版本时不补写任何样例', () =>
  withTopicInstance({}, async (app) => {
    const receipt = path.join(app.instanceDir, 'state', 'demo-v3-new');
    fs.renameSync(receipt, receipt + '.missing');
    assert.notEqual(app.seed('--force-resume').status, 0);
    assert.equal(fs.existsSync(app.ledger), false);
    fs.renameSync(receipt + '.missing', receipt);
    const unknown = { schemaVersion: 5, datasetVersion: 'v3', startedAtUtc: new Date().toISOString(), status: 'in_progress' };
    for (const bytes of ['{', JSON.stringify(unknown)]) {
      fs.writeFileSync(app.ledger, bytes);
      assert.notEqual(app.seed('--force-resume').status, 0);
      assert.equal(fs.readFileSync(app.ledger, 'utf8'), bytes);
    }
    assert.equal((await expectStatus(app.owner, 'GET', '/api/memory/spaces')).spaces.length, 1);
  }));

test('中断后即使只撤销了一个空间授权也不能自动补回或再写其他目录', () =>
  withTopicInstance({}, async (app) => {
    const { seedPortrait } = await import('../core/demo/seed-v3.mjs');
    let grantPath, principalId;
    const interrupted = {
      async request(method, endpoint, body) {
        const res = await app.owner.request(method, endpoint, body);
        if (method === 'PUT' && endpoint.endsWith('/grants') && res.ok) {
          grantPath = endpoint;
          principalId = body.principalId;
          throw new Error('Paused after grant');
        }
        return res;
      },
    };
    await assert.rejects(seedPortrait(interrupted, { instanceDir: app.instanceDir, baseUrl: app.url },
      null, (data) => fs.writeFileSync(app.ledger, JSON.stringify(data))), /Paused after grant/);
    await expectStatus(app.owner, 'DELETE', grantPath + '/' + principalId);
    const spaces = async () => (await expectStatus(app.owner, 'GET', '/api/memory/spaces')).spaces;
    const before = await spaces();
    assert.notEqual(app.seed('--force-resume').status, 0);
    assert.deepEqual((await expectStatus(app.owner, 'GET', grantPath)).grants, []);
    assert.deepEqual(await spaces(), before);
    assert.equal(app.readLedger().status, 'in_progress');
  }));
