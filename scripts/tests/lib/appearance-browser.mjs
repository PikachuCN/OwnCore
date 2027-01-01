import assert from 'node:assert/strict';
import { gridControls, id, one } from './grid-browser.mjs';
import { saveChanges } from './settings-browser.mjs';
import { assertSelectFit } from './select-browser.mjs';

// Keep the real, unsaved board under test while exercising its settings page.
export function appearanceControls(browser) {
  const { evaluate } = browser;
  const { board, frames, gone, ready, tap, wait } = gridControls(browser);
  const picker = id('workspace-theme');
  const motion = id('workspace-motion');
  const checkHome = async () => {
    await ready(one('.oc-home-root:not([hidden]) [data-testid=widget-grid]') + '?.getClientRects().length', 'visible home');
    assert.equal(await evaluate(one(picker + ',' + motion) + ' === null'), true, 'no home appearance controls');
  };
  const open = async () => {
    await checkHome();
    await evaluate('location.hash = "#/settings/appearance"');
    await wait(id('appearance-page'));
    await wait(picker);
    await wait(motion);
    await wait('.oc-home-root[hidden][inert]');
    await evaluate('document.fonts.ready.then(() => true)');
    for (const control of ['workspace-motion', 'workspace-theme']) {
      await evaluate(one(id(control)) + '.scrollIntoView({block:"center",behavior:"instant"})');
      await frames();
      await assertSelectFit(browser, control, { palette: control === 'workspace-theme' });
    }
  };
  const back = async () => {
    await saveChanges(browser);
    const contents = await board();
    const focus = await evaluate(one(id('widget-open-library')) + ' ? "widget-open-library" : "widget-edit"');
    await tap(id('appearance-home'), await evaluate('navigator.maxTouchPoints > 0'));
    await gone(id('appearance-page'));
    await checkHome();
    await ready('document.activeElement === ' + one(id(focus)), 'return to the correct home toolbar');
    await evaluate('scrollTo({top:0,behavior:"instant"})');
    await frames();
    assert.deepEqual(await board(), contents, 'unchanged widget order, size, position and choice');
  };
  const visit = async action => {
    const contents = await board();
    await open();
    if (action) await action();
    await back();
    assert.deepEqual(await board(), contents, 'appearance preserves the original board');
  };
  return { back, checkHome, open, visit };
}
