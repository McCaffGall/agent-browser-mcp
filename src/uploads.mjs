// Validation for browser_upload: agents may only hand an owned tab files from
// their own sanctioned roots (seat artifact folder, the owner's fileRoots), never
// secret-looking files, within count and size caps that keep the invoke frame
// under the 16 MB WebSocket limit. Each file is opened once and checked and read
// through that one descriptor; the bytes are then written to a broker-owned
// staging file, so the browser never reads a path the agent can swap afterwards.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ToolArgError } from './tool-args.mjs';

export const UPLOAD_MAX_FILES = 10;
export const UPLOAD_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** base64 of 10 MB is ~13.4 MB, under the 16 MB extension frame cap. */
export const UPLOAD_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const CHOOSER_TIMEOUT_DEFAULT_MS = 5000;
/** Staged copies stay readable this long: pages may read a File lazily after the change event. */
export const UPLOAD_STAGING_TTL_MS = 60 * 60 * 1000;

/** Thrown when a path is outside the seat's roots or looks like a secret (HTTP 403, policy_blocked). */
export class UploadPolicyError extends Error {
  code = 'policy_blocked';
}

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const SECRET_DIRS = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.git', '.password-store',
  '.claude', '.codex', '.cursor', '.gemini', '.antigravity', '.terraform',
]);
const SECRET_NAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|kdbx|keystore|jks|ppk|gpg|asc)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /credential/i,
  /secret/i,
  /^\.?netrc$/i,
  /^\.npmrc$/i,
  /^\.pgpass$/i,
  /^(vault|pairing\.local|oauth_creds|mcp_config|auth|settings\.local)\.json$/i,
  /^\.mcp\.json$/i,
  /^\.envrc$/i,
  /^\.dev\.vars$/i,
  /^\.pypirc$/i,
  /^\.git-credentials$/i,
  /\.tfstate(\.backup)?$/i,
  /^hosts\.ya?ml$/i,
  /^kubeconfig/i,
];

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function looksSecret(realPath) {
  const parts = realPath.split(path.sep).filter(Boolean);
  const dir = parts.slice(0, -1).find(p => SECRET_DIRS.has(p.toLowerCase()));
  if (dir) return `it is inside a ${dir} folder`;
  const base = parts.at(-1) ?? '';
  if (/^\.env\.example$/i.test(base)) return null;
  return SECRET_NAME_PATTERNS.some(re => re.test(base)) ? 'its name looks like a secret or credential file' : null;
}

function cleanName(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') throw new ToolArgError('files[].name must be a string.');
  const name = raw.replace(/[\\/\0\r\n]+/g, '_').trim().slice(0, 200);
  if (!name || name === '.' || name === '..') throw new ToolArgError('files[].name is empty after cleaning.');
  return name;
}

function optionalString(v, field) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new ToolArgError(`${field} must be a string.`);
  const s = v.trim();
  if (s.length > 500) throw new ToolArgError(`${field} is too long.`);
  return s || undefined;
}

/** Real path of an open descriptor (Linux /proc); falls back to the opened path elsewhere. */
function fdRealPath(fd, opened) {
  try {
    return fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return fs.realpathSync(opened);
  }
}

function readAllFromFd(fd, size) {
  // Read one byte past the stat size so a file that grows mid-read is noticed.
  const buf = Buffer.alloc(size + 1);
  let off = 0;
  for (;;) {
    const n = fs.readSync(fd, buf, off, buf.length - off, off);
    if (n === 0) break;
    off += n;
    if (off >= buf.length) throw new ToolArgError('A file changed size while it was being read; retry.');
  }
  return buf.subarray(0, off);
}

/** Remove staged copies older than the TTL. */
export function pruneUploadStaging(stagingRoot, now = Date.now()) {
  let entries;
  try {
    entries = fs.readdirSync(stagingRoot);
  } catch {
    return;
  }
  for (const name of entries) {
    const p = path.join(stagingRoot, name);
    try {
      if (now - fs.lstatSync(p).mtimeMs > UPLOAD_STAGING_TTL_MS) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // already gone
    }
  }
}

/**
 * Validate and read the files for browser_upload. `roots` are the seat's sanctioned
 * upload roots, already realpath-resolved (ArtifactStore.uploadRootsFor). Accepted
 * bytes are copied to a fresh 0700 folder under `stagingRoot`; the extension gets
 * those staged paths.
 */
export function normalizeUpload(tabId, args, roots, stagingRoot) {
  const raw = args.files ?? args.paths ?? (args.path !== undefined ? [args.path] : undefined);
  const list = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(list) || list.length === 0) {
    throw new ToolArgError('browser_upload needs files: a list of absolute local file paths (or {path, name} objects).');
  }
  if (list.length > UPLOAD_MAX_FILES) throw new ToolArgError(`At most ${UPLOAD_MAX_FILES} files per upload.`);

  const seen = new Set();
  const names = new Set();
  const accepted = [];
  let total = 0;
  for (const item of list) {
    const entry = typeof item === 'string' ? { path: item } : item;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ToolArgError('Each file must be an absolute path string or a {path, name} object.');
    }
    const e = entry;
    const rawPath = e.path;
    if (typeof rawPath !== 'string' || !path.isAbsolute(rawPath) || rawPath.includes('\0')) {
      throw new ToolArgError('Each file path must be an absolute local path.');
    }
    let fd;
    try {
      fd = fs.openSync(rawPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    } catch (err) {
      const code = (err).code;
      if (code === 'EISDIR') throw new ToolArgError(`${rawPath} is not a regular file.`);
      throw new ToolArgError(`File not found: ${rawPath}`);
    }
    try {
      // Every check below is on the file this descriptor actually opened.
      const real = fdRealPath(fd, rawPath);
      if (!roots.some(r => isInside(real, r))) {
        throw new UploadPolicyError(`${rawPath} is outside this seat's upload roots: ${roots.join(', ')}. Copy the file into one of them first.`);
      }
      const secret = looksSecret(real);
      if (secret) throw new UploadPolicyError(`${rawPath} was refused because ${secret}.`);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new ToolArgError(`${rawPath} is not a regular file.`);
      if (seen.has(real)) throw new ToolArgError(`${rawPath} is listed twice.`);
      seen.add(real);
      if (stat.size > UPLOAD_MAX_FILE_BYTES) {
        throw new ToolArgError(`${rawPath} is ${Math.ceil(stat.size / 1024 / 1024)} MB; the per-file limit is ${UPLOAD_MAX_FILE_BYTES / 1024 / 1024} MB.`);
      }
      total += stat.size;
      if (total > UPLOAD_MAX_TOTAL_BYTES) {
        throw new ToolArgError(`The files total more than ${UPLOAD_MAX_TOTAL_BYTES / 1024 / 1024} MB; upload fewer at a time.`);
      }
      const bytes = readAllFromFd(fd, stat.size);
      const name = cleanName(e.name, path.basename(real));
      if (names.has(name)) throw new ToolArgError(`Two files would both be named ${name}; give one a different name.`);
      names.add(name);
      const ext = path.extname(name).toLowerCase() || path.extname(real).toLowerCase();
      accepted.push({ name, bytes, mimeType: optionalString(e.mimeType, 'files[].mimeType') ?? MIME_BY_EXT[ext] ?? 'application/octet-stream' });
    } finally {
      fs.closeSync(fd);
    }
  }

  const ref = optionalString(args.ref, 'ref');
  const selector = optionalString(args.selector, 'selector');
  if (ref && selector) throw new ToolArgError('Give ref or selector, not both.');
  let chooserTimeoutMs = CHOOSER_TIMEOUT_DEFAULT_MS;
  if (args.chooserTimeoutMs !== undefined) {
    const n = Number(args.chooserTimeoutMs);
    if (!Number.isFinite(n) || n < 500 || n > 15_000) throw new ToolArgError('chooserTimeoutMs must be between 500 and 15000.');
    chooserTimeoutMs = Math.round(n);
  }

  pruneUploadStaging(stagingRoot);
  fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const callDir = fs.mkdtempSync(path.join(stagingRoot, `${Date.now()}-`));
  fs.chmodSync(callDir, 0o700);
  const writeFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const files = accepted.map(a => {
    const staged = path.join(callDir, a.name);
    const out = fs.openSync(staged, writeFlags, 0o600);
    try {
      fs.writeSync(out, a.bytes);
    } finally {
      fs.closeSync(out);
    }
    return {
      path: staged,
      name: a.name,
      mimeType: a.mimeType,
      size: a.bytes.length,
      sha256: crypto.createHash('sha256').update(a.bytes).digest('hex'),
      base64: a.bytes.toString('base64'),
    };
  });
  return { tabId, ...(ref ? { ref } : {}), ...(selector ? { selector } : {}), chooserTimeoutMs, files };
}
