'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const { fetchMediaBytesInPage, fetchTextInPage } = require('../lib/page-acquisition.js');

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

  test('text caps refuse declared overflow before reading', async () => {
    let reads = 0;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => name.toLowerCase() === 'content-length' ? String(4 * 1024 * 1024 + 1) : null },
      body: { getReader: () => { reads += 1; throw new Error('must not read'); } }
    });
    const result = await fetchTextInPage('https://cdn.test/large.m3u8');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/exceeds the page text cap/);
    expect(reads).toBe(0);
  });

  test('text stream overflow is cancelled at the cap', async () => {
    let cancelled = 0;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: new Uint8Array(4 * 1024 * 1024 + 1) }),
          cancel: async () => { cancelled += 1; }
        })
      }
    });
    const result = await fetchTextInPage('https://cdn.test/chunked.m3u8');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/exceeds the page text cap/);
    expect(cancelled).toBe(1);
  });

  test('the page budget aborts the underlying slow fetch', async () => {
    global.fetch = async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted by test')), { once: true });
    });
    const result = await fetchTextInPage('https://cdn.test/slow.m3u8', 5);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('aborted by test');
  });

  test('serialized page functions carry their own caps', async () => {
    const source = fs.readFileSync(require.resolve('../lib/page-acquisition.js'), 'utf8');
    const mediaSource = source.slice(
      source.indexOf('function fetchMediaBytesInPage'),
      source.indexOf('// Serialized into the page by chrome.scripting: the manifest fetch')
    );
    const textSource = source.slice(
      source.indexOf('function fetchTextInPage'),
      source.indexOf('async function fetchTextInPageContext')
    );
    class FileReader {
      readAsDataURL() {
        this.result = 'data:application/octet-stream;base64,eA==';
        this.onload();
      }
    }
    const context = {
      Blob,
      FileReader,
      atob: value => Buffer.from(value, 'base64').toString('binary'),
      fetch: async () => ({
        ok: true,
        status: 206,
        headers: { get: () => null },
        body: null,
        blob: async () => new Blob(['x']),
        text: async () => 'hello'
      })
    };
    vm.createContext(context);
    vm.runInContext(`${mediaSource}\n${textSource}\nglobalThis.mediaResult = fetchMediaBytesInPage('https://cdn.test/v.mp4', 0, 0); globalThis.textResult = fetchTextInPage('https://cdn.test/v.m3u8');`, context);
    const media = await context.mediaResult;
    const text = await context.textResult;
    expect(media.ok).toBe(true);
    expect(Buffer.from(media.base64, 'base64').byteLength).toBe(1);
    expect(text.ok).toBe(true);
    expect(text.text).toBe('hello');
  });
});
