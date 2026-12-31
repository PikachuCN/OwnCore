import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mixed } from './lib/blog-fixtures.mjs';

const workspace = new URL('../../web/workspace/', import.meta.url);
const fromWorkspace = createRequire(new URL('package.json', workspace));

test('the private preview can render inert markup without a DOM, workspace shell or API client', async () => {
  const { createElement } = fromWorkspace('react');
  const { renderToStaticMarkup } = fromWorkspace('react-dom/server');
  const { createServer } = fromWorkspace('vite');
  const loader = await createServer({
    root: fileURLToPath(workspace), configFile: false, esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
  });
  try {
    const { Preview } = await loader.ssrLoadModule('/src/modules/blog/editor/Preview.tsx');
    const markdown = [
      '## 过河', '**出发** *清晨* `code` [地图](https://example.invalid/map)',
      '> 风从西边吹来。', '- 船票\n- 铅笔', '3. 下船', '---', mixed,
    ].join('\n\n');
    const html = renderToStaticMarkup(createElement(Preview, { markdown, empty: '' }));
    for (const tag of ['h2', 'strong', 'em', 'code', 'blockquote', 'ul', 'ol', 'li', 'hr', 'pre'])
      assert.ok(html.includes('<' + tag), tag);
    assert.ok(html.includes('&lt;script&gt;') && html.includes('&lt;img') && html.includes('旧码头'));
    assert.doesNotMatch(html, /<(?:script|iframe|object|img|style|link|a)\b|<[^>]*\s(?:href|src|onerror)=/i);
  } finally {
    await loader.close();
  }
});
