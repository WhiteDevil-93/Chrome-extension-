'use strict';

// Row content is filenames and yt-dlp error strings, i.e. text a hostile page
// wrote. The rows are built with createElement + textContent, so nothing is
// parsed as HTML; this pins that, and pins the direct-provenance line that makes
// a Tor-refused fetch visible instead of looking like any other download.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function node(tag) {
  return {
    tagName: String(tag || '').toUpperCase(),
    className: '',
    textContent: '',
    title: '',
    dataset: {},
    style: {},
    children: [],
    innerHTML: '',
    appendChild(child) { this.children.push(child); return child; },
    prepend(child) { this.children.unshift(child); return child; }
  };
}

function loadPopup(pick) {
  const sandbox = {
    chrome: {
      runtime: { getURL: (name) => name, sendMessage: async () => ({}), onMessage: { addListener: () => {} } },
      storage: { local: { get: async () => ({}), set: async () => {} } }
    },
    document: {
      addEventListener: () => {},
      createElement: (tag) => node(tag)
    },
    fetch: async () => ({ ok: false }),
    console,
    URL
  };
  const source = [
    fs.readFileSync(path.join(ROOT, 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8')
  ].join('\n');
  return vm.runInNewContext(`${source}\n;(${pick});`, sandbox);
}

const text = (rootNode) => {
  if (!rootNode) return '';
  return `${rootNode.textContent || ''} ${(rootNode.children || []).map(text).join(' ')}`;
};

describe('row text is assigned, not parsed', () => {
  test('el puts markup in textContent and leaves innerHTML empty', () => {
    const { el } = loadPopup('({ el })');
    const payload = '<img src=x onerror="alert(1)">';
    const built = el('div', 'x', payload);
    expect(built.textContent).toBe(payload);
    expect(built.innerHTML).toBe('');
  });

  test('no browser surface assigns an interpolated innerHTML or uses insertAdjacentHTML', () => {
    const surfaces = ['popup.js', 'sidepanel.js', 'content.js'];
    expect(surfaces.length).toBe(3);
    for (const file of surfaces) {
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      expect(source).not.toMatch(/innerHTML\s*=\s*`[^`]*\$\{/);
      expect(source).not.toContain('insertAdjacentHTML');
    }
  });

  test('a hostile title survives rendering as text', () => {
    const { updateDownloadRow } = loadPopup('({ updateDownloadRow })');
    const item = node('div');
    updateDownloadRow(item, {
      id: 'd1',
      status: 'complete',
      filename: '<script>alert(1)</script>.mp4',
      savedPath: 'D:/dl/a.mp4'
    });
    const rendered = text(item);
    expect(rendered).toContain('<script>alert(1)</script>.mp4');
  });
});

describe('direct provenance on the row', () => {
  const complete = {
    id: 'd2',
    status: 'complete',
    filename: 'a.mp4',
    savedPath: 'D:/dl/a.mp4'
  };

  test('a direct fetch says so and carries the matched line on hover', () => {
    const { updateDownloadRow } = loadPopup('({ updateDownloadRow })');
    const item = node('div');
    updateDownloadRow(item, {
      ...complete,
      direct: true,
      directMatched: 'ERROR: HTTP Error 403: Forbidden'
    });
    const rendered = text(item);
    expect(rendered).toContain('Fetched direct');
    const provenance = item.children
      .flatMap((child) => (child.children || []))
      .find((child) => (child.textContent || '').includes('Fetched direct'));
    expect(provenance.title).toContain('403');
  });

  test('control: a proxied fetch shows no provenance line', () => {
    const { updateDownloadRow } = loadPopup('({ updateDownloadRow })');
    const item = node('div');
    updateDownloadRow(item, { ...complete, direct: false });
    expect(text(item)).not.toContain('Fetched direct');
  });

  test('the signature changes when provenance changes, so the row repaints', () => {
    const { rowSignature } = loadPopup('({ rowSignature })');
    expect(rowSignature(complete)).not.toBe(rowSignature({ ...complete, direct: true }));
  });
});
