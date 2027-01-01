#!/usr/bin/env python3
"""
MediaSort engine: find every photo and video under some folders, plan how they
would be organized, then move them into one library sorted by date.

Used by the MediaSort app, and usable on its own:

    python3 mediasort.py scan ~ /mnt/olddrive --dest ~/Media   # read-only, builds mediasort.db
    python3 mediasort.py apply                                 # actually move the files
    python3 mediasort.py undo                                  # put everything back

With --json (before the command) it prints one JSON object per line instead
of text, which is how the app follows progress.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

try:
    from PIL import Image, ImageOps
    Image.MAX_IMAGE_PIXELS = None
except ImportError:
    Image = None

try:  # optional: iPhone HEIC photos
    import pillow_heif
    pillow_heif.register_heif_opener()
except ImportError:
    pass

RAW_EXT = {".cr2", ".cr3", ".nef", ".arw", ".dng", ".orf", ".rw2", ".raf", ".srw", ".pef"}
IMAGE_EXT = {
    ".jpg", ".jpeg", ".jpe", ".png", ".gif", ".bmp", ".tif", ".tiff", ".webp",
    ".heic", ".heif", ".avif",
} | RAW_EXT
VIDEO_EXT = {
    ".mp4", ".m4v", ".mov", ".avi", ".mkv", ".wmv", ".flv", ".webm", ".mpg",
    ".mpeg", ".3gp", ".3g2", ".mts", ".m2ts", ".ts", ".vob", ".ogv",
}

# Folders that hold program files, not your media.
SKIP_DIR_NAMES = {
    "node_modules", "site-packages", "dist-packages", "__pycache__", "venv",
    "steamapps", "Steam", "lost+found", "$RECYCLE.BIN", "System Volume Information",
}

SCREENSHOT_RE = re.compile(r"screen[\s_-]?shot|screenshot|scrnshot|screen[\s_-]?capture|^grim|^hyprshot", re.I)
COPY_NAME_RE = re.compile(r"copy|kopie|\(\d+\)$|[-_ ]\d$", re.I)
# 20230514, 2023-05-14, 2023_05_14, optionally followed by a time (IMG_20230514_123456)
FILENAME_DATE_RE = re.compile(
    r"(?<!\d)((?:19|20)\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?:[-_.T ]?\d{6})?(?!\d)"
)
DATE_RANK = {"exif": 0, "video-metadata": 0, "filename": 1, "file-modified": 2}
# Folder layouts. Topic ones need a scan with AI topics; "camera-year" needs a
# scan made by this version (it reads the camera model).
LAYOUTS = ("month", "year", "day", "topic", "month-topic", "topic-year", "camera-year")
TOPIC_LAYOUTS = {"topic", "month-topic", "topic-year"}
LAYOUT_NAMES = {
    "month": "Year › Month", "year": "Year only", "day": "Year › Month › Day",
    "topic": "Year › Topic", "month-topic": "Year › Month › Topic", "topic-year": "Topic › Year",
    "camera-year": "Camera › Year",
}

DEFAULT_TOPICS = [
    "People", "Pets & Animals", "Nature & Landscapes", "City & Buildings",
    "Food & Drink", "Documents & Text", "Art & Drawings", "Vehicles",
    "Events & Parties", "Sports", "Memes",
]
NOW = datetime.now()
# Windows: no console window pops up for ffmpeg/ffprobe. Paths are stored with
# "/" on every system (Windows accepts them), so the app handles one format.
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
posix = lambda p: Path(p).as_posix()
WORKERS = min(16, (os.cpu_count() or 4) * 2)
THUMB_SIZE = 360

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY,
    src TEXT UNIQUE NOT NULL,
    src_dir TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,          -- Photos / Videos / Screenshots
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    width INTEGER, height INTEGER,
    date TEXT NOT NULL,
    date_source TEXT NOT NULL,   -- exif / video-metadata / filename / file-modified
    topic TEXT,
    camera TEXT,                 -- camera / phone model, from EXIF or video tags
    hash TEXT,                   -- only for files that share a size with another
    action TEXT,                 -- move / duplicate
    dup_of INTEGER,              -- id of the copy that is kept (NULL: already in the library)
    excluded INTEGER NOT NULL DEFAULT 0,
    dst TEXT, dst_dir TEXT,      -- dst_dir is relative to the library folder; NULL = stays put
    status TEXT NOT NULL DEFAULT 'planned',  -- planned / done / error
    error TEXT
);
CREATE INDEX IF NOT EXISTS files_dst_dir ON files(dst_dir);
CREATE INDEX IF NOT EXISTS files_src_dir ON files(src_dir);
CREATE INDEX IF NOT EXISTS files_hash ON files(hash);
CREATE TABLE IF NOT EXISTS library_hashes (hash TEXT PRIMARY KEY);
"""

# ---------------------------------------------------------------- output

JSON_MODE = False
_last_progress = 0.0


def emit(event: str, **kw) -> None:
    """One JSON line for the app (only in --json mode)."""
    if JSON_MODE:
        print(json.dumps({"event": event, **kw}), flush=True)


def log(msg: str) -> None:
    if JSON_MODE:
        emit("log", msg=msg)
    else:
        print(msg, file=sys.stderr, flush=True)


def progress(phase: str, done: int | None = None, total: int | None = None, detail: str = "",
             force: bool = False) -> None:
    """Report progress, at most ~8 times a second."""
    global _last_progress
    now = time.monotonic()
    if not force and now - _last_progress < 0.12 and not (total and done == total):
        return
    _last_progress = now
    if JSON_MODE:
        emit("progress", phase=phase, done=done, total=total, detail=detail)
    elif total:
        print(f"\r  {phase}: {done}/{total}   ", end="", file=sys.stderr, flush=True)
        if done == total:
            print(file=sys.stderr)


def connect(db: Path) -> sqlite3.Connection:
    con = sqlite3.connect(db, timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    cols = {r[1] for r in con.execute("PRAGMA table_info(files)")}
    if "camera" not in cols:  # scans made before camera layouts existed
        con.execute("ALTER TABLE files ADD COLUMN camera TEXT")
    return con


def get_meta(con, key, default=None):
    row = con.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def set_meta(con, key, value):
    con.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, value))


# ---------------------------------------------------------------- dates

def plausible(d: datetime | None) -> datetime | None:
    return d if d and d.year >= 1990 and d <= NOW else None


_MAKER_NOISE = re.compile(r"\b(corporation|corp\.?|imaging|co\.?,? ?ltd\.?|company|inc\.?|electronics)\b", re.I)


def camera_name(make, model) -> str | None:
    """'NIKON CORPORATION' + 'NIKON D750' -> 'NIKON D750'; 'Apple' + 'iPhone 12' -> 'Apple iPhone 12'."""
    clean = lambda v: " ".join(_MAKER_NOISE.sub("", str(v or "").replace("\x00", "")).split())
    make, model = clean(make), clean(model)
    if not make and not model:
        return None
    if make and model and not model.lower().startswith(make.split()[0].lower()):
        name = f"{make} {model}"
    else:
        name = model or make
    name = re.sub(r'[/\\:*?"<>|]', "-", name).strip(" .")[:60]
    return name or None


def image_info(path: Path):
    """(date or None, (w, h) or None, camera or None)"""
    if Image is None or path.suffix.lower() in RAW_EXT:
        return None, None, None
    try:
        with Image.open(path) as im:
            dims = im.size
            ex = im.getexif()
            camera = camera_name(ex.get(0x010F), ex.get(0x0110))  # Make, Model
            sub = ex.get_ifd(0x8769)
            raw = sub.get(36867) or sub.get(36868) or ex.get(306)  # DateTimeOriginal / Digitized / DateTime
            if raw:
                raw = str(raw).strip("\x00 ")[:19]
                for fmt in ("%Y:%m:%d %H:%M:%S", "%Y-%m-%d %H:%M:%S"):
                    try:
                        return plausible(datetime.strptime(raw, fmt)), dims, camera
                    except ValueError:
                        pass
            return None, dims, camera
    except Exception:
        return None, None, None


def video_info(path: Path):
    """(date or None, camera or None)"""
    date = camera = None
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_entries",
             "format_tags=creation_time,com.apple.quicktime.creationdate,com.apple.quicktime.make,"
             "com.apple.quicktime.model,com.android.manufacturer,com.android.model,make,model"
             ":stream_tags=creation_time",
             str(path)],
            capture_output=True, text=True, timeout=30, creationflags=NO_WINDOW,
        ).stdout
        data = json.loads(out or "{}")
        fmt = data.get("format", {}).get("tags", {})
        tags = [fmt] + [s.get("tags", {}) for s in data.get("streams", [])]
        for t in tags:
            for key in ("com.apple.quicktime.creationdate", "creation_time"):
                if t.get(key) and not date:
                    d = datetime.fromisoformat(t[key].replace("Z", "+00:00")).replace(tzinfo=None)
                    date = plausible(d)
        pick = lambda *keys: next((fmt[k] for k in keys if fmt.get(k)), None)
        camera = camera_name(pick("com.apple.quicktime.make", "com.android.manufacturer", "make"),
                             pick("com.apple.quicktime.model", "com.android.model", "model"))
    except Exception:
        pass
    return date, camera


def filename_date(name: str):
    m = FILENAME_DATE_RE.search(name)
    if m:
        try:
            return plausible(datetime(int(m[1]), int(m[2]), int(m[3])))
        except ValueError:
            pass
    return None


# ---------------------------------------------------------------- scanning

def walk(roots: list[Path], dest: Path, args) -> list[Path]:
    excludes = {Path(e).expanduser().resolve() for e in args.exclude}
    found: list[Path] = []
    for root in roots:
        for dirpath, dirnames, filenames in os.walk(root):
            here = Path(dirpath)
            keep = []
            for d in dirnames:
                p = here / d
                if (d.startswith(".") and not args.include_hidden) or d in SKIP_DIR_NAMES or p.is_symlink():
                    continue
                rp = p.resolve()
                if rp == dest or rp in excludes:
                    continue
                keep.append(d)
            dirnames[:] = keep
            for f in filenames:
                ext = os.path.splitext(f)[1].lower()
                if (ext in IMAGE_EXT or ext in VIDEO_EXT) and not f.startswith("."):
                    p = here / f
                    if not p.is_symlink():
                        found.append(p)
            progress("Finding photos and videos", len(found), None, dirpath)
    progress("Finding photos and videos", len(found), None, "", force=True)
    return found


def probe(p: Path, args):
    """Read one file's date and size. Returns a row dict, or a reason string to skip it."""
    try:
        st = p.stat()
    except OSError:
        return "unreadable"
    ext = p.suffix.lower()
    is_video = ext in VIDEO_EXT
    if st.st_size < (args.min_video_kb if is_video else args.min_image_kb) * 1024:
        return "too small (icons, thumbnails)"
    dims = None
    if is_video:
        date, camera = video_info(p)
        source = "video-metadata"
    else:
        date, dims, camera = image_info(p)
        source = "exif"
        if dims and min(dims) < args.min_pixels:
            return "too small (icons, thumbnails)"
    if not date:
        date, source = filename_date(p.name), "filename"
    if not date:
        date, source = datetime.fromtimestamp(st.st_mtime), "file-modified"
    kind = "Screenshots" if SCREENSHOT_RE.search(p.name) else ("Videos" if is_video else "Photos")
    return {
        "src": posix(p), "src_dir": posix(p.parent), "name": p.name, "kind": kind,
        "size": st.st_size, "mtime": st.st_mtime,
        "width": dims[0] if dims else None, "height": dims[1] if dims else None,
        "date": date.isoformat(sep=" ", timespec="seconds"), "date_source": source,
        "camera": camera,
    }


def quick_hash(path: str, size: int) -> str:
    """First and last 64 KB: enough to tell almost all different files apart."""
    h = hashlib.blake2b(str(size).encode(), digest_size=16)
    with open(path, "rb") as fh:
        h.update(fh.read(65536))
        if size > 131072:
            fh.seek(-65536, 2)
            h.update(fh.read(65536))
    return h.hexdigest()


def full_hash(path: str) -> str:
    h = hashlib.blake2b(digest_size=20)
    with open(path, "rb") as fh:
        while chunk := fh.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def find_duplicates(rows: list[dict], dest: Path) -> set[str]:
    """Fill row['hash'] for files that have an exact twin. Returns hashes of twins already in the library."""
    library = []
    if dest.exists():
        for dirpath, dirnames, filenames in os.walk(dest):
            dirnames[:] = [d for d in dirnames if d != "_duplicates"]
            for f in filenames:
                p = os.path.join(dirpath, f)
                try:
                    library.append({"src": p, "size": os.path.getsize(p), "lib": True})
                except OSError:
                    pass
    by_size = defaultdict(list)
    for r in rows + library:
        by_size[r["size"]].append(r)
    cands = [r for g in by_size.values() if len(g) > 1 for r in g]
    if not cands:
        return set()

    def safe(fn, *a):
        try:
            return fn(*a)
        except OSError:
            return None

    phase = "Checking for duplicates"
    with ThreadPoolExecutor(WORKERS) as ex:
        quick = []
        for n, q in enumerate(ex.map(lambda r: safe(quick_hash, r["src"], r["size"]), cands), 1):
            quick.append(q)
            progress(phase, n, len(cands))
        by_quick = defaultdict(list)
        for r, q in zip(cands, quick):
            if q:
                by_quick[q].append(r)
        need_full = [r for g in by_quick.values() if len(g) > 1 for r in g]
        fulls = []
        for n, h in enumerate(ex.map(lambda r: safe(full_hash, r["src"]), need_full), 1):
            fulls.append(h)
            progress("Confirming duplicates", n, len(need_full))
    counts = Counter(fulls)
    lib_hashes = set()
    for r, h in zip(need_full, fulls):
        if h and counts[h] > 1:
            r["hash"] = h
            if r.get("lib"):
                lib_hashes.add(h)
    return lib_hashes


def cmd_scan(args) -> None:
    db = args.db
    dest = args.dest.expanduser().resolve()
    roots = [f.expanduser().resolve() for f in args.folders]
    for r in roots:
        if not r.is_dir():
            fail(f"Not a folder: {r}")
    if args.layout in TOPIC_LAYOUTS and not args.topics:
        fail(f"{LAYOUT_NAMES[args.layout]} needs AI topics turned on (--topics).")
    if db.exists():
        con = connect(db)
        done = con.execute("SELECT count(*) FROM files WHERE status='done'").fetchone()[0]
        con.close()
        if done and not args.force:
            fail(f"The last scan's files were already moved ({done}). Start a new scan with --force "
                 "(you will no longer be able to undo the last move).")
    db.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = db.with_name(db.name + ".new")
    for p in (tmp_db, Path(str(tmp_db) + "-wal"), Path(str(tmp_db) + "-shm")):
        p.unlink(missing_ok=True)

    t0 = time.time()
    log(f"Searching {', '.join(map(str, roots))} ...")
    paths = walk(roots, dest, args)
    rows, skipped = [], Counter()
    with ThreadPoolExecutor(WORKERS) as ex:
        for n, res in enumerate(ex.map(lambda p: probe(p, args), paths, chunksize=32), 1):
            if isinstance(res, str):
                skipped[res] += 1
            else:
                rows.append(res)
            progress("Reading dates", n, len(paths))
    lib_hashes = find_duplicates(rows, dest)

    progress("Saving", force=True)
    con = connect(tmp_db)
    with con:
        set_meta(con, "dest", posix(dest))
        set_meta(con, "roots", json.dumps([posix(r) for r in roots]))
        set_meta(con, "scanned_at", datetime.now().isoformat(timespec="seconds"))
        set_meta(con, "skipped", json.dumps(skipped))
        set_meta(con, "topics", "1" if args.topics else "")
        set_meta(con, "layout", args.layout)
        set_meta(con, "camera", "1")
        set_meta(con, "duplicates", args.duplicates)
        set_meta(con, "settings", json.dumps({
            "include_hidden": args.include_hidden, "min_image_kb": args.min_image_kb,
            "min_video_kb": args.min_video_kb, "min_pixels": args.min_pixels, "exclude": args.exclude}))
        con.executemany(
            "INSERT INTO files (src, src_dir, name, kind, size, mtime, width, height, date, date_source, camera, hash) "
            "VALUES (:src, :src_dir, :name, :kind, :size, :mtime, :width, :height, :date, :date_source, :camera, :hash)",
            [{"hash": None, **r} for r in rows],
        )
        con.executemany("INSERT OR IGNORE INTO library_hashes VALUES (?)", [(h,) for h in lib_hashes])
    if args.topics:
        topics = [t.strip() for t in args.topic_list.split(",")] if args.topic_list else DEFAULT_TOPICS
        classify_topics(con, topics, args.topic_threshold)
    replan(con)
    con.close()
    # Swap in the finished scan only now, so a cancelled scan leaves the previous one intact.
    for suffix in ("-wal", "-shm"):
        Path(str(db) + suffix).unlink(missing_ok=True)
    os.replace(tmp_db, db)
    for suffix in ("-wal", "-shm"):
        Path(str(tmp_db) + suffix).unlink(missing_ok=True)
    if args.thumb_cache:
        shutil.rmtree(args.thumb_cache, ignore_errors=True)  # thumbnails are per scan
    con = connect(db)
    emit("done", seconds=round(time.time() - t0, 1), count=len(rows))
    if not JSON_MODE:
        log(f"Scan took {time.time() - t0:.0f}s.")
        print_summary(con)
        print("\nNothing was moved yet. To move the files: python3 mediasort.py apply")


# ---------------------------------------------------------------- planning

def replan(con: sqlite3.Connection) -> None:
    """Work out (again) where every file goes. Run after scanning and whenever exclusions or settings change."""
    dest = Path(get_meta(con, "dest"))
    layout = get_meta(con, "layout", "month")
    dup_mode = get_meta(con, "duplicates", "move")
    rows = [dict(r) for r in con.execute(
        "SELECT id, src, name, kind, date, date_source, topic, camera, hash, excluded, status, dst FROM files")]
    lib_hashes = {r[0] for r in con.execute("SELECT hash FROM library_hashes")}

    for r in rows:
        r["action"], r["dup_of"] = "move", None
    groups = defaultdict(list)
    for r in rows:
        if r["hash"] and not r["excluded"]:
            groups[r["hash"]].append(r)
    for h, g in groups.items():
        if h in lib_hashes:
            for r in g:
                if r["status"] != "done":
                    r["action"] = "duplicate"
            continue
        g.sort(key=lambda r: (r["status"] != "done", DATE_RANK[r["date_source"]],
                              bool(COPY_NAME_RE.search(Path(r["name"]).stem)), len(r["src"]), r["date"]))
        keeper = g[0]
        for r in g[1:]:
            r["action"], r["dup_of"] = "duplicate", keeper["id"]
            r["date"], r["date_source"] = keeper["date"], keeper["date_source"]

    # Names already used in the library folder, so nothing is overwritten.
    taken = set()
    if dest.exists():
        for dirpath, _, filenames in os.walk(dest):
            taken.update(posix(os.path.join(dirpath, f)) for f in filenames)
    taken.update(r["dst"] for r in rows if r["status"] == "done" and r["dst"])

    updates = []
    for r in sorted(rows, key=lambda r: (r["date"], r["src"])):
        if r["status"] == "done":
            updates.append((r["action"], r["dup_of"], r["dst"], posix(Path(r["dst"]).parent.relative_to(dest)), r["id"]))
            continue
        if r["excluded"] or (r["action"] == "duplicate" and dup_mode == "leave"):
            updates.append((r["action"], r["dup_of"], None, None, r["id"]))
            continue
        y, m, d = r["date"][:4], r["date"][5:7], r["date"][8:10]
        topic = r["topic"] or "Other"
        if r["action"] == "duplicate":
            rel = Path("_duplicates") / r["kind"] / y
        elif r["kind"] == "Screenshots":
            rel = Path("Screenshots") / y
        elif layout == "topic":
            rel = Path(r["kind"]) / y / topic
        elif layout == "month-topic":
            rel = Path(r["kind"]) / y / f"{y}-{m}" / topic
        elif layout == "topic-year":
            rel = Path(r["kind"]) / topic / y
        elif layout == "camera-year":
            rel = Path(r["kind"]) / (r["camera"] or "Unknown camera") / y
        elif layout == "day":
            rel = Path(r["kind"]) / y / f"{y}-{m}" / f"{y}-{m}-{d}"
        elif layout == "year":
            rel = Path(r["kind"]) / y
        else:
            rel = Path(r["kind"]) / y / f"{y}-{m}"
        stem, suf = os.path.splitext(r["name"])
        target, n = posix(dest / rel / r["name"]), 1
        while target in taken:
            target = posix(dest / rel / f"{stem}_{n}{suf}")
            n += 1
        taken.add(target)
        updates.append((r["action"], r["dup_of"], target, posix(rel), r["id"]))
    with con:
        con.executemany("UPDATE files SET action=?, dup_of=?, dst=?, dst_dir=? WHERE id=?", updates)


def check_layout(con, layout: str) -> None:
    if layout in TOPIC_LAYOUTS and not get_meta(con, "topics"):
        fail(f"{LAYOUT_NAMES[layout]} needs a scan with AI topics turned on.")
    if layout == "camera-year" and not get_meta(con, "camera"):
        fail("Camera › Year needs a new scan (this scan was made before MediaSort read camera models).")


def cmd_settings(args) -> None:
    """Change how the library is laid out, without scanning again."""
    con = connect(args.db)
    if con.execute("SELECT count(*) FROM files WHERE status='done'").fetchone()[0] and args.dest:
        fail("Files were already moved; the library folder can't change now.")
    with con:
        if args.layout:
            check_layout(con, args.layout)
            set_meta(con, "layout", args.layout)
        if args.duplicates:
            set_meta(con, "duplicates", args.duplicates)
        if args.dest:
            set_meta(con, "dest", posix(args.dest.expanduser().resolve()))
    replan(con)
    emit("done")


def cmd_replan(args) -> None:
    replan(connect(args.db))
    emit("done")


# ---------------------------------------------------------------- thumbnails

def make_thumb(src: str, out: Path) -> bool:
    tmp = out.with_name(out.stem + f".{os.getpid()}.tmp.jpg")
    try:
        if Path(src).suffix.lower() in VIDEO_EXT:
            for seek in (["-ss", "2"], []):
                subprocess.run(["ffmpeg", "-v", "quiet", "-y", *seek, "-i", src, "-frames:v", "1",
                                "-vf", f"scale={THUMB_SIZE}:-2", str(tmp)], timeout=60, creationflags=NO_WINDOW,
                               capture_output=True)
                if tmp.exists() and tmp.stat().st_size:
                    break
        elif Image is not None:
            with Image.open(src) as im:
                im.draft("RGB", (THUMB_SIZE * 2, THUMB_SIZE * 2))
                im = ImageOps.exif_transpose(im)
                im.thumbnail((THUMB_SIZE, THUMB_SIZE))
                im.convert("RGB").save(tmp, "JPEG", quality=80)
        if tmp.exists() and tmp.stat().st_size:
            tmp.replace(out)
            return True
    except Exception:
        pass
    tmp.unlink(missing_ok=True)
    return False


def cmd_thumbs(args) -> None:
    """Make thumbnails for the given file ids (cache/<id>.jpg); one JSON line per file."""
    con = connect(args.db)
    ids = [int(i) for i in args.ids.split(",") if i]
    rows = {r["id"]: r for r in con.execute(
        f"SELECT id, src, dst, status FROM files WHERE id IN ({','.join('?' * len(ids))})", ids)}
    moved = get_meta(con, "applied_mode") == "move"
    args.cache.mkdir(parents=True, exist_ok=True)

    def one(fid):
        r = rows.get(fid)
        if not r:
            return fid, None
        out = args.cache / f"{fid}.jpg"
        if out.exists():
            return fid, str(out)
        src = r["dst"] if r["status"] == "done" and moved else r["src"]
        return fid, (str(out) if make_thumb(src, out) else None)

    with ThreadPoolExecutor(min(8, WORKERS)) as ex:
        for fid, path in ex.map(one, ids):
            emit("thumb", id=fid, path=path)
    emit("done")


# ---------------------------------------------------------------- topics (optional AI)

def classify_topics(con, topics: list[str], threshold: float) -> None:
    try:
        import open_clip
        import torch
    except ImportError:
        fail("AI topics need extra libraries (about 2 GB). Install them with:\n"
             "  pip install --user open_clip_torch")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    progress(f"Loading AI model ({device})", force=True)
    model, _, preprocess = open_clip.create_model_and_transforms("ViT-B-32", pretrained="laion2b_s34b_b79k")
    model = model.to(device).eval()
    tok = open_clip.get_tokenizer("ViT-B-32")
    with torch.no_grad():
        text = model.encode_text(tok([f"a photo of {t.lower()}" for t in topics]).to(device))
        text /= text.norm(dim=-1, keepdim=True)

    todo = [dict(r) for r in con.execute("SELECT id, src, kind FROM files WHERE kind != 'Screenshots'")]
    tmp = Path(tempfile.mkdtemp(prefix="mediasort-"))

    def load(r):  # runs in worker threads: decoding is the slow part
        try:
            src = r["src"]
            if r["kind"] == "Videos":
                frame = tmp / f"{r['id']}.jpg"
                if not make_thumb(src, frame):
                    return None
                src = frame
            with Image.open(src) as im:
                im.draft("RGB", (448, 448))
                out = preprocess(im.convert("RGB"))
            if r["kind"] == "Videos":
                Path(src).unlink(missing_ok=True)
            return out
        except Exception:
            return None

    results = []
    with ThreadPoolExecutor(WORKERS) as ex:
        for start in range(0, len(todo), 256):
            chunk = todo[start:start + 256]
            tensors = list(ex.map(load, chunk))
            ok = [(r, t) for r, t in zip(chunk, tensors) if t is not None]
            results += [("Other", r["id"]) for r, t in zip(chunk, tensors) if t is None]
            if ok:
                with torch.no_grad():
                    feats = model.encode_image(torch.stack([t for _, t in ok]).to(device))
                    feats /= feats.norm(dim=-1, keepdim=True)
                    probs = (100 * feats @ text.T).softmax(dim=-1).cpu()
                for (r, _), pr in zip(ok, probs):
                    best = int(pr.argmax())
                    results.append((topics[best] if float(pr[best]) >= threshold else "Other", r["id"]))
            progress("Sorting into topics (AI)", min(start + 256, len(todo)), len(todo))
    shutil.rmtree(tmp, ignore_errors=True)
    with con:
        con.executemany("UPDATE files SET topic=? WHERE id=?", results)


# ---------------------------------------------------------------- summary / apply / undo

def human(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024:
            return f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} PB"


def print_summary(con) -> None:
    q = lambda sql: con.execute(sql).fetchall()
    total, size = q("SELECT count(*), coalesce(sum(size),0) FROM files")[0]
    print(f"\nFound {total} photos and videos ({human(size)})")
    for kind, n in q("SELECT kind, count(*) FROM files WHERE action='move' AND NOT excluded GROUP BY kind ORDER BY 2 DESC"):
        print(f"  {kind:12} {n}")
    n, s = q("SELECT count(*), coalesce(sum(size),0) FROM files WHERE action='duplicate' AND NOT excluded")[0]
    print(f"  {'Duplicates':12} {n}  ({human(s)} you could free)")
    years = q("SELECT substr(date,1,4), count(*) FROM files WHERE action='move' AND NOT excluded GROUP BY 1")
    print("By year: " + ", ".join(f"{y}: {n}" for y, n in years))
    for why, n in json.loads(get_meta(con, "skipped", "{}")).items():
        print(f"Skipped {n} files: {why}")


def cmd_apply(args) -> None:
    con = connect(args.db)
    replan(con)
    rows = con.execute("SELECT id, src, dst, size FROM files WHERE status!='done' AND dst IS NOT NULL "
                       "ORDER BY id").fetchall()
    if not rows:
        emit("done", moved=0, errors=0)
        log("Nothing left to move.")
        return
    total_size = sum(r["size"] for r in rows)
    dest = Path(get_meta(con, "dest"))
    probe_dir = dest
    while not probe_dir.exists():
        probe_dir = probe_dir.parent
    free = shutil.disk_usage(probe_dir).free
    if args.copy and total_size > free:
        fail(f"Copying needs {human(total_size)} but only {human(free)} is free at {probe_dir}.")
    set_meta(con, "applied_mode", "copy" if args.copy else "move")
    con.commit()
    verb = "Copying" if args.copy else "Moving"
    log(f"{verb} {len(rows)} files into {dest} ...")
    done = errors = 0
    try:
        done, errors = _move_all(con, rows, args.copy, verb)
    finally:
        con.commit()  # even when cancelled: every finished move stays recorded, so undo works
    removed = 0
    if args.clean_empty and not args.copy:
        roots = [Path(r) for r in json.loads(get_meta(con, "roots"))]
        removed = remove_empty_dirs(roots, dest)
    emit("done", moved=done, errors=errors, removed_dirs=removed)
    if not JSON_MODE:
        print(f"{'Copied' if args.copy else 'Moved'} {done} files." + (f" {errors} failed." if errors else ""))
        if removed:
            print(f"Removed {removed} folders left empty.")


def _move_all(con, rows, copy: bool, verb: str) -> tuple[int, int]:
    done = errors = 0
    for n, r in enumerate(rows, 1):
        try:
            if not os.path.exists(r["src"]):
                # Moved by a run that was stopped before it could record it?
                if os.path.exists(r["dst"]) and os.path.getsize(r["dst"]) == r["size"]:
                    con.execute("UPDATE files SET status='done', error=NULL WHERE id=?", (r["id"],))
                    done += 1
                    continue
                raise FileNotFoundError("the original is gone")
            if os.path.exists(r["dst"]):
                raise FileExistsError(f"{r['dst']} already exists")
            os.makedirs(os.path.dirname(r["dst"]), exist_ok=True)
            if copy:
                shutil.copy2(r["src"], r["dst"])
            else:
                shutil.move(r["src"], r["dst"])
            con.execute("UPDATE files SET status='done', error=NULL WHERE id=?", (r["id"],))
            done += 1
        except OSError as e:
            con.execute("UPDATE files SET status='error', error=? WHERE id=?", (str(e), r["id"]))
            errors += 1
        if n % 100 == 0:
            con.commit()  # progress is saved, so an interrupted run resumes where it stopped
        progress(f"{verb} files", n, len(rows), r["src"])
    return done, errors


def remove_empty_dirs(roots: list[Path], dest: Path) -> int:
    removed = 0
    for root in roots:
        for dirpath, _, _ in os.walk(root, topdown=False):
            p = Path(dirpath)
            if p == root or p == dest or dest in p.parents:
                continue
            try:
                p.rmdir()  # only succeeds when empty
                removed += 1
            except OSError:
                pass
    return removed


def cmd_undo(args) -> None:
    con = connect(args.db)
    copied = get_meta(con, "applied_mode") == "copy"
    rows = con.execute("SELECT id, src, dst FROM files WHERE status='done' ORDER BY id DESC").fetchall()
    if not copied:
        # A move that was stopped hard (Cancel on Windows) may have moved a few
        # files without recording them: they are missing at src and sit at dst.
        for r in con.execute("SELECT id, src, dst, size FROM files WHERE status!='done' AND dst IS NOT NULL"):
            if not os.path.exists(r["src"]) and os.path.exists(r["dst"]) and os.path.getsize(r["dst"]) == r["size"]:
                rows.append(r)
    back = errors = 0
    for n, r in enumerate(rows, 1):
        try:
            if copied:
                os.unlink(r["dst"])
            else:
                if os.path.exists(r["src"]):
                    raise FileExistsError(f"something is already at {r['src']}")
                os.makedirs(os.path.dirname(r["src"]), exist_ok=True)
                shutil.move(r["dst"], r["src"])
            con.execute("UPDATE files SET status='planned' WHERE id=?", (r["id"],))
            back += 1
            p = Path(r["dst"]).parent
            while p.exists() and not any(p.iterdir()):
                p.rmdir()
                p = p.parent
        except Exception as e:
            errors += 1
            log(f"Could not put back {r['src']}: {e}")
        if n % 100 == 0:
            con.commit()
        progress("Putting files back", n, len(rows), r["src"])
    con.execute("UPDATE files SET status='planned', error=NULL WHERE status='error'")
    con.execute("DELETE FROM meta WHERE key='applied_mode'")
    con.commit()
    emit("done", restored=back, errors=errors)
    if not JSON_MODE:
        print(f"Put back {back} of {len(rows)} files.")


def fail(msg: str) -> None:
    if JSON_MODE:
        emit("error", msg=msg)
        sys.exit(1)
    sys.exit(msg)


def main() -> None:
    global JSON_MODE
    for stream in (sys.stdout, sys.stderr):  # Windows consoles/pipes default to a legacy code page
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="Find all photos and videos, preview the result, then sort them by date.")
    ap.add_argument("--json", action="store_true", help="print progress as JSON lines (for the app)")
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--db", type=Path, default=Path("mediasort.db"), help="the scan database (default ./mediasort.db)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("scan", parents=[common], help="find media and plan the library (moves nothing)")
    s.add_argument("folders", nargs="+", type=Path, help="folders to search, e.g. ~ or /mnt/olddrive")
    s.add_argument("--dest", type=Path, required=True, help="where the sorted library will go, e.g. ~/Media")
    s.add_argument("--layout", choices=LAYOUTS, default="month",
                   help="folder layout: " + ", ".join(f"{k} ({v})" for k, v in LAYOUT_NAMES.items()))
    s.add_argument("--duplicates", choices=["move", "leave"], default="move",
                   help="move exact copies to _duplicates, or leave them where they are")
    s.add_argument("--exclude", action="append", default=[], help="folder to leave alone (can repeat)")
    s.add_argument("--include-hidden", action="store_true", help="also search hidden .folders")
    s.add_argument("--min-image-kb", type=int, default=20, help="ignore images smaller than this (default 20)")
    s.add_argument("--min-video-kb", type=int, default=100, help="ignore videos smaller than this (default 100)")
    s.add_argument("--min-pixels", type=int, default=256, help="ignore images narrower than this (default 256)")
    s.add_argument("--topics", action="store_true", help="sort into topics with a small local AI model")
    s.add_argument("--topic-list", help="comma-separated topics instead of the defaults")
    s.add_argument("--topic-threshold", type=float, default=0.35, help="confidence below which a file is 'Other'")
    s.add_argument("--force", action="store_true", help="scan again even though the last scan was applied")
    s.add_argument("--thumb-cache", type=Path, help="thumbnail folder to clear when the scan finishes")

    st = sub.add_parser("settings", parents=[common], help="change the layout without scanning again")
    st.add_argument("--layout", choices=LAYOUTS)
    st.add_argument("--duplicates", choices=["move", "leave"])
    st.add_argument("--dest", type=Path)

    sub.add_parser("replan", parents=[common], help="recompute where files go (after exclusions change)")

    t = sub.add_parser("thumbs", parents=[common], help="make thumbnails for file ids")
    t.add_argument("--cache", type=Path, required=True)
    t.add_argument("--ids", required=True, help="comma-separated file ids")

    a = sub.add_parser("apply", parents=[common], help="move the files as planned (resumes if interrupted)")
    a.add_argument("--copy", action="store_true", help="copy instead of move (needs free space)")
    a.add_argument("--clean-empty", action="store_true", help="delete source folders left empty")

    sub.add_parser("undo", parents=[common], help="put moved files back where they were")
    args = ap.parse_args()
    JSON_MODE = args.json

    if args.cmd != "scan" and not args.db.exists():
        fail(f"No scan found at {args.db}. Run: python3 {sys.argv[0]} scan FOLDER --dest LIBRARY")
    try:
        {"scan": cmd_scan, "settings": cmd_settings, "replan": cmd_replan, "thumbs": cmd_thumbs,
         "apply": cmd_apply, "undo": cmd_undo}[args.cmd](args)
    except KeyboardInterrupt:
        fail("Stopped.")
    except SystemExit:
        raise
    except Exception as e:  # report instead of a silent crash in the app
        fail(f"{type(e).__name__}: {e}")


if __name__ == "__main__":
    main()
