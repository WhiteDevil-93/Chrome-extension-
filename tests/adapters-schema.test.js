'use strict';

// Phase 2 of docs/VDH-PARITY-PLAN.md: the adapter knowledge base is read by
// scripts/mass_gif_pull.py and named by the extension's capture lane. These
// pins guard the schema both readers depend on, so an edit to adapters.json
// that drops a field fails here instead of failing at 3am against a live site.

const fs = require('fs');
const path = require('path');

const ADAPTERS = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'adapters.json'), 'utf8')).sites;

describe('adapters.json schema', () => {
  test('the surveyed sites are present', () => {
    expect(Object.keys(ADAPTERS).sort()).toEqual(['pmvhaven', 'redgifs', 'sexcom']);
  });

  test('every entry carries hosts, page patterns and media patterns', () => {
    for (const [name, entry] of Object.entries(ADAPTERS)) {
      expect(Array.isArray(entry.hosts)).toBe(true);
      expect(entry.hosts.length).toBeGreaterThan(0);
      expect(Array.isArray(entry.page_patterns)).toBe(true);
      expect(Array.isArray(entry.media_patterns)).toBe(true);
      for (const pattern of entry.page_patterns.concat(entry.media_patterns)) {
        expect(() => new RegExp(pattern)).not.toThrow();
      }
    }
  });

  test('the redgifs entry carries the API descriptor the readers use', () => {
    const api = ADAPTERS.redgifs.api;
    expect(api.base).toMatch(/^https:\/\//);
    expect(api.token_path).toMatch(/^\/v2\//);
    expect(api.search_path).toMatch(/^\/v2\//);
    expect(api.media_json_path).toBe('urls.hd');
    expect(() => new RegExp(api.id_regex)).not.toThrow();
  });

  test('the sexcom entry carries the preview and webp templates', () => {
    const entry = ADAPTERS.sexcom;
    expect(entry.preview_template).toContain('{id}');
    expect(entry.webp_template).toContain('{uri}');
    expect(() => new RegExp(entry.preview_pattern)).not.toThrow();
    expect(entry.hosts).toContain('videos2.sex.com');
    expect(entry.hosts).toContain('imagex1.sx.cdn.live');
  });

  test('the pmvhaven entry names its hook, never inlines one', () => {
    expect(ADAPTERS.pmvhaven.hook).toBe('nuxtPayloadWalk');
    const serialized = JSON.stringify(ADAPTERS.pmvhaven);
    expect(serialized).not.toMatch(/function\s|=>\s*\{/);
  });
});