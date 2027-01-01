import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const linux = process.platform === 'linux';
const dir = resolve(process.argv[2] || 'dist/HomeAuction');
const resources = resolve(dir, 'resources');
execFileSync(resolve(resources, linux ? 'cloudflared' : 'cloudflared.exe'), ['--version'], { stdio: 'inherit' });
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
await new Promise(done => probe.close(done));
const child = spawn(resolve(dir, linux ? 'HomeAuction' : 'server/HomeAuctionServer.exe'),
  linux ? [resolve(resources, 'server/server.js')] : [], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOMEAUCTION_MANAGED: '1', PORT: String(port) }
  });
const closed = once(child, 'close');
try {
  const origin = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null, 'Сервер завершился при запуске');
    if (await fetch(origin + '/healthz').then(r => r.status === 204, () => false)) break;
    await delay(200);
  }
  for (const route of ['/', '/?mode=stage', '/stage-qr.js', '/socket.io/socket.io.js']) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 200, route);
    assert.ok((await response.text()).length > 100, route);
  }
} finally {
  child.kill();
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  await closed;
  clearTimeout(timeout);
}
