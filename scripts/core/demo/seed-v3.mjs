import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildPortrait, spaces } from './portrait.mjs';

const caps = ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'];
const isPending = (r) => r.code.startsWith('P');
const isDerived = (r) => Boolean(r.from) && !isPending(r);
const key = (row) => row.space + '/' + row.path;

// Fail with the operation and its status, never a response body, a token or a note.
function apiFor(owner) {
  return async (method, endpoint, body) => {
    const res = await owner.request(method, endpoint, body);
    if (!res.ok) throw new Error(`${method} ${endpoint} HTTP ${res.status} ${res.json?.errorCode ?? ''}`);
    return res.json;
  };
}

function uniqueBy(items, selector) {
  const result = new Map();
  for (const item of items) {
    const id = selector(item);
    assert.ok(id && !result.has(id), '样例标识缺失或重复，停止初始化');
    result.set(id, item);
  }
  return result;
}

async function inventory(api) {
  const tree = await api('GET', '/api/memory/directory-tree');
  const all = await api('POST', '/api/memory/history/query',
    { statusFilter: 'all', includeSourceRefs: true, limit: 200 });
  assert.equal(all.items.length, all.totalCount, '实例超过封闭样本规模');
  const ids = await api('GET', '/api/host/identities');
  return {
    tree,
    agents: ids.identities.filter((id) => id.principalKind === 'Agent'),
    roots: (await api('GET', '/api/memory/spaces?includeArchived=true')).spaces,
    items: uniqueBy(all.items, (item) => item.statement),
    proposals: uniqueBy((await api('GET', '/api/memory/proposals')).proposals, (p) => p.statement),
  };
}

function checkInventory(inv, rows, firstRun) {
  const known = Object.values(spaces);
  const byBody = uniqueBy(rows, (row) => row.statement);
  const roots = inv.roots.filter((s) => s.sharedAudienceMode !== 'all_enabled_members');
  assert.ok(inv.roots.length === roots.length + 1, '预期仅有一个内置公共空间');
  if (firstRun) {
    assert.ok(!roots.length && !inv.tree.folders.length && !inv.items.size && !inv.agents.length &&
      !inv.proposals.size, '仅允许在全新空实例初始化 V3');
    return;
  }
  uniqueBy(roots, (s) => s.displayName);
  uniqueBy(inv.agents, (id) => id.displayName);
  assert.ok(inv.agents.every((id) => known.some((s) => s.agent === id.displayName && s.role === id.roleTag)),
    '发现非样例身份');
  assert.ok(roots.every((root) => !root.isArchived && known.some((s) => s.name === root.displayName &&
    root.spaceKind === (s.agent ? 'shared' : 'owner_private') &&
    root.writePolicy === (s.acceptNew ? 'auto_accept_new_only' : 'manual_review'))), '空间已调整');
  const matches = (item, proposal) => {
    const row = byBody.get(item.statement);
    return row && (proposal ? isPending(row) || isDerived(row) : !isPending(row)) &&
      roots.some((root) => root.spaceId === item.spaceId && root.displayName === spaces[row.space].name) &&
      item.displayTitle === row.title;
  };
  assert.ok([...inv.items.values()].every((item) => matches(item, false) && item.latestRevision === 1),
    '存在非样例或已修改的记录');
  assert.ok([...inv.proposals.values()].every((p) => matches(p, true) &&
    p.status === (isPending(byBody.get(p.statement)) ? 'pending' : 'approved')), '提议已变动');
}

// Validate the entire unfinished instance before issuing credentials or continuing writes.
// An empty grant list on an existing shared space is indistinguishable from a revocation.
async function checkResume(api, inv, rows) {
  const knownFolders = new Set();
  for (const [name, space] of Object.entries(spaces)) {
    const root = inv.roots.find((s) => s.displayName === space.name);
    if (!root) continue;
    const agent = inv.agents.find((a) => a.displayName === space.agent);
    const { grants } = await api('GET', '/api/memory/spaces/' + root.spaceId + '/grants');
    assert.ok(space.agent
      ? agent && grants.length === 1 && grants.every((g) =>
        g.principalId === agent.principalId && g.accessEffect === 'allow' && g.canRead && g.canPropose &&
        g.canReadSource === Boolean(space.acceptNew) && !g.canReadHistory && !g.canExport)
      : grants.length === 0, '授权已变动，停止续传');
    for (const row of rows.filter((r) => r.space === name && !isPending(r))) {
      let id = null;
      for (const part of row.path.split('/')) {
        const folder = inv.tree.folders.find((f) => f.spaceId === root.spaceId &&
          f.parentFolderId === id && f.displayName === part && f.iconKey === space.icon);
        if (!folder) {
          id = null;
          break;
        }
        knownFolders.add(folder.folderId);
        id = folder.folderId;
      }
      const item = inv.items.get(row.statement);
      if (item && !(isDerived(row) && !item.folderId)) {
        assert.ok(id && id === item.folderId, '原始记录位置已变更');
      }
    }
  }
  assert.equal(inv.tree.folders.length, knownFolders.size, '存在非样例目录');
}

async function prepareDirectories(api, inv, rows) {
  const agents = {}, roots = {}, folders = {};
  for (const [name, space] of Object.entries(spaces)) {
    if (space.agent) {
      const id = inv.agents.find((a) => a.displayName === space.agent) ??
        await api('POST', '/api/host/identities', { displayName: space.agent, roleTag: space.role,
          allowedCapabilities: caps, resourceRestrictionMode: 'unrestricted_by_host' });
      agents[name] = id.principalId;
    }
    const existing = inv.roots.find((s) => s.displayName === space.name);
    const root = existing ?? await api('POST', '/api/memory/spaces', {
        displayName: space.name, spaceKind: space.agent ? 'shared' : 'owner_private',
        sharedAudienceMode: 'explicit_grants', iconKey: space.icon,
        writePolicy: space.acceptNew ? 'auto_accept_new_only' : 'manual_review', sensitivityLevel: 'standard',
      });
    roots[name] = root.spaceId;
    const grantPath = '/api/memory/spaces/' + root.spaceId + '/grants';
    if (!existing && space.agent) {
      await api('PUT', grantPath, { principalId: agents[name], accessEffect: 'allow',
        canRead: true, canPropose: true, canReadSource: Boolean(space.acceptNew) });
    }
  }

  for (const row of rows.filter((r) => !isPending(r))) {
    let parentFolderId = null;
    let name = row.space;
    const spaceId = roots[row.space];
    for (const displayName of row.path.split('/')) {
      name += '/' + displayName;
      if (!folders[name]) {
        const existing = inv.tree.folders.find((f) => f.spaceId === spaceId &&
          f.displayName === displayName && f.parentFolderId === parentFolderId);
        const folder = existing ?? await api('POST', '/api/memory/spaces/' + spaceId + '/folders',
          { displayName, parentFolderId, iconKey: spaces[row.space].icon });
        folders[name] = folder.folderId;
      }
      parentFolderId = folders[name];
    }
  }
  assert.ok(inv.tree.folders.every((f) => Object.values(folders).includes(f.folderId)), '存在非样例目录');
  return { agents, roots, folders };
}

function fields(row, spaceId) {
  return {
    spaceId, displayTitle: row.title, statement: row.statement,
    memoryKind: ({ T: 'preference', F: 'fact', E: 'experience', S: 'context', H: 'context', P: 'fact' })[row.code[0]],
    factCardinality: 'multi', lifecycle: row.expiresAtUtc ? 'short_term' : 'long_term',
  };
}

async function createOriginals(api, inv, rows, index) {
  for (const row of rows.filter((r) => !isPending(r) && !isDerived(r))) {
    const spaceId = index.roots[row.space];
    const folderId = index.folders[key(row)];
    const item = inv.items.get(row.statement) ?? await api('POST', '/api/memory/items', {
      ...fields(row, spaceId), folderId, originKind: 'owner_statement',
      validFrom: row.validFrom && { raw: row.validFrom, precision: 'exact_utc' },
      expiresAtUtc: row.expiresAtUtc,
      sources: row.excerpt ? [{
        sourceSpaceId: spaceId, sourceKind: 'owner_manual_note', excerptShareMode: 'owner_only',
        locatorRedactedLabel: row.title + ' · 手记摘录', excerpt: row.excerpt,
      }] : [],
    });
    assert.equal(item.folderId, folderId, '原始记录位置已变更');
    index.records[row.code] = item.memoryId;
    if (row.excerpt) {
      assert.equal(item.sources.length, 1);
      index.sourceIds[row.code] = item.sources[0].sourceId;
    }
  }
}

async function submit(api, url, row, index) {
  const spaceId = index.roots[row.space];
  const principalId = index.agents[row.space];
  const route = '/api/host/identities/' + principalId + '/credentials';
  const credential = await api('POST', route, {
    label: 'seed-ephemeral-v3-' + row.code, capabilityCeiling: caps,
  });
  try {
    const body = {
      ...fields(row, spaceId), originKind: 'agent_inferred',
      proposalKind: row.target ? 'correction' : 'create',
      targetMemoryId: row.target && index.records[row.target], baseRevision: row.target && 1,
      promotedFromRefs: row.from?.map((code) => ({ memoryId: index.records[code], revision: 1 })),
      // Reuse link identities. Never paste a private source into a conclusion.
      sources: isDerived(row) ? row.from.map((code) => ({
        sourceSpaceId: spaceId, sourceId: index.sourceIds[code],
        sourceKind: 'owner_manual_note', excerptShareMode: 'owner_only',
      })) : [],
    };
    const res = await fetch(url + '/api/memory/proposals', {
      method: 'POST', redirect: 'error', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential.plainTextTokenOnce,
        'Idempotency-Key': 'portrait-v3-' + row.code },
    });
    const result = await res.json();
    assert.equal(res.status, 201, row.code + ' proposal: ' + res.status + ' ' + result.errorCode);
    assert.equal(result.status, isDerived(row) ? 'approved' : 'pending');
    return result;
  } finally {
    await api('POST', route + '/' + credential.credentialId + '/revoke');
  }
}

async function createProposals(api, url, inv, rows, index) {
  for (const row of rows.filter((r) => isPending(r) || isDerived(r))) {
    const proposal = inv.proposals.get(row.statement) ?? await submit(api, url, row, index);
    if (isPending(row)) {
      index.records[row.code] = proposal.proposalId;
      continue;
    }
    const existing = inv.items.get(row.statement);
    const id = existing?.memoryId ?? proposal.resultingMemoryId;
    assert.ok(id, '缺少对应提炼结果');
    index.records[row.code] = id;
    const targetFolderId = index.folders[key(row)];
    if (!existing?.folderId) {
      await api('POST', '/api/memory/items/' + id + '/move', { expectedFolderId: null, targetFolderId });
    } else {
      assert.equal(existing.folderId, targetFolderId, '提炼记录已移动');
    }
  }
}

async function verify(api, rows, index) {
  const inv = await inventory(api);
  checkInventory(inv, rows, false);
  const current = await api('POST', '/api/memory/recall', { limit: 200 });
  const ended = await api('POST', '/api/memory/history/query', { statusFilter: 'ended', limit: 200 });
  const currentIds = uniqueBy(current.items, (r) => r.memoryId);
  const endedIds = uniqueBy(ended.items, (r) => r.memoryId);
  const pending = [...inv.proposals.values()].filter((p) => p.status === 'pending');
  const pendingIds = uniqueBy(pending, (p) => p.proposalId);
  uniqueBy(Object.values(index.records), (id) => id);
  assert.equal(Object.keys(index.records).length, rows.length);
  assert.equal(current.totalCount + ended.totalCount + pendingIds.size, rows.length);
  assert.equal(inv.tree.rootEffectiveCount, current.totalCount);
  const now = Date.now();
  const counts = {};
  for (const row of rows) {
    const id = index.records[row.code];
    const expired = row.expiresAtUtc && Date.parse(row.expiresAtUtc) <= now;
    const record = (isPending(row) ? pendingIds : expired ? endedIds : currentIds).get(id);
    assert.ok(record && record.statement === row.statement && record.displayTitle === row.title &&
      record.spaceId === index.roots[row.space], row.code + ' 对账失败');
    if (isPending(row)) {
      assert.ok(record.targetMemoryId === (row.target ? index.records[row.target] : null) &&
        record.baseRevision === (row.target ? 1 : null), row.code + ' 提议目标或版本不符');
      if (row.target) {
        assert.ok(currentIds.get(record.targetMemoryId)?.hasPendingCompetingProposal, '缺少竞争提示');
      }
    } else {
      assert.equal(record.folderId, index.folders[key(row)]);
      assert.equal(record.verificationState, isDerived(row) ? 'auto_accepted' : 'owner_confirmed');
      if (row.expiresAtUtc) assert.equal(Date.parse(record.expiresAtUtc), Date.parse(row.expiresAtUtc));
    }
    if (isDerived(row)) {
      const detail = await api('GET', '/api/memory/items/' + id + '?includePromotedFromRefs=true');
      const references = uniqueBy(detail.promotedFromRefs, (ref) => ref.memoryId);
      assert.equal(references.size, row.from.length);
      for (const code of row.from) {
        assert.equal(references.get(index.records[code])?.revision, 1);
        assert.ok(detail.sources.some((s) => s.sourceId === index.sourceIds[code] && s.excerpt &&
          !detail.statement.includes(s.excerpt)), '来源关联不符');
      }
    }
    counts[row.code[0]] = (counts[row.code[0]] ?? 0) + 1;
  }
  const active = inv.agents.flatMap((a) => a.credentials).filter((c) => c.status === 'active');
  assert.equal(active.length, 0, '仍有活跃临时凭据');
  assert.equal(inv.tree.folders.length, Object.keys(index.folders).length);
  assert.equal(inv.agents.length, Object.keys(index.agents).length);
  assert.equal(inv.roots.length, Object.keys(spaces).length + 1);
  return { datasetVersion: 'v3', counts, totalSamples: rows.length, totalSpaces: inv.roots.length,
    totalFolders: inv.tree.folders.length, currentMemories: current.totalCount,
    endedMemories: ended.totalCount, pendingProposalsCount: pending.length,
    pendingCorrections: pending.filter((p) => p.proposalKind === 'correction').length,
    activeAgentCredentialsRemaining: active.length };
}

export async function seedPortrait(owner, opts, existing, save) {
  const api = apiFor(owner);
  const startedAtUtc = existing?.startedAtUtc ?? new Date().toISOString();
  const rows = buildPortrait(startedAtUtc);
  const marker = path.join(opts.instanceDir, '.owncore-dev-workspace-demo-marker');
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'owncore-workspace-isolated-synthetic-demo-instance');
  if (opts.verifyOnly) {
    assert.ok(existing?.status === 'completed' && existing.datasetVersion === 'v3', '没有已完成的 V3 样例');
    return verify(api, rows, existing);
  }
  // Only the launcher which created the empty instance writes this receipt.
  const receipt = path.join(opts.instanceDir, 'state', 'demo-v3-new');
  assert.ok(fs.existsSync(receipt) && fs.readFileSync(receipt, 'utf8').trim() === 'new-isolated-instance-v3',
    '缺少新建实例标记，保留旧库');
  const inv = await inventory(api);
  checkInventory(inv, rows, !existing);
  const base = { schemaVersion: 4, datasetVersion: 'v3', startedAtUtc };
  if (!existing) save({ ...base, status: 'in_progress' });
  for (const agent of inv.agents) {
    for (const credential of agent.credentials.filter((c) => c.status === 'active')) {
      assert.ok(credential.label.startsWith('seed-ephemeral-v3-'), '已有非样例凭据');
      await api('POST', '/api/host/identities/' + agent.principalId + '/credentials/' + credential.credentialId + '/revoke');
    }
  }
  if (existing) await checkResume(api, inv, rows);
  const directories = await prepareDirectories(api, inv, rows);
  const index = { ...directories, records: {}, sourceIds: {} };
  await createOriginals(api, inv, rows, index);
  await createProposals(api, opts.baseUrl, inv, rows, index);
  const summary = await verify(api, rows, index);
  save({ ...base, ...index, status: 'completed', completedAtUtc: new Date().toISOString(), summary });
  return summary;
}
