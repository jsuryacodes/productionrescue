import { gunzipSync } from 'node:zlib';

/**
 * Minimal tar reader.
 *
 * GitHub serves a repository snapshot as a gzipped tar, and a serverless runtime has neither
 * `git` nor `tar` available. Rather than add a dependency to unpack a format that is 512-byte
 * headers and padded blocks, this reads it directly.
 *
 * Deliberately strict about what it will extract: entries that escape the destination, absolute
 * paths, symlinks and device nodes are refused. Unpacking a stranger's repository is exactly
 * the situation where a path-traversal entry would be used against you.
 */

export interface TarEntry {
  /** Path with the archive's single top-level directory stripped. */
  path: string;
  mode: number;
  content: Buffer;
}

const BLOCK = 512;

export function extractTarGz(archive: Buffer, opts: { stripComponents?: number; maxFiles?: number; maxBytes?: number } = {}): TarEntry[] {
  return extractTar(gunzipSync(archive), opts);
}

export function extractTar(buffer: Buffer, opts: { stripComponents?: number; maxFiles?: number; maxBytes?: number } = {}): TarEntry[] {
  const strip = opts.stripComponents ?? 0;
  const maxFiles = opts.maxFiles ?? 20_000;
  const maxBytes = opts.maxBytes ?? 200 * 1024 * 1024;

  const entries: TarEntry[] = [];
  let offset = 0;
  let totalBytes = 0;
  // GNU long names arrive as their own entry, immediately preceding the file they rename.
  let pendingLongName: string | null = null;

  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break; // two zero blocks terminate the archive

    const rawName = readString(header, 0, 100);
    if (!rawName) {
      offset += BLOCK;
      continue;
    }

    const size = readOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const mode = readOctal(header, 100, 8);
    const prefix = readString(header, 345, 155);

    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    const padded = Math.ceil(size / BLOCK) * BLOCK;

    if (typeFlag === 'L') {
      // GNU long filename: the body is the name of the next entry.
      pendingLongName = buffer.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/, '');
      offset = dataStart + padded;
      continue;
    }

    const fullName = pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    pendingLongName = null;

    // '0'/'\0' are regular files; everything else (dirs, links, devices) is skipped rather than
    // interpreted, because a symlink in an untrusted archive is an escape primitive.
    const isFile = typeFlag === '0' || typeFlag === '\0' || typeFlag === '';
    if (isFile) {
      const path = stripComponents(fullName, strip);
      if (path && isSafePath(path)) {
        totalBytes += size;
        if (entries.length >= maxFiles) throw new Error(`Archive contains more than ${maxFiles} files`);
        if (totalBytes > maxBytes) throw new Error(`Archive exceeds ${Math.round(maxBytes / 1024 / 1024)} MB uncompressed`);
        entries.push({ path, mode: mode || 0o644, content: buffer.subarray(dataStart, dataEnd) });
      }
    }

    offset = dataStart + padded;
  }

  return entries;
}

function readString(block: Buffer, start: number, length: number): string {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8').trim();
}

function readOctal(block: Buffer, start: number, length: number): number {
  const text = readString(block, start, length).replace(/[^0-7]/g, '');
  return text ? parseInt(text, 8) : 0;
}

function stripComponents(path: string, count: number): string {
  if (count <= 0) return path;
  const parts = path.split('/');
  return parts.slice(count).join('/');
}

/** Reject anything that could write outside the destination directory. */
function isSafePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\0')) return false;
  if (/^[A-Za-z]:/.test(path)) return false; // windows drive letter
  return !path.split('/').includes('..');
}
