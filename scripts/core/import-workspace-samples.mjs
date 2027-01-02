// Optional local import. Start and wait for our own bound Host, never attach
// to an existing listener. No login parameters, redirected input or saved password.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { createOwnerClient, seedWorkspace } from './workspace-synthetic-demo-seed.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const instanceDir = path.join(root, 'instances/dev-workspace-demo');
const config = path.join(instanceDir, 'owncore.json');
const state = path.join(instanceDir, 'state');
const checkpoint = path.join(instanceDir, 'data/.owncore-local-auth.json');
const witness = path.join(root, 'instances/.dev-workspace-demo-local');
const receipt = path.join(state, 'demo-v3-new');

function requireDemo() {
  const settings = JSON.parse(fs.readFileSync(config, 'utf8')).OwnCore;
  const local = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
  assert.ok(local.origin === 'create' && local.prepared && local.generation > 0);
  assert.ok(settings.InstanceName === 'dev-workspace-demo' && settings.DeveloperMode === true);
  for (const [key, name] of [['DataDirectory', 'data'], ['StateDirectory', 'state']]) {
    assert.equal(path.resolve(settings[key]), path.join(instanceDir, name));
  }
  for (const file of [witness, receipt, path.join(state, 'demo-seed-state.json'), path.join(state, 'demo-seeded.marker')]) {
    if (fs.existsSync(file)) assert.ok(fs.lstatSync(file).isFile());
  }
  assert.ok(fs.readFileSync(witness, 'utf8').startsWith('prepared-v1 '));
  assert.equal(fs.readFileSync(path.join(instanceDir, '.owncore-dev-workspace-demo-marker'), 'utf8').trim(),
    'owncore-workspace-isolated-synthetic-demo-instance');
}

async function run() {
  const { values: { port } } = parseArgs({ options: { port: { type: 'string' } } });
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24 && process.stdin.isTTY &&
    process.stdout.isTTY && process.stderr.isTTY && /^(?:[1-9]\d{3,4})$/.test(port) && +port >= 1024 && +port <= 65535);
  requireDemo();
  const baseUrl = 'http://127.0.0.1:' + port;
  const host = path.join(root, fs.existsSync(path.join(root, 'host/OwnCore.Host.dll'))
    ? 'host/OwnCore.Host.dll' : 'src/OwnCore.Host/bin/Release/net10.0/OwnCore.Host.dll');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(owncore_|aspnetcore_|dotnet_(?:urls|environment|startup_hooks|hostingstartupassemblies))/i.test(key)));
  const child = spawn('dotnet', [host, '--owner', 'open', '--config', config, '--port', port],
    { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], env, windowsHide: true });
  const ended = once(child, 'close');
  const owner = createOwnerClient(baseUrl);
  const input = process.stdin;
  // The private terminal handles editing. Discard line-editor echo, including
  // input pasted by a password manager. Prompts alone go to the console.
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input, output, terminal: true, historySize: 0 });
  const abort = new AbortController();
  const cancel = () => abort.abort();
  rl.on('SIGINT', cancel);
  child.on('exit', cancel);
  const ask = async prompt => {
    process.stdout.write(prompt);
    const answer = await rl.question('', { signal: abort.signal });
    process.stdout.write('\n');
    return answer;
  };
  let signedIn = false;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error()), 30000);
      let buffer = '';
      function ready(chunk) {
        buffer = (buffer + chunk).slice(-4096);
        if (!buffer.includes('Open  ' + baseUrl)) return;
        clearTimeout(timer);
        child.stdout.off('data', ready);
        child.stdout.resume();
        resolve();
      }
      child.stdout.setEncoding('utf8').on('data', ready);
      ended.then(() => { clearTimeout(timer); reject(new Error()); }, reject);
    });
    console.log('仅在本人新建的空体验库导入 120 个合成样例。请关闭共享、录屏和终端记录。');
    console.log('停止导入请按 Ctrl+C。输入不回显。完成后请重新启动工作空间。');
    if (await ask('输入 IMPORT 继续 / Type IMPORT > ') !== 'IMPORT') {
      console.log('已取消，未写入样例。');
      return;
    }
    const name = await ask('登录名 / Login name > ');
    const password = await ask('密码 / Password > ');
    abort.signal.throwIfAborted();
    await owner.login(name, password);
    signedIn = true;
    if (!fs.existsSync(receipt)) fs.writeFileSync(receipt, 'new-isolated-instance-v3\n', { flag: 'wx', mode: 0o600 });
    await seedWorkspace(owner, { instanceDir, baseUrl, dataset: 'v3', explicitDataset: true });
  } finally {
    rl.close();
    if (signedIn && child.exitCode === null) await owner.request('POST', '/api/auth/logout').catch(() => {});
    if (child.exitCode === null) child.kill();
    await ended;
  }
}

run().catch(() => {
  console.error('[BLOCKED] 导入未完成。请检查 Node.js 24、本人登录、原机安装及空库条件。请保留原件，不要删除标记或覆盖资料。');
  process.exitCode = 2;
});
