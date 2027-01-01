import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createMarkedTempDir, findRepoRoot, runCommand, safeRemoveMarkedTempDirAsync } from '../../core/lib/common.mjs';
import { createOwnerClient } from '../../core/workspace-synthetic-demo-seed.mjs';
import { findFreePort, startHostProcess, waitForHealth } from './workspace-browser.mjs';

const root = findRepoRoot();
const testBase = path.join(root, 'instances/test');
const seed = path.join(root, 'scripts/core/workspace-synthetic-demo-seed.mjs');

export async function expectStatus(client, method, route, body, expected = 200) {
  const res = await client.request(method, route, body);
  assert.equal(res.status, expected, `${method} ${route}: ${res.status} ${res.json?.errorCode ?? ''}`);
  return res.json;
}

export async function withTopicInstance(options, run) {
  const instanceDir = createMarkedTempDir(testBase, 'topic');
  const credential = randomUUID();
  const secretFile = path.join(instanceDir, 'secrets/owner.secret');
  const state = path.join(instanceDir, 'state');
  const ledger = path.join(state, 'demo-seed-state.json');
  let host;
  const instance = {
    instanceDir, credential, ledger,
    async restart(whileStopped) {
      await host?.stop();
      if (whileStopped) await whileStopped();
      const port = await findFreePort();
      host = startHostProcess({ instanceDir, port, secretFile, ...options });
      this.url = 'http://127.0.0.1:' + port;
      await waitForHealth(this.url);
      this.owner = createOwnerClient(this.url);
      await this.owner.login('SyntheticOwner', credential);
    },
    seed(...args) {
      return runCommand(process.execPath, [seed, '--base-url', this.url, '--secret-file', secretFile,
        '--json', ...args], { cwd: root, allowFailure: true });
    },
    initialize(...args) {
      const res = this.seed(...args);
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    },
    readLedger() {
      return JSON.parse(fs.readFileSync(ledger, 'utf8'));
    },
  };
  try {
    fs.mkdirSync(path.dirname(secretFile));
    fs.writeFileSync(secretFile, credential, { mode: 0o600 });
    fs.writeFileSync(path.join(instanceDir, '.owncore-dev-workspace-demo-marker'),
      'owncore-workspace-isolated-synthetic-demo-instance\r\n');
    fs.mkdirSync(state);
    await instance.restart();
    fs.writeFileSync(path.join(state, 'demo-v3-new'), 'new-isolated-instance-v3\n');
    await run(instance);
  } finally {
    await host?.stop();
    await safeRemoveMarkedTempDirAsync(testBase, instanceDir);
  }
}
