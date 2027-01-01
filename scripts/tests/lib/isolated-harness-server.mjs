import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

/**
 * 构建并启动 WS-12 独立前端测试夹具页（严格独立于 OwnCore.Host 与 web/workspace/dist/，
 * 仅用于运行通用列表夹具、局部错误边界、缩略图预览与 4 级 ResourceExplorer 原型自动化测试）。
 */
export async function startIsolatedWorkspaceTestHarness({ repoRoot, outDir, capabilities, pluginDirectory }) {
  const resolvedOutDir = path.resolve(outDir);
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const webWorkspaceDir = path.join(repoRoot, 'web', 'workspace');
  const viteBin = path.join(webWorkspaceDir, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(viteBin)) {
    throw new Error(`未找到 Vite 构建入口：${viteBin}`);
  }

  const buildRes = spawnSync(
    process.execPath,
    [viteBin, 'build', '--config', path.join(webWorkspaceDir, 'vite.test-harness.config.ts')],
    {
      cwd: webWorkspaceDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        OWNCORE_TEST_HARNESS_OUT_DIR: resolvedOutDir,
      },
    },
  );
  if (buildRes.status !== 0) {
    throw new Error(
      `构建 WS-12 隔离测试夹具页失败（exit=${buildRes.status}）：\n${buildRes.stdout ?? ''}\n${buildRes.stderr ?? ''}`,
    );
  }

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (capabilities && req.method === 'GET' && reqPath === '/api/workspace/layouts/default') {
      const empty = { revision: '0'.repeat(64), items: null, damaged: false };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ principalId: capabilities.principalId, schemaVersion: 1, desktopId: 'default',
        desktop: empty, tablet: empty, mobile: empty }));
      return;
    }
    if (pluginDirectory && req.method === 'GET' && reqPath === '/api/system/v1/plugins') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(pluginDirectory));
      return;
    }
    if (capabilities && req.method === 'GET' && reqPath === '/api/system/capabilities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(capabilities));
      return;
    }
    const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const candidate = path.resolve(resolvedOutDir, relPath);
    if (!candidate.startsWith(resolvedOutDir + path.sep) && candidate !== path.join(resolvedOutDir, 'index.html')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(candidate).toLowerCase();
    res.writeHead(200, { 'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(candidate).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/`;

  return {
    url,
    outDir: resolvedOutDir,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
