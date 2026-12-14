// One-shot SICRY round-trip through the real native host: spawn host.js, send one
// length-prefixed frame {action:'sicryLinks', url}, read the reply frames until the
// matching requestId arrives, print a JSON summary. No browser involved.
//
//   node tools/sicry-probe.mjs [url] [--socks socks5h://127.0.0.1:9055]
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const socksIdx = args.indexOf('--socks');
const socks = socksIdx >= 0 ? args.splice(socksIdx, 2)[1] : 'socks5h://127.0.0.1:9055';
const url = args[0] || 'https://justthegays.tv/p6921/trending-recent';

const child = spawn(process.execPath, [path.join(ROOT, 'native-host', 'host.js')], {
  env: {
    ...process.env,
    ABLIERATED_HOST_ROOTS: process.env.ABLIERATED_HOST_ROOTS || 'A:/Downloads/Ablierated',
    ABLIERATED_TOR_SOCKS: socks,
    ABLIERATED_TOOL_VERIFY: '0'
  },
  stdio: ['pipe', 'pipe', 'pipe']
});

let buffer = Buffer.alloc(0);
let stderrText = '';
const replies = [];
child.stdout.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    if (buffer.length < 4) break;
    const len = buffer.readUInt32LE(0);
    if (buffer.length < 4 + len) break;
    const body = buffer.subarray(4, 4 + len).toString('utf8');
    buffer = buffer.subarray(4 + len);
    try { replies.push(JSON.parse(body)); } catch { replies.push({ unparsed: body.slice(0, 200) }); }
  }
});
child.stderr.on('data', (d) => { stderrText += String(d); });

const body = Buffer.from(JSON.stringify({ action: 'sicryLinks', url, requestId: 'probe-1' }), 'utf8');
const frame = Buffer.alloc(4 + body.length);
frame.writeUInt32LE(body.length, 0);
body.copy(frame, 4);
child.stdin.write(frame);
child.stdin.end();

const started = Date.now();
const waited = setInterval(() => {
  const hit = replies.find((r) => r.requestId === 'probe-1');
  if (hit || Date.now() - started > 150000 || child.exitCode !== null) {
    clearInterval(waited);
    const links = hit && Array.isArray(hit.links) ? hit.links : [];
    // Two different things get confused for each other on this site: the video cards
// (/video/slug) and the category nav (/pNNN/slug). Count them separately.
const videoLinks = links.filter((l) => /\/video\//i.test(l.href)).length;
const pageLinks = links.filter((l) => /\/p\d+\//i.test(l.href)).length;
    console.log(JSON.stringify({
      url, socks, elapsedMs: Date.now() - started,
      exitCode: child.exitCode,
      reply: hit ? {
        success: hit.success, viaTor: hit.viaTor, socks: hit.socks, status: hit.status,
        error: hit.error, sicryMissing: hit.sicryMissing || null,
        linkCap: hit.linkCap === undefined ? null : hit.linkCap, links: links.length, videoLinks, pageLinks
      } : null,
      otherReplies: replies.filter((r) => r !== hit).map((r) => r.action || r.error || 'unknown').slice(0, 8),
      stderrTail: stderrText.split(/\r?\n/).filter(Boolean).slice(-4)
    }, null, 2));
    if (!child.killed) child.kill();
    process.exit(hit ? 0 : 2);
  }
}, 200);
