/**
 * Flux Orbit entrypoint for Xray.
 *
 * Orbit exposes exactly one HTTP(S) port (APP_PORT, usually 3000) behind
 * https://<app>.app.runonflux.io (port 443), and health-checks `GET /`.
 *
 * So this process:
 *   - serves `GET /` -> 200 for the Orbit health check
 *   - forwards WebSocket upgrades on WS_PATH to Xray's local VLESS+WS inbound
 *   - forwards HTTP requests on XHTTP_PATH to Xray's local VLESS+XHTTP inbound
 *   - runs the Xray binary as a child process (downloaded at build time)
 *
 * The provided XRAY_CONFIG is honoured for its VLESS clients (UUID), outbounds
 * and log level; its inbound transport is rewritten to WS/XHTTP because raw
 * TCP/UDP ports are not reachable through the Orbit HTTPS edge.
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = __dirname;
const BIN_NAME = process.platform === 'win32' ? 'xray.exe' : 'xray';
const BIN_PATH = path.join(ROOT, 'bin', BIN_NAME);

const PORT = parseInt(process.env.PORT || process.env.APP_PORT || '3000', 10);
const INTERNAL_WS_PORT = parseInt(process.env.XRAY_INTERNAL_WS_PORT || '31001', 10);
const INTERNAL_XHTTP_PORT = parseInt(process.env.XRAY_INTERNAL_XHTTP_PORT || '31002', 10);
const WS_PATH = process.env.XRAY_WS_PATH || '/ws';
const XHTTP_PATH = process.env.XRAY_XHTTP_PATH || '/xhttp';
const DEFAULT_UUID = '41ba9538-6d4e-4b22-a327-cee6626869d8';
const DEBUG = process.env.DEBUG_PROXY === '1';

let xrayProc = null;
let shuttingDown = false;

function parseProvidedConfig() {
  const result = {
    clients: null,
    decryption: 'none',
    outbounds: [{ protocol: 'freedom' }],
    loglevel: 'warning',
  };
  if (!process.env.XRAY_CONFIG) return result;
  try {
    const parsed = JSON.parse(process.env.XRAY_CONFIG);
    const inb = Array.isArray(parsed.inbounds) ? parsed.inbounds[0] : null;
    if (inb && inb.settings) {
      if (Array.isArray(inb.settings.clients) && inb.settings.clients.length) {
        result.clients = inb.settings.clients.map((c) => ({ id: c.id })).filter((c) => c.id);
      }
      if (inb.settings.decryption) result.decryption = inb.settings.decryption;
    }
    if (Array.isArray(parsed.outbounds) && parsed.outbounds.length) result.outbounds = parsed.outbounds;
    if (parsed.log && parsed.log.loglevel) result.loglevel = parsed.log.loglevel;
  } catch (e) {
    console.error('[orbit-xray] failed to parse XRAY_CONFIG env, using default UUID:', e.message);
  }
  return result;
}

function buildXrayConfig() {
  const parsed = parseProvidedConfig();
  const clients = parsed.clients && parsed.clients.length
    ? parsed.clients
    : [{ id: process.env.XRAY_UUID || DEFAULT_UUID }];

  return {
    log: { loglevel: parsed.loglevel },
    inbounds: [
      {
        tag: 'vless-ws',
        listen: '127.0.0.1',
        port: INTERNAL_WS_PORT,
        protocol: 'vless',
        settings: { clients, decryption: parsed.decryption },
        streamSettings: {
          network: 'ws',
          security: 'none',
          wsSettings: { path: WS_PATH },
        },
      },
      {
        tag: 'vless-xhttp',
        listen: '127.0.0.1',
        port: INTERNAL_XHTTP_PORT,
        protocol: 'vless',
        settings: { clients, decryption: parsed.decryption },
        streamSettings: {
          network: 'xhttp',
          security: 'none',
          xhttpSettings: { path: XHTTP_PATH, mode: 'auto' },
        },
      },
    ],
    outbounds: parsed.outbounds,
  };
}

function ensureBinary() {
  if (fs.existsSync(BIN_PATH) && fs.statSync(BIN_PATH).size > 1024 * 1024) return;
  console.log('[orbit-xray] xray binary missing, downloading now...');
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'fetch-xray.js')], {
    stdio: 'inherit',
    cwd: ROOT,
  });
}

function startXray() {
  ensureBinary();
  const configPath = path.join(os.tmpdir(), 'xray-config.json');
  const config = buildXrayConfig();
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  console.log(`[orbit-xray] starting xray: WS 127.0.0.1:${INTERNAL_WS_PORT}${WS_PATH}, XHTTP 127.0.0.1:${INTERNAL_XHTTP_PORT}${XHTTP_PATH}`);
  xrayProc = spawn(BIN_PATH, ['run', '-config', configPath], { cwd: ROOT, stdio: 'inherit' });

  xrayProc.on('exit', (code, signal) => {
    xrayProc = null;
    if (shuttingDown) return;
    console.error(`[orbit-xray] xray exited (code=${code}, signal=${signal}), restarting in 2s`);
    setTimeout(startXray, 2000);
  });
  xrayProc.on('error', (e) => {
    console.error('[orbit-xray] failed to spawn xray:', e.message);
  });
}

function buildRawRequest(req) {
  let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
  }
  return raw + '\r\n';
}

startXray();

const server = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0];
  if (DEBUG) console.log(`[proxy] ${req.method} ${req.url}`);

  if (pathname === XHTTP_PATH || pathname.startsWith(XHTTP_PATH.replace(/\/$/, '') + '/')) {
    const headers = { ...req.headers, host: `127.0.0.1:${INTERNAL_XHTTP_PORT}` };
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: INTERNAL_XHTTP_PORT,
        method: req.method,
        path: req.url,
        headers,
      },
      (upRes) => {
        if (DEBUG) console.log(`[proxy] xhttp upstream status ${upRes.statusCode}`);
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('bad gateway');
    });
    req.pipe(upstream);
    return;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(
      `flux-orbit-xray ok | xray=${xrayProc ? 'running' : 'restarting'} | ws=${WS_PATH} | xhttp=${XHTTP_PATH}\n`
    );
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found\n');
});

server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '/').split('?')[0];
  if (pathname !== WS_PATH) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(INTERNAL_WS_PORT, '127.0.0.1', () => {
    upstream.write(buildRawRequest(req));
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[orbit-xray] HTTP front listening on 0.0.0.0:${PORT}`);
});

function shutdown() {
  shuttingDown = true;
  if (xrayProc) {
    try { xrayProc.kill('SIGTERM'); } catch (_) {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
