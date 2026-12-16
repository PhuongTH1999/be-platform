import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const BLOCK = 512;
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const field = (header, start, length) => header.toString('utf8', start, start + length).split('\0')[0];

/** Version in the tarball's own package.json, which sits one folder deep (`package/package.json` from npm pack). */
export function versionInTgz(tgz) {
  const tar = gunzipSync(tgz);
  for (let at = 0; at + BLOCK <= tar.length && tar[at] !== 0;) {
    const header = tar.subarray(at, at + BLOCK);
    const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) break;
    const isFile = header[156] === 0 || header[156] === 0x30; // '\0' or '0'
    if (isFile && /^(?:\.\/)?[^/]+\/package\.json$/.test(field(header, 0, 100))) {
      const { version } = JSON.parse(tar.toString('utf8', at + BLOCK, at + BLOCK + size));
      if (versionPattern.test(version)) return version;
      break;
    }
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new Error('momo-perf.tgz has no package.json with a valid version');
}

/** Returns a reader for the package at `file`: the response body, or null while the file is missing. Only a success is kept. */
export function createCliPackageReader(file) {
  let cached = null;
  return async () => {
    if (cached) return cached;
    let tgz;
    try { tgz = await readFile(file); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const version = versionInTgz(tgz);
    cached = {
      name: `momo-perf-cli-${version}.tgz`, version, size: tgz.length,
      sha256: createHash('sha256').update(tgz).digest('hex'), data: tgz.toString('base64')
    };
    return cached;
  };
}
