#!/usr/bin/env node
// RT-TORDAEMON: a Tor the repo owns.
//
// Until today the hub's hidden path was rented. config.json says
// socks_proxy = 127.0.0.1:9055, and the process holding 9055 (measured
// 2026-12-16) was `A:\GoonVault\bin\tor\tor.exe --SocksPort 9055
// --DataDirectory A:\GoonVault\tor_data` — a different project's install,
// started by nobody here. Move or uninstall GoonVault and the hub's egress
// silently stops being hidden: lane2 would fall back, stamp `home`, and the
// console would read "direct" as though that were a choice. Two more tor.exe
// were running alongside it (choco's 0.4.9.17 on 9050 and Tor Browser's own
// 0.4.9.18 on 9150 with DisableNetwork 1), so "is Tor up?" had three answers
// and none of them belonged to this repo.
//
// The Tor Project's expert bundle (16.0.4 → Tor 0.4.9.18, static, no DLLs)
// is now vendored under vendor/tor, and this file is the whole contract:
// start, stop, status — nothing else. It does NOT touch anyone else's tor:
// `start` refuses to collide with a live SOCKS port rather than doubling up,
// because a second daemon on a second port is not a second exit, it is a
// second circuit nobody asked for.
//
// Flags are explicit and few. The bundle ships a `torrc-defaults`, but it is
// the Tor Browser one: its ClientTransportPlugin lines exec
// `TorBrowser\Tor\PluggableTransports\lyrebird.exe`, a path that does not
// exist in this layout (the bundle keeps them in tor/pluggable_transports/),
// so reading that file here would put a browser's assumptions in a daemon's
// mouth. SocksPort is bound to the loopback explicitly: a bare `9055` happens
// to work, and "happens to" is not what keeps a SOCKS socket off the LAN.
//
// Usage:
//   node scripts/tor-daemon.mjs status
//   node scripts/tor-daemon.mjs start [--port 9055] [--wait 20]
//   node scripts/tor-daemon.mjs stop
//   node scripts/tor-daemon.mjs path

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(ROOT, 'vendor', 'tor');
const TOR = path.join(BUNDLE, 'tor', 'tor.exe');
const DATA = path.join(BUNDLE, 'data', 'daemon');
const LOG = path.join(DATA, 'tor.log');
const PID = path.join(DATA, 'tor.pid');
const CONFIG = path.join(ROOT, 'hub', 'config.json');
const FALLBACK_PORT = 9055;

// The config is the hub's own file, so the daemon defaults to whatever the
// hub is actually dialling instead of a port this script remembers.
export function readSocksPort(text) {
    try {
        const cfg = JSON.parse(text);
        const proxy = String((cfg && cfg.socks_proxy) || '');
        const port = proxy.match(/:(\d+)\s*$/);
        return port ? Number(port[1]) : null;
    } catch (error) {
        return null;
    }
}

export function buildArgs({ port = FALLBACK_PORT, dataDir = DATA, bundleDir = BUNDLE } = {}) {
    return [
        '--SocksPort', `127.0.0.1:${port}`,
        '--DataDirectory', dataDir,
        '--GeoIPFile', path.join(bundleDir, 'data', 'geoip'),
        '--GeoIPv6File', path.join(bundleDir, 'data', 'geoip6'),
        '--CookieAuthentication', '1',
        '--AvoidDiskWrites', '1',
        '--Log', 'notice stdout'
    ];
}

export function pidAlive(pid) {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // EPERM means the pid exists and belongs to someone else: alive.
        return error.code === 'EPERM';
    }
}

export function readPid(file = PID) {
    try {
        return Number(fs.readFileSync(file, 'utf8').trim()) || null;
    } catch (error) {
        return null;
    }
}

export function portListening(port, timeoutMs = 400) {
    return new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port });
        const finish = (answer) => {
            socket.destroy();
            resolve(answer);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
    });
}

// tor --version exits at once, so a synchronous launch of a 10 MB binary is
// cheaper to read than a promise chain, and status stays printable in one pass.
export function torVersion(file = TOR) {
    if (!fs.existsSync(file)) return null;
    // No try/catch: spawnSync reports a missing binary through res.error, not
    // by throwing, so a catch here only ever swallowed a programming error.
    // (It swallowed exactly one, during this slice.)
    const res = spawnSync(file, ['--version'], { encoding: 'utf8' });
    const line = String(res.stdout || '').split(/\r?\n/)[0];
    return line.startsWith('Tor version') ? line : null;
}

function say(line) {
    console.log(line);
}

async function status() {
    const configured = readSocksPort(
        fs.existsSync(CONFIG) ? fs.readFileSync(CONFIG, 'utf8') : '');
    const port = Number(configured || FALLBACK_PORT);
    const pid = readPid();
    const ours = pid && pidAlive(pid) ? pid : null;
    const listening = await portListening(port);
    say(`tor      ${fs.existsSync(TOR) ? torVersion() || 'vendor/tor present' : 'no vendored tor (extract the expert bundle into vendor/tor)'}`);
    say(`config   hub/config.json socks_proxy -> 127.0.0.1:${port}${configured ? '' : ' (unset, fallback)'}`);
    say(`port     127.0.0.1:${port} ${listening ? 'listening' : 'nothing listening'}`);
    say(`ours     ${ours ? `this repo's tor.exe, pid ${ours}` : 'not started here'}`
        + (listening && !ours ? '  |  someone else holds it (netstat -ano)' : ''));
    return listening || ours ? 0 : 1;
}

async function start(argv) {
    const configured = readSocksPort(
        fs.existsSync(CONFIG) ? fs.readFileSync(CONFIG, 'utf8') : '');
    const portFlag = argv.indexOf('--port');
    const port = Number(portFlag >= 0 ? argv[portFlag + 1] : (configured || FALLBACK_PORT));
    if (!fs.existsSync(TOR)) {
        say(`start refused: ${TOR} is not there — extract vendor/installers/tor-expert-bundle-*.tar.gz into vendor/tor`);
        return 1;
    }
    const existing = readPid();
    if (existing && pidAlive(existing)) {
        say(`already running here, pid ${existing}`);
        return 0;
    }
    if (await portListening(port)) {
        // Not an error: the hub already has a SOCKS exit on its own port. This
        // is the line that stops the repo from adding a fourth daemon.
        say(`start refused: 127.0.0.1:${port} is already listening and it is not ours — stop it first, or start ours with --port <other>`);
        return 1;
    }
    fs.mkdirSync(DATA, { recursive: true });
    const out = fs.openSync(LOG, 'a');
    const child = spawn(TOR, buildArgs({ port }), {
        cwd: DATA, detached: true, stdio: ['ignore', out, out], windowsHide: true
    });
    // The CLI must return after reporting the port. Without unref(), Node keeps
    // the detached child handle alive and an operator's start command hangs;
    // the tool wrapper then kills the daemon with the command's process group.
    child.unref();
    fs.writeFileSync(PID, `${child.pid}\n`);
    const waitFlag = argv.indexOf('--wait');
    const waitMs = Number(waitFlag >= 0 ? argv[waitFlag + 1] : 20) * 1000;
    const deadline = Date.now() + waitMs;
    let up = false;
    while (Date.now() < deadline) {
        if (await portListening(port)) { up = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    say(`started  pid ${child.pid}  socks 127.0.0.1:${port}  ${up ? 'port up' : `port not up after ${waitMs / 1000}s (see vendor/tor/data/daemon/tor.log)`}`);
    return up ? 0 : 1;
}

async function stop() {
    const pid = readPid();
    if (!pid || !pidAlive(pid)) {
        say('not running here');
        return 0;
    }
    try {
        process.kill(pid);
        say(`stopped  pid ${pid}`);
        return 0;
    } catch (error) {
        say(`stop failed for pid ${pid}: ${error.code || error.message}`);
        return 1;
    } finally {
        fs.rmSync(PID, { force: true });
    }
}

const argv = process.argv.slice(2);
const verb = argv[0] || 'status';
// Only the CLI runs; importing this file for its pure functions stays silent.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const run = { status, start, stop }[verb];
    if (!run) {
        say(`unknown verb: ${verb} (status|start|stop|path)`);
        process.exit(2);
    }
    if (verb === 'path') {
        say(TOR);
        process.exit(0);
    }
    run(argv).then((code) => { process.exitCode = code; });
}
