// Rauchtest im Image-Bau: Beide Programme starten wirklich, und der Server antwortet ohne Konfiguration.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const { bridgeBin, go2rtcBin } = loadConfig();
const run = (bin, ...args) => {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  assert.equal(r.status, 0, `${bin} startet nicht: ${r.error?.code ?? r.signal ?? r.status}`);
  return r.stdout + r.stderr; // go2rtc nennt seine Version auf stderr
};
assert.match(run(bridgeBin, 'addon', '--help'), /--cloud-transport/);
assert.match(run(go2rtcBin, '--version'), /go2rtc version 1\.11\.0/);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'babyphone-'));
const port = 18080;
const server = await start({ DATA_DIR: dataDir, PORT: String(port), BIND_HOST: '127.0.0.1' });
const get = async (url) => (await fetch(`http://127.0.0.1:${port}${url}`)).json();
assert.deepEqual(await get('/health'), { ok: true });
assert.deepEqual(await get('/api/session'), { configured: false, loggedIn: false, passwordProblem: 'missing' });
assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200, 'web/index.html fehlt');
await server.stop();
fs.rmSync(dataDir, { recursive: true, force: true });
console.log('Rauchtest bestanden');
process.exit(0);
