import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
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
