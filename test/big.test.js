// A big scan must not freeze the window: 14,000 files in ~3,000 folders, one folder with 5,000.
// Needs: python3 test/make-fixtures.py --big $MEDIASORT_BIG (default /tmp/mediasort-big)
import assert from 'tjs:assert';

const ROOT = tjs.env.MEDIASORT_BIG || '/tmp/mediasort-big';
const SHOTS = tjs.env.MEDIASORT_SHOTS || ROOT + '/shots';

test('big scan stays responsive', { timeout: 240000 }, async ({ launch }) => {
  const app = await launch();
  const win = await app.window();
  await tjs.makeDir(SHOTS, { recursive: true });
  await win.waitFor('Sort your photos and videos');
  await app.answerDialog(ROOT + '/src');
  await win.click('text=Add folder…');
  await app.answerDialog(ROOT + '/Media');
  await win.click('text=Choose…');
  await win.click('text=More settings');
  await win.type('#opt-kb', '0');
  await win.type('#opt-px', '0');
  await win.click('#start-scan');
  await win.waitFor({ selector: '#apply', timeout: 200000 });
  const total = (await app.call('summary')).totals.n;
  assert.ok(total > 13000, `scanned ${total} files`);

  // The original tree: a folder with 3,000 subfolders draws only the first 200.
  let t0 = Date.now();
  await win.click('#toggle-orig');
  await win.waitFor({ selector: '#tree-orig .node[data-path]' });
  await win.click(`#tree-orig .node[data-path="${ROOT}/src"]`);
  await win.waitFor({ selector: '#tree-orig .more-row' });
  const rows = await win.count('#tree-orig .node');
  const openMs = Date.now() - t0;
  assert.ok(rows < 260, `tree rows drawn: ${rows}`);
  await win.snapshot(SHOTS + '/big-tree.png');

  // The 5,000-photo folder: the grid starts with one page and loads more on scroll.
  t0 = Date.now();
  await win.click(`#tree-orig .node[data-path="${ROOT}/src/dump"]`);
  await win.waitFor({ selector: '.tile[data-id]' });
  const firstPageMs = Date.now() - t0;
  const first = await win.count('.tile[data-id]');
  assert.ok(first <= 400, `first page tiles: ${first}`);
  await win.eval(() => { const c = document.querySelector('#content'); c.scrollTop = c.scrollHeight; });
  await win.waitFor({ selector: `.tile[data-id]:nth-of-type(${first + 50})`, timeout: 10000 });
  const after = await win.count('.tile[data-id]');
  assert.ok(after > first, `more tiles after scrolling: ${first} → ${after}`);

  // Jump deep into the big folder from the library side: only that page loads.
  const deep = (await app.call('folder', { mode: 'orig', path: ROOT + '/src/dump', offset: 4321, limit: 1 })).files[0];
  const parts = deep.dst_dir.split('/');
  for (let i = 1; i <= parts.length; i++) await win.click(`#tree-new .node[data-path="${parts.slice(0, i).join('/')}"]`);
  await win.click(`.tile[data-id="${deep.id}"]`, { double: true });
  t0 = Date.now();
  await win.click('text=Show in original folders');
  await win.waitFor({ selector: `.tile.flash[data-id="${deep.id}"]`, timeout: 10000 });
  const jumpMs = Date.now() - t0;
  const tilesNow = await win.count('.tile[data-id]');
  assert.ok(tilesNow <= 600, `tiles after jump: ${tilesNow}`);
  await win.snapshot(SHOTS + '/big-jump.png');

  // The window answers quickly while thumbnails are being made.
  t0 = Date.now();
  await win.eval(() => 1);
  const pingMs = Date.now() - t0;
  console.log(JSON.stringify({ total, rows, openMs, firstPageMs, first, after, jumpMs, tilesNow, pingMs }));
  assert.ok(pingMs < 500, `window answered in ${pingMs} ms`);
});
