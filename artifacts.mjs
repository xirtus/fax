import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, fstatSync, linkSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { MAX_ARTIFACT_SIZE, MAX_ARTIFACT_CHUNK } from './public/artifact-limits.js';

export { MAX_ARTIFACT_SIZE, MAX_ARTIFACT_CHUNK };

export class ArtifactError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function check(condition, status, message, headers) {
  if (!condition) throw new ArtifactError(status, message, headers);
}

function projectKey(value) {
  check(typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 80,
    400, 'Provide a project ID.');
  return value;
}

function fileName(value) {
  check(typeof value === 'string' && value.isWellFormed() && value.trim(), 400, 'Provide a file name.');
  const name = value.trim();
  check(name.length <= 255 && name !== '.' && name !== '..' && !/[\u0000-\u001F\u007F/\\]/.test(name),
    400, 'Use a plain file name, without directory separators or control characters.');
  return name;
}

function rowInfo(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    size: row.size,
    sha256: row.sha256,
    offset: row.offset,
    complete: row.completed_at != null,
    uploadedBy: row.uploaded_by,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function attachmentName(name) {
  const safeAscii = name.replace(/[^a-zA-Z0-9._ -]/g, '_');
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

function byteRange(range, size) {
  if (range == null) return null;
  const headers = { 'Content-Range': `bytes */${size}` };
  const match = typeof range === 'string' && /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  check(match && (match[1] || match[2]) && size > 0, 416, 'Requested range is unavailable.', headers);
  if (match[1]) {
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : size - 1;
    check(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < size && start <= end,
      416, 'Requested range is unavailable.', headers);
    return { start, end: Math.min(end, size - 1) };
  }
  const length = Number(match[2]);
  check(Number.isSafeInteger(length) && length > 0, 416, 'Requested range is unavailable.', headers);
  return { start: Math.max(0, size - length), end: size - 1 };
}

function unlinkIfPresent(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/** A filesystem-backed artifact store with one active hub process per data directory. */
export class ArtifactStore {
  constructor(directory, {
    authorize,
    maxSize = MAX_ARTIFACT_SIZE,
    maxChunk = MAX_ARTIFACT_CHUNK,
    now = Date.now,
  } = {}) {
    if (typeof authorize !== 'function') throw new TypeError('ArtifactStore requires an authorization callback.');
    this.authorize = authorize;
    this.maxSize = maxSize;
    this.maxChunk = maxChunk;
    this.now = now;
    this.busy = new Set();
    const root = resolve(directory);
    this.staging = join(root, 'uploads');
    this.content = join(root, 'content');
    for (const folder of [root, this.staging, this.content]) mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, 'artifacts.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        offset INTEGER NOT NULL DEFAULT 0,
        uploaded_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS artifacts_project
        ON artifacts(project_id, completed_at DESC);
    `);
  }

  close() {
    this.db.close();
  }

  lookup(me, id, operation) {
    check(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id), 404, 'File is unavailable.');
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id);
    check(row, 404, 'File is unavailable.');
    this.authorize(me, row.project_id, operation);
    if (row.completed_at == null) {
      check(row.uploaded_by === me.username, 404, 'File is unavailable.');
    }
    return row;
  }

  begin(me, { projectId, name, size, sha256 } = {}) {
    this.authorize(me, projectKey(projectId), 'write');
    const file = fileName(name);
    check(Number.isSafeInteger(size) && size >= 0 && size <= this.maxSize,
      400, `File size must be between 0 and ${this.maxSize} bytes.`);
    check(typeof sha256 === 'string' && /^[0-9a-f]{64}$/i.test(sha256), 400, 'Provide a SHA-256 digest.');
    const id = randomUUID();
    const address = sha256.toLowerCase();
    const createdAt = this.now();
    const path = join(this.staging, id);
    closeSync(openSync(path, 'wx', 0o600));
    try {
      this.db.prepare(`
        INSERT INTO artifacts (id, project_id, name, size, sha256, uploaded_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, projectId, file, size, address, me.username, createdAt);
    } catch (error) {
      unlinkIfPresent(path);
      throw error;
    }
    return rowInfo({ id, project_id: projectId, name: file, size, sha256: address, offset: 0,
      uploaded_by: me.username, created_at: createdAt, completed_at: null });
  }

  status(me, id) {
    return rowInfo(this.lookup(me, id, 'read'));
  }

  list(me, projectId) {
    this.authorize(me, projectKey(projectId), 'read');
    return this.db.prepare(`
      SELECT * FROM artifacts WHERE project_id = ? AND completed_at IS NOT NULL
      ORDER BY completed_at DESC, id
    `).all(projectId).map(rowInfo);
  }

  async append(me, id, offset, readable, contentLength = null) {
    const row = this.lookup(me, id, 'write');
    const headers = { 'Upload-Offset': String(row.offset) };
    check(!this.busy.has(id), 409, 'Another request is already writing this upload.', headers);
    check(row.completed_at == null, 409, 'This upload is already complete.', headers);
    check(Number.isSafeInteger(offset) && offset >= 0, 400, 'Provide a valid upload offset.', headers);
    check(offset === row.offset, 409, 'Resume from the committed upload offset.', headers);
    const limit = Math.min(this.maxChunk, row.size - offset);
    check(limit > 0, 409, 'All bytes have arrived. Finalize this upload.', headers);
    if (contentLength != null) {
      check(Number.isSafeInteger(contentLength) && contentLength > 0, 400, 'Chunk must contain bytes.', headers);
      check(contentLength <= limit, 413, 'Chunk exceeds the remaining file size or chunk limit.', headers);
    }
    this.busy.add(id);
    let file;
    let wrote = 0;
    let rollbackTail = false;
    try {
      file = await openFile(join(this.staging, id), 'r+');
      const stat = await file.stat();
      check(stat.size >= offset, 500, 'The staged upload has lost committed bytes.');
      rollbackTail = true;
      if (stat.size > offset) await file.truncate(offset);
      const chunks = typeof readable.iterator === 'function' ? readable.iterator({ destroyOnReturn: false }) : readable;
      for await (const chunk of chunks) {
        check(chunk instanceof Uint8Array, 400, 'Upload chunks must contain raw bytes.', headers);
        check(wrote + chunk.length <= limit, 413, 'Chunk exceeds the remaining file size or chunk limit.', headers);
        let start = 0;
        while (start < chunk.length) {
          const { bytesWritten } = await file.write(chunk, start, chunk.length - start, offset + wrote + start);
          if (bytesWritten === 0) throw new Error('No progress while writing the artifact upload.');
          start += bytesWritten;
        }
        wrote += chunk.length;
      }
      check(wrote > 0 && (contentLength == null || wrote === contentLength), 400, 'Chunk ended before all bytes arrived.', headers);
      await file.sync();
      this.authorize(me, row.project_id, 'write');
      this.db.prepare('UPDATE artifacts SET offset = ? WHERE id = ?').run(offset + wrote, id);
      return rowInfo({ ...row, offset: offset + wrote });
    } catch (error) {
      if (rollbackTail) {
        // Any unpublished tail is also truncated when the next chunk starts.
        try { await file.truncate(offset); } catch {}
      }
      throw error;
    } finally {
      try { await file?.close(); } finally { this.busy.delete(id); }
    }
  }

  async complete(me, id) {
    const row = this.lookup(me, id, 'write');
    if (row.completed_at != null) return rowInfo(row);
    const headers = { 'Upload-Offset': String(row.offset) };
    check(!this.busy.has(id), 409, 'Another request is already writing this upload.', headers);
    check(row.offset === row.size, 409, 'Continue uploading before finalizing.', headers);
    this.busy.add(id);
    const source = join(this.staging, id);
    const destination = join(this.content, row.sha256);
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const chunk of createReadStream(source)) {
        bytes += chunk.length;
        hash.update(chunk);
      }
      this.authorize(me, row.project_id, 'write');
      if (bytes !== row.size || hash.digest('hex') !== row.sha256) {
        // Reset the committed offset first. Resuming at zero will discard the old tail.
        this.db.prepare('UPDATE artifacts SET offset = 0 WHERE id = ?').run(id);
        throw new ArtifactError(422, 'SHA-256 verification failed. Upload the file again from offset zero.',
          { 'Upload-Offset': '0' });
      }
      try {
        // Publish the verified bytes in one operation on the same filesystem.
        linkSync(source, destination);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const completedAt = this.now();
      this.db.prepare('UPDATE artifacts SET completed_at = ? WHERE id = ?').run(completedAt, id);
      try { unlinkIfPresent(source); } catch {}
      return rowInfo({ ...row, completed_at: completedAt });
    } finally {
      this.busy.delete(id);
    }
  }

  open(me, id, rangeHeader) {
    const row = this.lookup(me, id, 'read');
    check(row.completed_at != null, 404, 'File is unavailable.');
    const range = byteRange(rangeHeader, row.size);
    const length = range ? range.end - range.start + 1 : row.size;
    const headers = {
      'Accept-Ranges': 'bytes',
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': attachmentName(row.name),
      'Content-Length': String(length),
      ETag: `"sha256-${row.sha256}"`,
    };
    if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${row.size}`;
    const path = join(this.content, row.sha256);
    const fd = openSync(path, 'r');
    let stream;
    try {
      check(fstatSync(fd).size === row.size, 500, 'The stored file is damaged.');
      if (length > 0) {
        stream = createReadStream(path, { fd, autoClose: true, ...(range ?? {}) });
      } else {
        closeSync(fd);
        stream = Readable.from([]);
      }
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return { artifact: rowInfo(row), status: range ? 206 : 200, headers, stream };
  }
}
