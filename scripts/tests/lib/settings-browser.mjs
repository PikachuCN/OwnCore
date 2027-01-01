import assert from 'node:assert/strict';
import { gridControls, id, one } from './grid-browser.mjs';
import { chooseOption } from './select-browser.mjs';

export async function saveChanges(browser) {
  const { ready, frames } = gridControls(browser);
  const save = one(id('settings-save'));
  await ready(save + ' && !' + save + '.closest("form").matches("[aria-busy=true]")', 'settings form ready');
  if (await browser.evaluate(save + '.disabled')) return false;
  await browser.clickTestId('settings-save');
  await ready(one(id('settings-success')) + ' && ' + save + '.disabled', 'confirmed settings save');
  await frames();
  return true;
}

// Change language from the real settings page in a second top-level window.
// This also exercises updates while the original has a dirty editor or a modal.
export const setLanguage = (browser, language) => changeRegion(browser, { language });
export const setTimeZone = (browser, zone) => changeRegion(browser, { zone });

async function changeRegion(browser, { language, zone }) {
  const { ready } = gridControls(browser);
  const address = await browser.evaluate('location.origin + location.pathname');
  assert.equal(await browser.evaluate('!!' + one(id('lang-toggle-btn'))), false);
  const loads = 'performance.getEntriesByType("resource").filter(r => new URL(r.name).pathname === "/api/workspace/settings/region").length';
  const before = await browser.evaluate(loads);
  const peer = await browser.newWindow();
  try {
    await peer.send('Page.navigate', { url: address + '#/settings/region' });
    await gridControls(peer).wait(id('settings-language'));
    if (language) await chooseOption(peer, 'settings-language', language);
    if (zone) {
      await peer.setInputValue('zone-search', zone);
      await chooseOption(peer, 'settings-zone', zone);
    }
    if (await saveChanges(peer)) await ready(loads + ' > ' + before, 'region re-read in original window');
    if (language) await gridControls(peer).ready('document.documentElement.lang === ' + JSON.stringify(language), 'saved language');
  } finally {
    await peer.close();
    await browser.send('Page.bringToFront');
  }
  await gridControls(browser).frames();
  if (language) await ready('document.documentElement.lang === ' + JSON.stringify(language), 'verified language change in original window');
}
