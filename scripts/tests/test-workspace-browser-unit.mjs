import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMarkedTempDir, safeRemoveMarkedTempDir, safeRemoveMarkedTempDirAsync } from '../core/lib/common.mjs';
import { createCdpClose } from './lib/workspace-browser.mjs';

function browser() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => assert.fail('A clean shutdown should not need a forced stop');
  const ws = new EventTarget();
  ws.readyState = WebSocket.OPEN;
  const commands = [];
  ws.send = data => commands.push(JSON.parse(data));
  ws.close = () => {
    if (ws.readyState === WebSocket.CLOSED) return;
    ws.readyState = WebSocket.CLOSED;
    ws.dispatchEvent(new Event('close'));
  };
  const exit = () => { child.exitCode = 0; child.emit('close', 0); };
  return { child, ws, commands, exit };
}

test('a regular browser shutdown waits for the process and its profile handles', async () => {
  const { child, ws, commands, exit } = browser();
  let done = false;
  const closing = createCdpClose(child, ws, 5)().then(() => { done = true; });
  ws.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  exit();
  await closing;
  assert.deepEqual(commands, [{ id: 5, method: 'Browser.close' }]);
});

test('a launcher that exited before CDP connected cannot strand the browser shutdown', async () => {
  const { child, ws, commands, exit } = browser();
  exit();
  let done = false;
  const closing = createCdpClose(child, ws, 9)().then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  assert.deepEqual(commands, [{ id: 9, method: 'Browser.close' }]);
  ws.close();
  await closing;
  assert.equal(done, true);
});

test('profile cleanup waits for transient Windows locks and refuses unmarked targets', async () => {
  const root = createMarkedTempDir(os.tmpdir(), 'workspace-browser');
  try {
    const instance = createMarkedTempDir(root, 'instance');
    const profile = path.join(instance, 'profile');
    fs.mkdirSync(profile);
    await assert.rejects(safeRemoveMarkedTempDirAsync(root, profile), /越界/);
    await assert.rejects(safeRemoveMarkedTempDirAsync(instance, profile), /标记/);
    assert.ok(fs.existsSync(profile));

    // A child process's working directory is locked until it exits on Windows.
    const child = spawn(process.execPath, ['-e', "process.stdout.write('ready'); setTimeout(() => {}, 400)"],
      { cwd: profile, stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = once(child, 'exit');
    try {
      await once(child.stdout, 'data');
      await safeRemoveMarkedTempDirAsync(root, instance);
      assert.ok(!fs.existsSync(instance));
    } finally {
      await exited;
    }
  } finally {
    safeRemoveMarkedTempDir(os.tmpdir(), root);
  }
});
