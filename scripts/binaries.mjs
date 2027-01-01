import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function download(file, url, sha256, refresh = false) {
  const valid = bytes => createHash('sha256').update(bytes).digest('hex') === sha256;
  await mkdir(path.dirname(file), { recursive: true });
  const cached = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (refresh || !cached || !valid(cached)) {
    console.log(`Загрузка ${url}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!valid(bytes)) throw new Error(`Неверная сумма SHA-256 для ${url}`);
    await writeFile(file, bytes);
  }
  if (process.platform !== 'win32') await chmod(file, 0o755);
}

export async function prepareCloudflared() {
  const linux = process.platform === 'linux';
  if (process.arch !== 'x64' || (!linux && process.platform !== 'win32')) {
    throw new Error('Поддерживаются Windows x64 и Linux x64.');
  }
  const file = path.resolve(import.meta.dirname, '..', 'build', linux ? 'cloudflared' : 'cloudflared.exe');
  await download(file,
    'https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-' +
      (linux ? 'linux-amd64' : 'windows-amd64.exe'),
    linux ? '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2'
      : '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264',
    process.env.REFRESH_CLOUDFLARED === '1');
  return file;
}
