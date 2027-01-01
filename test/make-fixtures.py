#!/usr/bin/env python3
"""Make a throwaway set of fake photos/videos for test/flow.test.js: python3 test/make-fixtures.py DIR"""
import os, random, shutil, subprocess, sys
from PIL import Image, ImageDraw

args = [a for a in sys.argv[1:] if not a.startswith("--")]
big = "--big" in sys.argv
root = args[0] if args else ("/tmp/mediasort-big" if big else "/tmp/mediasort-fixtures")
shutil.rmtree(root, ignore_errors=True)
if big:
    # 14,000 small photos: 3,000 folders of 3, and one "dump" folder of 5,000.
    # Dates come from the file names. Scan with minimum size 0 KB / 0 px.
    import io
    buf = io.BytesIO()
    Image.new("RGB", (64, 48), (90, 120, 160)).save(buf, "JPEG", quality=70)
    data = buf.getvalue()
    def put(path):
        with open(path, "wb") as fh:
            fh.write(data)
    n = 0
    for i in range(3000):
        d = f"{root}/src/folder {i:04d}"
        os.makedirs(d)
        for j in range(3):
            n += 1
            put(f"{d}/IMG_{2010 + n % 15}{1 + n % 12:02d}{1 + n % 28:02d}_{n:06d}.jpg")
    os.makedirs(f"{root}/src/dump")
    for j in range(5000):
        n += 1
        put(f"{root}/src/dump/IMG_{2010 + n % 15}{1 + n % 12:02d}{1 + n % 28:02d}_{n:06d}.jpg")
    # each file needs its own bytes, or they are all duplicates of each other
    for dirpath, _, files in os.walk(f"{root}/src"):
        for f in files:
            with open(os.path.join(dirpath, f), "ab") as fh:
                fh.write(f.encode())
    print(f"Made {n} test files in {root}")
    sys.exit()
S = f"{root}/src"
random.seed(1)
dirs = ["old laptop/DCIM/100CANON", "Downloads", "Documents/stuff/backup 2016/phone", "Desktop/new folder (3)", "projects/game/assets"]
for d in dirs:
    os.makedirs(f"{S}/{d}", exist_ok=True)
n = 0
for d in dirs[:4]:
    for i in range(14):
        n += 1
        y, m = random.choice([2014, 2016, 2016, 2019, 2021, 2023]), random.randint(1, 12)
        im = Image.new("RGB", (1200, 900), tuple(random.randint(40, 220) for _ in range(3)))
        dr = ImageDraw.Draw(im)
        for _ in range(8):
            x, yy = random.randint(0, 1100), random.randint(0, 800)
            dr.ellipse([x, yy, x + random.randint(60, 300), yy + random.randint(60, 300)],
                       fill=tuple(random.randint(0, 255) for _ in range(3)))
        ex = Image.Exif()
        if i % 5:
            when = f"{y}:{m:02d}:{random.randint(1, 28):02d} 12:00:00"
            ex.get_ifd(0x8769)[36867] = when  # DateTimeOriginal (older Pillow drops it when saving)
            ex[306] = when                    # DateTime, which every Pillow version writes
        im.save(f"{S}/{d}/IMG_{n:04d}.jpg", quality=92, exif=ex)
shutil.copy(f"{S}/old laptop/DCIM/100CANON/IMG_0002.jpg", f"{S}/Downloads/IMG_0002 (1).jpg")
shutil.copy(f"{S}/old laptop/DCIM/100CANON/IMG_0003.jpg", f"{S}/Desktop/new folder (3)/copy of IMG_0003.jpg")
for i in range(5):
    Image.new("RGB", (64, 64), (i * 40, 0, 0)).save(f"{S}/projects/game/assets/icon{i}.png")
Image.effect_noise((1920, 1080), 40).convert("RGB").save(f"{S}/Desktop/Screenshot_2024-03-09_14-22-01.png")
if shutil.which("ffmpeg"):  # optional: the test video
  subprocess.run(["ffmpeg", "-v", "quiet", "-y", "-f", "lavfi", "-i", "testsrc=duration=8:size=1280x720:rate=30",
                "-c:v", "libx264", "-b:v", "2M", "-pix_fmt", "yuv420p", "-metadata", "creation_time=2019-07-04T10:00:00Z",
                f"{S}/Downloads/VID_holiday.mp4"], check=True)
print(f"Made test files in {root}")
