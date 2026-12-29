'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { hostFromUrl } = require('../lib/host-normalizer.js');

const HOST_NAME = 'com.ablierated.media_downloader';
const DEFAULT_TEMPLATE = '%(title)s.%(ext)s';
// M-28: the largest inbound message the host will buffer. Host-to-extension
// messages are small JSON; anything past this is a broken or hostile peer.
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

// M-27: a SIGKILLed run leaves its jar behind; the removal paths never see it.
// Sweep jars older than a day on every write so wreckage has a bound.
// RT-007: jars live in the operator's own profile, not %TEMP%. %TEMP% is
// world-readable for any local account; this directory is created tight
// (inheritance cut, owner + SYSTEM) the first time it is used. yt-dlp reads it
// as the same user, so nothing about the invocation changes.
let jarDirReady = false;

function jarDir() {
  return path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Ablierated', 'jars');
}

function ensureJarDir() {
  const dir = jarDir();
  fs.mkdirSync(dir, { recursive: true });
  if (jarDirReady) {
    return dir;
  }
  jarDirReady = true;
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch (ignored) {
      // Best effort; the mode is advisory beside the DACL.
    }
    return dir;
  }
  // Same shape as the hub's _tighten_acl: cut inheritance, grant owner and
  // SYSTEM only. Best effort — a failure must not stop a download.
  try {
    const user = process.env.USERNAME || '';
    if (!user) {
      return dir;
    }
    require('child_process').execFileSync('icacls', [
      dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, 'SYSTEM:(OI)(CI)F'
    ], { stdio: 'ignore', timeout: 10000 });
  } catch (ignored) {
    // Already tight, or icacls refused; the jar still works.
  }
  return dir;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but we may not signal it.
    return error && error.code === 'EPERM';
  }
}

// Every jar present at start belongs to a process that is gone, because a
// running host keeps its own jar only for the life of the job. The name carries
// the pid, so a second browser profile's host is spared: only dead pids go.
function sweepStaleCookieJars() {
  let dir;
  try {
    dir = jarDir();
    if (!fs.existsSync(dir)) {
      return;
    }
  } catch (ignored) {
    return;
  }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith('ablierated-cookies-') || !name.endsWith('.txt')) {
        continue;
      }
      const owner = Number((name.match(/^ablierated-cookies-(\d+)-/) || [])[1]);
      if (owner === process.pid) {
        continue;
      }
      if (Number.isFinite(owner) && owner > 0 && pidAlive(owner)) {
        continue;
      }
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch (ignored) {
        // Another run owns it, or it vanished mid-sweep; either is fine.
      }
    }
  } catch (ignored) {
    // The sweep is best-effort; the download must not fail because of it.
  }
}

// The browser gives the host one pipe for stdout and stderr, so the wrapper cannot redirect
// stderr to a file without breaking that pipe. Diagnostics go to our own log file instead,
// written by this process rather than by a shell redirect.
const DIAG_LOG = path.join(__dirname, 'host-stderr.log');

const DIAG_LOG_MAX_BYTES = 1024 * 1024;
const DIAG_LOG_KEEP_BYTES = 256 * 1024;

// One download-start line carried the whole 6.6 MB base64 of a data: URL and turned a
// 256 KB diagnostic into a 6.9 MB file with a single line in it, unreadable from the
// other end of the share. Values are what make lines long, so the cap belongs where
// the line is written, not in each caller.
const DIAG_LINE_MAX_CHARS = 4096;

// Rotation only ran at host start, and a long-lived session spamming one line per
// progress message (the EPIPE case: 5413 lines in one session) grew past the cap
// until the next launch. Rotating every 500 appends costs one stat over SMB, which
// is nothing next to a spawn.
let diagAppends = 0;

function logDiag(label, detail) {
  try {
    // RT-013: a newline in detail forged extra log lines; one record must be one
    // line. The escape keeps the break visible instead of deleting it.
    const text = String(detail).replace(/\r\n|\r|\n/g, '\\n');
    const clipped = text.length > DIAG_LINE_MAX_CHARS
      ? `${text.slice(0, DIAG_LINE_MAX_CHARS)}... [+${text.length - DIAG_LINE_MAX_CHARS} chars]`
      : text;
    fs.appendFileSync(DIAG_LOG, `${new Date().toISOString()} [${label}] ${clipped}\n`);
    if (++diagAppends % 500 === 0) {
      rotateDiagLog();
    }
  } catch (error) {
    // Diagnostics are best-effort; never let logging take the host down.
  }
}

// This log has only ever grown: a host left running against a closed stdout pipe
// appended one EPIPE line per progress message (5414 of the 5426 lines in the log
// shipped with this checkout were EPIPE). Trim to the tail when the host starts,
// which is the only moment a rewrite is cheap.
function rotateDiagLog() {
  try {
    const stats = fs.statSync(DIAG_LOG);
    if (stats.size <= DIAG_LOG_MAX_BYTES) {
      return;
    }
    const handle = fs.openSync(DIAG_LOG, 'r');
    const buffer = Buffer.alloc(DIAG_LOG_KEEP_BYTES);
    let read = 0;
    try {
      read = fs.readSync(handle, buffer, 0, DIAG_LOG_KEEP_BYTES, stats.size - DIAG_LOG_KEEP_BYTES);
    } finally {
      fs.closeSync(handle);
    }
    // Drop the first (possibly half-written, possibly split mid-character) line.
    const tail = buffer.slice(0, read).toString('utf8').replace(/^[^\n]*\n/, '');
    fs.writeFileSync(DIAG_LOG, tail);
  } catch (error) {
    // Best-effort; a locked or missing log must not stop the host starting.
  }
}

process.on('uncaughtException', (error) => {
  logDiag('uncaughtException', (error && error.stack) || String(error));
  killAllJobs();
  process.exit(1);
});
function handleUnhandledRejection(reason) {
  logDiag('unhandledRejection', (reason && reason.stack) || String(reason));
}
// A dead stdout pipe (the browser closed its end mid-write) must not kill the host:
// EPIPE surfaces as an unhandled stream 'error', which would otherwise exit(1) here
// and leave any running yt-dlp child orphaned with no one left to cancel it.
//
// The pipe is terminal — a native-messaging stdout that has EPIPE'd never takes a
// message again — so after the first failure the host stops writing instead of
// writing forever into a broken pipe. That keeps the child running to completion
// (the file still lands, and the extension picks the record up on recovery) while
// stopping the per-progress-line log growth.
let stdoutDead = false;
function handleStdoutError(error) {
  const detail = (error && error.code) || (error && error.message) || String(error);
  if (!stdoutDead) {
    logDiag('stdout', `pipe closed by the browser: ${detail}`);
    stdoutDead = true;
    // Writes that were accepted before the failure may never report back, and a
    // non-zero pendingWrites holds maybeExit() forever once stdin closes.
    pendingWrites = 0;
    maybeExit();
  }
}
function handleProcessExit(code) {
  if (code !== 0) {
    logDiag('exit', `code ${code}`);
  }
  // Normal or abnormal exit: no spawned child may outlive the host.
  killAllJobs();
}

// Tor is an optional privacy layer, not a dependency: when a SOCKS endpoint answers,
// every yt-dlp call is routed through it; when none does, jobs fall back to a direct
// connection. The resolved proxy (or null for direct) travels with each request.
const DEFAULT_TOR_SOCKS = 'socks5h://127.0.0.1:9150';

// One vocabulary for every lane: the media-kind containers live in lib/.
const MEDIA_KINDS = require('../lib/media-kinds.js');
const MEDIA_EXTENSIONS = MEDIA_KINDS.MEDIA_EXTENSIONS;

function torSocksUrl(message) {
  const fromMessage = message && typeof message.torSocks === 'string' ? message.torSocks.trim() : '';
  if (fromMessage) {
    // M-25: the proxy goes into yt-dlp's argv; only a proxy-shaped URL passes.
    if (/^(socks5|socks5h|socks4|http|https):\/\//i.test(fromMessage)) {
      return fromMessage;
    }
    logDiag('proxy-rejected', `torSocks is not a proxy url: ${fromMessage.slice(0, 100)}`);
    return null;
  }
  const fromEnv = (process.env.ABLIERATED_TOR_SOCKS || '').trim();
  return fromEnv || DEFAULT_TOR_SOCKS;
}

// Resolve the proxy for a job: the SOCKS endpoint if one answers, otherwise direct.
async function resolveProxy(message) {
  const socksUrl = torSocksUrl(message);
  const reachable = await checkTorSocks(socksUrl);
  return reachable.ok ? socksUrl : null;
}

// A 403/429 from an exit node is not the site's verdict: Cloudflare and friends
// block data-centre IPs wholesale, and the same page answers 200 from a home
// connection (measured: SoundCloud). One classified retry without the proxy is
// the difference between "site unsupported" and "Tor exit blocked". Reported in
// the reply, never silent.
const PROXY_BLOCKED = /(?:^|\D)(?:403|429|503)(?:\D|$)|Forbidden|Too Many Requests|Service Unavailable|unusual traffic|Just a moment|Enable JavaScript and cookies|Access denied|captcha/i;

// The fallback below is a judgement made on text nobody here controls, so the
// evidence has to travel with the decision: which line matched, not a boolean.
function proxyBlockedLine(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (PROXY_BLOCKED.test(line)) {
      return line.trim();
    }
  }
  return null;
}

function proxyBlocked(text) {
  return proxyBlockedLine(text) !== null;
}

// Drop an `--proxy <url>` pair so the same argument list can run direct.
function withoutProxyFlag(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--proxy') {
      i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

// yt-dlp and its download threads must use the resolved proxy: `--proxy` alone is not
// a guarantee, so verify the SOCKS endpoint answers before letting a job start.
function parseProxyAddress(raw) {
  const value = String(raw || '').trim();
  if (!value) return { error: 'unparseable Tor SOCKS address: (empty)' };
  const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  const scheme = (match ? match[1] : 'tcp').toLowerCase();
  if (!['tcp', 'socks5', 'socks5h', 'socks4', 'http', 'https'].includes(scheme)) {
    return { error: `unsupported proxy scheme: ${scheme}` };
  }
  try {
    const parsed = new URL(match ? value : `tcp://${value}`);
    const bracketed = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']');
    const host = bracketed ? parsed.hostname.slice(1, -1) : parsed.hostname;
    const port = Number(parsed.port || (scheme === 'http' ? 8080 : scheme === 'https' ? 443 : 1080));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { error: `unparseable Tor SOCKS address: ${raw}` };
    }
    return { scheme, host, port };
  } catch (error) {
    return { error: `unparseable Tor SOCKS address: ${raw}` };
  }
}

function checkTorSocks(socksUrl, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const parsed = parseProxyAddress(socksUrl);
    if (parsed.error) {
      resolve({ ok: false, error: parsed.error });
      return;
    }
    const { scheme, host, port } = parsed;
    const address = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
    const socket = scheme === 'https'
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    let settled = false;
    let stage = scheme === 'socks5' || scheme === 'socks5h'
      ? 'greeting'
      : scheme === 'socks4' ? 'socks4' : scheme === 'http' || scheme === 'https' ? 'http' : 'tcp';
    let buffer = Buffer.alloc(0);
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    const fail = (error) => done({
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    });
    const process = () => {
      while (!settled) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          const version = buffer[0];
          const method = buffer[1];
          buffer = buffer.subarray(2);
          if (version !== 5 || method !== 0) {
            fail(`SOCKS5 greeting failed (version ${version}, method ${method})`);
            return;
          }
          stage = 'connect';
          const domain = Buffer.from('example.com', 'ascii');
          const request = Buffer.concat([
            Buffer.from([5, 1, 0, 3, domain.length]),
            domain,
            Buffer.from([0, 80])
          ]);
          try { socket.write(request); } catch (error) { fail(error); return; }
        }
        if (stage === 'connect') {
          if (buffer.length < 2) return;
          const version = buffer[0];
          const status = buffer[1];
          if (version !== 5 || status !== 0) {
            fail(`SOCKS5 CONNECT failed (version ${version}, status ${status})`);
            return;
          }
          done({ ok: true, host, port });
          return;
        }
        if (stage === 'socks4') {
          if (buffer.length < 8) return;
          if (buffer[0] !== 0 || buffer[1] !== 90) {
            fail(`SOCKS4 CONNECT failed (response ${buffer[0]}, status ${buffer[1]})`);
            return;
          }
          done({ ok: true, host, port });
          return;
        }
        if (stage === 'http') {
          const end = buffer.indexOf('\r\n\r\n');
          if (end < 0) return;
          const header = buffer.subarray(0, end).toString('latin1');
          const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(header);
          if (!status) {
            fail(`HTTP CONNECT failed: malformed response from ${address}`);
            return;
          }
          if (Number(status[1]) < 200 || Number(status[1]) >= 300) {
            fail(`HTTP CONNECT failed (${status[1]}) from ${address}`);
            return;
          }
          done({ ok: true, host, port });
          return;
        }
        return;
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => fail(`no response from ${address} (Tor not running?)`));
    socket.once('error', (error) => fail(`${address} refused (${error.code || error.message}). Tor is probably not running - open Tor Browser, or point the Tor SOCKS setting at a running daemon.`));
    socket.once('close', () => {
      if (!settled) fail(`SOCKS endpoint ${address} closed before the probe completed`);
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      process();
    });
    const connected = scheme === 'https' ? 'secureConnect' : 'connect';
    socket.once(connected, () => {
      if (stage === 'tcp') {
        done({ ok: true, host, port });
        return;
      }
      try {
        if (stage === 'http') {
          socket.write('CONNECT example.com:80 HTTP/1.1\r\nHost: example.com:80\r\n\r\n');
        } else if (stage === 'socks4') {
          const domain = Buffer.from('example.com', 'ascii');
          socket.write(Buffer.concat([
            Buffer.from([4, 1, 0, 80, 0, 0, 0, 1, 0]),
            domain,
            Buffer.from([0])
          ]));
        } else {
          socket.write(Buffer.from([5, 1, 0]));
        }
      } catch (error) { fail(error); }
    });
  });
}


// Machine-local tool locations, same pattern as library-target.txt. Chrome spawns this
// host with its own environment: the interactive shell's PATH is not inherited, and a
// drive letter mapped in one session does not exist in another. So the paths that matter
// are written down beside the host instead of being guessed from the environment.
// Keys are the bare tool names; unknown keys are ignored.
const TOOL_PATH_FILE = path.join(__dirname, 'tool-paths.txt');

function toolConfig() {
  // The override exists so a test, or an install that keeps its configuration outside
  // the extension folder, can point at a different file without editing the real one.
  const configuredFile = String(process.env.ABLIERATED_TOOL_PATH_FILE || TOOL_PATH_FILE).trim();
  try {
    const config = {};
    for (const rawLine of fs.readFileSync(configuredFile, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) {
        continue;
      }
      const separator = line.indexOf('=');
      if (separator < 1) {
        continue;
      }
      config[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
    }
    return config;
  } catch (error) {
    // No file: this machine has no local overrides, which is the normal case for a
    // clone that has never been configured.
    return {};
  }
}

// Resolve a tool to a concrete path when one exists, otherwise fall back to the
// bare name and let the OS resolve it via PATH. A hardcoded path that moves
// would otherwise fail silently and only surface as a confusing download error.
// Order: environment variable, tool-paths.txt, hardcoded candidates, PATH walk.
function resolveTool(envVar, candidates, bareName) {
  const fromEnv = envVar ? process.env[envVar] : null;
  const configured = toolConfig()[String(bareName).toLowerCase()];
  for (const candidate of [fromEnv, configured].concat(candidates).filter(Boolean)) {
    if (candidate === bareName) {
      continue;
    }
    try {
      if (fs.existsSync(candidate)) {
        // Absolute: a relative PATH entry would otherwise travel into argv as-is
        // and be re-resolved against whatever cwd the child happened to get.
        return path.resolve(candidate);
      }
    } catch (error) {
      // Unreadable candidate: try the next one.
    }
  }

  // existsSync('ffmpeg') alone is only true when a file of that exact name sits in
  // the cwd, so a tool installed on PATH was reported missing. Walk PATH instead.
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(dir, bareName + extension);
      try {
        if (fs.existsSync(candidate)) {
          return path.resolve(candidate);
        }
      } catch (error) {
        // Unreadable candidate: try the next one.
      }
    }
  }
  return bareName;
}

// ffmpeg is the one tool with no reliable PATH entry on this deployment: the WinGet
// links folder that holds it is a per-user PATH addition, which Chrome's host process
// does not inherit, and "A:\HypnoForge\tools" is how the *other* machine spells the
// share root - drive letters are session-scoped, so the UNC form and the local C:
// copy have to be listed as well. tool-paths.txt overrides all of these when present.
const WINGET_LINKS_DIR = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links')
  : null;

const FFMPEG_PATH = resolveTool('ABLIERATED_FFMPEG_PATH', [
  'A:\\HypnoForge\\tools\\ffmpeg.exe',
  '\\\\10.254.46.1\\A\\HypnoForge\\tools\\ffmpeg.exe',
  'C:\\AI-Apps\\HypnoForge\\tools\\ffmpeg.exe',
  WINGET_LINKS_DIR ? path.join(WINGET_LINKS_DIR, 'ffmpeg.exe') : null
], 'ffmpeg');

const YTDLP_PATH = resolveTool('ABLIERATED_YTDLP_PATH', [
  'C:\\Python314\\Scripts\\yt-dlp.exe',
  'C:\\Python314\\Scripts\\yt-dlp',
  // A second install location on this machine; the Scripts folder above is not on
  // every PATH, and neither is this one, so the absolute path is the only guarantee.
  'C:\\Users\\USERPC\\AppData\\Local\\Programs\\Python\\Python314\\Scripts\\yt-dlp.exe'
], 'yt-dlp');

// POSIX distributions ship `python3`; a bare `python` is a Windows-ism (at best a
// venv or Homebrew alias), so the fallback that works on this machine names a binary
// that does not exist anywhere else, and the spawn fails at request time with
// `spawn python ENOENT` — which is what the animated-raster GIF tests hit on Linux.
const PYTHON_PATH = resolveTool('ABLIERATED_PYTHON_PATH', [
  'C:\\Python314\\python.exe'
], process.platform === 'win32' ? 'python' : 'python3');

// The widepipe plan ends in mp4decrypt; without it a protected download stops at
// the plan. Bento4 ships it as a standalone exe, so an absolute path is the whole
// requirement (same PATH-blindness as ffmpeg above).
const MP4DECRYPT_PATH = resolveTool('ABLIERATED_MP4DECRYPT_PATH', [
  'C:\\AI-Apps\\Bento4\\mp4decrypt.exe',
  WINGET_LINKS_DIR ? path.join(WINGET_LINKS_DIR, 'mp4decrypt.exe') : null
], 'mp4decrypt');

// yt-dlp needs a JavaScript runtime to solve YouTube's signature/nsig challenges; without
// one it warns "some formats may be missing" and hands back URLs that 403 on fetch. The
// host itself already runs on Node, so process.execPath is the reliable choice.
const NODE_PATH = resolveTool('ABLIERATED_NODE_PATH', [process.execPath], 'node');

// Paywall-bypass fallback shipped beside the host (needs requests + beautifulsoup4).
const BYPASS_SCRIPT = path.join(__dirname, 'bypass.py');
const CONVERT_GIF_SCRIPT = path.join(__dirname, 'convert_gif.py');
// The extension's Widevine exchange runs on the widepipe pipeline (allowlist,
// redirect confinement, classified denial, key handoff/mux plan) through the
// operator's live device plugin. It is a repo sibling rather than a pip
// install, so the spawn needs this as cwd and `python -m widepipe` to resolve
// the package; widevine.py stays the reference the in-worker web-only build
// (lib/widevine-web.js) was ported from.
const WIDEPIPE_ROOT = path.resolve(path.join(__dirname, '..', 'widepipe'));

let inFlight = 0;
let stdinClosed = false;
let pendingWrites = 0;

// Running yt-dlp child processes, keyed by job id, so a download can be cancelled
// and so the host knows not to exit while one is still writing files.
const jobs = new Map();

// yt-dlp owns its worker slot only until handoff. Keep a second, host-side lane
// so escalation cannot turn a two-download setting into a dozen child processes.
// The host survives worker restarts, which is why this bound lives here rather
// than only in the extension's in-memory engine.
let downloadLaneLimit = Math.max(1, Math.min(8, Number(process.env.ABLIERATED_DOWNLOAD_CONCURRENCY) || 2));
let downloadLaneActive = 0;
const downloadLaneWaiters = [];

function drainDownloadLane() {
  while (downloadLaneActive < downloadLaneLimit && downloadLaneWaiters.length > 0) {
    downloadLaneActive += 1;
    downloadLaneWaiters.shift()();
  }
}

function acquireDownloadLane(message) {
  const requested = Number(message && message.concurrency);
  if (Number.isFinite(requested) && requested > 0) {
    downloadLaneLimit = Math.max(1, Math.min(8, Math.floor(requested)));
  }
  return new Promise(resolve => {
    downloadLaneWaiters.push(resolve);
    drainDownloadLane();
  });
}

function releaseDownloadLane() {
  downloadLaneActive = Math.max(0, downloadLaneActive - 1);
  drainDownloadLane();
}

// Helper children (bypass.py, widepipe, ffmpeg conversions) have no job id — they
// belong to the request that started them, so they are tracked by requestId. The
// popup's Stop button knows a job id, but the same `cancel` frame from the worker
// can carry a requestId and reach these.
const liveChildren = new Map();

// A child that has spawned its own children (yt-dlp starts ffmpeg for every
// merge) survives `child.kill()`: only the wrapper dies and the encode keeps
// running against the partial file. Kill the whole tree. POSIX needs the group,
// which is why runProcess spawns detached there (negative pid targets it).
function killTree(child) {
  if (!child || child.pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true },
        () => { /* the close handler settles the promise */ });
    } catch (error) {
      // taskkill missing: the plain kill below is still worth a try.
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch (error) {
      // Not a group leader (or already gone): fall through to the direct kill.
    }
  }
  try {
    child.kill();
  } catch (error) {
    // Already gone; the caller's close handler is the authority either way.
  }
}

function killAllJobs() {
  for (const child of jobs.values()) {
    killTree(child);
  }
  for (const child of liveChildren.values()) {
    killTree(child);
  }
  jobs.clear();
  liveChildren.clear();
}

function maybeExit() {
  if (stdinClosed && inFlight === 0 && pendingWrites === 0) {
    process.exit(0);
  }
}

// The browser holds this pipe; a broken one must log and drain, never take the
// host down. The write callback still runs with an error, so pendingWrites is
// released exactly once per accepted write, and a synchronously rejected write
// (already-closed pipe) is caught here.
//
// Chrome's native-messaging limit is 4 MiB per message (1 MiB inbound). A probe or
// a yt-dlp file list that grows past it is dropped by the browser with no error on
// our side, so it is rejected here instead and reported like any other failure.
const MAX_OUTBOUND_BYTES = 4 * 1024 * 1024;

function sendMessage(message) {
  if (stdoutDead) {
    return false;
  }
  const json = Buffer.from(JSON.stringify(message), 'utf8');
  if (json.length > MAX_OUTBOUND_BYTES) {
    logDiag('sendMessage', `refused ${json.length} bytes over the 4 MiB pipe limit`);
    return false;
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  const payload = Buffer.concat([header, json]);
  pendingWrites++;
  try {
    process.stdout.write(payload, () => {
      pendingWrites--;
      maybeExit();
    });
    return true;
  } catch (error) {
    pendingWrites--;
    logDiag('sendMessage', `stdout write failed: ${(error && error.code) || (error && error.message) || String(error)}`);
    return false;
  }
}

// Tags and cover art go into the file itself, so they cost nothing on disk and survive
// a rename. Off means a byte-for-byte copy of what the site served. The cover needs
// ffmpeg and cannot live in webm, so that format gets metadata plus the info.json
// sidecar only.
// RT-016's cause, not its reporting: yt-dlp's ffmpeg postprocessors try to read
// the file they were handed, and a text or launcher body is not readable as
// media. The download is still correct, so the fix is to not ask for embedding
// on a body that cannot carry it. An unknown extension keeps today's behaviour.
const NON_MEDIA_EXTENSIONS = new Set([
  'txt', 'html', 'htm', 'cmd', 'bat', 'js', 'mjs', 'json', 'xml', 'css', 'csv',
  'md', 'log', 'ini', 'yaml', 'yml', 'sh', 'ps1', 'py', 'cfg', 'conf', 'svg'
]);

function bodyIsMedia(url) {
  try {
    const last = new URL(String(url)).pathname.split('/').pop() || '';
    const ext = last.includes('.') ? last.split('.').pop().toLowerCase() : '';
    if (!ext) {
      return true;
    }
    return !NON_MEDIA_EXTENSIONS.has(ext);
  } catch (error) {
    return true;
  }
}

function metadataArgs({ hasFfmpeg, format, wanted }) {
  if (wanted === false) {
    return [];
  }
  // yt-dlp's own artifact, and it needs no ffmpeg. This is the record that survives
  // when the container cannot hold a cover (webm/opus/VP9/AV1) or when the box has
  // no ffmpeg at all, which is the case people mean when they ask "did it keep the
  // metadata?". Written as <media file>.info.json beside the download.
  const args = ['--write-info-json'];
  if (!hasFfmpeg) {
    return args;
  }
  args.push('--add-metadata');
  if (!/webm|opus|vp9|av01/i.test(String(format || ''))) {
    // PNG covers embed fine but the Windows shell and several players show nothing;
    // JPEG is the form a cover is meant to be.
    args.push('--embed-thumbnail', '--convert-thumbnails', 'jpg');
  }
  return args;
}

// The chunk engine fetches bytes itself, so nothing on the network side knows the
// title, the page it came from, or the site. Without a sidecar the library holds an
// opaque blob and the scraped record dies with the browser's IndexedDB. Named
// <media basename>.json so a name index lists it next to the file it describes and
// a media dedupe pass still sees exactly one media item per download.
function writeSidecar(target, metadata) {
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }
  const base = path.basename(target);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const metaDir = path.join(path.dirname(target), '.metadata');
  try { fs.mkdirSync(metaDir, { recursive: true }); } catch (e) { /* dir exists */ }
  const sidecar = path.join(metaDir, `${stem}.json`);
  const record = Object.assign({}, metadata, {
    savedPath: target,
    savedAt: new Date().toISOString()
  });
  try {
    fs.writeFileSync(sidecar, JSON.stringify(record, null, 2), 'utf8');
    return sidecar;
  } catch (error) {
    // The media file is delivered; the record is a bonus. Never fail a move over it.
    logDiag('sidecar', `write failed for ${sidecar}: ${error.message}`);
    return null;
  }
}

// Every frame is JSON, and JSON.parse will happily hand back a number where a
// path belongs or the string "false" where a boundary-widening flag belongs —
// `Boolean("false")` is true, so a stringly-typed sender used to widen. Handlers
// stay readable by trusting their fields; this is the single place that checks.
// Values JSON cannot express (undefined) are left for the handler's own required
// checks, so a missing field still reads as missing.
const STRING_FIELDS = new Set([
  'requestId', 'url', 'output', 'outputDir', 'input', 'path', 'format', 'device',
  'mergeId', 'cookiesBrowser', 'manifestUrl', 'jobId', 'cookieHeader', 'authHeader', 'torSocks',
  'licenseUrl', 'licenceUrl', 'template', 'streamType', 'sha256', 'mode',
  'mimeType', 'event', 'base64'
]);
const BOOLEAN_FIELDS = new Set(['playlist', 'embedMetadata', 'dryRun', 'deleteSource']);
const STRING_ARRAY_FIELDS = new Set(['urls', 'inputs', 'headers']);

function badRequest(field, expected) {
  return {
    ok: false,
    field,
    error: field
      ? `bad-request: '${field}' must be ${expected}`
      : `bad-request: ${expected}`
  };
}

function coerceMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return badRequest(null, 'a JSON object');
  }
  if (typeof message.action !== 'string' || message.action === '') {
    return badRequest('action', 'a non-empty string');
  }

  for (const field of STRING_FIELDS) {
    const value = message[field];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') continue;
    // Numbers and booleans are unambiguous as text; anything with structure is
    // not, because the string form a handler would see is "[object Object]".
    if (typeof value === 'number' || typeof value === 'boolean') {
      message[field] = String(value);
      continue;
    }
    return badRequest(field, 'a string');
  }

  for (const field of BOOLEAN_FIELDS) {
    const value = message[field];
    if (value === undefined || value === null) continue;
    if (typeof value === 'boolean') continue;
    if (value === 'true' || value === 'false') {
      message[field] = value === 'true';
      continue;
    }
    if (value === 1 || value === 0) {
      message[field] = value === 1;
      continue;
    }
    return badRequest(field, 'a boolean');
  }

  for (const field of STRING_ARRAY_FIELDS) {
    const value = message[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      return badRequest(field, 'an array of strings');
    }
    for (let i = 0; i < value.length; i += 1) {
      const entry = value[i];
      if (typeof entry === 'string') continue;
      if (typeof entry === 'number' || typeof entry === 'boolean') {
        value[i] = String(entry);
        continue;
      }
      return badRequest(`${field}[${i}]`, 'a string');
    }
  }

  if (message.metadata !== undefined && message.metadata !== null) {
    if (typeof message.metadata !== 'object' || Array.isArray(message.metadata)) {
      return badRequest('metadata', 'an object');
    }
  }

  return { ok: true, message };
}

function readMessages(onMessage) {
  let buffer = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      // M-28: the declared length is a promise the sender makes; nothing else
      // bounds it. A hostile or broken peer streaming a 4 GB frame would grow
      // the buffer until the host died. Refuse past the cap and drop the pipe.
      if (length > MAX_FRAME_BYTES) {
        sendMessage({
          success: false,
          error: `frame of ${length} bytes exceeds the ${MAX_FRAME_BYTES}-byte cap`
        });
        buffer = Buffer.alloc(0);
        process.stdin.destroy();
        break;
      }
      if (buffer.length < 4 + length) {
        break;
      }
      const json = buffer.slice(4, 4 + length).toString('utf8');
      buffer = buffer.slice(4 + length);
      let message;
      try {
        message = JSON.parse(json);
      } catch (error) {
        sendMessage({ success: false, code: 'bad-request', error: 'Malformed message' });
        continue;
      }
      const coerced = coerceMessage(message);
      if (!coerced.ok) {
        sendMessage({
          requestId: message && typeof message === 'object' ? message.requestId : undefined,
          success: false,
          code: 'bad-request',
          field: coerced.field,
          error: coerced.error
        });
        continue;
      }
      message = coerced.message;
      inFlight++;
      Promise.resolve()
        .then(() => onMessage(message))
        .catch((error) => {
          try {
            sendMessage({
              requestId: message && message.requestId,
              jobId: message && message.jobId,
              success: false,
              error: String(error && error.message || error)
            });
          } catch (ignored) {
            // stdout may already be closed.
          }
        })
        .finally(() => {
          inFlight--;
          maybeExit();
        });
    }
  });
  process.stdin.on('end', () => { stdinClosed = true; maybeExit(); });
  process.stdin.on('error', () => { stdinClosed = true; maybeExit(); });
}

// A tool that never exits would hang the extension forever; kill it and
// resolve so the caller can report the failure.
const PROCESS_TIMEOUT_MS = 30 * 60 * 1000;

// Runs a tool to completion. `onLine` receives each stdout line as it arrives so
// long jobs can stream progress back to the extension.
function runProcess(tool, args, onLine, env, cwd, owner) {
  return new Promise((resolve) => {
    let child;
    const opts = { windowsHide: true };
    // POSIX: own process group, so killTree can take a tool's children with it.
    if (process.platform !== 'win32') {
      opts.detached = true;
    }
    if (env) {
      opts.env = env;
    }
    if (cwd) {
      opts.cwd = cwd;
    }
    try {
      child = spawnImpl(tool, args, opts);
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: `Failed to start ${tool}: ${error.message}` });
      return;
    }
    if (owner && child.pid !== undefined) {
      liveChildren.set(owner, child);
    }

    let stdout = '';
    let stderr = '';
    let pending = '';
    let settled = false;
    let timer = null;
    let graceTimer = null;
    let exited = false;
    let closed = false;
    let exitCode = null;
    let closeCode = null;
    let timedOut = false;
    const finish = async (code) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (owner && liveChildren.get(owner) === child) {
        liveChildren.delete(owner);
      }
      if (pending && onLine) {
        onLine(pending);
      }
      resolve({ code, stdout, stderr });
    };
    const maybeFinish = () => {
      if (!exited || !closed) return;
      finish(timedOut ? -1 : (exitCode ?? closeCode ?? -1));
    };

    timer = setTimeout(() => {
      timedOut = true;
      stderr += `\nTimed out after ${Math.round(PROCESS_TIMEOUT_MS / 60000)} minutes`;
      killTree(child);
      // A killed child normally emits both events. Keep a bounded fallback for
      // a broken stub or an OS that never delivers one of them.
      graceTimer = setTimeout(() => finish(-1), 1000);
      if (typeof graceTimer.unref === 'function') graceTimer.unref();
      maybeFinish();
    }, PROCESS_TIMEOUT_MS);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    child.stdout.on('data', (data) => {
      const text = data.toString();
      stdout += text;
      if (!onLine) return;
      pending += text;
      let index = pending.indexOf('\n');
      while (index !== -1) {
        const line = pending.slice(0, index).replace(/\r$/, '');
        pending = pending.slice(index + 1);
        if (line) onLine(line);
        index = pending.indexOf('\n');
      }
    });
    // yt-dlp uses \r for in-place progress when it thinks it is on a terminal;
    // --newline avoids that, but split on \r too so nothing is lost.
    child.stderr.on('data', (data) => { stderr += data.toString(); });
    child.on('error', (error) => {
      stderr += `Failed to start ${tool}: ${error.message}`;
      finish(-1);
    });
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      maybeFinish();
    });
    child.on('close', (code) => {
      closed = true;
      closeCode = code;
      maybeFinish();
    });
  });
}

async function toolVersion(tool, args) {
  const { code, stdout } = await runProcess(tool, args);
  if (code !== 0) return null;
  return (stdout.split(/\r?\n/)[0] || '').trim() || null;
}

// A pinned digest is evidence, not a gate: yt-dlp updates itself out of band and
// refusing on mismatch would brick the host after every update. A mismatch is
// logged with both digests so a surprise binary is visible after the fact, and a
// locked or half-written binary (an update in progress) gets one retry instead of
// taking the host down at startup.
const TOOL_PIN_FILE = path.join(__dirname, 'tool-pins.json');

function toolPins() {
  try {
    return JSON.parse(fs.readFileSync(TOOL_PIN_FILE, 'utf8'));
  } catch (error) {
    return {};
  }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verifyTool(tool, label, versionArgs) {
  if (!tool) {
    return { ok: false, error: `${label} not resolved` };
  }
  if (!path.isAbsolute(tool)) {
    // The bare-name fallback still runs through PATH, but the check cannot see
    // which file that will be, and a PATH hijack wins silently.
    return { ok: false, bare: true, error: `${label} resolved to a bare name: ${tool}` };
  }

  let locked = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.statSync(tool);
      locked = null;
      break;
    } catch (error) {
      locked = error;
      if (error.code !== 'EPERM' && error.code !== 'EACCES' && error.code !== 'EBUSY') {
        break;
      }
      // a running updater holds the file for a moment; give it one beat
      await sleep(250);
    }
  }
  if (locked) {
    return { ok: false, error: `${label} unusable at ${tool}: ${locked.code || locked.message}` };
  }

  const pin = toolPins()[path.basename(tool).toLowerCase()];
  let hashMatch = null;
  if (pin && pin.sha256) {
    try {
      const actual = sha256File(tool);
      hashMatch = actual === pin.sha256.toLowerCase();
      if (!hashMatch) {
        return { ok: true, hashMatch, expected: pin.sha256.toLowerCase(), actual };
      }
    } catch (error) {
      return { ok: false, error: `${label} unreadable at ${tool}: ${error.code || error.message}` };
    }
  }

  // The lock shows up at exec time as well; the version probe is the one that
  // proves the copy can actually start, which stat alone does not.
  let version = await toolVersion(tool, versionArgs);
  if (version === null) {
    await sleep(250);
    version = await toolVersion(tool, versionArgs);
  }
  if (version === null) {
    return { ok: false, error: `${label} did not run: ${tool}` };
  }
  return { ok: true, hashMatch, version };
}

// RT-001 residual: the extension cannot observe the roots, so it cannot tell
// whether a user's custom directory is inside them. This answers that — the
// list, not a constant, so a configured root set is what is compared against.
function handleRootsInfo(message) {
  sendMessage({
    requestId: message && message.requestId,
    success: true,
    roots: HOST_ROOTS
  });
}

async function handlePing(message) {
  const [ffmpeg, ytdlp] = await Promise.all([
    toolVersion(FFMPEG_PATH, ['-version']),
    toolVersion(YTDLP_PATH, ['--version'])
  ]);
  const socksUrl = torSocksUrl(message);
  const reachable = await checkTorSocks(socksUrl);
  sendMessage({
    requestId: message && message.requestId,
    success: true,
    host: HOST_NAME,
    ffmpeg,
    ffmpegPath: FFMPEG_PATH,
    ytdlp,
    ytdlpPath: YTDLP_PATH,
    template: DEFAULT_TEMPLATE,
    torSocks: socksUrl,
    torSocksReachable: reachable.ok,
    torSocksError: reachable.ok ? null : reachable.error
  });
}

// The ffmpeg complaints that mean "this is not a complete, openable stream":
// a fragmented MP4 with no init segment, or bytes that were never a container.
// Everything else (a codec it will not copy, a full disk) is a real remux failure.
const REMUX_UNPLAYABLE_PATTERN = /no tfhd was found|trun track id unknown|moov atom not found|Invalid data found when processing input|Error opening input|could not find code tag|Failed to open segment/i;

// True when ffmpeg's complaint is "I cannot open these bytes at all" rather than
// "I converted most of it and then hit something". The first kind will never be
// fixed by retrying, so the extension keeps the file and says so; the second is a
// real remux failure worth its own line.
function remuxUnplayable(stderr) {
  return REMUX_UNPLAYABLE_PATTERN.test(String(stderr || ''));
}

async function handleRemux(message) {
  if (!message.input || !message.output) {
    sendMessage({ requestId: message.requestId, success: false, error: 'remux requires input and output' });
    return;
  }
  const remuxInput = confinePath(message.input, 'remux input',
    { mutating: Boolean(message.deleteSource) });
  const remuxOutput = confinePath(message.output, 'remux output', { mutating: true });
  if (!remuxInput.ok || !remuxOutput.ok) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: remuxInput.ok ? remuxOutput.error : remuxInput.error
    });
    return;
  }
  message = { ...message, input: remuxInput.resolved, output: remuxOutput.resolved };

  const extension = path.extname(message.output);
  const stem = path.basename(message.output, extension);
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const temporary = path.join(path.dirname(message.output), `.${stem}.remux-${nonce}${extension}`);
  const args = [
    '-y',
    '-loglevel', 'error',
    '-i', message.input,
    '-c', 'copy',
    '-movflags', '+faststart',
    temporary
  ];

  let code = -1;
  let stderr = '';
  try {
    ({ code, stderr } = await runProcess(FFMPEG_PATH, args, undefined, undefined, undefined, message.requestId));
    if (code === 0 && !fs.existsSync(temporary)) {
      code = -1;
      stderr += '\nffmpeg exited 0 but produced no output';
    }
    if (code === 0) {
      // POSIX replaces atomically. Windows can refuse to replace an existing
      // destination, so use a rollback-safe backup only in that case.
      try {
        fs.renameSync(temporary, message.output);
      } catch (error) {
        if (!['EPERM', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        const backup = path.join(path.dirname(message.output), `.${stem}.remux-backup-${nonce}${extension}`);
        fs.renameSync(message.output, backup);
        try {
          fs.renameSync(temporary, message.output);
          fs.unlinkSync(backup);
        } catch (renameError) {
          if (fs.existsSync(backup) && !fs.existsSync(message.output)) {
            fs.renameSync(backup, message.output);
          }
          throw renameError;
        }
      }
      if (message.deleteSource && !sameFile(message.input, message.output)) {
        try { fs.unlinkSync(message.input); } catch (error) { /* best-effort source removal */ }
      }
      sendMessage({ requestId: message.requestId, success: true, output: message.output });
      return;
    }
  } catch (error) {
    code = -1;
    stderr = error.message;
  }

  try { fs.unlinkSync(temporary); } catch (error) { /* temporary cleanup is best-effort */ }
  sendMessage({
    requestId: message.requestId,
    success: false,
    unplayable: remuxUnplayable(stderr),
    evidence: (stderr || '').slice(0, 300),
    error: `ffmpeg exited with code ${code}: ${(stderr || '').slice(0, 500)}`
  });
}

function availableOutputPath(requested) {
  // Distinct from a case-only hit: on Windows existsSync("CASE.mp4") is true
  // when only "case.mp4" exists, and that is the same file, not a collision.
  let exact = false;
  let variant = false;
  try {
    const dir = path.dirname(requested);
    const base = path.basename(requested);
    const lower = base.toLowerCase();
    for (const name of fs.readdirSync(dir)) {
      if (name === base) exact = true;
      else if (name.toLowerCase() === lower) variant = true;
    }
  } catch (error) {
    return requested;
  }
  if (!exact) {
    if (variant || !fs.existsSync(requested)) return requested;
  }
  const parsed = path.parse(requested);
  for (let index = 1; index < 10000; index++) {
    const candidate = path.join(parsed.dir, `${parsed.name} (${index})${parsed.ext}`);
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`No available output filename for ${requested}`);
}

async function handleConvertGif(message) {
  if (!message.input || !message.output || !/\.(webp|png)$/i.test(message.input) || !/\.gif$/i.test(message.output)) {
    sendMessage({ requestId: message.requestId, success: false, error: 'convertGif requires a WebP/PNG input and GIF output' });
    return;
  }
  const gifInput = confinePath(message.input, 'convertGif input',
    { mutating: Boolean(message.deleteSource) });
  const gifOutput = confinePath(message.output, 'convertGif output', { mutating: true });
  if (!gifInput.ok || !gifOutput.ok) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: gifInput.ok ? gifOutput.error : gifInput.error
    });
    return;
  }
  message = { ...message, input: gifInput.resolved, output: gifOutput.resolved };

  const output = availableOutputPath(message.output);
  const { code, stdout, stderr } = await runProcess(PYTHON_PATH, [
    CONVERT_GIF_SCRIPT,
    message.input,
    output
  ], undefined, undefined, undefined, message.requestId);
  let valid = false;
  if (code === 0) {
    try {
      const header = Buffer.alloc(6);
      const fd = fs.openSync(output, 'r');
      fs.readSync(fd, header, 0, 6, 0);
      fs.closeSync(fd);
      valid = header.toString('ascii') === 'GIF87a' || header.toString('ascii') === 'GIF89a';
    } catch (error) {
      valid = false;
    }
  }

  if (code === 0 && valid) {
    let sourceRemoved = false;
    if (message.deleteSource) {
      try {
        fs.unlinkSync(message.input);
        sourceRemoved = true;
      } catch (error) {
        sourceRemoved = false;
      }
    }
    sendMessage({ requestId: message.requestId, success: true, output, sourceRemoved });
    return;
  }

  try {
    fs.unlinkSync(output);
  } catch (error) {
    // Partial output cleanup is best-effort; the source is never removed on failure.
  }
  sendMessage({
    requestId: message.requestId,
    success: false,
    error: code === 0 ? 'Image converter did not produce a valid GIF file' : `image converter exited with code ${code}: ${(stderr || stdout).slice(0, 500)}`
  });
}

// M-24: one confinement primitive, applied at every filesystem entry point.
// Roots come from ABLIERATED_HOST_ROOTS (the platform path-list). With roots
// unset, mutating actions fail closed and reads remain available. realpath resolves symlinks,
// so a link inside a root cannot point outside it.
const HOST_ROOTS = (process.env.ABLIERATED_HOST_ROOTS || '')
  .split(path.delimiter)
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((root) => path.resolve(root));
// RT-001 residual closure: the widening is an operator grant, not a message
// flag. ABLIERATED_HOST_EXTRA_ROOTS adds roots (same delimiter as the main
// list) for a user-configured output directory; ABLIERATED_HOST_ALLOW_OUTSIDE
// is the blunt instrument for an operator who needs write-anywhere. Both are
// logged once at startup. The sender's allowOutside message flag is inert:
// confinePath no longer reads it, so a compromised or malicious client cannot
// widen the boundary by setting a field.
const HOST_EXTRA_ROOTS = (process.env.ABLIERATED_HOST_EXTRA_ROOTS || '')
  .split(path.delimiter)
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((root) => path.resolve(root));
const HOST_ALLOW_OUTSIDE = process.env.ABLIERATED_HOST_ALLOW_OUTSIDE === '1'
  || String(process.env.ABLIERATED_HOST_ALLOW_OUTSIDE || '').toLowerCase() === 'true';
for (const extra of HOST_EXTRA_ROOTS) {
  HOST_ROOTS.push(extra);
}
if (HOST_EXTRA_ROOTS.length > 0) {
  logDiag('roots-extra', `extra roots from ABLIERATED_HOST_EXTRA_ROOTS: ${HOST_EXTRA_ROOTS.join(path.delimiter)}`);
}
if (HOST_ALLOW_OUTSIDE) {
  logDiag('roots-allow-outside', 'ABLIERATED_HOST_ALLOW_OUTSIDE is set; confinement accepts any absolute path');
}
const foldCase = process.platform === 'win32' ? (value) => value.toLowerCase() : (value) => value;
let rootsWarned = false;

function realpathAllowMissing(target) {
  const abs = path.resolve(target);
  const suffix = [];
  let current = abs;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return path.join(real, ...suffix);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return abs;
      const parent = path.dirname(current);
      if (parent === current) return abs;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function confinePath(candidate, what, opts) {
  const options = opts || {};
  const target = String(candidate || '');
  if (!target || !path.isAbsolute(target)) {
    return { ok: false, error: `${what} requires an absolute path` };
  }
  const abs = path.resolve(target);
  // Operator grant (RT-001 residual closure). The widening is an environment
  // grant logged at startup, not a flag the message sender controls; the
  // sender's allowOutside is inert and confinePath ignores it.
  if (HOST_ALLOW_OUTSIDE) {
    logDiag('path-override', `${what}: ${abs} permitted by operator grant`);
    return { ok: true, resolved: abs };
  }
  if (HOST_ROOTS.length === 0) {
    // RT-002: fail closed for anything that writes. A read (statFile, open
    // folder) can still answer; a write with no boundary is the case that
    // silently widens to the whole disk.
    if (options.mutating === true) {
      if (!rootsWarned) {
        rootsWarned = true;
        logDiag('roots-unconfigured', 'ABLIERATED_HOST_ROOTS is unset; confinement is off');
      }
      logDiag('roots-unconfigured-denied', `${what}: ${abs} refused, roots unset and this action writes`);
      return { ok: false, error: `${what}: roots unconfigured — set ABLIERATED_HOST_ROOTS` };
    }
    if (!rootsWarned) {
      rootsWarned = true;
      logDiag('roots-unconfigured', 'ABLIERATED_HOST_ROOTS is unset; path confinement is off');
    }
    return { ok: true, resolved: abs };
  }
  const real = realpathAllowMissing(abs);
  const within = (root) => {
    // Accept both the operator's lexical root and its real target. This keeps
    // existing grants valid while resolving symlinks in missing descendants.
    const candidates = new Set([root, realpathAllowMissing(root)]);
    return [...candidates].some((candidate) => foldCase(real) === foldCase(candidate)
      || foldCase(real).startsWith(foldCase(candidate) + path.sep));
  };
  if (HOST_ROOTS.some(within)) {
    return { ok: true, resolved: real };
  }
  logDiag('path-denied', `${what}: ${abs} outside configured roots`);
  return { ok: false, error: `${what}: path outside configured roots: ${abs}`
    + ' — add it to ABLIERATED_HOST_EXTRA_ROOTS, or set ABLIERATED_HOST_ALLOW_OUTSIDE=1' };
}

// Both engines confine chrome.downloads.download to the browser's own download folder,
// and neither can relocate a finished file: Chrome 157's own downloads schema lists
// removeFile (which deletes) and has no moveDownload at all. So an indexer's watch folder,
// a library, or a network drive is reached here, in the host - a normal process on the
// same machine, with no sandbox around its file system.
// The extension's dedup index claims a file is already in the library. A claim is
// not a receipt: the file can be deleted later, moved by hand, or never have landed
// at all after a relocate that failed. One stat answers it, and the answer decides
// whether the next visit re-downloads or is waved off.
// success:true with exists:false is a fact rather than a failure, the same shape
// handleLibraryTarget uses for "no configured target is writable" - the worker has
// to be able to tell "the file is not there" from "this machine has no host".
function handleStatFile(message) {
  const confined = confinePath(message.path, 'statFile');
  if (!confined.ok) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: confined.error
    });
    return;
  }

  try {
    const stats = fs.statSync(confined.resolved);
    sendMessage({
      requestId: message.requestId,
      success: true,
      exists: stats.isFile(),
      size: stats.isFile() ? stats.size : null,
      modifiedAt: Math.round(stats.mtimeMs)
    });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EPERM') {
      sendMessage({ requestId: message.requestId, success: true, exists: false, size: null });
      return;
    }
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `stat failed: ${error.message}`
    });
  }
}

function handleVerifyFile(message) {
  const confined = confinePath(message.path, 'verifyFile');
  const expected = String(message.sha256 || '').toLowerCase();
  if (!confined.ok || !/^[a-f0-9]{64}$/.test(expected)) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: confined.ok ? 'verifyFile requires a SHA-256 hex digest' : confined.error
    });
    return undefined;
  }

  let stats;
  try {
    stats = fs.statSync(confined.resolved);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EPERM') {
      sendMessage({ requestId: message.requestId, success: true, exists: false, matches: false });
      return undefined;
    }
    sendMessage({ requestId: message.requestId, success: false, error: `verify failed: ${error.message}` });
    return undefined;
  }
  if (!stats.isFile()) {
    sendMessage({ requestId: message.requestId, success: true, exists: false, matches: false });
    return undefined;
  }

  return new Promise((resolve) => {
    const digest = crypto.createHash('sha256');
    const input = fs.createReadStream(confined.resolved);
    input.on('data', (chunk) => digest.update(chunk));
    input.on('error', (error) => {
      sendMessage({
        requestId: message.requestId,
        success: false,
        error: `verify failed: ${error.message}`
      });
      resolve();
    });
    input.on('end', () => {
      const actual = digest.digest('hex');
      sendMessage({
        requestId: message.requestId,
        success: true,
        exists: true,
        size: stats.size,
        modifiedAt: Math.round(stats.mtimeMs),
        sha256: actual,
        matches: actual === expected
      });
      resolve();
    });
  });
}

const MERGE_CHUNK_BYTES = 1024 * 1024;
const MERGE_IDLE_MS = 60 * 60 * 1000;
const MERGE_MAX_ACTIVE = 8;
const mergeStates = new Map();

function mergeState(message) {
  const state = mergeStates.get(String(message.mergeId || ''));
  if (!state) {
    sendMessage({ requestId: message.requestId, success: false, error: 'unknown merge id' });
    return null;
  }
  return state;
}

// A killed host leaves its .part-<pid>-<uuid> behind: the in-memory state is
// gone, so the sweeper has to re-derive liveness from the pid in the name.
// Bounded to the target's own name so two concurrent merges do not collect
// each other's in-flight parts.
function sweepOrphanParts(output) {
  const dir = path.dirname(output);
  const prefix = `${path.basename(output)}.part-`;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const m = /^\d+-/.exec(name.slice(prefix.length));
    if (!m) continue;
    const pid = Number(m[0].slice(0, -1));
    if (pid === process.pid) continue;
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (error) {
      alive = error.code === 'EPERM';
    }
    if (alive) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch (error) {
      /* best effort */
    }
  }
}

function pruneMergeStates() {
  const now = Date.now();
  for (const [id, state] of mergeStates) {
    if (now - state.at < MERGE_IDLE_MS) continue;
    try { fs.closeSync(state.fd); } catch (error) { /* already closed */ }
    if (!state.finished) {
      try { fs.unlinkSync(state.partPath); } catch (error) { /* already gone */ }
    }
    mergeStates.delete(id);
  }
}

function handleMergeStart(message) {
  pruneMergeStates();
  if (mergeStates.size >= MERGE_MAX_ACTIVE) {
    sendMessage({ requestId: message.requestId, success: false, error: 'too many active native merges' });
    return;
  }
  const confined = confinePath(message.output, 'merge output', { mutating: true });
  if (!confined.ok) {
    sendMessage({ requestId: message.requestId, success: false, error: confined.error });
    return;
  }
  sweepOrphanParts(confined.resolved);
  const id = crypto.randomUUID();
  const partPath = `${confined.resolved}.part-${process.pid}-${id}`;
  try {
    fs.mkdirSync(path.dirname(confined.resolved), { recursive: true });
    const fd = fs.openSync(partPath, 'wx');
    mergeStates.set(id, {
      output: confined.resolved,
      partPath,
      fd,
      hash: crypto.createHash('sha256'),
      size: 0,
      at: Date.now(),
      finished: false
    });
    sendMessage({ requestId: message.requestId, success: true, mergeId: id });
  } catch (error) {
    sendMessage({ requestId: message.requestId, success: false, error: `merge start failed: ${error.message}` });
  }
}

function handleMergeAppend(message) {
  const state = mergeState(message);
  if (!state || state.finished) {
    if (state) sendMessage({ requestId: message.requestId, success: false, error: 'merge already finished' });
    return;
  }
  try {
    const encoded = String(message.base64 || '');
    const data = Buffer.from(encoded, 'base64');
    if (!encoded || data.length === 0 || data.length > MERGE_CHUNK_BYTES) {
      throw new Error(`merge append exceeds the ${MERGE_CHUNK_BYTES}-byte chunk cap`);
    }
    let offset = 0;
    while (offset < data.length) {
      const written = fs.writeSync(state.fd, data, offset, data.length - offset);
      if (written <= 0) throw new Error('merge write made no progress');
      offset += written;
    }
    state.hash.update(data);
    state.size += data.length;
    state.at = Date.now();
    sendMessage({
      requestId: message.requestId,
      success: true,
      mergeId: message.mergeId,
      bytesAccepted: data.length,
      size: state.size
    });
  } catch (error) {
    sendMessage({ requestId: message.requestId, success: false, error: `merge append failed: ${error.message}` });
  }
}

function handleMergeFinish(message) {
  const state = mergeState(message);
  if (!state) return;
  try {
    if (state.finished) throw new Error('merge already finished');
    if (state.size === 0) throw new Error('refusing an empty merge');
    fs.fsyncSync(state.fd);
    fs.closeSync(state.fd);
    const output = availableOutputPath(state.output);
    fs.renameSync(state.partPath, output);
    state.output = output;
    state.finished = true;
    state.at = Date.now();
    sendMessage({
      requestId: message.requestId,
      success: true,
      mergeId: message.mergeId,
      output,
      size: state.size,
      sha256: state.hash.digest('hex')
    });
  } catch (error) {
    sendMessage({ requestId: message.requestId, success: false, error: `merge finish failed: ${error.message}` });
  }
}

function handleMergeCommit(message) {
  const state = mergeState(message);
  if (!state) return;
  if (!state.finished) {
    sendMessage({ requestId: message.requestId, success: false, error: 'merge is not finished' });
    return;
  }
  mergeStates.delete(message.mergeId);
  sendMessage({ requestId: message.requestId, success: true, output: state.output });
}

function handleMergeAbort(message) {
  const state = mergeState(message);
  if (!state) return;
  try { fs.closeSync(state.fd); } catch (error) { /* already closed */ }
  for (const target of [state.partPath, ...(state.finished ? [state.output] : [])]) {
    try { fs.unlinkSync(target); } catch (error) { /* already gone */ }
  }
  mergeStates.delete(message.mergeId);
  sendMessage({ requestId: message.requestId, success: true });
}

// Windows cannot rename onto a stream of a file that does not exist yet
// (`x.mp4:evil`), so the base has to be created first. Returns null for an
// ordinary path; the drive colon is skipped.
function adsBase(target) {
  const drive = /^[A-Za-z]:/.test(target) ? 2 : 0;
  const at = target.indexOf(':', drive);
  return at === -1 ? null : target.slice(0, at);
}

async function handleMoveFile(message) {
  const sourceConfined = confinePath(message.input, 'moveFile input', { mutating: true });
  const destinationConfined = confinePath(message.output, 'moveFile output', { mutating: true });
  if (!sourceConfined.ok || !destinationConfined.ok) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: sourceConfined.ok ? destinationConfined.error : sourceConfined.error
    });
    return;
  }
  const source = sourceConfined.resolved;
  const destination = destinationConfined.resolved;

  if (sameFile(source, destination)) {
    const sidecar = writeSidecar(destination, message.metadata);
    sendMessage({ requestId: message.requestId, success: true, output: destination, unchanged: true, sidecar });
    return;
  }

  let sourceSize;
  try {
    sourceSize = fs.statSync(source).size;
  } catch (error) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `Source file is missing: ${source}`
    });
    return;
  }

  const target = availableOutputPath(destination);
  const streamBase = adsBase(target);
  if (streamBase && !fs.existsSync(streamBase)) {
    try {
      fs.mkdirSync(path.dirname(streamBase), { recursive: true });
      fs.writeFileSync(streamBase, '');
    } catch (error) {
      sendMessage({
        requestId: message.requestId,
        success: false,
        error: `Cannot create the stream base "${streamBase}": ${error.message}`
      });
      return;
    }
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } catch (error) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `Cannot create "${path.dirname(target)}": ${error.message}`
    });
    return;
  }

  try {
    if (streamBase) {
      // rename(2) cannot name a stream, so a stream target is copy + unlink.
      fs.copyFileSync(source, target);
      fs.unlinkSync(source);
    } else {
      fs.renameSync(source, target);
    }
  } catch (error) {
    // A download folder on another drive or mount makes rename illegal; Windows reports
    // EPERM there and POSIX reports EXDEV. Copy-then-delete is the same visible result.
    if (error.code !== 'EXDEV' && error.code !== 'EPERM' && error.code !== 'EACCES') {
      sendMessage({
        requestId: message.requestId,
        success: false,
        error: `Move failed: ${error.message}`
      });
      return;
    }
    try {
      fs.copyFileSync(source, target);
      fs.unlinkSync(source);
    } catch (fallbackError) {
      try {
        fs.unlinkSync(target);
      } catch (cleanupError) {
        // Partial copy cleanup is best-effort; the source is never removed on failure.
      }
      sendMessage({
        requestId: message.requestId,
        success: false,
        error: `Move failed: ${fallbackError.message}`
      });
      return;
    }
  }

  try {
    if (fs.statSync(target).size !== sourceSize) {
      sendMessage({
        requestId: message.requestId,
        success: false,
        error: 'Moved file size does not match the source'
      });
      return;
    }
  } catch (error) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `Moved file is unreadable: ${error.message}`
    });
    return;
  }

  const sidecar = writeSidecar(target, message.metadata);
  sendMessage({ requestId: message.requestId, success: true, output: target, sidecar });
}

// Two paths the OS would treat as the same file. Windows paths are case-insensitive
// and mix separators, which is why a plain string compare is not enough here.
function sameFile(left, right) {
  const resolvedLeft = path.resolve(String(left || ''));
  const resolvedRight = path.resolve(String(right || ''));
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

// Two-input mux: a video input plus a separate-rendition audio input, both streams
// copied into one MP4. Used for HLS masters whose sound ships as an EXT-X-MEDIA
// rendition: without this, a master playlist downloaded directly saved silent.
// mp4decrypt exits 0 even when the key is wrong — it does not validate the
// bitstream. Decode a window and require a silent run: on real content a wrong
// key prints h264 errors while the right one prints nothing (measured on a
// packager-produced CENC asset). No ffmpeg, no verification.
async function handleMux(message) {
  const rawInputs = Array.isArray(message.inputs) ? message.inputs.filter(Boolean) : null;
  if (!rawInputs || rawInputs.length < 2 || !rawInputs[0] || !rawInputs[1] || !message.output) {
    sendMessage({ requestId: message.requestId, success: false, error: 'mux requires two inputs and an output' });
    return;
  }
  const confinedInputs = [];
  for (const rawInput of rawInputs.slice(0, 2)) {
    const confinedInput = confinePath(rawInput, 'mux input',
      { mutating: Boolean(message.deleteSource) });
    if (!confinedInput.ok) {
      sendMessage({ requestId: message.requestId, success: false, error: confinedInput.error });
      return;
    }
    confinedInputs.push(confinedInput.resolved);
  }
  const muxOutput = confinePath(message.output, 'mux output', { mutating: true });
  if (!muxOutput.ok) {
    sendMessage({ requestId: message.requestId, success: false, error: muxOutput.error });
    return;
  }
  const inputs = confinedInputs;
  message = { ...message, inputs, output: muxOutput.resolved };

  const args = ['-y', '-loglevel', 'error'];
  // `-y` truncates the output file before ffmpeg has finished reading its inputs,
  // and the cleanup below unlinks it on failure. An output that names an input
  // therefore destroys the source instead of producing a muxed file.
  if (inputs.some(input => sameFile(input, message.output))) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: 'mux output must not be one of its inputs'
    });
    return;
  }

  for (const input of inputs) {
    args.push('-i', input);
  }
  // '?': the muxed stream may itself already carry video; fail only if audio is absent.
  args.push('-map', '0:v:0?', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart', message.output);

  const { code, stderr } = await runProcess(FFMPEG_PATH, args, undefined, undefined, undefined, message.requestId);
  if (code === 0) {
    if (message.deleteSource) {
      for (const input of inputs) {
        try {
          fs.unlinkSync(input);
        } catch (error) {
          // Source removal is best-effort.
        }
      }
    }
    sendMessage({ requestId: message.requestId, success: true, output: message.output });
  } else {
    try {
      fs.unlinkSync(message.output);
    } catch (error) {
      // Partial output cleanup is best-effort.
    }
    sendMessage({
      requestId: message.requestId,
      success: false,
      // ffmpeg refusing to open the input is a different event from a conversion
      // that failed halfway: the first says these bytes will never be playable, so
      // the extension keeps the file and says so instead of retrying the remux.
      unplayable: remuxUnplayable(stderr),
      evidence: (stderr || '').slice(0, 300),
      error: `ffmpeg exited with code ${code}: ${stderr.slice(0, 500)}`
    });
  }
}

// Write the .metadata/<stem>.json sidecar for a file the extension saved
// itself (browser download lane). The host already does this after a move; this
// action lets the worker ask for the same record without moving the bytes.
async function handleWriteMetadata(message) {
  const target = confinePath(message.path, 'metadata target', { mutating: true });
  if (!target.ok) {
    sendMessage({ requestId: message.requestId, success: false, error: target.error });
    return;
  }
  const sidecar = writeSidecar(target.resolved, message.metadata || {});
  sendMessage({
    requestId: message.requestId,
    success: Boolean(sidecar),
    sidecar: sidecar || null
  });
}

// Container map: the user picks a target container, ffmpeg only re-wraps with
// stream copy. If the source codecs do not fit that container ffmpeg refuses the
// output and the caller keeps the original bytes; it never re-encodes to make a
// codec "compatible". 'source' is a no-op handled by the caller.
const CONVERT_CONTAINERS = Object.freeze({
  mp4: { ext: 'mp4', vcodec: 'copy', acodec: 'copy' },
  mkv: { ext: 'mkv', vcodec: 'copy', acodec: 'copy' },
  webm: { ext: 'webm', vcodec: 'copy', acodec: 'copy' }
});

// A general re-wrap/convert of a saved media file into a chosen container.
// Every video/audio stream is copied; an incompatible container is an error,
// never a silent transcode.
async function handleConvert(message) {
  if (!message.input || !message.output || !message.format) {
    sendMessage({ requestId: message.requestId, success: false, error: 'convert requires input, output and format' });
    return;
  }
  const plan = CONVERT_CONTAINERS[message.format];
  if (!plan) {
    sendMessage({ requestId: message.requestId, success: false, error: `Unknown convert format: ${message.format}` });
    return;
  }
  const convertInput = confinePath(message.input, 'convert input',
    { mutating: Boolean(message.deleteSource) });
  const convertOutput = confinePath(message.output, 'convert output', { mutating: true });
  if (!convertInput.ok || !convertOutput.ok) {
    sendMessage({ requestId: message.requestId, success: false, error: convertInput.ok ? convertOutput.error : convertInput.error });
    return;
  }
  if (sameFile(convertInput.resolved, convertOutput.resolved)) {
    sendMessage({ requestId: message.requestId, success: false, error: 'convert output must not be its input' });
    return;
  }
  const input = convertInput.resolved;
  const output = convertOutput.resolved;

  const args = ['-y', '-loglevel', 'error', '-i', input];
  args.push('-c:v', plan.vcodec);
  args.push('-c:a', plan.acodec);
  if (message.format === 'mp4') {
    args.push('-movflags', '+faststart');
  }
  args.push(output);

  const { code, stderr } = await runProcess(FFMPEG_PATH, args, undefined, undefined, undefined, message.requestId);
  if (code === 0) {
    if (message.deleteSource) {
      try { fs.unlinkSync(input); } catch (error) { /* best-effort */ }
    }
    sendMessage({ requestId: message.requestId, success: true, output });
  } else {
    try { fs.unlinkSync(output); } catch (error) { /* best-effort */ }
    sendMessage({
      requestId: message.requestId,
      success: false,
      unplayable: remuxUnplayable(stderr),
      evidence: (stderr || '').slice(0, 300),
      error: `ffmpeg exited with code ${code}: ${stderr.slice(0, 500)}`
    });
  }
}

// Audio extraction: pull the audio track out of a video (or audio) file and encode
// it to MP3. This is the VDH "Download audio" shape — a real transcode, not the
// native-container audio rendition the engine already saves.
async function handleExtractAudio(message) {
  if (!message.input || !message.output) {
    sendMessage({ requestId: message.requestId, success: false, error: 'extractAudio requires input and output' });
    return;
  }
  const audioInput = confinePath(message.input, 'extractAudio input',
    { mutating: Boolean(message.deleteSource) });
  const audioOutput = confinePath(message.output, 'extractAudio output', { mutating: true });
  if (!audioInput.ok || !audioOutput.ok) {
    sendMessage({ requestId: message.requestId, success: false, error: audioInput.ok ? audioOutput.error : audioInput.error });
    return;
  }
  if (sameFile(audioInput.resolved, audioOutput.resolved)) {
    sendMessage({ requestId: message.requestId, success: false, error: 'extractAudio output must not be its input' });
    return;
  }
  const input = audioInput.resolved;
  const output = audioOutput.resolved;

  // -vn drops any video; -map 0:a:0? keeps the first audio stream but fails clean
  // (and keeps the source) when the file carries none. Stream copy is mandatory:
  // an AAC/other source that MP3 cannot hold is refused, never transcoded.
  const args = [
    '-y', '-loglevel', 'error',
    '-i', input,
    '-map', '0:a:0?', '-vn',
    '-c:a', 'copy',
    output
  ];

  const { code, stderr } = await runProcess(FFMPEG_PATH, args, undefined, undefined, undefined, message.requestId);
  if (code === 0) {
    if (message.deleteSource) {
      try { fs.unlinkSync(input); } catch (error) { /* best-effort */ }
    }
    sendMessage({ requestId: message.requestId, success: true, output });
  } else {
    try { fs.unlinkSync(output); } catch (error) { /* best-effort */ }
    sendMessage({
      requestId: message.requestId,
      success: false,
      unplayable: remuxUnplayable(stderr),
      noAudio: /does not contain any stream|Output file is empty|no audio/i.test(stderr || ''),
      evidence: (stderr || '').slice(0, 300),
      error: `ffmpeg exited with code ${code}: ${stderr.slice(0, 500)}`
    });
  }
}

// Shared by probe and download: give yt-dlp the Node binary and the EJS challenge-solver
// distribution, then make throttled/expiring googlevideo URLs retry instead of failing the
// whole job on the first 403.
function addExtractorRuntimeArgs(args) {
  if (NODE_PATH) {
    args.push('--js-runtimes', `node:${NODE_PATH}`);
    args.push('--remote-components', 'ejs:github');
  }
  args.push('--retries', '10', '--fragment-retries', '10', '--retry-sleep', '2');
  // Impersonation is opt-in: GFF's CDN answers curl_cffi's available `chrome`
  // fingerprint with 404 while its default transport returns 200. Operators with
  // a Cloudflare challenge can set ABLIERATED_YTDLP_IMPERSONATE=chrome (or another
  // target supported by their installed curl_cffi) without changing every job.
  const impersonate = String(process.env.ABLIERATED_YTDLP_IMPERSONATE || '').trim();
  if (impersonate) {
    args.push('--extractor-args', `generic:impersonate=${impersonate}`);
  }
  // Ten pages in a row is a burst; tube sites answer it with 429. One request
  // per second is enough to stop that without stalling a single download.
  args.push('--sleep-requests', '1', '--sleep-interval', '1');
}

function rememberDestination(destinations, line) {
  const patterns = [
    /^\[download\] Destination: (.+?)\s*$/,
    /^\[Merger\] Merging formats into "(.+?)"\s*$/,
    /^\[download\] (.+?) has already been downloaded\s*$/
  ];
  for (const pattern of patterns) {
    const match = line.match(pattern);
    if (match) {
      destinations.add(match[1].trim());
      return;
    }
  }
}

// An absolute directory is required: a relative one would land wherever the
// host process happens to have been started from.
function resolveOutputDir(requested) {
  if (requested && path.isAbsolute(requested)) {
    return path.normalize(requested);
  }
  // USERPROFILE is what Windows sets and what this host has always used. The
  // fallback used to be '.', which on any other OS puts "Downloads" next to
  // whatever directory the browser happened to spawn the host in, and reports it
  // as a relative path; os.homedir() reads the same variable on Windows and a
  // real one everywhere else.
  return path.join(process.env.USERPROFILE || os.homedir(), 'Downloads');
}

// The naming template comes from extension settings and is resolved against the
// output directory, so a ".." in it would write outside the folders the user
// chose. Anything that escapes falls back to the default template rather than
// failing the download.
function resolveTemplate(outputDir, requested) {
  const fallback = path.join(outputDir, DEFAULT_TEMPLATE);
  if (!requested || typeof requested !== 'string') {
    return fallback;
  }
  const target = path.resolve(outputDir, requested);
  const root = path.resolve(outputDir) + path.sep;
  return target.startsWith(root) ? target : fallback;
}

// A zero-byte file is still a file to fs.existsSync, so a failed segment used to
// arrive as a successful download of nothing.
function nonEmptyFiles(files) {
  return (files || []).filter((file) => {
    try {
      return fs.statSync(file).size > 0;
    } catch (error) {
      return false;
    }
  });
}
// RT-016: a non-zero exit can be a postprocess failure over a perfectly good
// file (yt-dlp's ffmpeg step on a non-media body). An artifact on disk
// outranks the exit code — a job marked failed over a file that is there sends
// people hunting for a problem that does not exist.
function terminalOutcome(exitCode, found) {
  if (found.length === 0) {
    return { state: 'failed' };
  }
  return {
    state: 'done',
    warning: exitCode === 0 ? null : `postprocess failed (exit ${exitCode})`
  };
}


function scanOutputDir(outputDir, since) {
  try {
    return fs.readdirSync(outputDir)
      .filter((name) => MEDIA_EXTENSIONS.test(name))
      .map((name) => path.join(outputDir, name))
      .filter((full) => {
        try {
          return fs.statSync(full).mtimeMs >= since;
        } catch (error) {
          return false;
        }
      });
  } catch (error) {
    return [];
  }
}

// The session cookie has to reach yt-dlp without landing in the command line.
// argv is readable by anyone who can list processes (wmic, Process Explorer,
// host-based EDR telemetry), so the secret leaves the host today even though
// nothing sensitive is written back over the native pipe. A temp cookie jar
// carries the same value without the exposure. The 0600 mode is advisory on
// Windows (NTFS inherits the folder ACL), so the win here is the process list,
// not the file permission.
// Returns null when the header cannot be expressed as a jar, and the caller
// keeps --add-header rather than dropping the cookies.
// RT-019: split on ';' only outside double quotes, and honour the backslash
// escape. A naive split turned `b="quoted"\; c=trailing` into two cookie
// records, so the jar carried a cookie the site never sent — and the jar is the
// credential file handed to yt-dlp.
function splitCookieHeader(header) {
  const parts = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < String(header).length; i += 1) {
    const ch = String(header)[i];
    if (ch === '\\' && inQuotes && String(header)[i + 1] === ';') {
      current += ';';
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((pair) => pair.trim()).filter(Boolean);
}

function cookieRecordMatches(record, targetUrl) {
  try {
    const target = new URL(targetUrl);
    const host = target.hostname.toLowerCase().replace(/\.$/, '');
    const rawDomain = String(record.domain || '').toLowerCase();
    const domain = rawDomain.replace(/^\./, '').replace(/\.$/, '');
    if (!host || !domain) return false;
    const hostOnly = record.hostOnly === undefined ? !rawDomain.startsWith('.') : Boolean(record.hostOnly);
    if (hostOnly ? host !== domain : host !== domain && !host.endsWith(`.${domain}`)) return false;
    const requestPath = target.pathname || '/';
    const cookiePath = String(record.path || '/');
    if (!requestPath.startsWith(cookiePath)) return false;
    if (!cookiePath.endsWith('/') && requestPath.length > cookiePath.length &&
        requestPath[cookiePath.length] !== '/') return false;
    if (record.secure && target.protocol !== 'https:') return false;
    if (record.expirationDate !== undefined && Number(record.expirationDate) <= Date.now() / 1000) return false;
    return true;
  } catch (error) {
    return false;
  }
}

function writeCookieJar(cookieHeader, targetUrl, cookieRecords = null) {
  let hostname = '';
  try {
    hostname = hostFromUrl(targetUrl);
  } catch (error) {
    return null;
  }
  if (!hostname) {
    return null;
  }

  const scoped = Array.isArray(cookieRecords) && cookieRecords.length > 0;
  const entries = scoped
    ? cookieRecords.filter(record => record && record.name && cookieRecordMatches(record, targetUrl))
      .map(record => ({
        name: String(record.name),
        value: String(record.value == null ? '' : record.value),
        domain: String(record.domain || hostname),
        path: String(record.path || '/'),
        secure: Boolean(record.secure),
        hostOnly: record.hostOnly === undefined ? !String(record.domain || '').startsWith('.') : Boolean(record.hostOnly),
        expires: Number(record.expirationDate || 0),
        partitionKey: record.partitionKey || null
      }))
    : splitCookieHeader(cookieHeader).map(pair => {
      const separator = pair.indexOf('=');
      return {
        name: separator > 0 ? pair.slice(0, separator).trim() : '',
        value: separator > 0 ? pair.slice(separator + 1).trim() : '',
        domain: `.${hostname}`,
        path: '/',
        secure: false,
        hostOnly: false,
        expires: 0
      };
    });
  if (entries.length === 0) {
    return null;
  }

  // Verbatim libcurl magic block: MozillaCookieJar refuses a file without it.
  const lines = [
    '# Netscape HTTP Cookie File',
    '# https://curl.haxx.se/docs/http-cookies.html',
    '# This file was generated by libcurl! Edit at your own risk.',
    ''
  ];

  const seen = new Set();
  for (const entry of entries) {
    const name = entry.name;
    const value = entry.value;
    // A tab inside a name or value would split the record wrongly, and an
    // illegal token name is dropped by the parser anyway: refuse the header
    // whole instead of shipping a partial session.
    if (!name || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || value.includes('\t')) {
      return null;
    }
    let domain = entry.domain || `.${hostname}`;
    if (entry.hostOnly) {
      domain = domain.replace(/^\./, '');
    } else if (!domain.startsWith('.')) {
      domain = `.${domain}`;
    }
    const key = scoped
      ? `${name}|${domain}|${entry.path}|${value}|${JSON.stringify(entry.partitionKey)}`
      : name;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const expiry = entry.expires > 0
      ? Math.floor(entry.expires)
      : Math.floor(Date.now() / 1000) + 2592000;
    lines.push(`${domain}\t${entry.hostOnly ? 'FALSE' : 'TRUE'}\t${entry.path}\t${entry.secure ? 'TRUE' : 'FALSE'}\t${expiry}\t${name}\t${value}`);
  }

  if (seen.size === 0) {
    return null;
  }

  // M-27: pid+Date.now() is a guessable name for any local process that can
  // watch the temp dir. An unguessable suffix keeps the jar from being
  // pre-claimed or raced, and the sweep bounds what a SIGKILL leaves behind.
  let jarPath;
  try {
    jarPath = path.join(ensureJarDir(),
      `ablierated-cookies-${process.pid}-${crypto.randomBytes(8).toString('hex')}.txt`);
  } catch (error) {
    return null; // fail closed; the caller reports the missing jar
  }
  sweepStaleCookieJars();
  try {
    fs.writeFileSync(jarPath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    return null;
  }
  return jarPath;
}

function removeCookieJar(jarPath) {
  if (!jarPath) {
    return;
  }
  try {
    fs.unlinkSync(jarPath);
  } catch (error) {
    // Already gone, or the temp dir is read-only: nothing to report to the user.
  }
}

async function handleDownload(message) {
  await acquireDownloadLane(message);
  try {
    return await handleDownloadInner(message);
  } finally {
    releaseDownloadLane();
  }
}

async function handleDownloadInner(message) {
  const jobId = message.jobId || `job-${Date.now()}`;
  const progress = (payload) => sendMessage({ action: 'job', jobId, ...payload });

  if (!message.url) {
    progress({ state: 'failed', success: false, error: 'download requires url' });
    return;
  }
  // The URL is pushed as a bare argument, so one that starts with "-" is read by
  // yt-dlp as an option. Only http(s) is a download anyway.
  if (!/^https?:\/\//i.test(message.url)) {
    progress({ state: 'failed', success: false, error: `not an http(s) url: ${message.url}` });
    return;
  }
  // One job can carry many pages: yt-dlp accepts a list of URLs and works through
  // them in order, which is what makes "download every related video" one click.
  // The same http(s) guard that protects message.url has to cover the list too:
  // these come off the page, and a bare argument starting with "-" is an option.
  // Validated before any filesystem work: a refused list should not depend on
  // which roots happen to be configured.
  const targets = (Array.isArray(message.urls) && message.urls.length > 0
    ? message.urls.filter(Boolean)
    : [message.url]).filter(url => /^https?:\/\//i.test(String(url)));
  if (targets.length === 0) {
    progress({ state: 'failed', success: false, error: 'no http(s) urls to download' });
    return;
  }
  if (jobs.has(jobId)) {
    progress({ state: 'failed', success: false, error: `job ${jobId} is already running` });
    return;
  }

  const requestedDir = resolveOutputDir(message.outputDir);
  // RT-001: this handler moved the most bytes and was the only one that skipped
  // the primitive. Confine it, fail closed. The widening for a user-chosen
  // directory is an operator grant (ABLIERATED_HOST_EXTRA_ROOTS /
  // ABLIERATED_HOST_ALLOW_OUTSIDE), not a field the message can set.
  const confinedDir = confinePath(requestedDir, 'download outputDir',
    { mutating: true });
  if (!confinedDir.ok) {
    progress({ state: 'failed', success: false, error: confinedDir.error });
    return;
  }
  const outputDir = confinedDir.resolved;
  try {
    fs.mkdirSync(outputDir, { recursive: true });
  } catch (error) {
    progress({ state: 'failed', success: false, error: `Cannot create ${outputDir}: ${error.message}` });
    return;
  }
  const template = resolveTemplate(outputDir, message.template);

  const socksUrl = await resolveProxy(message);

  const args = [
    '--no-update',
    '--newline',
    '--progress',
    '--windows-filenames',
    // yt-dlp skips a file that already exists, so a different video with the same title
    // would silently not download (measured: mtime unchanged on re-run). Overwriting
    // keeps the file matching what was actually asked for; the title alone cannot
    // guarantee a free name, and {id} is still available in the template.
    '--force-overwrites',
    '--no-mtime'
  ];
  addExtractorRuntimeArgs(args);
  // The file itself should carry the title/creator/cover, not just the filename.
  // Both flags want ffmpeg: gate them on the host's resolved copy and point
  // yt-dlp at that same binary, so a box without ffmpeg just skips embedding
  // rather than failing every download on a missing post-processor.
  if (FFMPEG_PATH && fs.existsSync(FFMPEG_PATH)) {
    args.push('--ffmpeg-location', FFMPEG_PATH);
  }
  args.push(...metadataArgs({
    hasFfmpeg: Boolean(FFMPEG_PATH && fs.existsSync(FFMPEG_PATH)),
    format: message.format,
    wanted: message.embedMetadata !== false && bodyIsMedia(message.url)
  }));
  if (socksUrl) {
    args.push('--proxy', socksUrl);
  }
  args.push('-o', template);
  if (message.playlist === false) {
    args.push('--no-playlist');
  }
  // Prefer H.264/AAC in mp4 so the merge yields a file that plays everywhere and can
  // carry a thumbnail, instead of whatever codec yt-dlp happens to prefer (VP9/webm, or
  // AV1 that older players reject). Sorting applies within whatever -f allows.
  args.push('-S', 'vcodec:h264,res,acodec:aac');
  if (message.format) {
    // M-25: the format string reaches yt-dlp's argv; a leading dash is an option.
    if (/^-/.test(String(message.format))) {
      progress({ state: 'failed', success: false, error: 'format must not start with "-"' });
      return;
    }
    args.push('-f', message.format);
  } else {
    // Best quality only, skip previews/trailers.
    args.push('-f', 'bestvideo+bestaudio/best');
    // A preview/trailer rejection is a video concept: a "preview" video format is
    // a trailer, but an audio track whose title is literally "sample" or "promo"
    // is the content, not a teaser. When the source is clearly audio, the picked
    // format is the audio itself, so a title word must not veto the whole download.
    let primaryKind = null;
    try {
      primaryKind = MEDIA_KINDS.classifyMedia({
        url: (Array.isArray(message.urls) && message.urls[0]) || message.url,
        mimeType: message.mimeType || '',
        streamType: message.streamType || ''
      });
    } catch (error) {
      primaryKind = null;
    }
    if (primaryKind !== 'audio') {
      args.push('--reject-title', 'preview|trailer|teaser|sample|promo|thumb|poster');
    }
    args.push('--merge-output-format', 'mp4');
  }
  if (message.cookiesBrowser && /^\**[A-Za-z0-9_-]+(:[A-Za-z0-9._ -]+)?$/.test(String(message.cookiesBrowser))) {
    // Reuse the browser's session cookies so yt-dlp can reach paywalled/member streams.
    args.push('--cookies-from-browser', message.cookiesBrowser);
  } else if (message.cookiesBrowser) {
    logDiag('cookies-browser-rejected', String(message.cookiesBrowser).slice(0, 100));
  }
  let cookieJarPath = null;
  if (message.cookieHeader) {
    // Extension-captured session cookies, for when the profile DB is locked.
    // The value goes into a temp cookie jar instead of argv: the command line
    // of the yt-dlp child is visible to every local process listing, so
    // --add-header Cookie:... leaks the session outside the extension.
    cookieJarPath = writeCookieJar(
      message.cookieHeader, (message.urls || [])[0] || message.url, message.cookieRecords);
    if (cookieJarPath) {
      args.push('--cookies', cookieJarPath);
    } else {
      // M-06: fail closed. The jar is the delivery; when it cannot be written
      // the session is not put into argv, where any local process listing can
      // read it. The download fails loudly instead of leaking the jar.
      progress({
        state: 'failed',
        success: false,
        error: 'cookie header could not be written to a jar; refusing argv exposure'
      });
      return;
    }
  }

  // The browser's complete User-Agent travels with fresh cookies and the same
  // proxy route. Cloudflare binds clearance to that identity, not just a cookie.
  if (message.userAgent) {
    args.push('--user-agent', String(message.userAgent));
  }
  // The targets list was validated and guarded next to message.url above,
  // before any filesystem work; args carries it through untouched.
  args.push(...targets);

  const destinations = new Set();
  const startedAt = Date.now();
  let lastPercent = -1;
  let lastTitle = null;

  progress({
    state: 'started',
    outputDir,
    targets: targets.length,
    proxied: Boolean(socksUrl),
    direct: false,
    args: args.slice(0, -targets.length)
  });

  let stderr = '';
  let pending = '';
  let settled = false;
  let settleJob = null;
  // When the Tor exit is the thing the site refused, the job may run direct.
  // Once proven, the rest of the job stays direct instead of re-deciding per
  // segment on text the remote site wrote. The record carries the matched line.
  let directFallback = null;
  // The handler has to stay pending for the whole download: inFlight is what
  // stops the host exiting when the client disconnects mid-job, so resolving
  // this only in finish() is what lets a download outlive the service worker.
  const jobFinished = new Promise((resolve) => { settleJob = resolve; });

  const finish = async (code) => {
    if (settled) return;
    settled = true;
    try {
    // Provenance travels on every terminal record: a file whose bytes came off
    // the operator's own IP must be distinguishable from one that used Tor.
    const provenance = {
      direct: Boolean(directFallback),
      directReason: directFallback ? directFallback.reason : null,
      directMatched: directFallback ? directFallback.matched : null
    };

    const files = Array.from(destinations).filter((file) => {
      try {
        return fs.statSync(file).isFile();
      } catch (error) {
        return false;
      }
    });

    if (code === 0) {
      // A zero-byte result is a successful exit with nothing in it — usually a
      // segment that answered a 200 with no body. Report it instead of leaving a
      // 0-byte file the reader only finds later.
      const found = nonEmptyFiles(files.length > 0 ? files : scanOutputDir(outputDir, startedAt));
      if (found.length === 0) {
        progress({
          state: 'failed',
          success: false,
          code,
          files: [],
          error: 'yt-dlp exited 0 but wrote no bytes (empty file)',
          ...provenance
        });
        return;
      }
      progress({ state: 'done', success: true, code, files: found, title: lastTitle, ...provenance });
    } else {
      const found = nonEmptyFiles(files);
      const outcome = terminalOutcome(code, found);
      if (outcome.state === 'done') {
        progress({
          state: 'done', success: true, code, files: found, title: lastTitle,
          warning: outcome.warning,
          ...provenance
        });
        return;
      }
      const hard = /\b(403|410|416|401)\b/.test(stderr) || /sign in to confirm|bot|forbidden|expired/i.test(stderr);
      if (hard) {
        // require, not await import: defence.js is CJS like every other lib/
        // module, and jest's VM has no dynamic-import callback — the await
        // form crashed native-host-proxy-fallback.test.js with
        // ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG.
        const { verified } = require('../lib/defence.js');
        for (const target of targets) {
          const r = await verified(target, {
            proxy: socksUrl || undefined,
            identity: message.identity,
            headers: message.headers || {},
          });
          if (r.status === 'VERIFIED' && r.file) {
            progress({
              state: 'done', success: true, code: 0, files: [r.file], title: lastTitle,
              technique: 'dte', decisive: r.decisive, sha256: r.sha256,
              ...provenance
            });
            return;
          }
        }
      }
      progress({
        state: 'failed',
        success: false,
        code,
        files,
        error: `yt-dlp exited with code ${code}: ${stderr.trim().slice(-500) || 'no error output'}`,
        ...provenance
      });
    }
    } finally {
      jobs.delete(jobId);
      settleJob();
    }
  };

  const onLine = (line) => {
    rememberDestination(destinations, line);

    const parsed = parseYtDlpProgressLine(line);
    if (!parsed) {
      return;
    }
    if (parsed.state === 'downloading') {
      if (parsed.percent !== lastPercent) {
        lastPercent = parsed.percent;
        progress({
          state: 'downloading',
          percent: parsed.percent,
          speed: parsed.speed,
          eta: parsed.eta
        });
      }
      return;
    }
    if (parsed.state === 'item') {
      lastTitle = parsed.title;
      lastPercent = -1;
      progress({
        state: 'item',
        index: parsed.index,
        total: parsed.total,
        title: lastTitle,
        percent: 0
      });
      return;
    }
    if (parsed.state === 'file') {
      lastPercent = -1;
      progress({ state: 'file', file: parsed.file });
    }
  };

  // One yt-dlp run, resolved with its exit code so the caller can decide to retry.
  const runAttempt = (attemptArgs) => new Promise((resolve) => {
    pending = '';
    const child = spawnImpl(YTDLP_PATH, attemptArgs, { windowsHide: true });
    jobs.set(jobId, child);

    child.stdout.on('data', (data) => {
      pending += data.toString();
      let index = pending.indexOf('\n');
      while (index !== -1) {
        const line = pending.slice(0, index).replace(/\r$/, '');
        pending = pending.slice(index + 1);
        if (line) onLine(line);
        index = pending.indexOf('\n');
      }
    });
    child.stderr.on('data', (data) => { stderr += data.toString(); });
    child.on('error', (error) => {
      stderr += `Failed to start ${YTDLP_PATH}: ${error.message}`;
      resolve(-1);
    });
    child.on('close', (code) => resolve(code));
  });

  (async () => {
    let code;
    try {
      // A job that has already had to go direct stays direct for its remaining
      // segments: the refusal that justified it will not un-happen, and each
      // segment re-deciding on remote text is a chance to leak the real IP.
      const attemptArgs = () => (directFallback ? withoutProxyFlag(args) : args);
      code = await runAttempt(attemptArgs());
      if (code !== 0 && socksUrl && !directFallback) {
        // Tor exit blocked the site, not the other way round: retry the same job
        // direct once, and say so rather than reporting a refusal.
        const matched = proxyBlockedLine(stderr);
        if (matched) {
          directFallback = {
            reason: 'proxy-blocked',
            matched: matched.slice(0, 200)
          };
          progress({
            state: 'retry',
            reason: directFallback.reason,
            direct: true,
            matched: directFallback.matched
          });
          stderr = '';
          code = await runAttempt(withoutProxyFlag(args));
        }
      }
    } finally {
      // The jar holds live session cookies, so it must not outlive the run
      // that needed it. The finally also covers a spawn that threw before
      // the process ever started.
      removeCookieJar(cookieJarPath);
    }
    finish(code);
  })();

  return jobFinished;
}

async function handleCancel(message) {
  const jobId = message.jobId;
  const child = jobId ? jobs.get(jobId) : null;
  if (child) {
    // The tree, not just the wrapper: yt-dlp's ffmpeg merge child would keep
    // writing the very file the user just cancelled.
    killTree(child);
    sendMessage({ requestId: message.requestId, jobId, success: true, cancelled: true });
    return;
  }
  // Helper children belong to the request that started them, so a cancel that
  // carries only a requestId still reaches them.
  const owned = message.requestId ? liveChildren.get(message.requestId) : null;
  if (owned) {
    killTree(owned);
    sendMessage({ requestId: message.requestId, jobId, success: true, cancelled: true });
    return;
  }
  sendMessage({ requestId: message.requestId, jobId, success: false, error: 'no such job' });
}

// Runs bypass.py for one URL; its stdout is a JSON payload {source, text}.
async function handleFetchArticle(message) {
  // M-25: the same http(s) guard handleDownload applies, before the URL is
  // pushed into a child's argv.
  const articleUrl = String(message.url || '');
  if (!/^https?:\/\//i.test(articleUrl)) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: 'fetchArticle requires an http(s) url'
    });
    return;
  }
  const args = [BYPASS_SCRIPT, articleUrl];
  if (message.mode === 'media') {
    args.push('media');
  }
  // The session cookie travels in the child's environment, not in argv: a
  // command line is readable by anyone who can list processes (wmic, Process
  // Explorer, host-based EDR telemetry), while a child environment needs
  // deliberate access. bypass.py prefers ABLIERATED_COOKIE_HEADER and still
  // accepts the old positional form for hand-run CLI use.
  const socksUrl = await resolveProxy(message);
  const env = { ...process.env };
  if (socksUrl) {
    env.HTTP_PROXY = socksUrl;
    env.HTTPS_PROXY = socksUrl;
    env.ALL_PROXY = socksUrl;
  } else {
    // An .onion article has no direct route at all: running bypass.py direct
    // spends a DNS round trip to fail with a murky resolve error. Name it.
    let onion = false;
    try { onion = hostFromUrl(articleUrl).endsWith('.onion'); } catch (urlError) { /* guarded below */ }
    if (onion) {
      sendMessage({
        requestId: message.requestId,
        success: false,
        error: 'fetchArticle: .onion URL but no Tor SOCKS endpoint answered — start Tor (9050/9150) and retry'
      });
      return;
    }
  }
  if (message.cookieHeader) {
    env.ABLIERATED_COOKIE_HEADER = message.cookieHeader;
  }
  // Bearer-token sites (Cognito SPAs like AdultTime) gate media by a JWT, not a
  // cookie; the captured "Authorization: ..." header rides the same env channel,
  // never argv. bypass.py parses "Name: value" and sends it on the origin that
  // captured it.
  if (message.authHeader) {
    env.ABLIERATED_AUTH_HEADER = message.authHeader;
  }
  const { code, stdout, stderr } = await runProcess(
    PYTHON_PATH,
    args,
    null,
    env,
    undefined,
    message.requestId
  );
  if (code !== 0) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: (stderr.split('\n')[0] || 'bypass.py failed').trim()
    });
    return;
  }
  try {
    const payload = JSON.parse(stdout);
    sendMessage({ requestId: message.requestId, success: true, ...payload });
  } catch (error) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: 'bypass.py returned unreadable output'
    });
  }
}

// SICRY is the second link source for a listing the worker cannot read itself.
// It is a Python fetch that runs over the Tor SOCKS endpoint and returns the
// page's parsed links, so it answers from a different exit IP than the browser
// and without the extension's own headers. The ration matters: it is one child
// process on the same machine, no service, no card.
//
// Two environment values decide whether it works at all. sicry.py reads
// TOR_SOCKS_PORT at import time and defaults to 9050, which is DEAD on this
// install (measured 2026-12-14: netstat shows 127.0.0.1:9055 LISTENING, nothing
// on 9050), so the port is taken from the resolved proxy rather than the default.
// The directory is configurable because SICRY lives outside the repo.
const SICRY_DIR = String(process.env.ABLIERATED_SICRY_DIR || 'A:/GoonVault/tools/skills/Sicry').trim();
// Upstream sicry.fetch returns the FIRST 80 anchors in document order. On a card
// listing the first 80 anchors are the navigation, not the cards: measured 2026-12-14
// on justthegays.tv/p6921/trending-recent — 178 /video/ links in the server HTML (and
// 178 in the live DOM), of which only 7 fell inside the first 80 anchors. So the
// rescue source was reporting 4% of the page and the crawl queued 4% of the films.
// sicry reads SICRY_LINK_CAP at import, hence env on the child rather than a snippet
// edit; 0 means every anchor (links[:0] is empty — that is the trap). The reply stays
// bounded by ABLIERATED_SICRY_MAX_LINKS so a pathological page cannot balloon the pipe.
const SICRY_LINK_CAP = String(
  process.env.ABLIERATED_SICRY_LINK_CAP === undefined ? '0' : process.env.ABLIERATED_SICRY_LINK_CAP
);
const SICRY_MAX_LINKS = String(process.env.ABLIERATED_SICRY_MAX_LINKS || '2000');
const SICRY_SNIPPET = [
  'import sys,json,os',
  'sys.path.insert(0, os.environ["ABL_SICRY_DIR"])',
  'import sicry',
  'r = sicry.fetch(sys.argv[1], _use_cache=False)',
  'links=[{"href":(l.get("href") or ""),"text":(l.get("text") or "")[:80]} ' +
    'for l in (r.get("links") or []) if (l.get("href") or "")]',
  'print(json.dumps({"status":r.get("status"),"error":r.get("error"),' +
    '"isOnion":bool(r.get("is_onion")),"linkCap":int(os.environ.get("SICRY_LINK_CAP","80")),' +
    '"links":links[:int(os.environ.get("ABL_SICRY_MAX_LINKS","2000"))]}))'
].join('; ');

async function handleSicryLinks(message) {
  const linkUrl = String(message.url || '');
  if (!/^https?:\/\//i.test(linkUrl)) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: 'sicryLinks requires an http(s) url'
    });
    return;
  }
  if (!fs.existsSync(SICRY_DIR)) {
    // Absent SICRY degrades, it does not fail the crawl: the caller treats an
    // unsuccessful answer as "no extra links" and keeps the route it had.
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `sicryLinks: no SICRY directory at ${SICRY_DIR}`,
      sicryMissing: true
    });
    return;
  }
  const socksUrl = await resolveProxy(message);
  const env = {
    ...process.env,
    ABL_SICRY_DIR: SICRY_DIR,
    SICRY_LINK_CAP: SICRY_LINK_CAP,
    ABL_SICRY_MAX_LINKS: SICRY_MAX_LINKS
  };
  if (socksUrl) {
    const port = (String(socksUrl).match(/:(\d+)\/?$/) || [])[1];
    const proxyHost = (String(socksUrl).match(/^socks5h?:\/\/([^:/]+)/) || [])[1];
    if (port) {
      env.TOR_SOCKS_PORT = port;
    }
    if (proxyHost) {
      env.TOR_SOCKS_HOST = proxyHost;
    }
  }
  const { code, stdout, stderr } = await runProcess(
    PYTHON_PATH,
    ['-c', SICRY_SNIPPET, linkUrl],
    null,
    env,
    undefined,
    message.requestId
  );
  if (code !== 0) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: (String(stderr || '').split('\n')[0] || 'sicry failed').trim().slice(0, 200)
    });
    return;
  }
  try {
    const payload = JSON.parse(stdout);
    sendMessage({
      requestId: message.requestId,
      success: true,
      viaTor: Boolean(socksUrl),
      socks: socksUrl || null,
      ...payload
    });
  } catch (error) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: 'sicry returned unreadable output'
    });
  }
}

// Widevine L3: the .wvd + PSSH + licence URL go to the widepipe pipeline, which
// owns the allowlist check, redirect confinement, the device-signed exchange
// and the key handoff accounting. The extension does the CENC decryption
// itself (cenc.js), so this is the only crypto it delegates.
async function handleWidevine(message) {
  if (!message.device || !message.pssh || !message.licenseUrl || !message.manifestUrl) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: 'widevine requires device, pssh, licenseUrl and manifestUrl'
    });
    return;
  }
  // RT-001: the device blob path was the other unconfined one.
  const deviceConfined = confinePath(message.device, 'widevine device');
  if (!deviceConfined.ok) {
    sendMessage({ requestId: message.requestId, success: false, error: deviceConfined.error });
    return;
  }
  if (!fs.existsSync(deviceConfined.resolved)) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `device blob not found: ${message.device}`
    });
    return;
  }
  if (!fs.existsSync(path.join(WIDEPIPE_ROOT, 'widepipe'))) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `widepipe package not found at ${WIDEPIPE_ROOT} — the extension and the repo must stay together`
    });
    return;
  }

  const args = [
    '-m', 'widepipe', 'acquire', message.manifestUrl,
    '--provider', 'live',
    '--licence-client', 'live',
    '--pssh-base64', message.pssh,
    '--licence-url', message.licenseUrl,
    // An arbitrary third-party origin has no /entitlement probe to answer;
    // the manifest fetch and the licence POST carry the credential and are
    // the classified gate. The page has already validated the site session.
    '--gate', '',
    // The extension path is always the real exchange, never the dry run.
    '--no-dry-run',
    // Last line of stdout carries keys/content_keys; the log fields ride along.
    '--emit-keys'
  ];
  for (const header of message.headers || []) {
    args.push('--header', header);
  }

  const env = {
    ...process.env,
    // The operator's own opt-ins: a device chosen in Options and a target
    // written into targets.toml. Neither gate is inferred.
    WIDEPIPE_ENABLE_LIVE_PATH: '1',
    WIDEPIPE_ALLOW_DEV_TARGETS: '1',
    WIDEPIPE_WVD_PATH: message.device
  };

  const { code, stdout, stderr } = await runProcess(PYTHON_PATH, args, null, env, WIDEPIPE_ROOT, message.requestId);
  if (code !== 0) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `widevine failed (${code}): ${(stderr || stdout).slice(-400)}`
    });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout.trim().split('\n').pop());
  } catch (error) {
    sendMessage({
      requestId: message.requestId,
      success: false,
      error: `widevine returned unreadable output: ${stdout.slice(0, 200)}`
    });
    return;
  }
  const keys = Array.isArray(parsed.keys) ? parsed.keys : [];
  const contentKeys = Array.isArray(parsed.content_keys) ? parsed.content_keys : [];
  // A licence that answered 200 with only key-control keys (a revoked or
  // unentitled device answers this way) is not a key the extension can decrypt
  // with. Reporting it as success left the engine saying "no content keys were
  // obtained (null)" with no idea why.
  if (contentKeys.length === 0) {
    const keyTypes = [...new Set(keys.map(key => key && key.type).filter(Boolean))].join('/') || 'none';
    sendMessage({
      requestId: message.requestId,
      success: false,
      keys,
      contentKeys,
      error: `licence carried no CONTENT key (key types: ${keyTypes})`
    });
    return;
  }
  sendMessage({
    requestId: message.requestId,
    success: true,
    keys,
    contentKeys
  });
}

// Read-only allowlist for the extension UI: loopback is always on, [[dev]]
// entries name the operator's targets (name defaults to the host), [deny]
// blocks. The parser is line-oriented; targets.toml is this repo's own file
// and keeps to that shape (see the file's own comment block).
async function handleWidepipeTargets(message) {
  let text = '';
  try {
    text = await fs.promises.readFile(path.join(WIDEPIPE_ROOT, 'targets.toml'), 'utf8');
  } catch (error) {
    sendMessage({ requestId: message.requestId, success: false,
      error: `targets.toml unreadable: ${error.message}` });
    return;
  }
  const loopback = [];
  const dev = [];
  const deny = [];
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^\[\[dev\]\]$/.test(line)) { section = 'dev'; continue; }
    if (/^\[allow\]$/.test(line)) { section = 'allow'; continue; }
    if (/^\[deny\]$/.test(line)) { section = 'deny'; continue; }
    if (line.startsWith('[')) { section = line.replace(/[[\]]/g, ''); continue; }
    const listMatch = line.match(/^loopback\s*=\s*\[(.*)\]$/);
    if (listMatch) {
      for (const item of listMatch[1].split(',')) {
        const value = item.trim().replace(/^["']|["']$/g, '');
        if (value) loopback.push(value.toLowerCase());
      }
      continue;
    }
    if (section === 'dev' || section === 'deny') {
      const pair = line.match(/^(\w+)\s*=\s*"([^"]*)"$/);
      if (!pair) continue;
      if (pair[1] === 'host' && section === 'dev') dev.push({ host: pair[2].toLowerCase(), name: '' });
      if (pair[1] === 'name' && section === 'dev' && dev.length) dev[dev.length - 1].name = pair[2];
      if (pair[1] === 'host' && section === 'deny') deny.push(pair[2].toLowerCase());
      if (pair[1] === 'hosts' && section === 'deny') {
        for (const item of pair[2].split(',')) deny.push(item.trim().toLowerCase());
      }
    }
  }
  for (const entry of dev) if (!entry.name) entry.name = entry.host;
  sendMessage({ requestId: message.requestId, success: true, loopback, dev, deny });
}

// The acquire runs as a job so the panel can watch stage lines. Dry-run stays
// the default; --no-dry-run is only added when the caller explicitly overrides.
// Argument construction is pure so the mocked-host test can assert it: the
// dry-run default is the CLI's, and --no-dry-run exists only on an explicit
// override. --emit-keys is always present — the host has no other way to read
// keys, and a dry run simply emits an empty list.
function buildWidepipeArgs(message) {
  const args = [
    '-m', 'widepipe', 'acquire', message.manifestUrl,
    '--provider', 'live',
    '--licence-client', 'live',
    '--gate', '',
    '--emit-keys'
  ];
  if (message.pssh) args.push('--pssh-base64', message.pssh);
  if (message.licenceUrl) args.push('--licence-url', message.licenceUrl);
  if (message.dryRun === false) args.push('--no-dry-run');
  for (const header of message.headers || []) args.push('--header', header);
  return args;
}

// Exit classification, also pure: 3 is the CLI's seam-miss code, a 429 in the
// reason is the rate-limit class, anything else is a plain refusal. A 0 with a
// parseable ok payload is the only success.
function interpretWidepipeResult(code, stdout, stderr, finalLine) {
  let parsed = null;
  try { parsed = JSON.parse(finalLine); } catch (error) { parsed = null; }
  if (code === 3) {
    return { state: 'failed', success: false, code, classified: 'seam-miss',
      error: (parsed && parsed.error) || (stderr || stdout).slice(-300) };
  }
  const reason = (parsed && parsed.reason) || (stderr || '').slice(-300);
  if (code !== 0 || !parsed || !parsed.ok) {
    return { state: 'failed', success: false, code,
      classified: /429/.test(`${reason} ${stderr}`) ? 'rate-limited' : 'refused',
      error: reason || 'widepipe acquire failed' };
  }
  if (parsed && parsed.plan && Array.isArray(parsed.plan.decrypt)
      && parsed.plan.decrypt[0] === 'mp4decrypt' && MP4DECRYPT_PATH) {
    // The plan names the tool bare for readability; make the copy-pasteable
    // command resolve the same way this host does.
    parsed.plan.decrypt[0] = MP4DECRYPT_PATH;
  }
  if (parsed && parsed.plan && Array.isArray(parsed.plan.mux)
      && parsed.plan.mux[0] === 'ffmpeg' && FFMPEG_PATH) {
    parsed.plan.mux[0] = FFMPEG_PATH;
  }
  return { state: 'done', success: true, code,
    keys: parsed.keys || [], contentKeys: parsed.content_keys || [],
    plan: parsed.plan || null, stages: parsed.stages || [] };
}

async function handleWidepipeAcquire(message) {
  const jobId = message.jobId;
  const progress = (payload) => sendMessage({ action: 'job', jobId, ...payload });

  if (!message.manifestUrl) {
    progress({ state: 'failed', success: false, error: 'widepipe-acquire requires manifestUrl' });
    return;
  }
  if (!fs.existsSync(path.join(WIDEPIPE_ROOT, 'widepipe'))) {
    progress({ state: 'failed', success: false,
      error: `widepipe package not found at ${WIDEPIPE_ROOT}` });
    return;
  }
  const args = buildWidepipeArgs(message);

  const env = {
    ...process.env,
    WIDEPIPE_ENABLE_LIVE_PATH: '1',
    WIDEPIPE_ALLOW_DEV_TARGETS: '1'
  };
  if (message.device) env.WIDEPIPE_WVD_PATH = message.device;

  let lastLine = '';
  const { code, stdout, stderr } = await runProcess(PYTHON_PATH, args,
    (line) => {
      lastLine = line;
      progress({ state: 'progress', line: line.slice(0, 300) });
    }, env, WIDEPIPE_ROOT, message.requestId);

  const finalLine = lastLine || stdout.trim().split('\n').pop() || '';
  progress(interpretWidepipeResult(code, stdout, stderr, finalLine));
}

// A failed check is a log line, not an exit: a convert-only session needs no
// yt-dlp, and a locked binary recovers on its own. It runs beside the frame
// reader rather than in front of it, so a slow probe never delays the first
// request.
async function verifyStartupTools() {
  await Promise.all([
    ['yt-dlp', YTDLP_PATH, ['--version']],
    ['ffmpeg', FFMPEG_PATH, ['-version']]
  ].map(async ([label, tool, versionArg]) => {
    const result = await verifyTool(tool, label, versionArg);
    logDiag('tool-verify', result.ok
      ? `${label}=ok${result.hashMatch === false ? ' hash-mismatch' : ''} ${result.version || ''}`.trim()
      : `${label}=FAIL ${result.error}`);
  }));
}

function main() {
  rotateDiagLog();
  // RT-007: every jar present at start belongs to a dead process; the name
  // carries the pid so a second profile's host is spared.
  sweepStaleCookieJars();
  // One line per host launch. Chrome hands this process an environment nobody can
  // inspect from the browser, and every "native host unavailable" report so far has
  // been a launch or PATH problem rather than a code problem. This is the only way to
  // learn after the fact what the host actually saw.
  logDiag('startup', `node=${process.execPath} ffmpeg=${FFMPEG_PATH} ytdlp=${YTDLP_PATH} python=${PYTHON_PATH} path=${process.env.PATH || '(empty)'}`);
  // Register process-lifetime handlers once per actual host process, not once
  // per test/module require. This keeps reloads from accumulating listeners.
  process.on('unhandledRejection', handleUnhandledRejection);
  process.on('exit', handleProcessExit);
  process.stdout.on('error', handleStdoutError);
  readMessages(handleMessage);
  // Tests spawn hosts by the dozen and pay the probes on every one; production
  // launches once, so the default stays on.
  if (process.env.ABLIERATED_TOOL_VERIFY !== '0') {
    verifyStartupTools();
  }
}
// The browser has no filesystem, so it cannot know whether the library share is mounted
// on the machine it happens to be running on, let alone where. The host can, so the
// destination lives in one file beside this script and the extension asks for it instead
// of keeping a path correct in two settings boxes on two machines. UNC is the form that
// survives both: a mapped drive letter exists only inside the session that mapped it, and
// Chrome spawns this host outside that session, so "L:\Downloads" is a coin flip here
// while "\\10.254.46.1\A\Downloads" is not.
const LIBRARY_TARGET_FILE = path.join(__dirname, 'library-target.txt');

function libraryTargetCandidates() {
  const candidates = [];
  const fromEnv = String(process.env.ABLIERATED_LIBRARY_TARGET || '').trim();
  if (fromEnv) {
    candidates.push(fromEnv);
  }
  // The override exists so a test, or an install that keeps its configuration outside
  // the extension folder, can point at a different file without editing the real one.
  const targetFile = String(process.env.ABLIERATED_LIBRARY_TARGET_FILE || LIBRARY_TARGET_FILE).trim();
  try {
    const first = fs.readFileSync(targetFile, 'utf8').split(/\r?\n/)[0];
    const configured = String(first || '').trim();
    if (configured) {
      candidates.push(configured);
    }
  } catch (error) {
    // No file means the share is not configured on this machine, which is a normal
    // state for a laptop with no library mount, not an error to report.
  }
  return candidates;
}

// fs.accessSync(W_OK) lies on a read-only SMB mount, so the check writes a probe file
// and removes it. The dot-prefixed name keeps a name index from treating it as media,
// and it is deleted before the reply goes out, so the window is one round trip wide.
function writableDirectory(candidate) {
  try {
    if (!fs.statSync(candidate).isDirectory()) {
      return null;
    }
    fs.accessSync(candidate, fs.constants.W_OK);
    const probe = path.join(candidate, '.abl-write-probe.tmp');
    fs.writeFileSync(probe, 'probe');
    fs.unlinkSync(probe);
    return candidate;
  } catch (error) {
    return null;
  }
}

// Read-only view of the bypass lane memory bypass.py keeps on disk
// (lane-memory.json), so the extension and the UI can see what the host has
// learned per host without re-running the ladder. No memory yet is a fact,
// not a failure: the action still answers success with an empty object.
function laneMemoryPath() {
  return path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Ablierated', 'lane-memory.json');
}

function handleLaneStats(message) {
  let memory = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(laneMemoryPath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      memory = parsed;
    }
  } catch (error) {
    memory = {};
  }
  sendMessage({ requestId: message.requestId, success: true, memory });
}

function handleLibraryTarget(message) {
  const candidates = libraryTargetCandidates();
  for (const candidate of candidates) {
    const target = writableDirectory(candidate);
    if (target) {
      sendMessage({ requestId: message.requestId, success: true, path: target, writable: true });
      return;
    }
  }
  // success:true with path:null is a fact, not a failure: the worker keeps the browser
  // folder and nothing is lost. Reporting it as an error would make every laptop without
  // the share look broken.
  sendMessage({
    requestId: message.requestId,
    success: true,
    path: null,
    writable: false,
    reason: candidates.length
      ? `none of the configured targets is writable: ${candidates.join(' | ')}`
      : 'no library target is configured on this machine'
  });
}

// The service worker's console is invisible to anyone not sitting at that browser, and
// a download that silently stays in the browser folder is indistinguishable from one
// that never started. Every interesting decision the extension makes gets one line here,
// in the same rotating log the host already writes, so the machine that ran it can be
// read from the other end of the share.
function handleLogEvent(message) {
  const detail = message.detail === undefined || message.detail === null
    ? ''
    : (typeof message.detail === 'string'
      ? message.detail
      : JSON.stringify(message.detail));
  logDiag('event', `${message.event || 'unnamed'} ${detail}`);
  sendMessage({ requestId: message.requestId, success: true });
}

// The yt-dlp progress grammar, extracted so the chain that feeds the popup's
// bar and speed line can be pinned without spawning a child process. yt-dlp
// prints percent in place, item headers per file, and Destination per file;
// everything else is noise to the bar.
function parseYtDlpProgressLine(line) {
  const percentMatch = line.match(/^\[download\]\s+([\d.]+)%/);
  if (percentMatch) {
    const speedMatch = line.match(/at\s+([\d.]+\s*\w+\/s)/);
    const etaMatch = line.match(/ETA\s+([\d:]+)/);
    return {
      state: 'downloading',
      percent: Math.floor(parseFloat(percentMatch[1])),
      speed: speedMatch ? speedMatch[1] : null,
      eta: etaMatch ? etaMatch[1] : null
    };
  }
  const titleMatch = line.match(/^\[download\] Downloading item (\d+) of (\d+): (.+)$/);
  if (titleMatch) {
    return {
      state: 'item',
      index: Number(titleMatch[1]),
      total: Number(titleMatch[2]),
      title: titleMatch[3].trim()
    };
  }
  if (/^\[download\] Destination: /.test(line)) {
    return { state: 'file', file: line.replace(/^\[download\] Destination: /, '').trim() };
  }
  return null;
}

// Test seam: the success path spawns a file manager, and a test suite should
// not open windows on the machine running it.
let spawnImpl = spawn;
function setSpawnImpl(fn) {
  spawnImpl = typeof fn === 'function' ? fn : spawn;
}

// Open a folder in the platform file manager. The per-row Open button shows
// the file; finished rows also deserve the directory they landed in, and the
// extension has no API for that — the native host does.
function handleOpenFolder(message) {
  const confined = confinePath(message.path, 'open folder');
  if (!confined.ok) {
    sendMessage({ requestId: message.requestId, success: false, error: confined.error });
    return undefined;
  }
  let stats;
  try {
    stats = fs.statSync(confined.resolved);
  } catch (error) {
    sendMessage({ requestId: message.requestId, success: false, error: 'folder does not exist' });
    return undefined;
  }
  if (!stats.isDirectory()) {
    sendMessage({ requestId: message.requestId, success: false, error: 'not a folder' });
    return undefined;
  }
  const platform = process.platform === 'win32' ? 'explorer.exe'
    : (process.platform === 'darwin' ? 'open' : 'xdg-open');
  try {
    const child = spawnImpl(platform, [confined.resolved], { stdio: 'ignore', detached: true });
    child.unref();
  } catch (error) {
    sendMessage({ requestId: message.requestId, success: false, error: error.message });
    return undefined;
  }
  sendMessage({ requestId: message.requestId, success: true });
  return undefined;
}

function handleArsenalRequest(message) {
  return new Promise((resolve) => {
    const finish = (payload) => {
      sendMessage({ requestId: message.requestId, ...payload });
      resolve(payload);
    };
    let base;
    try {
      base = new URL(message.baseUrl || 'http://127.0.0.1:8377');
    } catch (error) {
      finish({ success: false, error: 'invalid BLACK ARSENAL base URL' });
      return;
    }
    const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
    if (!loopback.has(base.hostname) || !['http:', 'https:'].includes(base.protocol)) {
      finish({ success: false, error: 'BLACK ARSENAL must use a loopback HTTP(S) URL' });
      return;
    }
    const path = String(message.path || '/api/modules');
    if (!path.startsWith('/api/') && path !== '/healthz') {
      finish({ success: false, error: 'BLACK ARSENAL path must be /api/... or /healthz' });
      return;
    }
    const method = String(message.method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
      finish({ success: false, error: 'unsupported BLACK ARSENAL method' });
      return;
    }
    const body = message.body === undefined ? null : JSON.stringify(message.body);
    const headers = { 'Content-Type': 'application/json' };
    const token = message.token || process.env.ARSENAL_API_TOKEN;
    if (token) headers['x-arsenal-token'] = token;
    const transport = base.protocol === 'https:' ? https : http;
    const request = transport.request({
      hostname: base.hostname,
      port: base.port || (base.protocol === 'https:' ? 443 : 80),
      path,
      method,
      headers,
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => {
        let data = raw;
        try { data = JSON.parse(raw); } catch (ignored) { /* text response */ }
        finish({
          success: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          data,
        });
      });
    });
    request.setTimeout(15000, () => request.destroy(new Error('BLACK ARSENAL request timed out')));
    request.on('error', (error) => finish({ success: false, error: error.message }));
    if (body !== null) request.write(body);
    request.end();
  });
}

function handleMessage(message) {
  switch (message.action) {
    case 'arsenalRequest':
      return handleArsenalRequest(message);
    case 'ping':
      return handlePing(message);
    case 'remux':
      return handleRemux(message);
    case 'convertGif':
      return handleConvertGif(message);
    case 'moveFile':
      return handleMoveFile(message);
    case 'writeMetadata':
      return handleWriteMetadata(message);
    case 'statFile':
      return handleStatFile(message);
    case 'verifyFile':
      return handleVerifyFile(message);
    case 'mergeStart':
      return handleMergeStart(message);
    case 'mergeAppend':
      return handleMergeAppend(message);
    case 'mergeFinish':
      return handleMergeFinish(message);
    case 'mergeCommit':
      return handleMergeCommit(message);
    case 'mergeAbort':
      return handleMergeAbort(message);
    case 'rootsInfo':
      return handleRootsInfo(message);
    case 'libraryTarget':
      return handleLibraryTarget(message);
    case 'laneStats':
      return handleLaneStats(message);
    case 'logEvent':
      return handleLogEvent(message);
    case 'mux':
      return handleMux(message);
    case 'convert':
      return handleConvert(message);
    case 'extractAudio':
      return handleExtractAudio(message);
    case 'download':
      return handleDownload(message);
    case 'widevine':
      return handleWidevine(message);
    case 'widepipe-acquire':
      return handleWidepipeAcquire(message);
    case 'widepipe-targets':
      return handleWidepipeTargets(message);
    case 'fetchArticle':
      return handleFetchArticle(message);
    case 'sicryLinks':
      return handleSicryLinks(message);
    case 'cancel':
      return handleCancel(message);
    case 'openFolder':
      return handleOpenFolder(message);
    default:
      sendMessage({
        requestId: message.requestId,
        success: false,
        error: `Unknown action: ${message.action}`
      });
      return undefined;
  }
}

// Only wire stdin when this file *is* the host. The tests require it for the
// pure helpers and would otherwise leave a second reader attached to stdin.
if (require.main === module) {
  main();
}

module.exports = {
  handleArsenalRequest,
  handleOpenFolder,
  handleWriteMetadata,
  setSpawnImpl,
  parseYtDlpProgressLine,
  buildWidepipeArgs,
  interpretWidepipeResult,
  DEFAULT_TEMPLATE,
  MEDIA_EXTENSIONS,
  resolveOutputDir,
  resolveTemplate,
  resolveTool,
  torSocksUrl,
  checkTorSocks,
  parseProxyAddress,
  availableOutputPath,
  addExtractorRuntimeArgs,
  rememberDestination,
  metadataArgs,
  scanOutputDir,
  nonEmptyFiles,
  runProcess,
  handleConvert,
  handleRemux,
  handleConvertGif,
  handleMux,
  handleExtractAudio,
  handleDownload,
  // RT-001: exported so the widevine-half confinement test can call it
  // directly, the same way handleDownload is exposed for the download half.
  handleWidevine,
  handleMoveFile,
  handleStatFile,
  handleVerifyFile,
  handleMergeStart,
  handleMergeAppend,
  handleMergeFinish,
  handleMergeCommit,
  handleMergeAbort,
  libraryTargetCandidates,
  writableDirectory,
  handleLibraryTarget,
  handleLaneStats,
  laneMemoryPath,
  handleLogEvent,
  remuxUnplayable,
  terminalOutcome,
  logDiag,
  writeCookieJar,
  splitCookieHeader,
  bodyIsMedia,
  removeCookieJar,
  sweepStaleCookieJars,
  ensureJarDir,
  jarDir,
  // M-83: exported so the confinement tests can pin the primitive directly
  // instead of inferring it from handler refusals.
  confinePath,
  killTree,
  liveChildren,
  coerceMessage,
  verifyTool,
  handleCancel,
  proxyBlocked,
  proxyBlockedLine
};
