// MediaSort backend: runs the Python engine (resources/mediasort.py), streams its
// progress to the window, and answers the preview's questions straight from the
// scan database. Lists are always handed out a piece at a time (one tree level,
// one page of files) so huge scans never block the window.
import { Database } from 'tjs:sqlite';

const dec = new TextDecoder();
let P = null;          // paths, see setup()
let APP = null;        // the app object, for spawnHidden
let WIN = false;       // running on Windows
let job = null;        // the one long task at a time: { kind, proc, last, cancelled }
let _db = null;

// The AI libraries go in a private Python environment inside the app's data
// folder, so the system Python is never changed. It sees the system packages
// (Pillow, and PyTorch if installed) so only the missing parts are downloaded.
// MEDIASORT_AI_* let the tests install something tiny instead.
const AI_PACKAGES = (tjs.env.MEDIASORT_AI_PACKAGES || 'open_clip_torch').split(/\s+/).filter(Boolean);
const AI_CHECK = tjs.env.MEDIASORT_AI_CHECK || 'import open_clip, torch';
const AI_PREFETCH = tjs.env.MEDIASORT_AI_PREFETCH ?? "import open_clip; open_clip.create_model_and_transforms('ViT-B-32', pretrained='laion2b_s34b_b79k')";

async function setup(app) {
  if (P) return P;
  APP = app;
  WIN = !!app.system?.isWindows?.();
  const paths = await app.paths();
  P = {
    engine: (paths.resources || tjs.cwd + '/resources') + '/mediasort.py',
    db: paths.data + '/mediasort.db',
    thumbs: paths.cache + '/thumbs',
    aiEnv: paths.data + '/ai-env',
    home: paths.home.replace(/\\/g, '/'),
    python: ['python3'],   // argv prefix that starts Python
  };
  await pickPython();
  return P;
}

async function exists(path) {
  try { await tjs.stat(path); return true; } catch { return false; }
}
// Start a program; on Windows without flashing a console window.
function spawn(argv, opts) {
  return WIN && APP?.spawnHidden ? APP.spawnHidden(argv, opts) : tjs.spawn(argv, opts);
}
const venvPython = () => P.aiEnv + (WIN ? '/Scripts/python.exe' : '/bin/python');

// The private AI environment's Python if it exists, else the system's. On Windows
// "python3" is often only a Microsoft Store shortcut, so try the py launcher first.
let systemPython = null;
async function findSystemPython() {
  if (systemPython) return systemPython;
  const tries = WIN ? [['py', '-3'], ['python'], ['python3']] : [['python3'], ['python']];
  for (const t of tries) if (await pythonCan('import sys; assert sys.version_info >= (3, 9)', t)) return (systemPython = t);
  return (systemPython = tries[0]);
}
async function pickPython() {
  P.python = (await exists(venvPython())) ? [venvPython()] : await findSystemPython();
}
async function pythonCan(code, python = P.python) {
  try {
    const p = spawn([...python, '-c', code], { stdout: 'ignore', stderr: 'ignore' });
    return (await p.wait()).exit_status === 0;
  } catch { return false; }
}

// ------------------------------------------------------------------ database

function db() {
  if (!_db) {
    _db = new Database(P.db);
    _db.exec('PRAGMA busy_timeout = 5000');
  }
  return _db;
}
function closeDb() {
  if (_db) { try { _db.close(); } catch {} _db = null; }
}
function all(sql, ...args) {
  const st = db().prepare(sql);
  try { return st.all(...args); } finally { st.finalize(); }
}
function run(sql, ...args) {
  const st = db().prepare(sql);
  try { st.run(...args); } finally { st.finalize(); }
}
const one = (sql, ...args) => all(sql, ...args)[0];
const meta = (key, dflt = null) => one('SELECT value FROM meta WHERE key=?', key)?.value ?? dflt;

// ------------------------------------------------------------------ processes

// Run a program and hand each stdout line to onLine. Resolves { status, errText }.
function runLines(argv, onLine, keep) {
  const proc = spawn(argv, { stdout: 'pipe', stderr: 'pipe' });
  if (keep) keep(proc);
  let errText = '';
  const errDone = (async () => {
    const r = proc.stderr.getReader();
    for (;;) { const { value, done } = await r.read(); if (done) break; errText += dec.decode(value, { stream: true }); }
  })();
  return (async () => {
    const reader = proc.stdout.getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim()) onLine(line);
      }
    }
    if (buf.trim()) onLine(buf);
    const status = await proc.wait();
    await errDone;
    return { status, errText };
  })();
}

// Run the engine: onEvent gets each JSON event. Resolves { ok, error, done }.
async function runEngine(args, onEvent = () => {}, keep) {
  let error = null, done = null;
  const { status, errText } = await runLines(
    [...P.python, '-u', P.engine, '--json', args[0], '--db', P.db, ...args.slice(1)],
    (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.event === 'error') error = ev.msg;
      else if (ev.event === 'done') done = ev;
      else onEvent(ev);
    }, keep);
  if (!error && status.exit_status !== 0) {
    error = status.term_signal ? 'Stopped.' : (errText.trim().split('\n').pop() || `The engine stopped (code ${status.exit_status}).`);
  }
  return { ok: !error && !!done, error, done };
}

// One long task at a time, with progress pushed to the window.
function startJob(app, kind, work) {
  if (job) throw new Error('Something is already running.');
  closeDb();  // a scan replaces the database file
  job = { kind, proc: null, last: null, cancelled: false };
  const mine = job;
  const report = (ev) => { mine.last = ev; app.push('job', { kind, ...ev }); };
  report({ phase: 'Starting…' });
  work(mine, report).catch((e) => ({ ok: false, error: String(e?.message || e) })).then((res) => {
    job = null;
    closeDb();
    app.push('job-end', { kind, ...res, cancelled: mine.cancelled });
  });
  return { started: true };
}

function engineJob(app, kind, args) {
  return startJob(app, kind, (mine, report) => runEngine(args, (ev) => {
    if (ev.event === 'progress') report(ev);
  }, (p) => { mine.proc = p; }));
}

// ------------------------------------------------------------------ summary

function summary() {
  const t = one(`SELECT count(*) n, coalesce(sum(size),0) size,
      coalesce(sum(action='move' AND NOT excluded),0) keep,
      coalesce(sum(action='duplicate' AND NOT excluded),0) dups,
      coalesce(sum(CASE WHEN action='duplicate' AND NOT excluded THEN size END),0) dup_size,
      coalesce(sum(excluded),0) excluded, coalesce(sum(status='done'),0) done,
      coalesce(sum(status='error'),0) errors, count(DISTINCT src_dir) source_folders,
      coalesce(sum(CASE WHEN dst IS NOT NULL AND status!='done' THEN 1 END),0) to_move,
      coalesce(sum(CASE WHEN dst IS NOT NULL AND status!='done' THEN size END),0) to_move_size
    FROM files`);
  return {
    dest: meta('dest'),
    roots: JSON.parse(meta('roots', '[]')),
    scannedAt: meta('scanned_at'),
    skipped: JSON.parse(meta('skipped', '{}')),
    layout: meta('layout', 'month'),
    duplicates: meta('duplicates', 'move'),
    topics: !!meta('topics'),
    camera: !!meta('camera'),
    appliedMode: meta('applied_mode'),
    totals: t,
    kinds: all(`SELECT kind, count(*) n FROM files WHERE action='move' AND NOT excluded GROUP BY kind`),
    dateSources: all(`SELECT date_source, count(*) n FROM files WHERE NOT excluded GROUP BY 1 ORDER BY 2 DESC`),
  };
}

async function haveScan() {
  if (!(await exists(P.db))) return false;
  try { return !!meta('dest'); } catch { return false; }
}

// ------------------------------------------------------------------ trees

// mode 'new': the planned library (dst_dir, relative to the library folder; '' = top)
// mode 'orig': where files are now (src_dir, absolute; '' = the scanned folders)
const DIR_COL = { new: 'dst_dir', orig: 'src_dir' };
const LAYOUTS = ['month', 'year', 'day', 'topic', 'month-topic', 'topic-year', 'camera-year'];

function treeChildren(mode, path) {
  const col = DIR_COL[mode];
  if (!col) throw new Error('unknown tree');
  if (mode === 'orig' && path === '') {
    const roots = JSON.parse(meta('roots', '[]'));
    return {
      own: { n: 0, size: 0 },
      children: roots.map((r) => {
        const c = one(`SELECT count(*) n, coalesce(sum(size),0) size FROM files
                       WHERE src_dir = ? OR (src_dir >= ? AND src_dir < ?)`, r, r + '/', r + '0');
        return { name: r, path: r, n: c.n, size: c.size, hasKids: true };
      }),
    };
  }
  // Rows in this folder's subtree: prefix/... ('0' sorts right after '/').
  let where, args, prefix;
  if (path === '') { where = `${col} IS NOT NULL AND ${col} != ''`; args = []; prefix = ''; }
  else { prefix = path + '/'; where = `${col} >= ? AND ${col} < ?`; args = [prefix, path + '0']; }
  const children = all(`
    SELECT CASE WHEN instr(r, '/') > 0 THEN substr(r, 1, instr(r, '/') - 1) ELSE r END AS name,
           count(*) n, sum(size) size, max(instr(r, '/') > 0) hasKids
    FROM (SELECT substr(${col}, length(?) + 1) AS r, size FROM files WHERE ${where})
    GROUP BY name ORDER BY name`, prefix, ...args);
  for (const c of children) { c.path = prefix + c.name; c.hasKids = !!c.hasKids; }
  const own = one(`SELECT count(*) n, coalesce(sum(size),0) size FROM files WHERE ${col} = ?`, path);
  return { own, children };
}

// Files of one folder, one page at a time. The special lists ('__excluded__',
// '__leftdups__') belong to the new tree.
function folderWhere(mode, path) {
  if (mode === 'new' && path === '__excluded__') return { where: 'f.excluded', args: [], order: ['f.src_dir', 'f.name', 'f.id'] };
  if (mode === 'new' && path === '__leftdups__') return { where: "f.action='duplicate' AND f.dst IS NULL AND NOT f.excluded", args: [], order: ['f.src_dir', 'f.name', 'f.id'] };
  if (mode === 'orig') return { where: 'f.src_dir=?', args: [path], order: ['f.name', 'f.id'] };
  return { where: 'f.dst_dir=?', args: [path], order: ['f.date', 'f.name', 'f.id'] };
}

// ------------------------------------------------------------------ thumbnails

// One queue for the whole app: the window asks for what is on screen; a new
// folder resets the queue so the old folder's thumbnails stop being made.
const thumbQueue = [];
let thumbProc = null, thumbRunning = false;
async function pumpThumbs(app) {
  if (thumbRunning) return;
  thumbRunning = true;
  try {
    while (thumbQueue.length) {
      const batch = thumbQueue.splice(0, 24);
      await runEngine(['thumbs', '--cache', P.thumbs, '--ids', batch.join(',')], (ev) => {
        if (ev.event === 'thumb') app.push('thumb', ev);
      }, (p) => { thumbProc = p; });
      thumbProc = null;
    }
  } finally { thumbRunning = false; }
}

// ------------------------------------------------------------------ api

export const api = {
  async state(_, app) {
    await setup(app);
    const scan = await haveScan();
    return {
      home: P.home,
      hasScan: scan,
      summary: scan ? summary() : null,
      job: job ? { kind: job.kind, ...(job.last || {}) } : null,
      python: await pythonCan('import PIL'),
    };
  },

  async aiStatus(_, app) {
    await setup(app);
    return { installed: await pythonCan(AI_CHECK), privateEnv: await exists(venvPython()), env: P.aiEnv };
  },

  async installAi(_, app) {
    await setup(app);
    return startJob(app, 'install', async (mine, report) => {
      const keep = (p) => { mine.proc = p; };
      const step = async (phase, argv) => {
        report({ phase });
        let lines = 0;
        const { status, errText } = await runLines(argv, (line) => {
          lines++;
          // pip prints "Collecting x", "Downloading x (12 MB)", "Installing collected packages: …"
          report({ phase, detail: line.trim().slice(0, 200), done: lines });
        }, keep);
        if (mine.cancelled) throw new Error('Stopped.');
        if (status.exit_status !== 0) {
          const last = errText.trim().split('\n').filter((l) => !/^\s*(\[notice\]|WARNING)/.test(l)).pop();
          throw new Error(`${phase} failed: ${last || 'exit ' + status.exit_status}`);
        }
      };
      const py = venvPython();
      if (!(await exists(py))) await step('Creating a private Python environment', [...(await findSystemPython()), '-m', 'venv', '--system-site-packages', P.aiEnv]);
      await step('Downloading AI libraries', [py, '-m', 'pip', 'install', '--progress-bar', 'off', '--disable-pip-version-check', ...AI_PACKAGES]);
      await pickPython();
      if (AI_PREFETCH) await step('Downloading the AI model (about 600 MB)', [py, '-u', '-c', AI_PREFETCH]);
      if (!(await pythonCan(AI_CHECK))) throw new Error('The libraries installed, but Python still cannot load them.');
      return { ok: true, done: {} };
    });
  },

  async removeAi(_, app) {
    await setup(app);
    if (job) throw new Error('Wait for the current task to finish.');
    await tjs.remove(P.aiEnv);
    await pickPython();
    return true;
  },

  async summary(_, app) { await setup(app); return summary(); },

  async specials(_, app) {
    await setup(app);
    return {
      excluded: one(`SELECT count(*) n, coalesce(sum(size),0) size FROM files WHERE excluded`),
      leftDups: one(`SELECT count(*) n, coalesce(sum(size),0) size FROM files
                     WHERE action='duplicate' AND dst IS NULL AND NOT excluded`),
    };
  },

  async treeChildren({ mode, path = '' }, app) {
    await setup(app);
    return treeChildren(mode, path);
  },

  async folder({ mode = 'new', path, offset = 0, limit = 200 }, app) {
    await setup(app);
    const { where, args, order } = folderWhere(mode, path);
    const total = one(`SELECT count(*) n FROM files f WHERE ${where}`, ...args).n;
    const files = all(`SELECT f.id, f.name, f.src, f.src_dir, f.dst, f.dst_dir, f.kind, f.size, f.width, f.height,
        f.date, f.date_source, f.topic, f.action, f.excluded, f.status, f.error, k.src AS dup_of_src
      FROM files f LEFT JOIN files k ON k.id = f.dup_of
      WHERE ${where} ORDER BY ${order.join(', ')} LIMIT ? OFFSET ?`, ...args, Math.min(limit, 500), offset);
    const moved = meta('applied_mode') === 'move';
    for (const f of files) f.current = f.status === 'done' && moved ? f.dst : f.src;
    return { total, offset, files };
  },

  // Where a file sits in a folder's list, so the window can load just that page.
  async position({ mode, path, id }, app) {
    await setup(app);
    const { where, args, order } = folderWhere(mode, path);
    const f = one(`SELECT ${order.map((c) => c.replace('f.', '')).join(', ')} FROM files WHERE id=?`, id);
    if (!f) return { index: 0 };
    // rows that sort before it: (a<x) OR (a=x AND b<y) OR …
    const vals = order.map((c) => f[c.replace('f.', '')]);
    const parts = [], pargs = [];
    for (let i = 0; i < order.length; i++) {
      parts.push('(' + order.slice(0, i).map((c) => `${c} = ?`).concat(`${order[i]} < ?`).join(' AND ') + ')');
      pargs.push(...vals.slice(0, i), vals[i]);
    }
    return { index: one(`SELECT count(*) n FROM files f WHERE ${where} AND (${parts.join(' OR ')})`, ...args, ...pargs).n };
  },

  async sources(_, app) {
    await setup(app);
    return all(`SELECT src_dir, count(*) n, sum(size) size, sum(excluded) excluded,
      sum(action='duplicate') dups FROM files GROUP BY src_dir ORDER BY n DESC LIMIT 5000`);
  },

  async exclude({ ids, src_dir, excluded }, app) {
    await setup(app);
    if (job) throw new Error('Wait for the current task to finish.');
    const flag = excluded ? 1 : 0;
    if (ids) {
      const st = db().prepare(`UPDATE files SET excluded=? WHERE id=? AND status!='done'`);
      try { db().transaction(() => { for (const id of ids) st.run(flag, id); })(); } finally { st.finalize(); }
    } else if (src_dir) {
      run(`UPDATE files SET excluded=? WHERE status!='done' AND (src_dir=? OR (src_dir >= ? AND src_dir < ?))`,
          flag, src_dir, src_dir + '/', src_dir + '0');
    }
    const r = await runEngine(['replan']);
    if (!r.ok) throw new Error(r.error);
    return true;
  },

  async settings({ layout, duplicates, dest }, app) {
    await setup(app);
    if (job) throw new Error('Wait for the current task to finish.');
    const args = ['settings'];
    if (layout) args.push('--layout', layout);
    if (duplicates) args.push('--duplicates', duplicates);
    if (dest) args.push('--dest', dest);
    const r = await runEngine(args);
    if (!r.ok) throw new Error(r.error);
    return summary();
  },

  async scan({ folders, dest, options = {} }, app) {
    await setup(app);
    if (!folders?.length) throw new Error('Add at least one folder to search.');
    if (!dest) throw new Error('Choose where the sorted library should go.');
    const args = ['scan', ...folders, '--dest', dest, '--thumb-cache', P.thumbs,
      '--layout', LAYOUTS.includes(options.layout) ? options.layout : 'month',
      '--duplicates', options.duplicates === 'leave' ? 'leave' : 'move',
      '--min-image-kb', String(options.minImageKb ?? 20),
      '--min-pixels', String(options.minPixels ?? 256)];
    if (options.includeHidden) args.push('--include-hidden');
    if (options.topics) args.push('--topics');
    if (options.force) args.push('--force');
    for (const ex of options.exclude || []) args.push('--exclude', ex);
    thumbQueue.length = 0;  // and stop the one running: Windows can't replace a database in use
    if (thumbProc) { try { thumbProc.kill('SIGTERM'); } catch {} }
    return engineJob(app, 'scan', args);
  },

  async apply({ copy, cleanEmpty }, app) {
    await setup(app);
    const args = ['apply'];
    if (copy) args.push('--copy');
    if (cleanEmpty) args.push('--clean-empty');
    return engineJob(app, 'apply', args);
  },

  async undo(_, app) {
    await setup(app);
    return engineJob(app, 'undo', ['undo']);
  },

  async cancel() {
    if (job?.proc) {
      job.cancelled = true;
      job.proc.kill('SIGINT');  // the engine saves what it finished, then stops
    }
    return true;
  },

  // Thumbnails: ready ones come back at once, the rest arrive as 'thumb' events.
  async thumbs({ ids, reset }, app) {
    await setup(app);
    if (reset) {
      thumbQueue.length = 0;
      if (thumbProc) { try { thumbProc.kill('SIGTERM'); } catch {} }
    }
    const ready = {};
    for (const id of ids) {
      const p = `${P.thumbs}/${id}.jpg`;
      if (await exists(p)) ready[id] = p;
      else if (!thumbQueue.includes(id)) thumbQueue.push(id);
    }
    pumpThumbs(app);
    return { ready };
  },
};

export function init(app) {
  setup(app);
}
