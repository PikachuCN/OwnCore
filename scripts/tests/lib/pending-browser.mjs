import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { expectStatus, withTopicInstance } from './topic-instance.mjs';
import { findBrowserBinary, launchCdpBrowser } from './workspace-browser.mjs';

export function propose(app, spaceId, statement, details) {
  return expectStatus(app.owner, 'POST', '/api/memory/proposals', {
    spaceId, proposalKind: 'create', memoryKind: 'preference', lifecycle: 'long_term',
    factCardinality: 'multi', statement, details, originKind: 'agent_inferred',
    proposedValidFrom: { raw: '2026-01-01T00:00:00Z', precision: 'exact_utc' },
  }, 201);
}

export const element = (id) => 'document.querySelector(\'[data-testid="' + id + '"]\')';

export async function withPendingBrowser(options, screenshots, run) {
  const binary = findBrowserBinary();
  assert.ok(binary, '[BLOCKED] Set OWNCORE_BROWSER_BIN to run Chromium');
  if (screenshots) fs.mkdirSync(screenshots, { recursive: true });
  await withTopicInstance({ enableStorage: true, ...options }, async (app) => {
    const file = path.join(app.instanceDir, 'data/memory/memory.db');
    const browser = await launchCdpBrowser(binary, path.join(app.instanceDir, 'browser'), screenshots);
    let db;
    try {
      if (options.enableMemory !== false) {
        db = new DatabaseSync(file, { readOnly: true });
        db.exec('PRAGMA busy_timeout=3000');
      }
      const read = () => db.prepare(`
        SELECT (SELECT COUNT(*) FROM memory_proposals WHERE status='pending') AS pending,
               (SELECT COUNT(*) FROM review_confirm_tickets) AS tickets,
               (SELECT statement FROM memory_proposals WHERE status='pending'
                ORDER BY submitted_at_utc, proposal_id LIMIT 1) AS first`).get();
      const wait = (id) => browser.waitFor('() => ' + element(id), id);
      const unlock = async (route = '/') => {
        await browser.send('Page.navigate', { url: app.url + '/#' + route });
        await wait('unlock-credential-input');
        await browser.setInputValue('login-name-input', 'SyntheticOwner');
        await browser.setInputValue('unlock-credential-input', app.credential);
        await browser.evaluate('performance.clearResourceTimings()');
        await browser.clickTestId('unlock-submit-btn');
      };
      await run({ app, browser, wait, read, unlock });
    } finally {
      db?.close();
      await browser.close();
    }
  });
}
