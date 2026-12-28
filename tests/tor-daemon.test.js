'use strict';

// RT-TORDAEMON pins. The repo's Tor used to be somebody else's process: the
// hub dials 127.0.0.1:9055 and, measured 2026-12-16, that port belonged to
// A:\GoonVault\bin\tor\tor.exe -- another project's install, with two further
// tor.exe running (choco's 0.4.9.17 on 9050, Tor Browser's 0.4.9.18 on 9150
// with DisableNetwork 1). These arms keep the vendored daemon honest: explicit
// loopback binding, the bundle's own geoip files, no Tor Browser torrc
// assumptions, and a port that is read from the hub's config rather than
// remembered.
//
// The module is ESM and jest runs in a VM without --experimental-vm-modules,
// so a dynamic import throws here; tests/build-consistency.test.js already
// solves that by importing inside a spawned node and printing JSON. Same
// convention, for the same reason.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'tor-daemon.mjs');
const CONFIG = path.join(ROOT, 'hub', 'config.json');
const TOR = path.join(ROOT, 'vendor', 'tor', 'tor', 'tor.exe');

// Vendored tor.exe and hub/config.json are Windows-local; skip off Windows.
const it = process.platform === 'win32' ? test : test.skip;

let cache = null;
function probe() {
  if (cache) return cache;
  const script = `(async () => {
  const fs = require('fs');
  const net = require('net');
  const m = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});
  const args = m.buildArgs({ port: 9055, dataDir: 'D:/x', bundleDir: 'B' });
  const live = fs.readFileSync(${JSON.stringify(CONFIG)}, 'utf8');
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const listened = await m.portListening(port);
  await new Promise((r) => server.close(r));
  const dead = await m.portListening(port, 200);
  process.stdout.write(JSON.stringify({
    args,
    socks: live,
    portLive: listened,
    portDead: dead,
    ports: {
      live: m.readSocksPort(live),
      other: m.readSocksPort('{"socks_proxy":"socks5h://127.0.0.1:9150"}'),
      empty: m.readSocksPort('{"socks_proxy":""}'),
      missing: m.readSocksPort('{}'),
      junk: m.readSocksPort('not json'),
      blank: m.readSocksPort('')
    },
    alive: {
      self: m.pidAlive(process.pid),
      zero: m.pidAlive(0),
      nul: m.pidAlive(null),
      nan: m.pidAlive(Number.NaN),
      huge: m.pidAlive(0x7FFFFFFF)
    },
    version: m.torVersion(${JSON.stringify(TOR)}),
    missing: m.torVersion('A:/nope/tor.exe')
  }));
})();`;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' });
  expect(res.stderr).toBe('');
  expect(res.status).toBe(0);
  cache = JSON.parse(res.stdout);
  return cache;
}

it('the SOCKS port is bound to the loopback, never left bare', () => {
  const at = probe().args.indexOf('--SocksPort');
  expect(at).toBeGreaterThan(-1);
  // A bare `9055` works today and is the kind of default that quietly becomes
  // 0.0.0.0 in someone else's torrc. The address is part of the contract.
  expect(probe().args[at + 1]).toBe('127.0.0.1:9055');
});

it('the daemon reads the bundle it ships with and no browser torrc', () => {
  const args = probe().args;
  const joined = args.join(' ');
  expect(joined).toContain(path.join('B', 'data', 'geoip'));
  expect(joined).toContain(path.join('B', 'data', 'geoip6'));
  expect(args).toContain('D:/x');
  // The bundle's torrc-defaults is the Tor Browser one and execs
  // `TorBrowser\Tor\PluggableTransports\lyrebird.exe`, a path this layout does
  // not have; the daemon must not inherit it.
  expect(joined).not.toContain('torrc-defaults');
  expect(joined).not.toContain('lyrebird');
  // Every flag is a pair, so an odd length means someone appended a bare word.
  expect(args.length % 2).toBe(0);
});

it('the port comes from the hub config, and a bad config answers null', () => {
  const ports = probe().ports;
  // Control first: the real config must answer the port the hub dials.
  expect(ports.live).toBe(9055);
  expect(ports.other).toBe(9150);
  expect(ports.empty).toBeNull();
  expect(ports.missing).toBeNull();
  expect(ports.junk).toBeNull();
  expect(ports.blank).toBeNull();
});

it('a pid this process does not own is not called alive', () => {
  const alive = probe().alive;
  expect(alive.self).toBe(true);
  expect(alive.zero).toBe(false);
  expect(alive.nul).toBe(false);
  expect(alive.nan).toBe(false);
  // 0x7FFFFFFF is past any real pid on Windows, so this is a control and not a
  // race with a process that might exist.
  expect(alive.huge).toBe(false);
});

it('portListening answers yes for a live socket and no for a dead one', () => {
  expect(probe().portLive).toBe(true);
  expect(probe().portDead).toBe(false);
});

it('the vendored tor is the bundle the operator handed over', () => {
  const out = probe();
  // A checkout without the vendored binary is not a failure: status says so.
  if (!fs.existsSync(TOR)) {
    expect(out.version).toBeNull();
  } else {
    expect(out.version).toMatch(/^Tor version \d+\.\d+\.\d+/);
  }
  expect(out.missing).toBeNull();
});

it('status prints the port the hub dials and who holds it', () => {
  const res = spawnSync(process.execPath, [SCRIPT, 'status'], { cwd: ROOT, encoding: 'utf8' });
  expect(res.status).toBe(0);
  const text = String(res.stdout);
  expect(text).toContain('socks_proxy -> 127.0.0.1:9055');
  expect(text).toMatch(/^port {5}127\.0\.0\.1:9055 (listening|nothing listening)/m);
  // Importing the module for its functions must stay silent; only the CLI
  // branch prints, and it is the branch that answers here.
  expect(text).toMatch(/^tor {6}/m);
});

it('start detaches the child so the CLI can return and leave Tor running', () => {
  // A real start is an operator action, not a Jest fixture: it owns a daemon on
  // 9055. Pin the lifecycle guard in the source; the live probe verifies the
  // spawned process survives after the command exits.
  const source = fs.readFileSync(SCRIPT, 'utf8');
  expect(source).toMatch(/child\.unref\(\)/);
});

it('an unknown verb refuses instead of defaulting to status', () => {
  const res = spawnSync(process.execPath, [SCRIPT, 'restart'], { cwd: ROOT, encoding: 'utf8' });
  expect(res.status).toBe(2);
  expect(String(res.stdout)).toContain('unknown verb: restart');
});
