'use strict';

const { fetchMediaBytesInPage } = require('../lib/page-acquisition.js');

describe('page media fetch cap', () => {
  afterEach(() => {
    delete global.fetch;
  });

  test('a declared oversized body is refused before the stream is read', async () => {
    let reads = 0;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name) => name.toLowerCase() === 'content-length' ? String(128 * 1024 * 1024 + 1) : null
      },
      body: { getReader: () => { reads += 1; throw new Error('must not read'); } }
    });

    const result = await fetchMediaBytesInPage('https://cdn.test/large.mp4');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/exceeds the page fetch cap/);
    expect(reads).toBe(0);
  });

  test('an overflowing streamed body is cancelled at the cap', async () => {
    let cancelled = 0;
    let reads = 0;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => {
            reads += 1;
            return { done: false, value: { byteLength: 128 * 1024 * 1024 + 1 } };
          },
          cancel: async () => { cancelled += 1; }
        })
      }
    });

    const result = await fetchMediaBytesInPage('https://cdn.test/chunked.mp4');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/exceeds the page fetch cap/);
    expect(reads).toBe(1);
    expect(cancelled).toBe(1);
  });
});
