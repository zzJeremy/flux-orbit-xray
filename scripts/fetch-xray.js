#!/usr/bin/env node
/**
 * Download the matching prebuilt Xray-core binary into ./bin.
 * Idempotent: exits 0 if the binary is already present.
 * Runs at install/build time (postinstall + build) and can be re-run at runtime.
 */
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const BIN_NAME = process.platform === 'win32' ? 'xray.exe' : 'xray';
const BIN_PATH = path.join(BIN_DIR, BIN_NAME);

const ASSETS = {
  'linux-x64': 'Xray-linux-64.zip',
  'linux-arm64': 'Xray-linux-arm64-v8a.zip',
  'linux-arm': 'Xray-linux-arm32-v7a.zip',
  'linux-ia32': 'Xray-linux-32.zip',
  'win32-x64': 'Xray-windows-64.zip',
  'win32-ia32': 'Xray-windows-32.zip',
  'darwin-x64': 'Xray-macos-64.zip',
  'darwin-arm64': 'Xray-macos-arm64-v8a.zip',
};

function assetName() {
  const key = `${process.platform}-${process.arch}`;
  const name = ASSETS[key];
  if (!name) throw new Error(`Unsupported platform/arch for prebuilt Xray: ${key}`);
  return name;
}

function downloadUrls() {
  const version = process.env.XRAY_VERSION; // optional, e.g. "v26.11.9"
  const base = version
    ? `https://github.com/XTLS/Xray-core/releases/download/${version}`
    : 'https://github.com/XTLS/Xray-core/releases/latest/download';
  return [`${base}/${assetName()}`];
}

async function download(url, attempt = 1) {
  console.log(`[fetch-xray] downloading ${url} (attempt ${attempt})`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024 * 1024) throw new Error(`unexpectedly small download (${buf.length} bytes)`);
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (fs.existsSync(BIN_PATH) && fs.statSync(BIN_PATH).size > 1024 * 1024) {
    console.log(`[fetch-xray] already present: ${BIN_PATH}`);
    return;
  }
  fs.mkdirSync(BIN_DIR, { recursive: true });
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (const url of downloadUrls()) {
      try {
        const buf = await download(url, attempt);
        const zip = new AdmZip(buf);
        const entry = zip.getEntries().find((e) => e.entryName === BIN_NAME || e.entryName.endsWith('/' + BIN_NAME));
        if (!entry) throw new Error(`entry ${BIN_NAME} not found in zip`);
        fs.writeFileSync(BIN_PATH, entry.getData());
        try {
          fs.chmodSync(BIN_PATH, 0o755);
        } catch (_) {}
        console.log(`[fetch-xray] extracted ${BIN_NAME} (${fs.statSync(BIN_PATH).size} bytes)`);
        return;
      } catch (e) {
        lastErr = e;
        console.error(`[fetch-xray] failed: ${e.message}`);
      }
    }
    await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
  throw lastErr || new Error('download failed');
}

main().catch((e) => {
  console.error('[fetch-xray] fatal:', e.message);
  process.exit(1);
});
