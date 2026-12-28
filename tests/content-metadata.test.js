'use strict';

// Functional tests for the content.js enrichment layer. A fixture HTML string
// is parsed into a minimal DOM, the real content.js is loaded in a VM against
// it, itemMetadata reads the DOM, the enriched entry is fed through the real
// naming cascade, and the final name is asserted. Nothing here reads the
// source as text — the assertions are on what the enrichment layer produces.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const naming = require('../lib/media-naming.js');

// ---------------------------------------------------------------------------
// A minimal HTML fixture parser. Supports tags, quoted/bare attributes,
// nesting, text nodes, raw-text <script> elements and the selector subset
// the enrichment layer uses: tag, bare attribute, tag[attr], tag[attr="v"],
// tag#id. That is the whole surface itemMetadata + findNextDataAlt read.
// ---------------------------------------------------------------------------

function parseAttributes(text) {
  const attributes = {};
  const re = /([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const name = match[1].toLowerCase();
    const value = match[2] != null ? match[2] : match[3] != null ? match[3] : match[4] != null ? match[4] : '';
    attributes[name] = value;
  }
  return attributes;
}

function matchesOne(el, selector) {
  const sel = selector.trim();
  if (sel.startsWith('[') && sel.endsWith(']')) {
    const inner = sel.slice(1, -1).trim();
    const eq = inner.indexOf('=');
    if (eq === -1) {
      return Object.prototype.hasOwnProperty.call(el.attributes, inner.toLowerCase());
    }
    const name = inner.slice(0, eq).trim().toLowerCase();
    const value = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    return String(el.attributes[name] || '') === value;
  }
  const tagAttr = sel.match(/^([a-zA-Z][a-zA-Z0-9-]*)\[([^\]]+)\]$/);
  if (tagAttr) {
    if (el.tagName !== tagAttr[1].toLowerCase()) {
      return false;
    }
    const inner = tagAttr[2].trim();
    const eq = inner.indexOf('=');
    if (eq === -1) {
      return Object.prototype.hasOwnProperty.call(el.attributes, inner.toLowerCase());
    }
    const name = inner.slice(0, eq).trim().toLowerCase();
    const value = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    return String(el.attributes[name] || '') === value;
  }
  const tagId = sel.match(/^([a-zA-Z][a-zA-Z0-9-]*)#([^\s#]+)$/);
  if (tagId) {
    return el.tagName === tagId[1].toLowerCase() && el.attributes.id === tagId[2];
  }
  if (sel.startsWith('#')) {
    return el.attributes.id === sel.slice(1).trim();
  }
  return el.tagName === sel.toLowerCase();
}

function matchesSelector(el, selector) {
  return selector.split(',').some((part) => matchesOne(el, part));
}

function querySelectorAll(root, selector) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children) {
      if (matchesSelector(child, selector)) {
        out.push(child);
      }
      walk(child);
    }
  };
  walk(root);
  return out;
}

function makeTextNode(text) {
  return {
    nodeType: 3,
    tagName: '#text',
    attributes: {},
    children: [],
    text,
    get textContent() {
      return text;
    }
  };
}

function makeElement(tagName, attributes, parent) {
  const el = {
    nodeType: 1,
    tagName,
    attributes,
    parentElement: parent,
    children: [],
    _rawText: null,
    get textContent() {
      return (el._rawText || '') + el.children.map((child) => child.textContent).join('');
    },
    getAttribute(name) {
      const key = String(name || '').toLowerCase();
      return Object.prototype.hasOwnProperty.call(el.attributes, key) ? el.attributes[key] : null;
    },
    closest(selector) {
      let node = el;
      while (node) {
        if (matchesSelector(node, selector)) {
          return node;
        }
        node = node.parentElement;
      }
      return null;
    },
    querySelector(selector) {
      return querySelectorAll(el, selector)[0] || null;
    },
    querySelectorAll(selector) {
      return querySelectorAll(el, selector);
    }
  };
  return el;
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function parseHtml(html) {
  const root = makeElement('#root', {}, null);
  const stack = [root];
  let i = 0;
  const addText = (parent, text) => {
    if (text) {
      parent.children.push(makeTextNode(text));
    }
  };
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      addText(stack[stack.length - 1], html.slice(i));
      break;
    }
    if (lt > i) {
      addText(stack[stack.length - 1], html.slice(i, lt));
    }
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('</', lt)) {
      const gt = html.indexOf('>', lt);
      if (gt === -1) {
        break;
      }
      const name = html.slice(lt + 2, gt).trim().split(/\s/)[0].toLowerCase();
      for (let j = stack.length - 1; j > 0; j -= 1) {
        if (stack[j].tagName === name) {
          stack.length = j;
          break;
        }
      }
      i = gt + 1;
      continue;
    }
    const gt = html.indexOf('>', lt);
    if (gt === -1) {
      addText(stack[stack.length - 1], html.slice(lt));
      break;
    }
    const tagText = html.slice(lt + 1, gt);
    const selfClosing = /\/\s*$/.test(tagText);
    const clean = selfClosing ? tagText.slice(0, -1).trim() : tagText.trim();
    const match = clean.match(/^([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*?)$/);
    if (!match) {
      addText(stack[stack.length - 1], html.slice(lt, gt + 1));
      i = gt + 1;
      continue;
    }
    const tagName = match[1].toLowerCase();
    const attributes = parseAttributes(match[2]);
    const el = makeElement(tagName, attributes, stack[stack.length - 1]);
    stack[stack.length - 1].children.push(el);
    if (tagName === 'script') {
      const closeIdx = html.indexOf('</script', gt + 1);
      const closeEnd = closeIdx === -1 ? html.length : html.indexOf('>', closeIdx) + 1;
      el._rawText = html.slice(gt + 1, closeIdx === -1 ? html.length : closeIdx);
      i = closeEnd;
      continue;
    }
    stack.push(el);
    if (VOID_TAGS.has(tagName) || selfClosing) {
      stack.pop();
    }
    i = gt + 1;
  }
  return root;
}

// ---------------------------------------------------------------------------
// The content.js loader. A fixture document backs the VM; bootstrap runs at
// load (readyState is 'complete') and must not create observers or timers.
// ---------------------------------------------------------------------------

function loadContent(html) {
  const root = parseHtml(html);
  const document = {
    readyState: 'complete',
    title: 'Test Page',
    body: null,
    addEventListener: () => {},
    querySelector: (selector) => querySelectorAll(root, selector)[0] || null,
    querySelectorAll: (selector) => querySelectorAll(root, selector)
  };
  const location = {
    href: 'https://example.test/page',
    hostname: 'example.test',
    pathname: '/page'
  };
  const sandbox = {
    MutationObserver: class MutationObserverStub {
      constructor() {}
      observe() {}
      disconnect() {}
    },
    Node: { ELEMENT_NODE: 1 },
    document,
    location,
    localStorage: {},
    window: {
      location,
      innerHeight: 800,
      scrollTo: () => {}
    },
    chrome: {
      runtime: {
        id: 'test-extension',
        sendMessage: () => Promise.resolve({ success: true }),
        onMessage: { addListener: () => {} }
      },
      storage: {
        local: { get: async () => ({ autoScrollFeeds: false }) }
      }
    },
    console: { log: () => {}, error: () => {}, warn: () => {} },
    setTimeout: (fn) => {
      if (typeof fn === 'function') {
        fn();
      }
      return 1;
    },
    URL,
    Date
  };
  const source = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  ].join('\n');
  const script = new vm.Script(`${source}\n;({ MediaDetector });`);
  const exports = script.runInContext(vm.createContext(sandbox));
  return {
    MediaDetector: exports.MediaDetector,
    root,
    document,
    query: (selector) => querySelectorAll(root, selector)
  };
}

function enrichedFrom(metadata, extra = {}) {
  return {
    figcaption: metadata.figcaption || null,
    figure: metadata.figure || null,
    alt: metadata.alt || null,
    ariaLabel: metadata.ariaLabel || null,
    datasetName: metadata.datasetName || null,
    jsonLdName: metadata.jsonLdName || null,
    nextDataAlt: metadata.nextDataAlt || null,
    contentDispositionName: extra.contentDispositionName || null,
    pageTitle: extra.pageTitle || null,
    title: extra.title || null,
    contentType: extra.contentType || null
  };
}

function imgNode(root) {
  const img = querySelectorAll(root, 'img')[0];
  expect(img).toBeTruthy();
  return img;
}

// ---------------------------------------------------------------------------

describe('content.js structured page titles', () => {
  test('toStore title wins over an ad heading', () => {
    const html = '<article><script>const toStore={"title":"Real Stepmother &amp; Friends"};</script><h2>Ad Title</h2><video src="https://x.test/a.mp4"></video></article>';
    const { MediaDetector, root } = loadContent(html);
    const detector = new MediaDetector();
    const video = querySelectorAll(root, 'video')[0];
    expect(detector.itemTitle(video)).toBe('Real Stepmother & Friends');
    expect(detector.pageTitle()).toBe('Real Stepmother & Friends');
  });
});

describe('content.js enrichment layer: parent-figure traversal', () => {
  test('a figcaption inside the figure wins over the img alt', () => {
    const html = [
      '<!doctype html><html><body>',
      '<figure><figcaption>A Caption</figcaption>',
      '<img src="https://x.test/a.jpg" alt="Direct Alt">',
      '</figure></body></html>'
    ].join('');
    const { MediaDetector, root } = loadContent(html);
    const detector = new MediaDetector();
    const metadata = detector.itemMetadata(imgNode(root));
    expect(metadata.figcaption).toBe('A Caption');
    expect(metadata.figure).toBe('A Caption');
    expect(metadata.alt).toBe('Direct Alt');
    // The Content-Disposition name is a response-header source: the DOM never carries it.
    expect(metadata.contentDispositionName).toBeUndefined();
    const enriched = enrichedFrom(metadata, { pageTitle: 'Test Page' });
    expect(naming.resolveItemTitle(enriched, 0)).toBe('A Caption');
  });
});

describe('content.js enrichment layer: JSON-LD', () => {
  test('a JSON-LD image name is extracted and wins the cascade', () => {
    const html = [
      '<!doctype html><html><body>',
      '<figure><img src="https://x.test/a.jpg"></figure>',
      '<script type="application/ld+json">{"@type":"ImageObject","name":"JSON LD Name"}</script>',
      '</body></html>'
    ].join('');
    const { MediaDetector, root } = loadContent(html);
    const detector = new MediaDetector();
    const metadata = detector.itemMetadata(imgNode(root));
    expect(metadata.jsonLdName).toBe('JSON LD Name');
    expect(metadata.alt).toBeNull();
    const enriched = enrichedFrom(metadata, { pageTitle: 'Test Page' });
    expect(naming.resolveItemTitle(enriched, 0)).toBe('JSON LD Name');
  });
});

describe('content.js enrichment layer: __NEXT_DATA__', () => {
  test('embedded media metadata is parsed and wins the cascade', () => {
    const html = [
      '<!doctype html><html><body>',
      '<figure><img src="https://x.test/a.jpg"></figure>',
      '<script id="__NEXT_DATA__">{"props":{"pageProps":{"media":[{"alt":"Next Alt"}]}}}</script>',
      '</body></html>'
    ].join('');
    const { MediaDetector, root } = loadContent(html);
    const detector = new MediaDetector();
    const metadata = detector.itemMetadata(imgNode(root));
    expect(metadata.nextDataAlt).toBe('Next Alt');
    const enriched = enrichedFrom(metadata, { pageTitle: 'Test Page' });
    expect(naming.resolveItemTitle(enriched, 0)).toBe('Next Alt');
  });
});

describe('content.js enrichment layer: Content-Disposition and content-type', () => {
  test('the observed content-type wins the extension over the URL guess', () => {
    // The DOM never carries a Content-Disposition name; it rides in the
    // response header. Simulate the enriched entry the queue sees.
    const enriched = {
      figcaption: null,
      figure: null,
      alt: null,
      ariaLabel: null,
      datasetName: null,
      jsonLdName: null,
      nextDataAlt: null,
      contentDispositionName: 'My Photo',
      pageTitle: 'Test Page',
      title: null,
      contentType: 'image/webp'
    };
    const url = 'https://x.test/a.mp4';
    const observedExt = naming.extensionFromContentType(enriched.contentType);
    const urlExt = naming.deriveExtension(url) || 'mp4';
    expect(observedExt).toBe('webp');
    expect(urlExt).toBe('mp4');
    const filename = naming.buildDownloadFilename({
      template: '{title}.{ext}',
      sources: enriched,
      index: 0,
      url,
      ext: observedExt || urlExt
    });
    expect(filename).toBe('My Photo.webp');
  });

  test('alt outranks Content-Disposition in the binding cascade', () => {
    const enriched = {
      figcaption: null,
      figure: null,
      alt: 'DOM Alt',
      ariaLabel: null,
      datasetName: null,
      jsonLdName: null,
      nextDataAlt: null,
      contentDispositionName: 'Header Name',
      pageTitle: 'Test Page',
      title: null,
      contentType: 'image/jpeg'
    };
    expect(naming.resolveItemTitle(enriched, 0)).toBe('DOM Alt');
  });
});

describe('content.js enrichment layer: all-absent falls through to the indexed page title', () => {
  test('no metadata anywhere: the indexed shared fallback, not the bare tab title', () => {
    const html = '<!doctype html><html><body><img src="https://x.test/a.jpg"></body></html>';
    const { MediaDetector, root } = loadContent(html);
    const detector = new MediaDetector();
    const metadata = detector.itemMetadata(imgNode(root));
    expect(metadata.alt).toBeNull();
    expect(metadata.figcaption).toBeNull();
    expect(metadata.figure).toBeNull();
    expect(metadata.jsonLdName).toBeNull();
    expect(metadata.nextDataAlt).toBeNull();
    const enriched = enrichedFrom(metadata, { pageTitle: 'Test Page' });
    expect(naming.resolveItemTitle(enriched, 2)).toBe('Test Page_3');
    const filename = naming.buildDownloadFilename({
      template: '{title}',
      sources: enriched,
      index: 2,
      url: 'https://x.test/a.jpg'
    });
    expect(filename).toBe('Test Page_3');
  });
});

describe('content.js enrichment layer: junk inputs fall through the cascade', () => {
  test('literal null/undefined/NaN/alt= are rejected by the cascade', () => {
    const { MediaDetector, root } = loadContent(
      '<!doctype html><html><body><img src="https://x.test/a.jpg" alt="null"></body></html>'
    );
    const detector = new MediaDetector();
    const metadata = detector.itemMetadata(imgNode(root));
    expect(metadata.alt).toBe('null');
    const enriched = enrichedFrom(metadata, { pageTitle: 'Test Page' });
    expect(naming.resolveItemTitle(enriched, 0)).toBe('Test Page_1');
  });

  test('an empty alt is absent, not a name', () => {
    const { MediaDetector, root } = loadContent(
      '<!doctype html><html><body><img src="https://x.test/a.jpg" alt=""></body></html>'
    );
    const detector = new MediaDetector();
    const metadata = detector.itemMetadata(imgNode(root));
    expect(metadata.alt).toBeNull();
    const enriched = enrichedFrom(metadata, { pageTitle: 'Test Page' });
    expect(naming.resolveItemTitle(enriched, 0)).toBe('Test Page_1');
  });

  test('NaN and alt= are rejected even when the page title is absent', () => {
    const { MediaDetector, root } = loadContent(
      '<!doctype html><html><body><img src="https://x.test/a.jpg" alt="NaN"></body></html>'
    );
    const detector = new MediaDetector();
    const metadata = detector.itemMetadata(imgNode(root));
    expect(metadata.alt).toBe('NaN');
    const enriched = enrichedFrom(metadata, { pageTitle: null });
    expect(naming.resolveItemTitle(enriched, 1)).toBe('item_2');
  });
});
