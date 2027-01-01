// The "Install AI libraries" button, with a tiny package standing in for open_clip
// (the real install downloads ~650 MB). Needs internet access to PyPI.
import assert from 'tjs:assert';

test('install and remove AI libraries', { timeout: 180000 }, async ({ launch }) => {
  const app = await launch({ env: {
    MEDIASORT_AI_PACKAGES: 'pyjokes', MEDIASORT_AI_CHECK: 'import pyjokes', MEDIASORT_AI_PREFETCH: '' } });
  const win = await app.window();
  await win.waitFor('Sort your photos and videos');
  await win.click('text=More settings');
  await win.waitFor({ selector: '#ai-install' });
  assert.ok(await win.eval(() => document.querySelector('#opt-topics').disabled), 'topics off before install');
  await win.click('#ai-install');
  await win.waitFor('AI libraries installed', { timeout: 150000 });
  assert.ok(!(await win.eval(() => document.querySelector('#opt-topics').disabled)), 'topics can be turned on');
  assert.ok((await app.call('aiStatus')).installed);
  await app.answerDialog(true);
  await win.click('#ai-remove');
  await win.waitFor('AI libraries removed.');
  assert.ok(!(await app.call('aiStatus')).installed);
});
