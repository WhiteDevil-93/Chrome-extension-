#!/usr/bin/env python3
"""
Extract all .onion links from The Hidden Wiki through the Tor proxy.
"""

import requests
from bs4 import BeautifulSoup
import re

TOR_PROXY = {
    'http': 'socks5h://127.0.0.1:9050',
    'https': 'socks5h://127.0.0.1:9050'
}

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
    
    # Write to file
    with open('scripts/hidden_wiki_links.txt', 'w') as f:
        for link in sorted(links):
            f.write(link + '\n')
    
    print("Links written to scripts/hidden_wiki_links.txt")

if __name__ == '__main__':
    main()
