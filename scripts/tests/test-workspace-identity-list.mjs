#!/usr/bin/env node
import assert from 'node:assert/strict';
import { all, choose, id, pass, session } from './lib/blog-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

const path = '/api/host/identities';
const sample = '资料整理助理';
const profile = {
  displayName: sample, roleTag: 'archive',
  allowedCapabilities: ['system.capabilities.read', 'memory.read'],
  resourceRestrictionMode: 'explicit_set', allowedResourceIds: [],
};

async function exercise(app, ui, a, b) {
  const { read, input, shown, gone, click, wait, frames, pressKey, present, size, capture, fit } = ui;
  const find = async key => (await expectStatus(app.owner, 'GET', path)).identities.find(x => x.principalId === key);
  const original = await find(b);
  const view = key => 'identity-row-' + key;
  const edit = key => 'identity-edit-' + key;
  const selected = key => wait(id('selected-identity-card') + '?.dataset.principalId===' + JSON.stringify(key), 'identity matches by ID');
  const clean = async () => {
    assert.equal(await read(`!!document.querySelector('[data-testid="token-once-value"]') ||
      /oc_agt_|Bearer[ ]/i.test(document.body.textContent)`), false, 'no credential or prefix left in the DOM');
  };
  const confirm = async () => {
    await shown('identity-action-confirmation');
    await click('identity-confirm-action');
    await gone('identity-action-confirmation');
  };
  const open = async name => {
    await shown(name);
    await read(id(name) + '.focus()');
    await click(name);
    await shown('identity-modal');
  };
  const close = async () => {
    await click('identity-close');
    await gone('identity-modal');
    await frames();
    await clean();
  };
  const hold = uri => read('window.probe.hold={path:' + JSON.stringify(uri) + '};true');
  const release = async () => {
    await read('window.probe.hold.release()');
    await wait('window.probe.hold.completed', 'held real receipt delivered');
    await frames();
    await read('window.probe.hold=null');
  };
  await ui.unlock('/settings/access');
  await shown('access-tab-identities');
  await ui.click('access-tab-identities');
  await shown('identity-list-next-page');
  for (const name of ['identity-modal', 'edit-agent-name', 'create-agent-card', 'selected-identity-card']) {
    assert.equal(await present(name), false);
  }
  assert.equal(await present(edit('owner:primary')), false);
  await open(view('owner:primary'));
  await selected('owner:primary');
  assert.equal(await read(id('identity-modal') + '.querySelectorAll("input,form,[data-testid=identity-start-edit],[data-testid=identity-keys]").length'), 0);
  await close();

  await choose(ui, 'identity-kind', 'Agent');
  await choose(ui, 'identity-status', 'enabled');
  await click('identity-list-next-page');
  const second = await read('document.querySelector(\'[data-testid^="identity-row-agt_"]\').dataset.testid');
  await read(id(second) + '.scrollIntoView({block:"center"})');
  await frames();
  const offset = await read('scrollY');
  await open(second);
  await shown('selected-identity-card');
  await pressKey('Escape', 'Escape', 27);
  await gone('identity-modal');
  await wait('document.activeElement===' + id(second), 'return to the same row');
  assert.equal(await read('scrollY'), offset);
  assert.equal(await read(id('identity-list-page-btn-2') + '.dataset.active'), 'true');
  await input('identity-search', 'no-matching-identity');
  await gone(second);
  assert.equal(await read('document.querySelectorAll("[data-row-key]").length'), 0);
  await capture('empty-identity-list');
  await input('identity-search', sample);
  await shown(view(a));
  await shown(view(b));
  const names = await read(`Array.from(document.querySelectorAll('.oc-data-list .oc-identity-name'), el => el.innerText)`);
  assert.equal(names.length, 2);
  assert.equal(new Set(names).size, 2);
  await clean();
  pass('Owner has no edit or credential actions. Filter, pagination, empty results, duplicate names, focus and scroll');

  // Hold a successful response after the body has arrived. Its continuation can still run after AbortController.abort().
  await hold(path);
  await open(view(a));
  await wait('probe.hold.entered', 'first selection read intercepted');
  assert.equal(await present('selected-identity-card'), false);
  await close();
  await open(view(b));
  await selected(b);
  await release();
  await selected(b);
  assert.equal(await read(id('identity-modal') + '.querySelectorAll("input,textarea,form,select").length'), 0);
  await size(390, 844, true);
  await shown('identity-list-mobile-cards');
  await close();
  await wait('document.activeElement === ' + id(view(b)), 'return to same ID after table becomes cards');
  await size(1440, 980);
  await shown('identity-list-desktop-table');
  pass('A delayed read cannot select the other identically named identity');

  await open(view(a));
  await selected(a);
  await click('identity-start-edit');
  await shown('edit-agent-name');
  await input('edit-agent-name', '资料整理助理 · 新名称');
  await click('identity-close');
  await shown('identity-modal-discard-bar');
  await click('identity-modal-keep-editing-btn');
  assert.equal(await read(id('edit-agent-name') + '.value'), '资料整理助理 · 新名称');
  await hold(path + '/' + a);
  await click('save-profile-btn');
  await wait('probe.hold.entered', 'real PATCH committed with receipt pending');
  await pressKey('Escape', 'Escape', 27);
  await selected(a);
  assert.equal(await read(id('identity-close') + '.disabled && ' + id('edit-agent-name') + '.disabled'), true);
  assert.equal((await find(a)).displayName, '资料整理助理 · 新名称');
  assert.deepEqual(await find(b), original);
  await release();
  await wait('!' + id('identity-keys') + '.disabled && !!document.querySelector("[data-receipt]")', 'successful profile readback');
  await close();
  pass('Dirty close protected and saving locked through readback. Real PATCH affects only the selected ID');

  await open(edit(a));
  await selected(a);
  await click('identity-keys');
  await click('identity-issue');
  await input('issue-cred-label', '设备甲');
  await read(`(() => {
    const field = ${id('issue-cred-expiry')};
    field.value = '7d';
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await click('issue-cred-submit');
  await shown('identity-action-confirmation');
  const confirmedExpiry = await read(id('identity-action-confirmation') + '.querySelector("time").dateTime');
  assert.equal((await find(a)).credentials.length, 0);
  await confirm();
  // Test only the presence, lifetime and location of the secret. Never serialize or photograph its value.
  const checkOnce = async () => {
    await shown('token-once-value');
    assert.equal(await read(`(() => {
      const token = ${id('token-once-value')}.textContent;
      return token.length > 16 && document.body.textContent.split(token).length === 2 &&
        !Array.from(document.querySelectorAll('[role=status],[role=alert],.oc-data-list')).some(el => el.textContent.includes(token));
    })()`), true);
    await fit();
    await click('identity-dismiss-secret');
    await clean();
  };
  await checkOnce();
  const first = (await find(a)).credentials[0];
  assert.equal(first.status, 'active');
  assert.equal(Date.parse(first.expiresAtUtc), Date.parse(confirmedExpiry), 'issue exactly the confirmed expiry');
  await close();
  await open(edit(a));
  await selected(a);
  const widen = 'document.querySelector(\'input[name="editResourceMode"][value="unrestricted_by_host"]\').click()';
  await read(widen);
  await click('save-profile-btn');
  await shown('widening-pending-summary');
  await shown('widening-affected-list');
  await clean();
  assert.equal((await find(a)).resourceRestrictionMode, 'explicit_set');
  await input('edit-agent-role', 'archive-team');
  await gone('widening-confirm-panel');
  await click('save-profile-btn');
  await shown('widening-confirm-btn');
  await click('widening-confirm-btn');
  await gone('widening-confirm-panel');
  await wait('!' + id('identity-keys') + '.disabled', 'grant change settled');
  const changed = await find(a);
  assert.equal(changed.resourceRestrictionMode, 'unrestricted_by_host');
  assert.equal(changed.roleTag, 'archive-team');
  assert.deepEqual(await find(b), original);
  pass('Issue once, live widening warning, changed draft invalidation, explicit confirmation and independent ID readback');

  await size(390, 844, true);
  await click('identity-keys');
  await click('rotate-cred-' + first.credentialId);
  await confirm();
  await checkOnce();
  const keys = (await find(a)).credentials;
  const current = keys.find(key => key.status === 'active');
  assert.ok(current && current.credentialId !== first.credentialId);
  assert.equal(keys.find(k => k.credentialId === first.credentialId).status, 'revoked');
  await click('revoke-cred-' + current.credentialId);
  await click('identity-cancel-action');
  assert.equal((await find(a)).credentials.find(k => k.credentialId === current.credentialId).status, 'active');
  await click('revoke-cred-' + current.credentialId);
  await confirm();
  assert.equal((await find(a)).credentials.every(k => k.status === 'revoked'), true);
  await close();
  await open(edit(a));
  await selected(a);
  await click('identity-toggle');
  await confirm();
  assert.equal((await find(a)).isEnabled, false);
  await click('identity-toggle');
  await confirm();
  assert.equal((await find(a)).isEnabled, true);
  assert.deepEqual(await find(b), original);
  await close();
  await click('identity-reset');
  await ui.tap('identity-create');
  await shown('create-agent-name');
  await input('create-agent-name', '手机新建助理');
  await click('create-agent-submit');
  await shown('selected-identity-card');
  const created = await read(id('selected-identity-card') + '.dataset.principalId');
  assert.equal((await find(created)).displayName, '手机新建助理');
  await close();
  pass('Touch creation, rotation, cancel/confirm revocation, disable and restore. Other identity and credentials unchanged');

  // The list has no delete endpoint. Model loss of visibility by omitting only A from the next real read.
  await input('identity-search', sample);
  await shown(view(a));
  await read(`(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (new URL(response.url).pathname === '${path}' && args[1]?.method === 'GET') {
        window.fetch = original;
        const json = response.json.bind(response);
        response.json = async () => {
          const body = await json();
          body.identities = body.identities.filter(item => item.principalId !== ${JSON.stringify(a)});
          return body;
        };
      }
      return response;
    };
  })()`);
  await click(view(a));
  await gone('identity-modal');
  await gone(view(a));
  await shown(view(b));
  assert.equal(await present('selected-identity-card'), false);
  await clean();
  pass('Missing identity projection closes the dialog without auto-selecting a neighbour');

  await open(edit(b));
  await selected(b);
  await click('identity-keys');
  await click('identity-issue');
  await input('issue-cred-label', '设备乙');
  await click('issue-cred-submit');
  await hold(path + '/' + b + '/credentials');
  await click('identity-confirm-action');
  await wait('probe.hold.entered', 'issue succeeded before lock');
  await ui.revokeSession();
  await read('new BroadcastChannel("owncore-session-end").postMessage("lock")');
  await shown('unlock-card');
  await release();
  await gone('identity-modal');
  await gone('identities-page');
  await clean();
  pass('Session lock invalidates a delayed successful issuance without disclosing the result');
}

await withTopicInstance(all, async app => {
  const add = async data => (await expectStatus(app.owner, 'POST', path, data, 201)).principalId;
  const a = await add(profile);
  const b = await add(profile);
  for (let n = 0; n < 12; n++) await add({ ...profile, displayName: '测试分组' + n });
  await session(app, ui => exercise(app, ui, a, b));
  await session(app, async ui => {
    await ui.unlock('/identities');
    await ui.shown('identity-search');
    await ui.input('identity-search', sample);
    await ui.shown('identity-row-' + b);
    await ui.revokeSession();
    await ui.click('identity-row-' + b);
    await ui.shown('unlock-card');
    await ui.gone('identity-list-card');
    await ui.gone('identity-modal');
    pass('Actual denied identity read clears the list, editor and actions');
  });
});
