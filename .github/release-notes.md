MediaSort finds every photo and video in the folders you pick, shows you how they'd be organized, and moves them into one library sorted by date (or camera, or AI topic) only when you press **Move files**. Everything can be undone.

## Downloads

| File | For |
|---|---|
| `mediasort-*-linux-x86_64.tar.gz` | Linux (x86-64). Unpack and run `mediasort/mediasort`. |
| `mediasort-*-setup.exe` | **Windows (beta)** installer. |
| `mediasort-*-win.zip` | **Windows (beta)** without installing: unzip and run `mediasort.exe`. |
| `manifest.json` | Used by the app to check for updates. |

**Windows is a beta:** it passes the automatic tests on a Windows machine but has not been used on a real PC yet. Please report problems as issues.

## You also need

- **Python 3.9+ with Pillow.** Linux: `sudo apt install python3-pil` (Debian/Ubuntu) or `sudo pacman -S python-pillow` (Arch). Windows: install Python from python.org with "Add to PATH" ticked, then `py -m pip install pillow`.
- **ffmpeg** (recommended) for video dates and thumbnails.
- Linux: `webkit2gtk-4.1` and `libayatana-appindicator3` (Debian/Ubuntu: `sudo apt install libwebkit2gtk-4.1-0 libayatana-appindicator3-1`), glibc 2.35+ (Ubuntu 22.04 / Debian 12 or newer).
- Optional **AI topic sorting**: press *Install AI libraries* in the app (about 650 MB, more if PyTorch isn't installed yet).

## Features

- Preview the new folder tree with thumbnails before anything moves; see each photo's original location side by side.
- Layouts: Year › Month, Year › Month › Day, Year only, Camera › Year, and with AI: Year › Topic, Year › Month › Topic, Topic › Year.
- Exact duplicates gathered into one folder (or left alone); skip whole folders such as game assets.
- Safe moves: resume after a cancel, and Undo puts every file back.
