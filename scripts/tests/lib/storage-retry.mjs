import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expectStatus } from './topic-instance.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const el = (id) => 'document.querySelector("[data-testid=' + id + ']")';

// 从源码和体验包运行同一条真实链路。建批后只在浏览器中断二进制请求，保留服务端批次。
export async function checkImportRetry({ app, browser, site, review, archive, textPath, revised,
  capture, chooseFiles, closeReceipt, openFile, upload }) {
  const { clickTestId: click, send, evaluate, waitFor, setViewport } = browser;
  const wait = (id) => waitFor('() => ' + el(id), id);
  const text = (id) => evaluate(el(id) + '.textContent');
  const api = (method, route, body) => expectStatus(app.owner, method, '/api/storage/' + route, body);
  const read = (route) => api('GET', route);
  const latest = async () => read('batches/' + (await read('batches')).items[0].batchId);
  const saved = () => waitFor('() => ' + el('storage-receipt') + '?.dataset.complete === "true" && ' +
    el('storage-import') + '.querySelector("[data-status=succeeded]")', 'original accepted');
  const putCount = () => evaluate('performance.getEntriesByType("resource").filter(e => e.name.includes("/items/")' +
    ' && e.name.includes("/api/storage/batches/")).length');
  const reopen = async (checkTargetFailure = false) => {
    await click('storage-import-history');
    await wait('storage-history-row');
    if (checkTargetFailure) {
      await send('Network.setBlockedURLs', { urls: ['*/api/storage/files/*'] });
      try {
        await click('storage-history-row');
        await waitFor('() => ' + el('storage-import') + '?.querySelector("[role=alert] button")', 'unavailable target');
        assert.equal(await evaluate(el('storage-reselect')), null);
        assert.equal(await evaluate(el('storage-destination-summary')), null);
      } finally { await send('Network.setBlockedURLs', { urls: [] }); }
      await evaluate(el('storage-import') + '.querySelector("[role=alert] button").click()');
    } else await click('storage-history-row');
    await wait('storage-receipt');
  };
  const interrupt = async (file) => {
    await send('Network.setBlockedURLs', { urls: ['*/api/storage/batches/*/items/*'] });
    try { await upload([file]); }
    finally { await send('Network.setBlockedURLs', { urls: [] }); }
    const batch = await latest();
    assert.equal(batch.items[0].status, 'pending');
    await closeReceipt();
    return batch;
  };
  const name = path.basename(textPath);
  const original = fs.readFileSync(textPath);
  const intended = fs.readFileSync(revised);
  const other = Buffer.alloc(intended.length, 65);
  const wrong = path.join(app.instanceDir, name);
  fs.writeFileSync(wrong, other, { flag: 'wx' });
  assert.notEqual(sha(intended), sha(other));
  // 单独实发原字节，验证跳过界面检查或出现并发时的服务端行为。
  async function put(batch, bytes) {
    const route = '/api/storage/batches/' + batch.batchId + '/items/' + batch.items[0].itemId;
    return evaluate('(' + (async (url, body) => {
      const csrf = await (await fetch('/api/auth/antiforgery')).json();
      const r = await fetch(url, { method: 'PUT', body: Uint8Array.from(body),
        headers: { 'Content-Type': 'application/octet-stream', [csrf.headerName]: csrf.requestToken } });
      return [r.status, (await r.json()).errorCode];
    }).toString() + ')(' + JSON.stringify(route) + ',' + JSON.stringify([...bytes]) + ')');
  }

  await send('Network.enable');
  await click('storage-open-' + site);
  await wait('storage-open-' + review);
  await click('storage-open-' + review);
  await wait('storage-empty');
  await click('storage-import-files');
  await upload([textPath]);
  const created = await latest();
  assert.equal(created.items[0].expectedSha256, sha(original));
  assert.equal(created.folderId, review);
  await closeReceipt();
  const [file] = (await read('files?folderId=' + review)).items;
  const id = file.resourceId;
  const detail = () => read('files/' + id);
  async function verifyVersions(expected) {
    const current = await detail();
    assert.equal(current.resourceId, id);
    const list = current.versions.toReversed();
    assert.equal(list.length, expected.length, 'Unexpected version count for the original resource');
    assert.equal(list[0].versionId, file.current.versionId);
    for (const [i, bytes] of expected.entries()) {
      const version = list[i];
      assert.equal(version.number, i + 1);
      assert.equal(version.byteLength, bytes.length);
      assert.equal(version.sha256, sha(bytes));
      const route = '/api/storage/files/' + id + '/versions/' + version.versionId + '/content';
      const data = await evaluate('fetch(' + JSON.stringify(route) +
        ').then(async r => r.ok && Array.from(new Uint8Array(await r.arrayBuffer())))');
      assert.deepEqual(Buffer.from(data), bytes);
    }
    return list;
  }

  await openFile(name);
  await click('storage-add-version');
  const interrupted = await interrupt(revised);
  assert.equal(interrupted.targetResourceId, id);
  const started = await evaluate('performance.timeOrigin');
  await send('Page.reload', { ignoreCache: true });
  await waitFor('() => performance.timeOrigin !== ' + started + ' && ' + el('storage-import-history'), 'full reload');
  await reopen(true);
  await wait('storage-reselect');
  const destination = 'storage-destination-summary';
  const nested = '全部文件 / 2026-12-31 / 复核材料';
  for (const expected of [nested, '添加新版本', name, '当前 V1']) {
    assert.ok((await text(destination)).includes(expected), expected);
  }
  assert.equal(await text('storage-target-id'), id);
  await capture('13-retry-target');
  const puts = await putCount();
  await chooseFiles('storage-reselect', [wrong]);
  await waitFor('() => ' + el('storage-receipt') + '?.dataset.complete === "true" && (' +
    el('storage-import') + '.querySelector("[role=alert], [data-status=succeeded]"))', 'decision on same-size selection');
  await verifyVersions([original]);
  assert.equal(await putCount(), puts);
  assert.ok((await text('storage-import')).includes('内容不一致'));
  assert.equal(interrupted.items[0].expectedSha256, sha(intended));
  assert.equal((await latest()).items[0].status, 'pending');
  await setViewport(390, 844, true);
  await capture('14-retry-mismatch');
  await chooseFiles('storage-reselect', [revised]);
  await saved();
  const [first, second] = await verifyVersions([original, intended]);
  const receipt = await latest();
  assert.equal(receipt.batchId, interrupted.batchId);
  assert.equal(receipt.items[0].resourceId, id);
  assert.equal(receipt.items[0].versionId, second.versionId);
  assert.equal(await putCount(), puts + 1);
  assert.deepEqual(await put(interrupted, intended), [409, 'ALREADY_IMPORTED']);
  assert.deepEqual(await verifyVersions([original, intended]), [first, second]);
  await capture('15-retry-saved');
  await closeReceipt();
  console.log('[PASS] UI creation, interrupted PUT, reload, equal-name/length mismatch, exact retry and duplicate',
    JSON.stringify({ resourceId: id, versions: [first, second].map((v) => [v.number, v.versionId, v.sha256]) }));

  const entry = { originalName: name, byteLength: intended.length };
  const target = { targetResourceId: id, expectedRevision: (await detail()).revision };
  await api('POST', 'batches', { ...target, items: [entry] });
  await reopen();
  await wait('storage-retry-blocked');
  assert.ok((await text('storage-import')).includes('重新发起'));
  assert.ok((await text(destination)).includes('当前 V2'));
  assert.equal(await evaluate(el('storage-reselect')), null);
  await capture('16-legacy');
  await closeReceipt();
  await verifyVersions([original, intended]);

  await setViewport(834, 1112, true);
  const concurrent = await api('POST', 'batches', { ...target, items: [{ ...entry, sha256: sha(intended) }] });
  assert.deepEqual(await put(concurrent, other), [422, 'DIGEST_MISMATCH']);
  await verifyVersions([original, intended]);
  await reopen();
  await wait('storage-reselect');
  const third = await api('POST', 'files/' + id + '/restore', { versionId: first.versionId, expectedRevision: target.expectedRevision });
  await chooseFiles('storage-reselect', [revised]);
  await wait('storage-retry-blocked');
  assert.ok((await text(destination)).includes('当前 V3'));
  assert.equal(await evaluate(el('storage-reselect')), null);
  assert.deepEqual(await put(concurrent, intended), [409, 'REVISION_CONFLICT']);
  const versions = await verifyVersions([original, intended, original]);
  assert.equal(versions[2].versionId, third.versionId);
  await capture('17-concurrent-version');
  await closeReceipt();

  const revision = (await detail()).revision;
  await api('POST', 'batches', { targetResourceId: id, expectedRevision: revision,
    items: [{ ...entry, sha256: sha(intended) }] });
  await api('PATCH', 'files/' + id, { displayName: '迁移后的手记.txt', folderId: archive, expectedRevision: revision });
  await reopen();
  await wait('storage-retry-blocked');
  for (const expected of ['迁移后的手记.txt', '全部文件 / 已归档', '当前 V3']) {
    assert.ok((await text(destination)).includes(expected), expected);
  }
  assert.equal(await text('storage-target-id'), id);
  assert.equal(await evaluate(el('storage-reselect')), null);
  assert.deepEqual(await verifyVersions([original, intended, original]), versions);
  await capture('18-renamed-moved');
  await closeReceipt();
  console.log('[PASS] legacy item, server mismatch, concurrent restore, stale revision and rename/move do not append');

  await setViewport(1440, 960);
  await click('storage-open-' + site);
  await wait('storage-open-' + review);
  await click('storage-open-' + review);
  await wait('storage-empty');
  await click('storage-import-files');
  const fresh = await interrupt(revised);
  assert.equal(fresh.folderId, review);
  assert.equal(fresh.targetResourceId, null);
  await reopen();
  await wait('storage-reselect');
  assert.ok((await text(destination)).includes('新导入'));
  assert.ok((await text(destination)).includes(nested));
  await chooseFiles('storage-reselect', [wrong]);
  await waitFor('() => ' + el('storage-import') + '.textContent.includes("内容不一致")', 'wrong new original');
  assert.equal((await read('files?folderId=' + review)).totalCount, 0);
  const parent = (await read('folders')).find((f) => f.folderId === site);
  await api('PATCH', 'folders/' + site, { name: '河湾资料', expectedRevision: parent.revision });
  await chooseFiles('storage-reselect', [revised]);
  await waitFor('() => ' + el(destination) + '?.textContent.includes("河湾资料 / 复核材料")', 'new path after ancestor rename');
  assert.ok((await text('storage-import')).includes('目录已变化'));
  assert.equal((await latest()).items[0].status, 'pending');
  assert.equal((await read('files?folderId=' + review)).totalCount, 0);
  await capture('19-new-destination');
  await chooseFiles('storage-reselect', [revised]);
  await saved();
  const [copy] = (await read('files?folderId=' + review)).items;
  assert.notEqual(copy.resourceId, id);
  assert.equal(copy.current.number, 1);
  assert.equal(copy.current.sha256, sha(intended));
  await closeReceipt();
  console.log('[PASS] interrupted new import checks original destination, ancestor rename, content and independent V1');

  const large = path.join(app.instanceDir, '边界.bin');
  const empty = path.join(app.instanceDir, '空文件.txt');
  fs.writeFileSync(empty, '', { flag: 'wx' });
  fs.writeFileSync(large, '', { flag: 'wx' });
  const limit = (await read('statistics')).maxFileBytes;
  assert.equal(limit, 128 * 1024 * 1024);
  fs.truncateSync(large, limit);
  const hash = createHash('sha256');
  for await (const bytes of fs.createReadStream(large)) hash.update(bytes);
  const largeDigest = hash.digest('hex');
  const before = (await read('batches')).totalCount;
  await click('storage-import-files');
  await chooseFiles('storage-picker', [large, empty]);
  await wait('storage-stop');
  await click('storage-stop');
  await waitFor('() => ' + el('storage-import') + '.textContent.includes("已停止校验")', 'cancel before registration');
  assert.ok(await evaluate(el('storage-start') + '.disabled'));
  assert.equal((await read('batches')).totalCount, before);
  await upload([empty, large]);
  const boundary = await latest();
  assert.equal((await read('batches')).totalCount, before + 1);
  for (const [item, expected] of [[boundary.items[0], sha(Buffer.alloc(0))], [boundary.items[1], largeDigest]]) {
    assert.equal(item.expectedSha256, expected);
    assert.equal(item.status, 'succeeded');
    const version = (await read('files/' + item.resourceId)).versions[0];
    assert.equal(version.versionId, item.versionId);
    assert.equal(version.sha256, expected);
  }
  await closeReceipt();
  const pending = await api('POST', 'batches', {
    items: [{ originalName: path.basename(large), byteLength: limit, sha256: largeDigest }],
  });
  await reopen();
  await chooseFiles('storage-reselect', [large]);
  await wait('storage-stop');
  await click('storage-stop');
  await wait('storage-reselect');
  assert.ok((await text('storage-import')).includes('已停止校验，未上传'));
  assert.equal((await read('batches/' + pending.batchId)).items[0].status, 'pending');
  await closeReceipt();
  console.log('[PASS] cancelled verification on first selection and retry, zero and 128 MiB matched independent SHA-256');
}
