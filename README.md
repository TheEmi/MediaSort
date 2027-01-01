# MediaSort

A small desktop app that finds every photo and video in the folders you pick, shows you
how they'd be organized, and moves them into one library sorted by date (or camera, or
AI topic) only when you press **Move files**. Everything can be undone.

Made for the "thousand forgotten folders" problem: old laptops, phone backups, downloads,
copies of copies.

## Download

Get the latest version from the [Releases page](https://github.com/TheEmi/MediaSort/releases/latest):

- **Linux (x86-64):** `mediasort-…-linux-x86_64.tar.gz`. Unpack it and run `mediasort/mediasort`.
- **Windows (beta):** `mediasort-…-setup.exe`, or `mediasort-…-win.zip` to run without installing.
  Windows passes the automatic tests on a Windows machine but hasn't been used on a real PC yet.

You also need:

- **Python 3.9+ with Pillow**
  - Debian/Ubuntu: `sudo apt install python3-pil`
  - Arch: `sudo pacman -S python-pillow`
  - Windows: install Python from [python.org](https://www.python.org/downloads/) with
    "Add python.exe to PATH" ticked, then `py -m pip install pillow`
- **ffmpeg** (recommended), for video dates and video thumbnails
- Linux only: `webkit2gtk-4.1` and `libayatana-appindicator3` (most desktops have both;
  Debian/Ubuntu: `sudo apt install libwebkit2gtk-4.1-0 libayatana-appindicator3-1`), and glibc 2.35+
  (Ubuntu 22.04 / Debian 12 or newer)

## How it works

1. **Setup:** add the folders to search, choose where the library goes, and pick a layout
   and what to do with duplicates.
2. **Scan:** reads dates only; nothing moves. Progress and Cancel in the window.
3. **Preview:** the future folder tree with thumbnails. Turn on **Original folders** to see
   the old folder structure next to it: clicking a photo highlights it in both trees, and
   double-clicking opens it, with *Show in original folders* / *Show in new library* to jump
   between them. *Source folders* lets you leave whole folders (game or app images) in
   place. Layout and duplicate handling can be changed here without scanning again.
4. **Move files**, then **Undo** if you change your mind. An interrupted move is safe:
   press Move files again to continue.

### Layouts

| Layout | Example |
|---|---|
| Year › Month | `Photos/2023/2023-05/IMG_1234.jpg` |
| Year › Month › Day | `Photos/2023/2023-05/2023-05-14/IMG_1234.jpg` |
| Year only | `Photos/2023/IMG_1234.jpg` |
| Camera › Year | `Photos/Apple iPhone 12/2023/IMG_1234.jpg` |
| Year › Topic (AI) | `Photos/2023/Pets & Animals/IMG_1234.jpg` |
| Year › Month › Topic (AI) | `Photos/2023/2023-05/Pets & Animals/IMG_1234.jpg` |
| Topic › Year (AI) | `Photos/Pets & Animals/2023/IMG_1234.jpg` |

Videos go under `Videos/…` the same way, screenshots under `Screenshots/<year>/`, and exact
duplicates under `_duplicates/` (delete that folder when you're happy), unless you choose
to leave duplicates where they are.

**Dates** come from camera EXIF data or video metadata, then a date in the file name
(`IMG_20230514_…`), then the file's last-modified date (tagged "date guessed").

**AI topics** (optional): *More settings → Install AI libraries* downloads
[open_clip](https://github.com/mlfoundations/open_clip) and its model (about 650 MB) into a
private Python environment in the app's data folder. Your system Python is not changed. It
reuses PyTorch if it is already installed; otherwise pip downloads PyTorch too (1–3 GB).
*Remove* deletes it again.

**Big collections:** the preview stays quick with hundreds of thousands of files. Trees load
one level at a time, photos 200 at a time as you scroll, and thumbnails only for what's on
screen.

## Develop

Built with [tinyjs](https://tinyjs.app) (a txiki.js backend plus the system webview) and a
Python engine.

```bash
curl -fsSL https://tinyjs.app/install | sh     # once
tinyjs dev       # run the app from this folder
tinyjs build     # a standalone app in dist/
```

- `src/frontend/`: the window (setup, progress, preview)
- `src/backend/main.js`: runs the engine, streams progress, reads the scan database
- `resources/mediasort.py`: the engine. It also works on its own from a terminal:
  `python3 resources/mediasort.py scan ~ --dest ~/Media`, then `apply` / `undo`
  (`--help` lists every option).

### Tests

```bash
python3 test/make-fixtures.py /tmp/mediasort-fixtures        # ~60 fake photos
python3 test/make-fixtures.py --big /tmp/mediasort-big       # 14,000 tiny photos
tinyjs test      # flow (scan → preview → trees → layouts → move → undo), big scan, AI install button
```

The AI test installs a tiny stand-in package from PyPI instead of open_clip. GitHub Actions
runs the flow and AI tests on Linux and Windows on every push.

### Release

Set `version` in `tinyjs.json`, commit, and push a matching tag (`git tag v0.2.0 && git push
origin main v0.2.0`). The release workflow tests, builds Linux and Windows, and publishes
the release.

## Licence

[MIT](LICENSE)
