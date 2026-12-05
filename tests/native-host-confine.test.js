// M-83: the old path tests pinned only "relative refused" — the weakest of the
// things confinePath does. These pin the discriminating cases: an escape that
// resolves inside the tree (`..` segments), an absolute path outside the root,
// and a symlink inside the root that points out. The root is set before the
// require because HOST_ROOTS is read once at module load.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-confine-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-outside-'));
process.env.ABLIERATED_HOST_ROOTS = root;

const host = require('../native-host/host.js');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe('confinePath discriminates escapes (M-83)', () => {
  test('a path under the root is accepted', () => {
    const inside = path.join(root, 'Downloads', 'clip.mp4');
    expect(host.confinePath(inside, 'input').ok).toBe(true);
  });

  test('a relative path is refused', () => {
    expect(host.confinePath('Downloads/clip.mp4', 'input').ok).toBe(false);
  });

  test('a .. segment escaping the root is refused', () => {
    const escape = path.join(root, 'Downloads', '..', '..', 'Windows', 'win.ini');
    expect(host.confinePath(escape, 'input').ok).toBe(false);
  });

  test('an absolute path outside the root is refused', () => {
    const stranger = path.join(outside, 'clip.mp4');
    expect(host.confinePath(stranger, 'input').ok).toBe(false);
  });

  test('a symlink inside the root pointing outside is refused', () => {
    const link = path.join(root, 'Downloads', 'link.mp4');
    fs.mkdirSync(path.join(root, 'Downloads'), { recursive: true });
    // The target must exist: confinePath falls back to confining the resolved
    // PARENT when the realpath misses, and a missing target would make the
    // parent the only thing judged — inside the root, correctly.
    fs.writeFileSync(path.join(outside, 'clip.mp4'), Buffer.alloc(16, 0x42));
    try {
      fs.symlinkSync(path.join(outside, 'clip.mp4'), link);
    } catch (error) {
      // Windows without developer mode: the link cannot be made; the refusal of
      // the plain outside path is still pinned above.
      return;
    }
    expect(host.confinePath(link, 'input').ok).toBe(false);
  });
});