// Full run on throwaway files: pick folders → scan → preview → skip a folder → move → undo.
// Needs a test set made by test/make-fixtures.py in $MEDIASORT_FIXTURES (default /tmp/mediasort-fixtures).
import assert from 'tjs:assert';

const ROOT = tjs.env.MEDIASORT_FIXTURES || '/tmp/mediasort-fixtures';
const SHOTS = tjs.env.MEDIASORT_SHOTS || ROOT + '/shots';
const exists = async (p) => { try { await tjs.stat(p); return true; } catch { return false; } };

test('scan, preview, move and undo', { timeout: 120000 }, async ({ launch }) => {
  const app = await launch();
  const win = await app.window();
  await tjs.makeDir(SHOTS, { recursive: true });

  await win.waitFor('Sort your photos and videos');
  await app.answerDialog(ROOT + '/src');
  await win.click('text=Add folder…');
  await app.answerDialog(ROOT + '/Media');
  await win.click('text=Choose…');
  await win.waitFor(ROOT + '/Media');
  await win.snapshot(SHOTS + '/1-setup.png');

  await win.click('#start-scan');
  await win.waitFor({ selector: '#apply', timeout: 60000 });
  await win.snapshot(SHOTS + '/2-preview.png');

  // open a month folder with photos and the photo viewer
  await win.click('text=2016');
  await win.click('.folder-tile');   // first month of 2016
  await win.waitFor({ selector: '.tile[data-id]' });
  await win.waitFor({ selector: '.img img' });
  await win.snapshot(SHOTS + '/3-folder.png');
  await win.click('.tile[data-id]', { double: true });
  await win.waitFor('Currently at');
  await win.snapshot(SHOTS + '/4-viewer.png');

  // "Show in original folders": opens the original tree and the file's old folder
  await win.click('text=Show in original folders');
  await win.waitFor({ selector: '#tree-orig .node.file' });
  await win.waitFor('Original ·');
  await win.waitFor({ selector: '.tile.flash' });
  await win.snapshot(SHOTS + '/5-original.png');

  // back in the library, a single click finds the photo in both trees
  await win.click('#tree-new .node[data-path="Photos"]');
  await win.click('.folder-tile');
  await win.click('.folder-tile');
  await win.click('.tile[data-id]');
  await win.waitFor({ selector: '#tree-new .node.file' });
  await win.waitFor({ selector: '#tree-orig .node.file' });
  const inBoth = await win.eval(() => [document.querySelector('#tree-new .node.file')?.textContent.trim(),
                                        document.querySelector('#tree-orig .node.file')?.textContent.trim()]);
  assert.eq(inBoth[0], inBoth[1], 'the same file is highlighted in both trees');
  await win.snapshot(SHOTS + '/6-both-trees.png');
  await win.click('#toggle-orig');
  await win.waitFor({ selector: '#orig-panel', gone: true });

  // skip the game assets folder... there is none (icons are filtered); skip Desktop instead
  await win.click('text=Source folders');
  await win.waitFor('Leave in place');
  await win.snapshot(SHOTS + '/7-sources.png');
  const before = (await app.call('summary')).totals.to_move;
  await win.eval((root) => document.querySelector(`[data-dir="${root}/src/Desktop"]`).click(), ROOT);
  await win.waitFor('Include');
  const after = (await app.call('summary')).totals.to_move;
  assert.ok(after < before, `skipping Desktop should lower the count (${before} → ${after})`);

  // switch layouts without rescanning
  await win.select('#sel-layout', 'camera-year');
  await win.waitFor({ selector: '#tree-new .node[data-path="Photos/Unknown camera"]' });
  await win.select('#sel-layout', 'day');
  for (let i = 0; i < 50 && (await app.call('summary')).layout !== 'day'; i++) await new Promise((r) => setTimeout(r, 100));
  const dayDirs = (await app.call('treeChildren', { mode: 'new', path: 'Photos/2016' })).children;
  assert.ok(dayDirs.length && (await app.call('treeChildren', { mode: 'new', path: dayDirs[0].path })).children[0].name.length === 10,
            'day layout has YYYY-MM-DD folders');
  const topicOpt = await win.eval(() => document.querySelector('#sel-layout option[value="month-topic"]').disabled);
  assert.ok(topicOpt, 'topic layouts are off without an AI scan');
  await win.select('#sel-layout', 'year');
  await win.waitFor('Preview updated.');

  // move
  await app.answerDialog(true);
  await win.click('#apply');
  await win.waitFor({ selector: '#undo', timeout: 60000 });
  await win.snapshot(SHOTS + '/8-moved.png');
  const s = await app.call('summary');
  assert.eq(s.totals.done, after);
  assert.ok(await exists(ROOT + '/Media/Photos/2016'), 'library has Photos/2016');
  assert.ok(await exists(ROOT + '/src/Desktop/Screenshot_2024-03-09_14-22-01.png'), 'skipped folder untouched');

  // undo
  await app.answerDialog(true);
  await win.click('#undo');
  await win.waitFor({ selector: '#apply', timeout: 60000 });
  assert.eq((await app.call('summary')).totals.done, 0);
  assert.ok(!(await exists(ROOT + '/Media/Photos')), 'library emptied after undo');
  assert.ok(await exists(ROOT + '/src/old laptop/DCIM/100CANON/IMG_0001.jpg'), 'originals back');
});
