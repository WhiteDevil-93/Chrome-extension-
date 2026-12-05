#!/usr/bin/env python3
"""
Extract all .onion links from The Hidden Wiki through the Tor proxy.
"""


import os
import sys
from pathlib import Path

import requests
from bs4 import BeautifulSoup

# M-62/M-109: the SOCKS endpoint is an environment fact, not a constant.
_TOR_PROXY_URL = os.environ.get("ABLIERATED_TOR_PROXY", "socks5h://127.0.0.1:9050")
TOR_PROXY = {
    'http': _TOR_PROXY_URL,
    'https': _TOR_PROXY_URL
}

# M-109: the output lives beside this script, not at a CWD-relative path that
# silently fails outside the repo root and silently overwrites on re-entry.
LINKS_OUT = Path(__file__).resolve().parent / "hidden_wiki_links.txt"

def extract_onion_links(url):
    """Extract all .onion links from a URL."""
    try:
        response = requests.get(url, proxies=TOR_PROXY, timeout=30)
        response.raise_for_status()
        
        soup = BeautifulSoup(response.text, 'html.parser')
        
        # Find all links
        links = set()
        for a in soup.find_all('a', href=True):
            href = a['href']
            # Match .onion URLs
            if '.onion' in href:
                # Normalize to http://
                if href.startswith('//'):
                    href = 'http:' + href
                elif not href.startswith('http'):
                    # Relative URL - make it absolute
                    if href.startswith('/'):
                        href = url.rstrip('/') + href
                    else:
                        href = url.rstrip('/') + '/' + href
                
                links.add(href)
        
        return links
    except Exception as e:
        print(f"Error fetching {url}: {e}")
        return set()

def main():
    # The Hidden Wiki URL
    wiki_url = "http://uhwikitmfsnevzekjiejyyke3v62c6w2m4eqt542wegr4j2auku3owad.onion/wiki/"
    
    print(f"Extracting .onion links from {wiki_url}")
    links = extract_onion_links(wiki_url)
    
    print(f"Found {len(links)} .onion links")
    
    # M-109: refuse to overwrite a previous crawl silently.
    if LINKS_OUT.exists() and "--force" not in sys.argv:
        print(f"{LINKS_OUT} already exists; pass --force to overwrite")
        return 1
    with open(LINKS_OUT, 'w', encoding='utf-8') as f:
        for link in sorted(links):
            f.write(link + '\n')

    print(f"Links written to {LINKS_OUT}")
    return 0

if __name__ == '__main__':
    main()
