'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOST = path.join(ROOT, 'native-host', 'host.js');
const FFMPEG = process.env.ABLIERATED_FFMPEG_PATH ||
  (fs.existsSync('A:\\HypnoForge\\tools\\ffmpeg.exe') ? 'A:\\HypnoForge\\tools\\ffmpeg.exe' : 'ffmpeg');
const FFPROBE = FFMPEG.replace(/ffmpeg(?:\.exe)?$/i, match =>
  match.toLowerCase().endsWith('.exe') ? 'ffprobe.exe' : 'ffprobe');
// The animated-raster fixtures are made with Pillow. ABLIERATED_PYTHON_PATH is
// the override for a machine whose interpreter is not on PATH; the default is
// what each OS actually calls it, because a Windows path in a Linux CI is a test
// that can only ever pass on one laptop.
const PYTHON = process.env.ABLIERATED_PYTHON_PATH ||
  (process.platform === 'win32' ? 'C:\\Python314\\python.exe' : 'python3');
// A runner with no ffmpeg is a missing tool, not a broken converter: probe both
// binaries once and skip by name, so the report says "skipped, no ffmpeg"
// instead of a null exit status that reads like the host misbehaving.
const HAS_FFMPEG =
  spawnSync(FFMPEG, ['-version'], { encoding: 'utf8' }).status === 0 &&
  spawnSync(FFPROBE, ['-version'], { encoding: 'utf8' }).status === 0;
if (!HAS_FFMPEG) {
  console.warn(
    `no usable ffmpeg/ffprobe at ${FFMPEG}: GIF conversion tests skip — install ffmpeg ` +
    'or set ABLIERATED_FFMPEG_PATH to run them'
  );
}
// RT-GIFTIME: each arm spawns Pillow to build the fixture and ffmpeg to
// convert it, and jest's default per-test timeout is 5000 ms. In isolation
// the three arms finish in 647-979 ms; inside a full 74-suite run on a box
// that is also pulling downloads, the animated-PNG arm passed 5 s and
// reported a timeout that belonged to the machine, not the converter. This
// is a ceiling, not a speed claim: a conversion that really regressed still
// fails, it just fails at 20 s instead of being flaky at 5.
const CONVERSION_TIMEOUT_MS = 20000;
const conversionTest = HAS_FFMPEG
  ? (name, fn) => test(name, fn, CONVERSION_TIMEOUT_MS)
  : test.skip;
let tempDir;

function runFfmpeg(args) {
  const result = spawnSync(FFMPEG, args, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(result.stderr || `ffmpeg exited ${result.status}`);
  }
}

function convertGif(input, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOST], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ABLIERATED_FFMPEG_PATH: FFMPEG, ABLIERATED_HOST_ROOTS: tempDir }
    });
    let buffer = Buffer.alloc(0);
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Native GIF conversion timed out: ${stderr}`));
    }, 30000);
    child.stderr.on('data', data => { stderr += data.toString(); });
    child.stdout.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        const length = buffer.readUInt32LE(0);
        const response = JSON.parse(buffer.slice(4, 4 + length).toString('utf8'));
        buffer = buffer.slice(4 + length);
        clearTimeout(timer);
        child.stdin.end();
        resolve(response);
        return;
      }
    });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    const json = Buffer.from(JSON.stringify({
      requestId: 'gif-test',
      action: 'convertGif',
      input,
      output,
      deleteSource: true
    }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(json.length, 0);
    child.stdin.write(Buffer.concat([header, json]));
  });
}

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ablierated-gif-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

conversionTest('animated WebP becomes a real animated GIF without overwriting another file', async () => {
  const input = path.join(tempDir, 'animated.webp');
  const output = path.join(tempDir, 'animated.gif');
  runFfmpeg([
    '-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'testsrc=size=32x32:rate=4:duration=0.5',
    '-c:v', 'libwebp_anim', '-loop', '0', input
  ]);
  fs.writeFileSync(output, 'existing file must survive');

  const response = await convertGif(input, output);

  expect(response).toEqual(expect.objectContaining({
    success: true,
    sourceRemoved: true,
    output: path.join(tempDir, 'animated (1).gif')
  }));
  expect(fs.existsSync(input)).toBe(false);
  expect(fs.readFileSync(output, 'utf8')).toBe('existing file must survive');
  const gif = fs.readFileSync(response.output);
  expect(/^GIF8[79]a/.test(gif.toString('ascii', 0, 6))).toBe(true);
  const probe = spawnSync(FFPROBE, [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=nb_read_frames', '-of',
    'default=nokey=1:noprint_wrappers=1', response.output
  ], { encoding: 'utf8' });
  expect(probe.status).toBe(0);
  expect(Number(probe.stdout.trim())).toBeGreaterThan(1);
});

conversionTest('animated PNG also becomes a real animated GIF', async () => {
  const input = path.join(tempDir, 'animated.png');
  const output = path.join(tempDir, 'animated-apng.gif');
  const fixture = spawnSync(PYTHON, [
    '-c',
    "from PIL import Image; import sys; a=Image.new('RGBA',(32,32),(255,0,0,255)); b=Image.new('RGBA',(32,32),(0,0,255,255)); a.save(sys.argv[1],format='PNG',save_all=True,append_images=[b],duration=100,loop=0)",
    input
  ], { encoding: 'utf8' });
  expect(fixture.status).toBe(0);

  const response = await convertGif(input, output);

  expect(response).toEqual(expect.objectContaining({ success: true, sourceRemoved: true, output }));
  expect(fs.existsSync(input)).toBe(false);
  const gif = fs.readFileSync(output);
  expect(/^GIF8[79]a/.test(gif.toString('ascii', 0, 6))).toBe(true);
  const probe = spawnSync(FFPROBE, [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=nb_read_frames', '-of',
    'default=nokey=1:noprint_wrappers=1', output
  ], { encoding: 'utf8' });
  expect(probe.status).toBe(0);
  expect(Number(probe.stdout.trim())).toBeGreaterThan(1);
});

conversionTest('failed conversion preserves the original and leaves no partial GIF', async () => {
  const input = path.join(tempDir, 'broken.webp');
  const output = path.join(tempDir, 'broken.gif');
  fs.writeFileSync(input, 'not an image');

  const response = await convertGif(input, output);

  expect(response.success).toBe(false);
  expect(fs.readFileSync(input, 'utf8')).toBe('not an image');
  expect(fs.existsSync(output)).toBe(false);
});
