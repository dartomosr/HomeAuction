import { execFileSync } from 'node:child_process';
import { cp, mkdir, rename, rm, writeFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { download, prepareCloudflared } from './binaries.mjs';

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Нужен Linux x64.');
const root = path.resolve(import.meta.dirname, '..');
process.chdir(root);
const require = createRequire(import.meta.url);
const dist = path.join(root, 'dist');
const dir = path.join(dist, 'HomeAuction');
const resources = path.join(dir, 'resources');
const server = path.join(resources, 'server');
const tool = path.resolve('build/appimagetool');
const runtime = path.resolve('build/runtime-x86_64');
const image = path.join(dist, 'HomeAuction-x86_64.AppImage');
const archive = path.join(dist, 'HomeAuction-linux-x64.tar.gz');
const [tunnel] = await Promise.all([
  prepareCloudflared(),
  download(tool, 'https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage',
    'ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0'),
  download(runtime, 'https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64',
    '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d')
]);

const electron = require('electron');
await rm(dir, { recursive: true, force: true });
await cp(path.dirname(electron), dir, { recursive: true });
await rename(path.join(dir, 'electron'), path.join(dir, 'HomeAuction'));
await rm(path.join(resources, 'default_app.asar'), { force: true });
for (const locale of await readdir(path.join(dir, 'locales'))) {
  if (!['ru.pak', 'en-US.pak'].includes(locale)) await rm(path.join(dir, 'locales', locale));
}
await cp(tunnel, path.join(resources, 'cloudflared'));
for (const file of ['main.js', 'preload.js', 'tunnel-utils.js', 'window-mode.js', 'package.json', 'ui']) {
  await cp(path.join('desktop', file), path.join(resources, 'app', file), { recursive: true });
}

// Isolate production dependencies from the development workspace.
await mkdir(server);
for (const file of ['server.js', 'src', 'public', 'desktop/ui/qr.js', 'desktop/package.json', 'package.json', 'package-lock.json']) {
  await cp(file, path.join(server, file), { recursive: true });
}
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
  { cwd: server, stdio: 'inherit' });

await cp('desktop/ui/icon.png', path.join(dir, 'homeauction.png'));
await writeFile(path.join(dir, 'homeauction.desktop'), `[Desktop Entry]
Type=Application
Name=HomeAuction
Exec=HomeAuction
Icon=homeauction
Categories=Game;
Terminal=false
`);
await writeFile(path.join(dir, 'AppRun'), `#!/bin/sh
exec "$(dirname "$0")/HomeAuction" "$@"
`, { mode: 0o755 });
await rm(image, { force: true });
execFileSync(tool, ['--appimage-extract-and-run', '--runtime-file', runtime, dir, image],
  { stdio: 'inherit', env: { ...process.env, ARCH: 'x86_64' } });
execFileSync('tar', ['-czf', archive, '-C', dist, 'HomeAuction'], { stdio: 'inherit' });
