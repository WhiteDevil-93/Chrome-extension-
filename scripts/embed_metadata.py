#!/usr/bin/env python3
"""Embed the .metadata sidecar into the media container, losslessly.

The sidecar (`.metadata/<stem>.json`) is the record; a player does not read
JSON, so this copies the same fields into the container's own tags with a
stream copy (`-c copy`), which never re-encodes. A failure leaves the original
file untouched: the tagged copy is verified (duration within 0.2 s) before it
replaces the source.

Usage:
  python scripts/embed_metadata.py --root A:\Downloads\Ablierated [--dry-run]
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

CONTAINERS = {'.mp4', '.m4v', '.mov', '.mkv', '.webm', '.m4a'}
OPAQUE = re.compile(r'^(?:[\d]+|[0-9a-f]{6,}|[0-9a-f]{6,}_720p|item_\d+|[A-Za-z0-9_-]{10,})$', re.I)
GENERIC = {'yt-dlp', 'downloaded media', 'downloaded_media', 'master', 'video', 'stream',
           'playlist', 'index', 'output', 'media'}
GRUBBY = re.compile(r'your browser does not support the video tag\.?', re.I)


GENERIC_SEGMENTS = {'videos', 'video', 'watch', 'embed', 'shorts', 'gallery', 'gifs',
                    'index', 'html', 'php', 'media', 'stream', 'player', 'play', 'view',
                    'mp4a', 'avc1', 'hls', 'dash', 'master', 'playlist', 'download'}
SEGMENT_NOISE = re.compile(r'^(?:\d+x\d+|\d+|v\d+|hd|sd|uhd|[0-9a-f]{6,}|[A-Za-z0-9_-]{10,})$', re.I)


def humanize(url: str) -> str:
    try:
        from urllib.parse import urlsplit, unquote
        parts = [p for p in urlsplit(url).path.split('/') if p]
    except Exception:
        return ''
    best = ''
    for seg in parts:
        seg = unquote(seg)
        seg = re.sub(r'\.[a-z0-9]{1,5}$', '', seg, flags=re.I)
        if not seg or SEGMENT_NOISE.match(seg) or seg.lower() in GENERIC_SEGMENTS:
            continue
        # A signed CDN segment is a credential, not a name: key=…,end=… and
        # comma-separated parameters never become a title.
        if any(ch in seg for ch in '=,&'):
            continue
        seg = re.sub(r'[-_+]+', ' ', seg).strip()
        seg = re.sub(r'\s+', ' ', seg)
        # A single short word ("tgay", "c1") names a folder, not the film.
        if ' ' not in seg and len(seg) < 8:
            continue
        if not re.search(r'[aeiouy]', seg, re.I):
            continue
        if len(seg) >= 3 and len(seg) > len(best):
            best = seg
    return best[:200]


def clean_title(record: dict) -> str:
    title = str(record.get('title') or '').strip()
    title = GRUBBY.sub(' ', title)
    title = re.sub(r'\.[a-z0-9]{1,5}$', '', title, flags=re.I)
    # Opaque ids, quality leaves and page-error text are not names.
    if title:
        title = re.sub(r'\s+[0-9a-f]{12,}\s*$', '', title, flags=re.I)
        title = re.sub(r'\s*\[[^\]]*\]\s*$', '', title)
        title = re.sub(r'\s+\d{6,}\s*$', '', title)
        title = re.sub(r'\s+', ' ', title).strip()
    low = title.lower()
    if (not title or OPAQUE.match(title) or low in GENERIC or '720p' == low or '1080p' == low):
        title = humanize(record.get('pageUrl') or record.get('sourceUrl') or '')
    if not title or OPAQUE.match(title) or title.lower() in GENERIC:
        return ''
    return title[:200]


def probe_duration(path: str) -> float:
    try:
        out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
                              '-of', 'json', path], capture_output=True, text=True, timeout=60)
        return float(json.loads(out.stdout or '{}').get('format', {}).get('duration') or 0)
    except Exception:
        return 0.0


def embed(path: str, record: dict, dry_run: bool) -> tuple[str, str]:
    title = clean_title(record)
    if not title:
        return path, 'no-title'
    meta = ['-metadata', f'title={title}']
    if record.get('site'):
        meta += ['-metadata', f'artist={record["site"]}']
    if record.get('pageUrl'):
        meta += ['-metadata', f'comment={record["pageUrl"]}']
    if record.get('sourceUrl'):
        meta += ['-metadata', f'description={record["sourceUrl"]}']
    if record.get('savedAt'):
        meta += ['-metadata', f'date={str(record["savedAt"])[:10]}']
    if dry_run:
        return path, f'would embed: {title}'
    ext = os.path.splitext(path)[1]
    tmp = os.path.join(os.path.dirname(path), f'.{os.path.basename(path)}.tagged{ext}')
    cmd = ['ffmpeg', '-y', '-v', 'error', '-i', path, '-map', '0', '-c', 'copy',
           '-map_metadata', '-1', *meta, tmp]
    try:
        run = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
        if run.returncode != 0 or not os.path.exists(tmp) or os.path.getsize(tmp) == 0:
            erase(tmp)
            return path, 'ffmpeg-failed'
        before, after = probe_duration(path), probe_duration(tmp)
        if before > 0 and after > 0 and abs(before - after) > 0.2:
            erase(tmp)
            return path, 'duration-mismatch'
        os.replace(tmp, path)
        return path, f'embedded: {title}'
    except Exception as error:
        erase(tmp)
        return path, f'error: {error}'


def erase(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def clear(path: str, dry_run: bool) -> tuple[str, str]:
    if dry_run:
        return path, 'would clear'
    ext = os.path.splitext(path)[1]
    tmp = os.path.join(os.path.dirname(path), f'.{os.path.basename(path)}.clear{ext}')
    cmd = ['ffmpeg', '-y', '-v', 'error', '-i', path, '-map', '0', '-c', 'copy',
           '-map_metadata', '-1', tmp]
    try:
        run = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
        if run.returncode != 0 or not os.path.exists(tmp) or os.path.getsize(tmp) == 0:
            erase(tmp)
            return path, 'clear-failed'
        before, after = probe_duration(path), probe_duration(tmp)
        if before > 0 and after > 0 and abs(before - after) > 0.2:
            erase(tmp)
            return path, 'duration-mismatch'
        os.replace(tmp, path)
        return path, 'cleared'
    except Exception as error:
        erase(tmp)
        return path, f'error: {error}'


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--clear-untitled', action='store_true',
                        help='strip tags from files whose sidecar yields no honest title')
    args = parser.parse_args()
    root = args.root
    meta_dir = os.path.join(root, '.metadata')
    jobs = []
    for name in os.listdir(root):
        path = os.path.join(root, name)
        if not os.path.isfile(path) or os.path.splitext(name)[1].lower() not in CONTAINERS:
            continue
        stem = os.path.splitext(name)[0]
        sidecar = os.path.join(meta_dir, stem + '.json')
        if not os.path.exists(sidecar):
            continue
        try:
            record = json.load(open(sidecar, encoding='utf-8'))
        except Exception:
            continue
        jobs.append((path, record))
    print(f'{len(jobs)} file(s) to tag under {root}')
    done = {}

    def work(job):
        if args.clear_untitled and not clean_title(job[1]):
            return clear(job[0], args.dry_run)
        return embed(job[0], job[1], args.dry_run)

    with ThreadPoolExecutor(max_workers=3) as pool:
        for path, result in pool.map(work, jobs):
            done[result.split(':')[0]] = done.get(result.split(':')[0], 0) + 1
            print(f'  {os.path.basename(path)[:70]:70} {result[:80]}')
    print('summary:', json.dumps(done, indent=1))
    return 0


if __name__ == '__main__':
    sys.exit(main())
