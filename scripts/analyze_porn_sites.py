#!/usr/bin/env python3
"""Analyze crawl results to identify porn-related onion sites."""

import json
import re
from pathlib import Path

# M-108: the results file lives beside this script, not wherever the shell
# happens to stand; a context manager owns the handle; the schema is checked
# before a single record is indexed.
RESULTS = Path(__file__).resolve().parent / "all_onion_results.json"


def load_results(path=RESULTS):
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, list):
        raise SystemExit("all_onion_results.json must be a JSON array of records")
    sites = []
    for index, record in enumerate(data):
        if not isinstance(record, dict):
            raise SystemExit(f"record {index} is not an object")
        for field in ("url", "media_urls"):
            if field not in record:
                raise SystemExit(f"record {index} is missing \"{field}\"")
        record.setdefault("title", "")
        record["media_urls"] = [str(url) for url in record["media_urls"]]
        record.setdefault("media_count", len(record["media_urls"]))
        sites.append(record)
    return sites


data = load_results()
media_sites = [r for r in data if r['media_count'] > 0]

# Porn keywords
porn_keywords = [
    'porn', 'xxx', 'sex', 'tube', 'hentai', 'anime', 'amateur',
    'milf', 'teen', 'lesbian', 'gay', 'trans', 'bbw', 'anal', 'blowjob',
    'cumshot', 'threesome', 'groupsex', 'orgy', 'masturbat', 'fingering',
    'doggy', 'missionary', 'bondage', 'fetish', 'bdsm', 'slave', 'domin',
    'submiss', 'roleplay', 'cosplay', 'nude', 'naked', 'striptease',
    'stripper', 'dancer', 'exotic', 'erotic', 'adult', '18+'
]

# File extension patterns for actual media (not logos/icons)
video_pattern = re.compile(r'\.(mp4|webm|mkv|avi|mov|wmv|flv|m3u8)$', re.IGNORECASE)
image_pattern = re.compile(r'\.(jpg|jpeg|png|gif|webp|bmp)$', re.IGNORECASE)

def count_real_media(urls):
    """Count actual media files (not logos/icons)."""
    videos = 0
    images = 0
    for url in urls:
        if video_pattern.search(url):
            videos += 1
        elif image_pattern.search(url):
            images += 1
    return videos, images

def is_porn_site(site):
    """Determine if a site is porn-related."""
    url = site['url'].lower()
    title = (site['title'] or '').lower()
    media = site['media_urls']
    
    # Check URL and title for porn keywords
    for kw in porn_keywords:
        if kw in url or kw in title:
            return True
    
    # Check media URLs for porn keywords
    for m in media:
        ml = m.lower()
        for kw in porn_keywords:
            if kw in ml:
                return True
    
    # Check for video-heavy sites (likely porn)
    videos, images = count_real_media(media)
    if videos > 10:
        return True
    
    return False

porn_sites = []
for site in media_sites:
    if is_porn_site(site):
        videos, images = count_real_media(site['media_urls'])
        site['videos'] = videos
        site['images'] = images
        porn_sites.append(site)

# Sort by total media (videos first, then images)
porn_sites.sort(key=lambda s: (s['videos'], s['images']), reverse=True)

print(f'Found {len(porn_sites)} porn-related sites out of {len(media_sites)} media sites')
print()

for i, site in enumerate(porn_sites, 1):
    print(f'{i}. {site["url"]}')
    print(f'   Videos: {site["videos"]}, Images: {site["images"]}')
    if site['media_urls']:
        # Show a sample video or image URL
        for m in site['media_urls']:
            if video_pattern.search(m) or image_pattern.search(m):
                print(f'   Sample: {m[:80]}')
                break
    print()
