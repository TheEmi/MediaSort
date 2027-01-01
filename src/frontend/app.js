// MediaSort window: setup → scan progress → preview → move / undo.
// Big scans: trees load one level at a time and draw only open folders (200
// children at a time), the grid loads 200 files at a time as you scroll, and
// thumbnails are only requested for tiles on screen.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const human = (n) => { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = n || 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; };
const num = (n) => (n || 0).toLocaleString();
const filesN = (n) => `${num(n)} file${n === 1 ? '' : 's'}`;
const call = (name, params = {}) => tiny.api.call(name, params);
const IS_WIN = tiny.system.isWindows();
const slash = (p) => (p ? p.replace(/\\/g, '/') : p);          // paths are kept with "/" everywhere
const native = (p) => (IS_WIN ? p.replace(/\//g, '\\') : p);    // …and handed to the system in its own form
const ORDER = { Photos: 0, Videos: 1, Screenshots: 2, Other: 8, 'Unknown camera': 8, _duplicates: 9 };
// [value, name, example, needs]: needs 'topics' = a scan with AI topics, 'camera' = a scan that read camera models
const LAYOUTS = [
  ['month', 'Year › Month', 'Photos/2023/2023-05/'],
  ['day', 'Year › Month › Day', 'Photos/2023/2023-05/2023-05-14/'],
  ['year', 'Year only', 'Photos/2023/'],
  ['camera-year', 'Camera › Year', 'Photos/Apple iPhone 12/2023/', 'camera'],
  ['topic', 'Year › Topic', 'Photos/2023/Pets & Animals/', 'topics'],
  ['month-topic', 'Year › Month › Topic', 'Photos/2023/2023-05/Pets & Animals/', 'topics'],
  ['topic-year', 'Topic › Year', 'Photos/Pets & Animals/2023/', 'topics'],
];
const isTopicLayout = (v) => LAYOUTS.find((l) => l[0] === v)?.[3] === 'topics';
const DATE_LABEL = { exif: 'camera (EXIF)', 'video-metadata': 'video metadata', filename: 'file name', 'file-modified': 'file modified date (a guess)' };
const JOB_TITLE = { scan: 'Scanning…', apply: 'Moving files…', undo: 'Putting files back…', install: 'Installing AI libraries…' };
const PAGE = 200, KIDS_STEP = 200, TILE_FOLDERS = 200;

let S = null;                 // backend state
let setup = { folders: [], dest: '', options: {} };
let summary = null, specials = null;
let tab = 'lib';              // 'lib' (folders + grid) or 'src' (source folder table)
let view = { mode: 'new', path: '' };
let grid = null;              // { mode, path, base, files, total, loading, token }
let selected = null;          // the file picked in the grid
let lbIndex = -1;
let origOpen = false;

function toast(msg, ms = 2800) {
  const t = $('#toast'); t.textContent = msg; t.style.display = 'block';
  clearTimeout(t._h); t._h = setTimeout(() => (t.style.display = 'none'), ms);
}
const errMsg = (e) => String(e?.message || e).replace(/^Error:\s*/, '');
const show = (id) => { for (const s of ['setup', 'preview']) $(`#screen-${s}`).hidden = s !== id; };
const locked = () => summary?.totals.done > 0;

// ------------------------------------------------------------------ setup

async function loadSetup() {
  const saved = await tiny.store.get('setup');
  setup = saved || { folders: [], dest: `${S.home}/Media`, options: {} };
  setup.options ||= {};
  renderSetup();
}
function saveSetup() { tiny.store.set('setup', setup); }

function renderSetup() {
  const f = $('#folders');
  f.innerHTML = setup.folders.length
    ? setup.folders.map((p, i) => `<li><code>${esc(p)}</code><button title="Remove" data-rm="${i}">×</button></li>`).join('')
    : `<li class="empty-li">No folders yet. Add the places where old photos might be hiding.</li>`;
  $('#dest').textContent = setup.dest;
  const o = setup.options;
  renderLayouts();
  document.querySelector(`input[name=dups][value=${o.duplicates === 'leave' ? 'leave' : 'move'}]`).checked = true;
  $('#opt-hidden').checked = !!o.includeHidden;
  $('#opt-kb').value = o.minImageKb ?? 20;
  $('#opt-px').value = o.minPixels ?? 256;
  $('#opt-topics').checked = !!o.topics && !$('#opt-topics').disabled;
  $('#add-home').disabled = setup.folders.includes(S.home);
  $('#start-scan').disabled = !setup.folders.length || !S.python;
}

// Layout cards: topic layouts only when AI topics are on for this scan.
function renderLayouts() {
  const topics = $('#opt-topics').checked;
  let cur = setup.options.layout || 'month';
  if (isTopicLayout(cur) && !topics) cur = 'month';
  $('#layout-opts').innerHTML = LAYOUTS.map(([v, name, ex, needs]) => {
    const off = needs === 'topics' && !topics;
    return `<label class="radio${off ? ' off' : ''}"><input type="radio" name="layout" value="${v}" ${v === cur ? 'checked' : ''} ${off ? 'disabled' : ''}>
      <span><b>${name}</b><small>${esc(ex)}</small>${off ? '<small class="need">Turn on AI topics under More settings</small>' : ''}</span></label>`;
  }).join('');
}
$('#layout-opts').addEventListener('change', readOptions);
$('#opt-topics').addEventListener('change', () => { readOptions(); renderLayouts(); readOptions(); });

function readOptions() {
  setup.options = {
    layout: document.querySelector('input[name=layout]:checked')?.value || 'month',
    duplicates: document.querySelector('input[name=dups]:checked').value,
    includeHidden: $('#opt-hidden').checked,
    minImageKb: Math.max(0, +$('#opt-kb').value || 0),
    minPixels: Math.max(0, +$('#opt-px').value || 0),
    topics: $('#opt-topics').checked,
  };
  saveSetup();
}

function addFolder(p) {
  if (!p) return;
  p = slash(p);
  if (setup.folders.some((f) => p === f || p.startsWith(f + '/'))) { toast('That folder is already included.'); return; }
  setup.folders = setup.folders.filter((f) => !f.startsWith(p + '/')).concat(p);
  saveSetup(); renderSetup();
}

$('#add-folder').onclick = async () => addFolder(await tiny.dialog.pickFolder());
$('#add-home').onclick = () => addFolder(S.home);
$('#folders').onclick = (e) => {
  const b = e.target.closest('[data-rm]'); if (!b) return;
  setup.folders.splice(+b.dataset.rm, 1); saveSetup(); renderSetup();
};
$('#pick-dest').onclick = async () => {
  const p = await tiny.dialog.pickFolder();
  if (p) { setup.dest = slash(p); saveSetup(); renderSetup(); }
};
document.querySelectorAll('#screen-setup input').forEach((el) => el.addEventListener('change', readOptions));
$('#start-scan').onclick = () => startScan(false);

async function startScan(force) {
  readOptions();
  $('#setup-error').textContent = '';
  try {
    await call('scan', { folders: setup.folders, dest: setup.dest, options: { ...setup.options, force } });
  } catch (e) { $('#setup-error').textContent = errMsg(e); }
}

// AI libraries: install into the app's own Python environment.
async function renderAi() {
  const st = await call('aiStatus');
  const box = $('#opt-topics');
  box.disabled = !st.installed;
  if (!st.installed) box.checked = false;
  $('#topics-hint').textContent = st.installed
    ? 'AI libraries installed. Uses your graphics card if it can; adds a few minutes per 10,000 photos.'
    : 'Needs the open_clip AI libraries and model: about 650 MB if PyTorch is already installed, otherwise PyTorch is downloaded too (1–3 GB).';
  $('#ai-install').hidden = st.installed;
  $('#ai-remove').hidden = !st.privateEnv;
  renderLayouts();
}
$('#ai-install').onclick = async () => {
  try { await call('installAi'); } catch (e) { toast(errMsg(e), 5000); }
};
$('#ai-remove').onclick = async () => {
  const ok = await tiny.dialog.confirm('Remove the AI libraries?', {
    detail: 'This deletes MediaSort\'s private copy of them. You can install them again any time.', ok: 'Remove', cancel: 'Cancel' });
  if (!ok) return;
  try { await call('removeAi'); await renderAi(); readOptions(); toast('AI libraries removed.'); }
  catch (e) { toast(errMsg(e), 5000); }
};

// ------------------------------------------------------------------ jobs

tiny.api.on('job', (ev) => {
  $('#job').hidden = false;
  $('#job-title').textContent = JOB_TITLE[ev.kind] || 'Working…';
  $('#job-phase').textContent = ev.phase || '';
  const bar = $('#job-fill').parentElement;
  if (ev.total) {
    bar.classList.remove('indet');
    $('#job-fill').style.width = `${Math.min(100, (100 * ev.done) / ev.total).toFixed(1)}%`;
    $('#job-count').textContent = `${num(ev.done)} of ${num(ev.total)}`;
  } else {
    bar.classList.add('indet');
    $('#job-count').textContent = ev.kind === 'scan' && ev.done ? `${num(ev.done)} found so far` : '';
  }
  $('#job-detail').textContent = ev.detail || '';
  $('#job-cancel').disabled = false;
});

tiny.api.on('job-end', async (ev) => {
  $('#job').hidden = true;
  if (ev.kind === 'install') {
    await renderAi(); readOptions();   // before the message, so the checkbox is ready when it shows
    if (ev.ok) toast('AI libraries installed. Turn on topic sorting and scan.', 5000);
    else toast(ev.cancelled ? 'Installation stopped.' : ev.error, 8000);
    return;
  }
  if (ev.kind === 'scan') {
    if (ev.ok) { await enterPreview(true); toast(`Found ${num(ev.done.count)} photos and videos in ${ev.done.seconds}s`); return; }
    if (ev.cancelled) { toast('Scan cancelled.'); return; }
    if (/already moved/.test(ev.error || '')) {
      const yes = await tiny.dialog.confirm('Start a new scan?', {
        detail: 'Your last scan was already used to move files. A new scan replaces it, so Undo will no longer be able to put those files back.',
        ok: 'Scan anyway', cancel: 'Cancel' });
      if (yes) startScan(true);
      return;
    }
    $('#setup-error').textContent = ev.error || 'The scan failed.';
    return;
  }
  await refresh();
  const d = ev.done || {};
  if (ev.kind === 'apply') {
    if (ev.ok) toast(`Moved ${num(d.moved)} files${d.errors ? `, ${num(d.errors)} failed (marked in red)` : ''}.`, 5000);
    else toast(ev.cancelled ? 'Stopped. Everything moved so far is recorded. Press Move files to continue.' : ev.error, 6000);
  }
  if (ev.kind === 'undo') {
    if (ev.ok) toast(`Put back ${num(d.restored)} files.${d.errors ? ` ${num(d.errors)} could not be put back.` : ''}`, 5000);
    else toast(ev.cancelled ? 'Stopped. Press Undo again to put back the rest.' : ev.error, 6000);
  }
});

$('#job-cancel').onclick = async () => {
  $('#job-cancel').disabled = true;
  $('#job-phase').textContent = 'Stopping…';
  await call('cancel');
};

// ------------------------------------------------------------------ header

function renderHeader() {
  const a = $('#head-actions'), st = $('#state'), stats = $('#stats');
  if (!summary || !$('#screen-setup').hidden) {
    st.hidden = true; stats.innerHTML = '';
    a.innerHTML = S?.hasScan ? `<button id="back-preview">Back to preview</button>` : '';
    $('#back-preview')?.addEventListener('click', () => enterPreview(false));
    return;
  }
  const t = summary.totals, k = Object.fromEntries(summary.kinds.map((r) => [r.kind, r.n]));
  st.hidden = false;
  if (t.done) { st.textContent = `${num(t.done)} moved`; st.classList.add('done'); }
  else { st.textContent = 'Preview · nothing moved yet'; st.classList.remove('done'); }
  stats.innerHTML = [
    ['Photos', k.Photos], ['Videos', k.Videos], ['Screenshots', k.Screenshots],
    ['Duplicates', t.dups, `(${human(t.dup_size)})`], ['Left in place', t.excluded],
    ...(t.errors ? [['Errors', t.errors]] : []),
  ].map(([l, v, x]) => `<span>${l} <b>${num(v)}</b> ${x || ''}</span>`).join('');
  const can = { topics: summary.topics, camera: summary.camera };
  const layouts = LAYOUTS.map(([v, name, , needs]) => [v, name, needs && !can[needs]
    ? (needs === 'topics' ? ' (needs a scan with AI topics)' : ' (needs a new scan)') : '']);
  a.innerHTML = `
    <div class="seg"><button id="tab-lib" class="${tab === 'lib' ? 'on' : ''}">Library</button><button id="tab-src" class="${tab === 'src' ? 'on' : ''}">Source folders</button></div>
    <button id="toggle-orig" class="toggle ${origOpen ? 'on' : ''}" title="Show the original folder structure next to the library">Original folders</button>
    <select id="sel-layout" title="Folder layout" ${locked() ? 'disabled' : ''}>${layouts.map(([v, l, why]) => `<option value="${v}" ${summary.layout === v ? 'selected' : ''} ${why ? 'disabled' : ''}>${l}${why}</option>`).join('')}</select>
    <select id="sel-dups" title="Duplicates" ${locked() ? 'disabled' : ''}>
      <option value="move" ${summary.duplicates === 'move' ? 'selected' : ''}>Gather duplicates</option>
      <option value="leave" ${summary.duplicates === 'leave' ? 'selected' : ''}>Leave duplicates</option></select>
    <button id="new-scan">New scan</button>
    ${t.done ? `<button id="undo" class="danger">Undo</button>` : ''}
    ${t.to_move ? `<button id="apply" class="primary">${t.done ? 'Move the rest' : 'Move files'} (${num(t.to_move)})</button>` : ''}`;
  $('#tab-lib').onclick = () => { tab = 'lib'; openFolder(view.mode, view.path); };
  $('#tab-src').onclick = showSources;
  $('#toggle-orig').onclick = () => setOrigOpen(!origOpen);
  $('#sel-layout').onchange = (e) => changeSettings({ layout: e.target.value });
  $('#sel-dups').onchange = (e) => changeSettings({ duplicates: e.target.value });
  $('#new-scan').onclick = async () => { show('setup'); renderSetup(); renderHeader(); renderAi(); };
  $('#apply')?.addEventListener('click', applyFiles);
  $('#undo')?.addEventListener('click', undoFiles);
}

async function changeSettings(s) {
  try { await call('settings', s); await refresh(); toast('Preview updated.'); }
  catch (e) { toast(errMsg(e), 5000); renderHeader(); }
}

async function applyFiles() {
  const t = summary.totals;
  const ok = await tiny.dialog.confirm(`Move ${num(t.to_move)} files (${human(t.to_move_size)}) into ${summary.dest}?`, {
    detail: 'Files are moved, not copied, so this needs no extra space on the same drive. Folders left empty are removed. You can undo this afterwards.',
    ok: 'Move files', cancel: 'Cancel' });
  if (!ok) return;
  try { await call('apply', { cleanEmpty: true }); } catch (e) { toast(errMsg(e), 5000); }
}

async function undoFiles() {
  const ok = await tiny.dialog.confirm(`Put ${num(summary.totals.done)} files back where they were?`, {
    detail: 'Each file goes back to its original folder.', ok: 'Put them back', cancel: 'Cancel' });
  if (!ok) return;
  try { await call('undo'); } catch (e) { toast(errMsg(e), 5000); }
}

async function setOrigOpen(on) {
  origOpen = on;
  tiny.store.set('origOpen', on);
  $('#orig-panel').hidden = !on;
  $('#screen-preview').classList.toggle('with-orig', on);
  renderHeader();
  if (on) {
    await trees.orig.ensureLoaded('');
    if (selected) await trees.orig.reveal(selected.src_dir, selected);
    else trees.orig.render();
  } else if (view.mode === 'orig') {
    openFolder('new', '');
  }
}

// ------------------------------------------------------------------ trees

class Tree {
  constructor(mode, el) {
    this.mode = mode; this.el = el;
    this.nodes = new Map();   // path -> { name, path, n, size, hasKids, kids: [paths]|null, shown, own }
    this.open = new Set();
    this.file = null;         // { dir, id, name } highlighted file
    el.addEventListener('click', (e) => this.click(e));
  }
  reset() { this.nodes.clear(); this.open.clear(); this.file = null; }
  rootName() { return this.mode === 'new' ? (summary.dest.split('/').pop() || summary.dest) : ''; }

  async ensureLoaded(path) {
    let node = this.nodes.get(path);
    if (!node) {
      node = { name: path === '' ? this.rootName() : path.split('/').pop(), path, n: 0, size: 0, hasKids: true, kids: null, shown: KIDS_STEP };
      this.nodes.set(path, node);
    }
    if (node.kids) return node;
    const r = await call('treeChildren', { mode: this.mode, path });
    node.own = r.own.n;
    const kids = r.children;
    if (this.mode === 'new') kids.sort((a, b) => (ORDER[a.name] ?? 5) - (ORDER[b.name] ?? 5) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    else kids.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const k of kids) {
      const old = this.nodes.get(k.path);
      this.nodes.set(k.path, { ...k, kids: old?.kids ?? null, shown: old?.shown ?? KIDS_STEP, own: old?.own });
    }
    node.kids = kids.map((k) => k.path);
    if (path === '') { node.n = kids.reduce((s, k) => s + k.n, 0) + r.own.n; node.size = kids.reduce((s, k) => s + k.size, 0) + r.own.size; }
    return node;
  }

  // Load the levels down to path; null if it no longer exists.
  async loadChain(path) {
    const chain = this.chain(path);
    if (path !== '' && chain.length === 1) return null;
    let node = null;
    for (let i = 0; i < chain.length; i++) {
      node = await this.ensureLoaded(chain[i]);
      const next = chain[i + 1];
      if (next && !node.kids.includes(next)) return null;
    }
    return node;
  }

  // Path of folders from the top down to dir.
  chain(dir) {
    if (this.mode === 'new') {
      const out = [''];
      let p = '';
      for (const part of dir.split('/').filter(Boolean)) { p = p ? `${p}/${part}` : part; out.push(p); }
      return out;
    }
    const root = summary.roots.find((r) => dir === r || dir.startsWith(r + '/'));
    if (!root) return [''];
    const out = ['', root];
    let p = root;
    for (const part of dir.slice(root.length).split('/').filter(Boolean)) { p = `${p}/${part}`; out.push(p); }
    return out;
  }

  // Open every folder down to dir, highlight it (and the file, if given), scroll to it.
  async reveal(dir, file) {
    const chain = this.chain(dir);
    for (let i = 0; i < chain.length; i++) {
      const node = await this.ensureLoaded(chain[i]);
      this.open.add(chain[i]);
      const next = chain[i + 1];
      if (next && node.kids) {
        const idx = node.kids.indexOf(next);
        if (idx >= node.shown) node.shown = idx + 1;
      }
    }
    this.file = file ? { dir, id: file.id, name: file.name } : null;
    this.selDir = dir;
    this.render();
    const target = this.el.querySelector('.node.file') || this.el.querySelector('.node.sel');
    target?.scrollIntoView({ block: 'nearest' });
  }

  render() {
    const out = [];
    const walk = (path, depth) => {
      const n = this.nodes.get(path);
      if (!n) return;
      const isOpen = this.open.has(path);
      const showRow = !(this.mode === 'orig' && path === '');
      const d = showRow ? depth : depth - 1;
      if (showRow) {
        const label = n.name === '_duplicates' ? 'Duplicates'
          : this.mode === 'orig' && d === 0 ? '…/' + n.name.split('/').slice(-2).join('/') : n.name;
        const sel = this.isSel(path);
        out.push(`<div class="node${sel ? ' sel' : ''}${n.name === '_duplicates' ? ' special' : ''}" data-path="${esc(path)}" style="padding-left:${8 + d * 14}px" title="${esc(this.mode === 'orig' ? path : label)}">
          <span class="tw${isOpen ? ' open' : ''}" data-tw>${n.hasKids ? '›' : ''}</span><span class="nm">${esc(label)}</span><span class="ct">${num(n.n)}</span></div>`);
      }
      if (!isOpen && showRow) return;
      if (this.file && this.file.dir === path) {
        out.push(`<div class="node file hit" style="padding-left:${8 + (d + 1) * 14}px" title="${esc(this.file.name)}"><span class="tw">•</span><span class="nm">${esc(this.file.name)}</span></div>`);
      }
      if (!n.kids) { if (n.hasKids) out.push(`<div class="node loading" style="padding-left:${8 + (d + 1) * 14}px"><span class="tw"></span><span class="nm">Loading…</span></div>`); return; }
      n.kids.slice(0, n.shown).forEach((k) => walk(k, d + 1));
      if (n.kids.length > n.shown) {
        out.push(`<div class="node more-row" data-more="${esc(path)}" style="padding-left:${8 + (d + 1) * 14}px"><span class="tw"></span><span class="nm">Show ${num(Math.min(KIDS_STEP, n.kids.length - n.shown))} more of ${num(n.kids.length - n.shown)}…</span></div>`);
      }
    };
    walk('', 0);
    if (this.mode === 'new' && specials) {
      const special = (path, label, n) => n ? `<div class="node special${this.isSel(path) ? ' sel' : ''}" data-path="${path}" style="padding-left:8px;margin-top:6px"><span class="tw"></span><span class="nm">${label}</span><span class="ct">${num(n)}</span></div>` : '';
      out.push(special('__leftdups__', 'Duplicates left in place', specials.leftDups.n));
      out.push(special('__excluded__', 'Left in place', specials.excluded.n));
    }
    this.el.innerHTML = out.join('');
  }
  isSel(path) { return tab === 'lib' && view.mode === this.mode && view.path === path; }

  async click(e) {
    const more = e.target.closest('[data-more]');
    if (more) { const n = this.nodes.get(more.dataset.more); n.shown += KIDS_STEP; this.render(); return; }
    const el = e.target.closest('.node[data-path]'); if (!el) return;
    const p = el.dataset.path;
    if (e.target.hasAttribute('data-tw')) {
      if (this.open.has(p)) { this.open.delete(p); this.render(); return; }
      this.open.add(p); this.render();
      await this.ensureLoaded(p); this.render();
      return;
    }
    this.open.add(p);
    tab = 'lib';
    openFolder(this.mode, p);
  }
}
const trees = { new: new Tree('new', $('#tree-new')), orig: new Tree('orig', $('#tree-orig')) };
const renderTrees = () => { trees.new.render(); if (origOpen) trees.orig.render(); };

// ------------------------------------------------------------------ preview

async function loadSummary() {
  [summary, specials] = await Promise.all([call('summary'), call('specials')]);
}

// After settings/exclusions/moves: reload everything but keep the place.
async function refresh() {
  await loadSummary();
  const openNew = [...trees.new.open], openOrig = [...trees.orig.open];
  trees.new.reset(); trees.orig.reset();
  renderHeader();
  await trees.new.ensureLoaded('');
  for (const p of openNew) { try { await trees.new.ensureLoaded(p); trees.new.open.add(p); } catch {} }
  if (origOpen) {
    await trees.orig.ensureLoaded('');
    for (const p of openOrig) { try { await trees.orig.ensureLoaded(p); trees.orig.open.add(p); } catch {} }
  }
  if (tab === 'src') { renderTrees(); return showSources(); }
  selected = null;  // openFolder falls back to the top if the folder is gone after a layout change
  await openFolder(view.mode, view.path);
}

async function enterPreview(fresh) {
  S.hasScan = true;
  show('preview');
  await loadSummary();
  if (fresh) {
    trees.new.reset(); trees.orig.reset();
    view = { mode: 'new', path: '' }; tab = 'lib'; selected = null;
  }
  renderHeader();
  const root = await trees.new.ensureLoaded('');
  trees.new.open.add('');
  if (fresh) for (const k of root.kids) trees.new.open.add(k);
  for (const p of [...trees.new.open]) await trees.new.ensureLoaded(p);
  $('#orig-panel').hidden = !origOpen;
  $('#screen-preview').classList.toggle('with-orig', origOpen);
  if (origOpen) await trees.orig.ensureLoaded('');
  await openFolder(view.mode, view.path);
}

// Show one folder of either tree: subfolders, then its files a page at a time.
// focus: a file to scroll to and highlight.
async function openFolder(mode, path, focus = null) {
  tab = 'lib';
  view = { mode, path };
  const token = Symbol();
  grid = { mode, path, base: 0, files: [], total: 0, loading: false, token, firstThumbs: true };
  renderHeader();
  const c = $('#content');
  const special = mode === 'new' && path.startsWith('__');
  let node = null;
  if (!special) {
    try { node = await trees[mode].loadChain(path); } catch (e) { c.innerHTML = `<div class="empty">${esc(errMsg(e))}</div>`; return; }
    if (grid.token !== token) return;
    if (!node) return openFolder(mode === 'orig' ? 'orig' : 'new', mode === 'orig' ? (summary.roots[0] || '') : '');
  }
  renderTrees();
  c.innerHTML = folderHead(mode, path, node) + `<div class="grid" id="grid"></div>`;
  c.scrollTop = 0;
  if (node) {
    const kids = node.kids || [];
    $('#grid').innerHTML = kids.slice(0, TILE_FOLDERS).map((p) => {
      const k = trees[mode].nodes.get(p);
      return `<div class="tile folder-tile" data-go="${esc(p)}"><span class="ic">📁</span><div><div class="n">${esc(k.name)}</div><div class="d">${filesN(k.n)} · ${human(k.size)}</div></div></div>`;
    }).join('') + (kids.length > TILE_FOLDERS ? `<div class="tile folder-tile"><div class="d">…and ${num(kids.length - TILE_FOLDERS)} more folders in the tree</div></div>` : '');
  }
  if (node && !node.own) { grid.total = 0; return; }
  if (focus) {
    const { index } = await call('position', { mode, path, id: focus.id });
    if (grid.token !== token) return;
    grid.base = Math.floor(index / PAGE) * PAGE;
  }
  $('#grid').insertAdjacentHTML('beforebegin', grid.base ? `<button class="more" id="earlier">Show earlier files</button>` : '');
  $('#grid').insertAdjacentHTML('afterend', `<div class="sentinel" id="sentinel"></div>`);
  await loadPage(grid.base, 'append');
  if (focus) focusTile(focus.id);
  sentinelObserver.disconnect();
  sentinelObserver.observe($('#sentinel'));
}

function folderHead(mode, path, node) {
  const root = summary.dest;
  if (mode === 'new' && path === '__excluded__') return `<div class="crumbs">Left in place</div><div class="sub">${filesN(specials.excluded.n)} you chose not to move · ${human(specials.excluded.size)}</div>`;
  if (mode === 'new' && path === '__leftdups__') return `<div class="crumbs">Duplicates left in place</div><div class="sub">${filesN(specials.leftDups.n)} · ${human(specials.leftDups.size)}. Copies of files that are being moved; they stay where they are.</div>`;
  let head;
  if (mode === 'new') {
    const parts = path ? path.split('/') : [];
    head = `<div class="crumbs"><span class="c" data-go="">${esc(root)}</span>${parts.map((x, i) =>
      `<span class="sep">/</span><span class="c" data-go="${esc(parts.slice(0, i + 1).join('/'))}">${esc(x)}</span>`).join('')}</div>`;
  } else {
    const chain = trees.orig.chain(path).slice(1);
    const rootDir = chain[0] || path;
    const above = rootDir.slice(0, rootDir.length - rootDir.split('/').pop().length);
    head = `<div class="crumbs"><span class="hint">Original · </span>${esc(above)}${chain.map((p, i) =>
      `${i ? '<span class="sep">/</span>' : ''}<span class="c" data-go="${esc(p)}">${esc(p.split('/').pop())}</span>`).join('')}</div>`;
  }
  head += `<div class="sub">${filesN(node.n)} · ${human(node.size)}${node.own && node.kids?.length ? ` · ${filesN(node.own)} directly in this folder` : ''}</div>`;
  if (mode === 'new' && path === '' && !node.n) head += `<div class="note">No photos or videos found in the folders you picked. Try <b>New scan</b> with more folders.</div>`;
  if (mode === 'new' && path === '_duplicates') head += `<div class="note">Exact byte-for-byte copies of files that are kept elsewhere in the library. After moving, you can delete this whole folder to free ${human(node.size)}.</div>`;
  if (mode === 'new' && path === '' && !summary.totals.done && node.n) head += `<div class="note">This is how <code>${esc(root)}</code> will look. Nothing has been moved yet. Click a photo to see where it is now; turn on <b>Original folders</b> to see it in the old folder structure. Use <b>Source folders</b> to skip folders that aren't yours (game or app images). When it looks right, press <b>Move files</b>.</div>`;
  const guessed = summary.dateSources.find((d) => d.date_source === 'file-modified');
  if (mode === 'new' && path === '' && guessed) head += `<div class="note warn">${filesN(guessed.n)} have no date inside them, so they are sorted by when the file was last changed. That can be wrong for copied files. They are tagged <b>date guessed</b>.</div>`;
  if (mode === 'orig' && path && !locked()) head += `<div class="row" style="margin:-6px 0 14px"><button data-src-excl="1" data-dir="${esc(path)}">Leave this folder in place</button><button data-src-excl="0" data-dir="${esc(path)}" class="ghost">Include it again</button></div>`;
  return head;
}

async function loadPage(offset, where) {
  if (!grid || grid.loading) return;
  const g = grid;
  g.loading = true;
  try {
    const r = await call('folder', { mode: g.mode, path: g.path, offset, limit: PAGE });
    if (grid !== g) return;
    g.total = r.total;
    const html = r.files.map((f) => tile(f)).join('');
    if (where === 'prepend') {
      const c = $('#content'), before = c.scrollHeight;
      g.files.unshift(...r.files); g.base = offset;
      const firstFile = $('#grid .tile[data-id]');
      if (firstFile) firstFile.insertAdjacentHTML('beforebegin', html); else $('#grid').insertAdjacentHTML('beforeend', html);
      c.scrollTop += c.scrollHeight - before;
      if (!g.base) $('#earlier')?.remove();
    } else {
      g.files.push(...r.files);
      $('#grid').insertAdjacentHTML('beforeend', html);
    }
    for (const f of r.files) thumbObserver.observe(document.querySelector(`.tile[data-id="${f.id}"] .img`));
    const s = $('#sentinel');
    if (s) s.textContent = g.base + g.files.length < g.total ? 'Loading more…' : (g.total > PAGE ? `All ${filesN(g.total)} shown` : '');
    markSelected();
  } finally { g.loading = false; }
  // If the page didn't fill the screen, the sentinel is still visible: load on.
  requestAnimationFrame(() => {
    const s = $('#sentinel');
    if (s && grid === g && g.base + g.files.length < g.total && s.getBoundingClientRect().top < window.innerHeight + 200) loadPage(g.base + g.files.length, 'append');
  });
}

const sentinelObserver = new IntersectionObserver((entries) => {
  if (!grid || !entries.some((e) => e.isIntersecting)) return;
  if (grid.base + grid.files.length < grid.total) loadPage(grid.base + grid.files.length, 'append');
}, { root: $('#content'), rootMargin: '400px' });

// Thumbnails for tiles near the screen only, asked for in small batches.
let thumbWanted = new Set(), thumbTimer = null;
const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    thumbObserver.unobserve(e.target);
    thumbWanted.add(+e.target.dataset.id);
  }
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(flushThumbs, 60);
}, { root: $('#content'), rootMargin: '300px' });

async function flushThumbs() {
  if (!thumbWanted.size || !grid) return;
  const ids = [...thumbWanted]; thumbWanted = new Set();
  const reset = grid.firstThumbs; grid.firstThumbs = false;
  const { ready } = await call('thumbs', { ids, reset });
  for (const [id, p] of Object.entries(ready)) setThumb(+id, p);
}
function setThumb(id, path) {
  const box = document.querySelector(`.img[data-id="${id}"]`);
  if (!box || box.dataset.done) return;
  box.dataset.done = '1';
  if (path) box.innerHTML = `<img src="${esc(tiny.fileURL(path))}" alt="" decoding="async">`;
  else box.textContent = box.dataset.ext;
}
tiny.api.on('thumb', (ev) => setThumb(ev.id, ev.path));

function tile(f) {
  const b = [];
  if (f.kind === 'Videos') b.push(`<span class="badge">▶ video</span>`);
  if (f.action === 'duplicate') b.push(`<span class="badge warn">duplicate</span>`);
  if (f.date_source === 'file-modified') b.push(`<span class="badge warn" title="No date inside the file; sorted by when it was last changed">date guessed</span>`);
  if (f.excluded) b.push(`<span class="badge">left in place</span>`);
  if (f.status === 'error') b.push(`<span class="badge bad" title="${esc(f.error)}">error</span>`);
  if (f.status === 'done') b.push(`<span class="badge ok">moved</span>`);
  const ext = (f.name.split('.').pop() || '').toUpperCase();
  const sub = grid.mode === 'orig' && f.dst_dir ? `→ ${esc(f.dst_dir)}` : `${esc(f.date.slice(0, 10))} · ${human(f.size)}`;
  return `<div class="tile${f.excluded ? ' excl' : ''}" data-id="${f.id}" title="Click to find it in both trees, double-click to open">
    <div class="img" data-id="${f.id}" data-ext="${esc(ext)}"></div>
    <div class="badges">${b.join('')}</div>
    <div class="cap"><div class="n" title="${esc(f.name)}">${esc(f.name)}</div><div class="d">${sub}</div></div></div>`;
}

function markSelected() {
  document.querySelectorAll('.tile.sel').forEach((t) => t.classList.remove('sel'));
  if (selected) document.querySelector(`.tile[data-id="${selected.id}"]`)?.classList.add('sel');
}
function focusTile(id) {
  const t = document.querySelector(`.tile[data-id="${id}"]`);
  if (!t) return;
  t.scrollIntoView({ block: 'center' });
  t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash');
}

// Click: pick the file and show where it is in both trees. Double-click: open it.
async function selectFile(f) {
  selected = f;
  markSelected();
  const jobs = [];
  if (f.dst_dir) jobs.push(trees.new.reveal(f.dst_dir, f));
  else { trees.new.file = null; trees.new.render(); }
  if (origOpen) jobs.push(trees.orig.reveal(f.src_dir, f));
  await Promise.all(jobs);
}

let clickTimer = null;
$('#content').addEventListener('click', (e) => {
  const g = e.target.closest('[data-go]'); if (g) { openFolder(grid?.mode || view.mode, g.dataset.go); return; }
  if (e.target.id === 'earlier' && grid) { loadPage(Math.max(0, grid.base - PAGE), 'prepend'); return; }
  const ex = e.target.closest('[data-src-excl]');
  if (ex) { toggleSource(ex.dataset.dir, ex.dataset.srcExcl === '1'); return; }
  const t = e.target.closest('.tile[data-id]');
  if (t) {
    const f = grid.files.find((x) => x.id === +t.dataset.id);
    if (!f) return;
    if (e.detail === 2) { clearTimeout(clickTimer); showLb(grid.files.indexOf(f)); return; }
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => selectFile(f), 220);
  }
});
$('#content').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && selected && grid) showLb(grid.files.findIndex((x) => x.id === selected.id));
});

// Jump to a file in the other structure.
async function showIn(mode, f) {
  closeLb();
  if (mode === 'orig' && !origOpen) await setOrigOpen(true);
  selected = f;
  await openFolder(mode, mode === 'orig' ? f.src_dir : f.dst_dir, f);
  await selectFile(f);
}

// ------------------------------------------------------------------ photo viewer

function showLb(i) {
  const files = grid?.files || [];
  lbIndex = i; const f = files[i]; if (!f) return;
  $('#lb').hidden = false;
  const url = esc(tiny.fileURL(f.current));
  $('#stage').innerHTML = (f.kind === 'Videos'
    ? `<video src="${url}" controls autoplay muted></video>`
    : `<img src="${url}" alt="">`) +
    `<button class="arrow prev" data-nav="-1">‹</button><button class="arrow next" data-nav="1">›</button>`;
  const moved = f.status === 'done';
  $('#info').innerHTML = `<button class="close" data-close>✕</button><h2>${esc(f.name)}</h2><dl>
    <dt>${moved ? 'Was at' : 'Currently at'}</dt><dd><code>${esc(f.src)}</code></dd>
    ${f.dst ? `<dt>${moved ? 'Moved to' : 'Will move to'}</dt><dd><code>${esc(f.dst)}</code></dd>` : `<dt>Plan</dt><dd>Stays where it is</dd>`}
    ${f.action === 'duplicate' ? `<dt>Duplicate of</dt><dd>${f.dup_of_src ? `<code>${esc(f.dup_of_src)}</code>` : 'a file already in the library'}</dd>` : ''}
    <dt>Date</dt><dd>${esc(f.date)}<br><span style="color:var(--faint)">from ${esc(DATE_LABEL[f.date_source] || f.date_source)}</span></dd>
    <dt>Size</dt><dd>${human(f.size)}${f.width ? ` · ${f.width}×${f.height}` : ''}</dd>
    ${f.topic ? `<dt>Topic</dt><dd>${esc(f.topic)}</dd>` : ''}
    ${f.error ? `<dt>Error</dt><dd style="color:var(--bad)">${esc(f.error)}</dd>` : ''}
    </dl><div class="btns">
      <button class="primary" data-open>Open original</button>
      <button data-reveal>Show in file manager</button>
      ${grid.mode === 'new' ? `<button data-showin="orig">Show in original folders</button>` : ''}
      ${grid.mode === 'orig' && f.dst_dir ? `<button data-showin="new">Show in new library</button>` : ''}
      ${moved || locked() ? '' : `<button data-excl>${f.excluded ? 'Move it after all' : 'Leave this file in place'}</button>`}
    </div>`;
}
function closeLb() { $('#lb').hidden = true; $('#stage').innerHTML = ''; lbIndex = -1; }
$('#lb').addEventListener('click', async (e) => {
  if (e.target.closest('[data-close]') || e.target.id === 'stage') return closeLb();
  const files = grid?.files || [];
  const nav = e.target.closest('[data-nav]'); if (nav) return showLb(Math.max(0, Math.min(files.length - 1, lbIndex + +nav.dataset.nav)));
  const f = files[lbIndex]; if (!f) return;
  try {
    if (e.target.closest('[data-open]')) await tiny.app.shell.open(native(f.current));
    if (e.target.closest('[data-reveal]')) await tiny.app.shell.reveal(native(f.current));
  } catch (err) { toast(errMsg(err)); }
  const si = e.target.closest('[data-showin]');
  if (si) return showIn(si.dataset.showin, f);
  if (e.target.closest('[data-excl]')) {
    try {
      await call('exclude', { ids: [f.id], excluded: !f.excluded });
      toast(f.excluded ? 'Will be moved' : 'Will be left in place');
      closeLb(); await refresh();
    } catch (err) { toast(errMsg(err)); }
  }
});
document.addEventListener('keydown', (e) => {
  if (lbIndex < 0) return;
  const files = grid?.files || [];
  if (e.key === 'Escape') closeLb();
  if (e.key === 'ArrowRight') showLb(Math.min(files.length - 1, lbIndex + 1));
  if (e.key === 'ArrowLeft') showLb(Math.max(0, lbIndex - 1));
});

// ------------------------------------------------------------------ source folders

let sources = [], srcFilter = '';
async function showSources() {
  tab = 'src'; grid = null; renderHeader(); renderTrees();
  sources = await call('sources');
  renderSources();
}
function renderSources() {
  const q = srcFilter.toLowerCase();
  const rows = sources.filter((s) => !q || s.src_dir.toLowerCase().includes(q)).slice(0, 300);
  const keepFocus = document.activeElement?.id === 'srcq';
  $('#content').innerHTML = `<div class="crumbs">Source folders</div>
    <div class="sub">The ${num(sources.length)}${sources.length >= 5000 ? '+' : ''} folders where photos and videos were found, busiest first${rows.length < sources.length ? ` (showing ${num(rows.length)}; filter to find others)` : ''}. Leave a folder in place to skip it and everything inside it, e.g. game or app images.</div>
    <input type="search" id="srcq" placeholder="Filter folders…" value="${esc(srcFilter)}">
    <table><thead><tr><th>Folder</th><th class="num">Files</th><th class="num">Size</th><th class="num">Duplicates</th><th></th></tr></thead><tbody>
    ${rows.map((s) => { const ex = s.excluded === s.n; return `<tr class="${ex ? 'excl' : ''}"><td><code>${esc(s.src_dir)}</code></td><td class="num">${num(s.n)}</td><td class="num">${human(s.size)}</td><td class="num">${num(s.dups)}</td>
      <td>${locked() ? '' : `<button data-src-excl="${ex ? 0 : 1}" data-dir="${esc(s.src_dir)}">${ex ? 'Include' : 'Leave in place'}</button>`}</td></tr>`; }).join('')}
    </tbody></table>`;
  const inp = $('#srcq');
  let t = null;
  inp.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { srcFilter = inp.value; renderSources(); }, 150); });
  if (keepFocus) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
}
async function toggleSource(dir, excluded) {
  try {
    await call('exclude', { src_dir: dir, excluded });
    toast(excluded ? 'Leaving that folder (and its subfolders) in place' : 'Folder included again');
    await refresh();
  } catch (e) { toast(errMsg(e)); }
}

// ------------------------------------------------------------------ start

(async () => {
  S = await call('state');
  origOpen = !!(await tiny.store.get('origOpen'));
  await loadSetup();
  renderAi().then(renderSetup);
  if (!S.python) $('#setup-error').textContent = IS_WIN
    ? 'MediaSort needs Python 3 with Pillow. Install Python from python.org (tick "Add to PATH"), then run: py -m pip install pillow'
    : 'MediaSort needs Python 3 with Pillow installed (e.g. sudo pacman -S python-pillow or sudo apt install python3-pil).';
  if (S.hasScan) await enterPreview(true);
  else { show('setup'); renderHeader(); }
})().catch((e) => { document.body.insertAdjacentHTML('beforeend', `<pre style="color:#f47067;padding:20px">${esc(errMsg(e))}</pre>`); });
