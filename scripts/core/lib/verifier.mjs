import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMarkedTempDir, runCommand, safeRemoveMarkedTempDir } from './common.mjs';

const unknownSuite = 'unknown-suite-regression';
const unknownDiagnostic = `[FAIL] Unknown suite '${unknownSuite}'. Refusing to exit zero.`;

function topLevelNames(root) {
  const catalog = root
    ? path.join(root, 'tests/OwnCore.Verifier/suites.json')
    : new URL('../../../tests/OwnCore.Verifier/suites.json', import.meta.url);
  const entries = JSON.parse(fs.readFileSync(catalog, 'utf8'));
  return entries.filter((e) => e.includedBy == null).map((e) => e.name);
}

// coverage 只记录从各处理函数实际返回的结果，不能据计划补齐，也不能按名称去重。
function checkCoverage(report, expected) {
  const rows = report?.coverage;
  if (report?.suite !== 'all' || !Array.isArray(rows) || !expected.length) {
    throw new Error('缺少 Verifier all 实测明细。');
  }
  const seen = new Set();
  let executed = 0;
  let notRun = 0;
  for (const row of rows) {
    if (seen.has(row?.name)) throw new Error(`Verifier 重复套件：${row?.name}`);
    seen.add(row?.name);
    if (
      !Number.isSafeInteger(row?.executed) || row.executed <= 0 || row.failures !== 0 ||
      !Array.isArray(row.notRun) || !row.notRun.every((s) => typeof s === 'string' && /^\[NOT RUN\] .+: \S/.test(s))
    ) {
      throw new Error(`Verifier 套件 ${row?.name} 的断言数、失败数或未运行原因无效。`);
    }
    executed += row.executed;
    notRun += row.notRun.length;
  }
  const missing = expected.filter((name) => !seen.has(name));
  if (missing.length) throw new Error(`Verifier 遗漏套件：${missing.join(', ')}`);
  if (rows.length !== expected.length || rows.some((row, i) => row.name !== expected[i])) {
    throw new Error(`Verifier 套件或顺序不符：${[...seen].join(', ')}`);
  }
  if (report.executed !== executed || report.failures !== 0 || report.notRun !== notRun) {
    throw new Error('Verifier all 汇总与套件实测明细不符。');
  }
}

function checkNegative(exitCode, diagnostic) {
  if (exitCode !== 2 || diagnostic !== unknownDiagnostic) {
    const match = diagnostic === unknownDiagnostic ? '匹配' : '不匹配';
    throw new Error(`未知套件 ${unknownSuite} 必须退出 2 且给出对应诊断，实际 exit=${exitCode}，诊断${match}。`);
  }
}

export function runVerifier(root, log = console.log) {
  const args = ['run', '--project', 'tests/OwnCore.Verifier', '-c', 'Release', '--no-build', '--no-restore', '--', '--suite'];
  const temp = createMarkedTempDir(os.tmpdir(), 'owncore-verifier');
  try {
    const reportFile = path.join(temp, 'all.json');
    log('--- Running Verifier suite: all ---');
    const result = runCommand('dotnet', [...args, 'all', '--report-json', reportFile], { cwd: root, capture: false });
    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    checkCoverage(report, topLevelNames(root));

    const negative = runCommand('dotnet', [...args, unknownSuite], { cwd: root, allowFailure: true });
    const diagnostic = negative.stderr.trim();
    checkNegative(negative.status, diagnostic);
    log(`[PASS] Unknown suite '${unknownSuite}' rejected (exit=${negative.status}).`);

    return {
      verifierSuites: {
        status: 'PASS',
        exitCode: result.status,
        suites: { all: { status: 'PASS', exitCode: result.status, report } },
      },
      unknownSuiteNegative: { status: 'PASS', exitCode: negative.status, diagnostic },
    };
  } finally {
    safeRemoveMarkedTempDir(os.tmpdir(), temp);
  }
}

function checkRun(positive, negative, expected) {
  const all = positive?.suites?.all;
  if (positive?.status !== 'PASS' || positive.exitCode !== 0 || all?.status !== 'PASS' ||
      all.exitCode !== 0 || Object.keys(positive.suites).length !== 1) {
    throw new Error('verifierSuites 必须只记录一次成功的 all 进程。');
  }
  checkCoverage(all.report, expected);
  if (negative?.status !== 'PASS') throw new Error('unknownSuiteNegative 未通过。');
  checkNegative(negative.exitCode, negative.diagnostic);
}

// 双架构合并只汇总状态，逐平台回读各自的进程证据。
export function verifierEvidenceErrors(verification, platforms = []) {
  try {
    const expected = topLevelNames();
    const positive = verification?.verifierSuites;
    const negative = verification?.unknownSuiteNegative;
    const gates = [positive, negative];
    if (gates.some((gate) => gate?.byPlatform || gate?.resultsByPlatform)) {
      if (!platforms.length || new Set(platforms).size !== platforms.length) {
        throw new Error('缺少有效的平台列表。');
      }
      for (const gate of gates) {
        if (
          gate?.status !== 'PASS' || gate.exitCode !== null || gate.suites ||
          Object.keys(gate.byPlatform ?? {}).length !== platforms.length ||
          Object.keys(gate.resultsByPlatform ?? {}).length !== platforms.length ||
          platforms.some((p) => gate.byPlatform[p] !== 'PASS')
        ) {
          throw new Error('Verifier 分平台门禁与平台列表不符。');
        }
      }
      for (const platform of platforms) {
        try {
          checkRun(positive.resultsByPlatform[platform], negative.resultsByPlatform[platform], expected);
        } catch (err) {
          throw new Error(`${platform}: ${err.message}`);
        }
      }
    } else {
      checkRun(positive, negative, expected);
    }
    return [];
  } catch (err) {
    return [`Verifier 验证证据无效：${err.message}`];
  }
}
