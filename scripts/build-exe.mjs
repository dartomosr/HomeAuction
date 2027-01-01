import { prepareCloudflared } from './binaries.mjs';
import { mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'win32') throw new Error('Для Linux используйте npm run build:linux.');
const outputPath = path.join(projectDirectory, 'dist', 'HomeAuctionServer.exe');
await prepareCloudflared();
await mkdir(path.dirname(outputPath), { recursive: true });

console.log('Сборка HomeAuctionServer.exe (Node.js 22, Windows x64)...');
const pkgEntrypoint = path.join(projectDirectory, 'node_modules', '@yao-pkg', 'pkg', 'lib-es5', 'bin.js');
const build = spawnSync(process.execPath, [
  pkgEntrypoint,
  path.join(projectDirectory, 'server.js'),
  '--config', path.join(projectDirectory, 'package.json'),
  '--target',
  'node22-win-x64',
  '--output',
  outputPath
], {
  cwd: projectDirectory,
  stdio: 'inherit'
});

if (build.error) throw build.error;
if (build.status !== 0) {
  throw new Error(`Сборка завершилась с кодом ${build.status ?? 'неизвестен'}.`);
}

console.log(`Готово: ${path.relative(projectDirectory, outputPath)}`);
