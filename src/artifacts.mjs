// Reference-over-Value artifact store for browser tools: screenshots, traces,
// heap summaries, audit reports and large logs are written to files and the
// tool reply carries the path plus a short semantic summary instead of the
// raw payload.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ARTIFACT_MAX_BYTES = 200 * 1024 * 1024;
export const DEFAULT_ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export class ArtifactPathError extends Error {
  code = 'bad_request';
}

export class ArtifactTooLargeError extends Error {
  code = 'artifact_too_large';
  limit;
  constructor(limit) {
    super(`Output exceeded the ${Math.round(limit / 1024 / 1024)} MB artifact cap and was discarded.`);
    this.limit = limit;
  }
}

const safeSegment = (s) => {
  const clean = (s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '') || 'x').slice(0, 80);
  // Distinct raw names that clean to the same text (a/b vs a_b) get distinct folders.
  return clean === s ? clean : `${clean}-${crypto.createHash('sha256').update(s).digest('hex').slice(0, 8)}`;
};

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.json': 'application/json',
  '.heapsnapshot': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
};

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve symlinks on the deepest existing ancestor so a symlinked dir cannot
 * escape a root. lstat (not exists) is used so a dangling symlink counts as
 * present; it then fails realpath and is refused instead of being treated as a
 * plain missing path that a later write would follow out of the root.
 */
function realpathLoose(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      fs.lstatSync(cur);
      break;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
  try {
    return path.join(fs.realpathSync(cur), ...tail);
  } catch {
    return null;
  }
}

const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);

/** Open for writing without following a symlink at the final path component. */
function openNoFollow(filePath) {
  const dir = path.dirname(filePath);
  // Check before mkdir too, so a swapped symlink cannot make folders outside the root.
  if (realpathLoose(dir) !== dir) throw new ArtifactPathError('Output folder changed (symlink) after it was validated.');
  fs.mkdirSync(dir, { recursive: true });
  // The path was validated when the call arrived; refuse if a folder on it was
  // swapped for a symlink since then.
  if (fs.realpathSync(dir) !== dir) throw new ArtifactPathError('Output folder changed (symlink) after it was validated.');
  return fs.openSync(filePath, WRITE_FLAGS, 0o600);
}

export class ArtifactStore {
  root;
  maxBytes;
  retentionMs;
  allowedRoots;

  constructor(opts) {
    this.root = realpathLoose(opts.root) ?? path.resolve(opts.root);
    this.maxBytes = opts.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES;
    this.retentionMs = opts.retentionMs ?? DEFAULT_ARTIFACT_RETENTION_MS;
    this.allowedRoots = opts.allowedRoots ?? (() => []);
  }

  /** This seat's own artifact folder (seats never write into each other's folders). */
  seatDir(sessionId, seat) {
    return path.join(this.root, safeSegment(sessionId), safeSegment(seat));
  }

  /** Roots an outPath may land in for this seat (own artifact folder, owner-approved folders, temp). */
  rootsFor(sessionId, seat = 'agent') {
    return [this.seatDir(sessionId, seat), os.tmpdir(), ...this.allowedRoots(sessionId)]
      .map(r => realpathLoose(r))
      .filter((r) => r !== null);
  }

  /**
   * Roots an agent may upload files from: its own artifact folder and the owner's
   * fileRoots. Temp is excluded on purpose: other seats and tools leave logs there.
   */
  uploadRootsFor(sessionId, seat = 'agent') {
    return [this.seatDir(sessionId, seat), ...this.allowedRoots(sessionId)]
      .map(r => realpathLoose(r))
      .filter((r) => r !== null);
  }

  /** Broker-owned folder for staged upload copies (inside the seat folder, readable by the browser). */
  uploadStagingDir(sessionId, seat = 'agent') {
    return path.join(this.seatDir(sessionId, seat), '.upload-staging');
  }

  /**
   * Choose the file path for a new artifact. An agent-supplied outPath must be
   * absolute and resolve inside one of the allowed roots; otherwise it is rejected
   * with a message naming the allowed roots.
   */
  resolvePath(input) {
    const ext = input.ext.startsWith('.') ? input.ext : `.${input.ext}`;
    if (input.outPath !== undefined && input.outPath !== null && input.outPath !== '') {
      if (typeof input.outPath !== 'string' || !path.isAbsolute(input.outPath) || input.outPath.includes('\0')) {
        throw new ArtifactPathError('outPath must be an absolute file path.');
      }
      let target = realpathLoose(input.outPath);
      if (target === null) throw new ArtifactPathError('outPath goes through a broken symlink.');
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        target = path.join(target, this.defaultName(input.tool, ext));
      }
      const roots = this.rootsFor(input.sessionId, input.seat);
      if (!roots.some(r => isInside(target, r))) {
        throw new ArtifactPathError(`outPath must be inside one of: ${roots.join(', ')}`);
      }
      return target;
    }
    return path.join(this.seatDir(input.sessionId, input.seat), this.defaultName(input.tool, ext));
  }

  defaultName(tool, ext) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = Math.random().toString(36).slice(2, 6);
    return `${stamp}-${safeSegment(tool.replace(/^browser_/, ''))}-${rand}${ext}`;
  }

  /** Write a complete payload. Throws ArtifactTooLargeError above the cap. */
  write(filePath, data) {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    if (buf.length > this.maxBytes) throw new ArtifactTooLargeError(this.maxBytes);
    const fd = openNoFollow(filePath);
    try {
      fs.writeSync(fd, buf);
    } finally {
      fs.closeSync(fd);
    }
    return { path: filePath, bytes: buf.length, mimeType: mimeFor(filePath) };
  }

  /** Open an append-only writer for streamed chunk frames. */
  openStream(filePath) {
    return new ArtifactStream(filePath, this.maxBytes);
  }

  /** Delete artifacts older than the retention window under the default root. Returns files removed. */
  prune(now = Date.now()) {
    let removed = 0;
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(p);
          try { if (fs.readdirSync(p).length === 0) fs.rmdirSync(p); } catch { /* ignore */ }
        } else if (e.isFile()) {
          try {
            if (now - fs.statSync(p).mtimeMs > this.retentionMs) {
              fs.unlinkSync(p);
              removed += 1;
            }
          } catch { /* ignore */ }
        }
      }
    };
    walk(this.root);
    return removed;
  }
}

export function mimeFor(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

export class ArtifactStream {
  path;
  maxBytes;
  fd = null;
  written = 0;
  failed = false;

  constructor(filePath, maxBytes) {
    this.path = filePath;
    this.maxBytes = maxBytes;
  }

  get bytes() {
    return this.written;
  }

  /** Append one chunk. Throws ArtifactTooLargeError (and discards the file) above the cap. */
  append(data, encoding) {
    if (this.failed) return;
    const buf = Buffer.from(data, encoding === 'base64' ? 'base64' : 'utf8');
    if (this.written + buf.length > this.maxBytes) {
      this.discard();
      throw new ArtifactTooLargeError(this.maxBytes);
    }
    if (this.fd === null) this.fd = openNoFollow(this.path);
    fs.writeSync(this.fd, buf);
    this.written += buf.length;
  }

  finish() {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    } else if (!this.failed) {
      fs.closeSync(openNoFollow(this.path));
    }
    return { path: this.path, bytes: this.written, mimeType: mimeFor(this.path) };
  }

  discard() {
    this.failed = true;
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch { /* ignore */ }
      this.fd = null;
    }
    try { fs.unlinkSync(this.path); } catch { /* ignore */ }
  }
}
