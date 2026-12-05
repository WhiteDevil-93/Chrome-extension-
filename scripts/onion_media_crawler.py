#!/usr/bin/env python3
"""
Onion Media Crawler — checks a list of .onion URLs for downloadable media.
Uses the Tor SOCKS proxy (localhost:9050) to visit each site and detect media.
"""

import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

import requests

# Configuration
# M-62: the SOCKS endpoint is an operator choice, not a constant; the default
# is the local Tor daemon, an env var moves it without editing the script.
TOR_SOCKS = os.environ.get('ABLIERATED_TOR_PROXY', 'socks5h://127.0.0.1:9050')
TOR_PROXY = {
    'http': TOR_SOCKS,
    'https': TOR_SOCKS
}
TIMEOUT = 15  # seconds per request
MAX_WORKERS = 3  # concurrent connections (be polite to Tor)
MEDIA_EXTENSIONS = ['.mp4', '.webm', '.mkv', '.avi', '.mov', '.wmv', '.flv',
                   '.mp3', '.ogg', '.wav', '.flac', '.aac',
                   '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']

class MediaFinder(HTMLParser):
    """Parse HTML to find media URLs."""
    
    def __init__(self):
        super().__init__()
        self.media_urls = []
        self.title = None
        self._in_title = False

    def handle_starttag(self, tag, attrs):
        attrs_dict = dict(attrs)

        if tag == 'title':
            self._in_title = True
            
        if tag in ['video', 'audio']:
            src = attrs_dict.get('src')
            if src:
                self.media_urls.append(src)
                
        if tag == 'source':
            src = attrs_dict.get('src')
            if src:
                self.media_urls.append(src)
                
        if tag == 'img':
            src = attrs_dict.get('src')
            if src and any(src.lower().endswith(ext) for ext in MEDIA_EXTENSIONS):
                self.media_urls.append(src)
                
        if tag == 'a':
            href = attrs_dict.get('href')
            if href and any(href.lower().endswith(ext) for ext in MEDIA_EXTENSIONS):
                self.media_urls.append(href)
                
    def handle_data(self, data):
        if self._in_title:
            self.title = (self.title or '') + data

    def handle_endtag(self, tag):
        if tag == 'title':
            self._in_title = False
            if self.title is not None:
                self.title = ' '.join(self.title.split())


def check_url(url):
    """Check a single URL for media."""
    result = {
        'url': url,
        'status': 'unknown',
        'title': None,
        'media_count': 0,
        'media_urls': [],
        'error': None
    }
    
    try:
        headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
        
        # M-62: redirects are followed by hand, and a hop that leaves
        # http(s) is refused instead of dialed.
        response = None
        current = url
        for _ in range(5):
            response = requests.get(current, headers=headers, timeout=TIMEOUT,
                                    proxies=TOR_PROXY, allow_redirects=False)
            if response.status_code in (301, 302, 303, 307, 308):
                location = response.headers.get('Location')
                response.close()
                if not location:
                    break
                nxt = urljoin(current, location)
                if urlsplit(nxt).scheme.lower() not in ('http', 'https'):
                    result['status'] = 'redirect-scheme-refused'
                    return result
                current = nxt
                continue
            break
        response.raise_for_status()
        
        result['status'] = 'ok'
        html = response.text
        
        # Parse for media
        parser = MediaFinder()
        parser.feed(html)
        
        result['title'] = parser.title
        result['media_urls'] = parser.media_urls[:10]  # Limit to 10
        result['media_count'] = len(parser.media_urls)
        
    except requests.exceptions.HTTPError as e:
        result['status'] = 'http_error'
        result['error'] = f'HTTP {e.response.status_code}'
    except requests.exceptions.ConnectionError as e:
        result['status'] = 'connection_error'
        result['error'] = str(e)
    except requests.exceptions.Timeout:
        result['status'] = 'timeout'
        result['error'] = 'Connection timed out'
    except Exception as e:
        result['status'] = 'error'
        result['error'] = str(e)
        
    return result


def main():
    if len(sys.argv) < 2:
        print("Usage: python onion_media_crawler.py <urls.txt> [output.json]")
        print("  urls.txt: File containing one .onion URL per line")
        print("  output.json: Optional output file (default: stdout)")
        sys.exit(1)
    
    urls_file = sys.argv[1]
    output_file = sys.argv[2] if len(sys.argv) > 2 else None
    
    # Read URLs
    with open(urls_file, 'r') as f:
        urls = [line.strip() for line in f if line.strip()]
    
    print(f"Checking {len(urls)} onion URLs for media...")
    print("Using Tor proxy at localhost:9050")
    print()
    
    # Check URLs in parallel
    results = []
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
        futures = {executor.submit(check_url, url): url for url in urls}
        
        for i, future in enumerate(as_completed(futures), 1):
            result = future.result()
            results.append(result)
            
            # Print progress
            status = result['status']
            media = result['media_count']
            title = result['title'] or 'no title'
            
            if media > 0:
                print(f"[{i}/{len(urls)}] {status} {media} media: {title}")
                for url in result['media_urls'][:3]:
                    print(f"    {url[:80]}")
            else:
                print(f"[{i}/{len(urls)}] {status}: {title}")
    
    # Summary
    print()
    print("=" * 60)
    print("SUMMARY")
    print("=" * 60)
    
    media_sites = [r for r in results if r['media_count'] > 0]
    ok_sites = [r for r in results if r['status'] == 'ok']
    error_sites = [r for r in results if r['status'] != 'ok']
    
    print(f"Total URLs checked: {len(results)}")
    print(f"Successfully loaded: {len(ok_sites)}")
    print(f"Errors/timeouts: {len(error_sites)}")
    print(f"Sites with media: {len(media_sites)}")
    
    if media_sites:
        print()
        print("MEDIA SITES:")
        for site in media_sites:
            print(f"  {site['url']}")
            print(f"    Title: {site['title']}")
            print(f"    Media: {site['media_count']}")
    
    # Write output
    if output_file:
        with open(output_file, 'w') as f:
            json.dump(results, f, indent=2)
        print(f"\nFull results written to {output_file}")


if __name__ == '__main__':
    main()
