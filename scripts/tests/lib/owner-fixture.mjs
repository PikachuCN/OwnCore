// Test-only driver. The verifier independently checks the marked root and all effective paths.
// Passwords and maintenance codes stay off the command line and out of stdout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findRepoRoot } from '../../core/lib/common.mjs';

export const verifierDll = path.join(findRepoRoot(), 'tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll');
const active = new Map();
export function fixturePassword(dir) {
  const key = path.resolve(dir);
  if (!active.has(key)) active.set(key, randomUUID());
  return active.get(key);
}

export function fixtureEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(owncore_|aspnetcore_|dotnet_(?:urls|environment|startup_hooks|hostingstartupassemblies))/i.test(key)));
}

export function runOwnerFixture(request, expectSuccess = true) {
  const fixtureHome = path.join(path.dirname(request.config), '.owner-fixture-home');
  fs.mkdirSync(fixtureHome, { recursive: true });
  const result = spawnSync('dotnet', [verifierDll, '--owner-fixture'], {
    input: JSON.stringify(request), encoding: 'utf8', windowsHide: true,
    env: { ...fixtureEnvironment(), HOME: fixtureHome, USERPROFILE: fixtureHome,
      HOMEDRIVE: '', HOMEPATH: fixtureHome, DOTNET_CLI_HOME: fixtureHome,
      APPDATA: path.join(fixtureHome, 'Roaming'), LOCALAPPDATA: path.join(fixtureHome, 'Local') }, timeout: 120_000,
  });
  if (result.error) throw result.error;
  const detail = (result.stderr || '').split(/\\r?\\n/).find(line => line.includes('[FAIL] Isolated owner fixture')) ?? 'Provisioning failed';
  if (expectSuccess) assert.equal(result.status, 0, request.purpose + ' · ' + detail);
  else assert.equal(result.status, 1, 'Expected a controlled refusal');
}

export function ensureOwner(config, secretFile) {
  const dir = path.dirname(config);
  const cp = path.join(dir, 'data/.owncore-local-auth.json');
  if (fs.existsSync(cp)) return;
  assert.ok(!fs.existsSync(path.join(dir, 'data/.owncore-restore.json')), 'Rebind the isolated restore before starting it');
  const password = fs.readFileSync(secretFile, 'utf8').replace(/[\r\n]+$/, '');
  runOwnerFixture({ purpose: 'create', config, password });
  active.set(path.resolve(dir), password);
}

export function approveTransfer(source, backup, target) {
  approveTransferFrom(source, fixturePassword(source), backup, target);
}

export function approveTransferFrom(source, original, backup, target) {
  const config = path.join(target, 'owncore.json');
  runOwnerFixture({ config, password: fixturePassword(target), purpose: 'migrate', confirmed: true,
    source: path.join(source, 'owncore.json'), original, backup });
}

export function approveUpgrade(source, backup, drill, original) {
  const password = randomUUID();
  runOwnerFixture({ config: path.join(source, 'owncore.json'), password, purpose: 'upgrade',
    original, backup, drill, confirmed: true });
  active.set(path.resolve(source), password);
}

export async function loginFixture(client, password, legacy = false) {
  if (!legacy) return client.login('SyntheticOwner', password);
  // Only the explicitly supplied previous binary uses its original protocol.
  const response = await client.request('POST', '/api/auth/unlock', { credential: password });
  assert.equal(response.status, 200, 'Previous version login');
  await client.refreshCsrf();
}
