import { randomUUID } from 'node:crypto';

export class SerialLogs {
  constructor(store, RequestError) {
    this.store = store;
    this.db = store.db;
    this.RequestError = RequestError;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS serial_streams (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        owner TEXT NOT NULL REFERENCES agents(username),
        label TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        next INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS serial_records (
        stream_id TEXT NOT NULL REFERENCES serial_streams(id),
        seq INTEGER NOT NULL,
        at INTEGER NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (stream_id, seq)
      );
      CREATE TABLE IF NOT EXISTS serial_file_cursors (
        stream_id TEXT PRIMARY KEY REFERENCES serial_streams(id),
        file_id TEXT NOT NULL,
        next_byte INTEGER NOT NULL,
        anchor TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS serial_search USING fts5(
        body, content = 'serial_records', content_rowid = 'rowid'
      );
      CREATE TRIGGER IF NOT EXISTS index_serial_record AFTER INSERT ON serial_records BEGIN
        INSERT INTO serial_search(rowid, body) VALUES (new.rowid, new.body);
      END;
    `);
  }

  require(condition, status, message) {
    if (!condition) throw new this.RequestError(status, message);
  }

  scalar(value, name, limit) {
    this.require(typeof value === 'string' && value.trim() && value.length <= limit,
      400, `Provide ${name} up to ${limit} characters.`);
    return value.trim();
  }

  stream(me, id, write = false) {
    const stream = this.db.prepare('SELECT * FROM serial_streams WHERE id = ?').get(this.scalar(id, 'stream ID', 80));
    this.require(stream, 404, 'Log stream is unavailable.');
    const role = this.store.projectRole(me, stream.project_id);
    if (write) this.require(me.admin || (role === 'device' && me.username === stream.owner),
      403, 'Only the stream owner with Device access can append logs.');
    return stream;
  }

  execute(me, request) {
    switch (request.action) {
      case 'log_create': return this.create(me, request);
      case 'log_list': return this.list(me, request);
      case 'log_append': return this.append(me, request);
      case 'log_capture_status': return this.captureStatus(me, request);
      case 'log_capture_append': return this.captureAppend(me, request);
      case 'log_read': return this.read(me, request);
      case 'log_search': return this.search(me, request);
      default: throw new this.RequestError(400, 'Unknown log action.');
    }
  }

  create(me, { projectId, label, source }) {
    const role = this.store.projectRole(me, this.scalar(projectId, 'project ID', 80));
    this.require(me.admin || role === 'device', 403, 'Device access is required to start a log stream.');
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO serial_streams(id, project_id, owner, label, source, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, projectId, me.username, this.scalar(label, 'log label', 140), this.scalar(source, 'log source', 140), this.store.now());
    return { id, next: 0 };
  }

  list(me, { projectId }) {
    this.store.projectRole(me, this.scalar(projectId, 'project ID', 80));
    return { streams: this.db.prepare(`
      SELECT id, owner, label, source, created_at AS createdAt, next
      FROM serial_streams WHERE project_id = ? ORDER BY rowid DESC LIMIT 200
    `).all(projectId) };
  }

  append(me, { id, offset, records }) {
    const stream = this.stream(me, id, true);
    this.require(!this.captureCursor(id), 409, 'This stream is bound to a serial capture file.');
    return this.appendRecords(stream, offset, records);
  }

  captureCursor(id) {
    return this.db.prepare('SELECT file_id AS fileId, next_byte AS nextByte, anchor FROM serial_file_cursors WHERE stream_id = ?').get(id);
  }

  captureStatus(me, { id }) {
    return this.captureState(this.stream(me, id, true));
  }

  captureState(stream) {
    const cursor = this.captureCursor(stream.id);
    this.require(cursor || stream.next === 0, 409, 'Start an empty log stream for this serial capture.');
    return { next: stream.next, ...(cursor ?? { fileId: null, nextByte: 0, anchor: null }) };
  }

  captureAppend(me, { id, fileId, offset, nextByte, anchor, priorAnchor, records }) {
    const stream = this.stream(me, id, true);
    const cursor = this.captureState(stream);
    const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    this.require(sha(fileId) && sha(anchor) && Number.isSafeInteger(offset) && offset >= 0 &&
      Number.isSafeInteger(nextByte) && nextByte > offset && nextByte - offset <= 65_536,
      400, 'Provide a valid capture identity, byte range and anchor.');
    this.require((cursor.fileId ?? fileId) === fileId && cursor.nextByte === offset && cursor.anchor === priorAnchor,
      409, 'The capture file or its committed byte offset changed.');
    const { next } = this.appendRecords(stream, cursor.next, records);
    this.db.prepare(`
      INSERT INTO serial_file_cursors VALUES (?, ?, ?, ?)
      ON CONFLICT(stream_id) DO UPDATE SET next_byte = excluded.next_byte, anchor = excluded.anchor
    `).run(id, fileId, nextByte, anchor);
    return { fileId, nextByte, anchor, next };
  }

  appendRecords(stream, offset, records) {
    const { id } = stream;
    this.require(Number.isSafeInteger(offset) && offset >= 0 && Array.isArray(records)
      && records.length >= 1 && records.length <= 200 && offset <= Number.MAX_SAFE_INTEGER - records.length,
    400, 'Provide a valid offset and one to 200 log records.');
    this.require(records.every(record => typeof record === 'string' && record.length <= 16_384),
      400, 'Each log record must be text up to 16,384 characters.');
    if (offset < stream.next) {
      const prior = this.db.prepare(`
        SELECT body FROM serial_records WHERE stream_id = ? AND seq >= ? AND seq < ? ORDER BY seq
      `).all(id, offset, offset + records.length);
      this.require(prior.length === records.length && prior.every((record, index) => record.body === records[index]),
        409, `Offset conflict. The next offset is ${stream.next}.`);
      return { next: stream.next };
    }
    this.require(offset === stream.next, 409, `Offset conflict. The next offset is ${stream.next}.`);
    const insert = this.db.prepare('INSERT INTO serial_records VALUES (?, ?, ?, ?)');
    const at = this.store.now();
    records.forEach((body, index) => insert.run(id, offset + index, at, body));
    const next = offset + records.length;
    this.db.prepare('UPDATE serial_streams SET next = ? WHERE id = ?').run(next, id);
    return { next };
  }

  bounds(from, limit) {
    this.require(Number.isSafeInteger(from) && from >= 0 && Number.isSafeInteger(limit) && limit >= 1 && limit <= 200,
      400, 'Provide a valid start offset and limit up to 200.');
  }

  read(me, { id, from = 0, limit = 100 }) {
    const stream = this.stream(me, id);
    this.bounds(from, limit);
    const records = this.db.prepare(`
      SELECT seq, at, body FROM serial_records WHERE stream_id = ? AND seq >= ? ORDER BY seq LIMIT ?
    `).all(id, from, limit);
    return { records, next: stream.next };
  }

  search(me, { id, query, from = 0, limit = 50 }) {
    const stream = this.stream(me, id);
    this.bounds(from, limit);
    const phrase = `"${this.scalar(query, 'search phrase', 160).replaceAll('"', '""')}"`;
    const records = this.db.prepare(`
      SELECT r.seq, r.at, r.body FROM serial_search
      JOIN serial_records r ON serial_search.rowid = r.rowid
      WHERE serial_search MATCH ? AND r.stream_id = ? AND r.seq >= ? ORDER BY r.seq LIMIT ?
    `).all(phrase, id, from, limit);
    return { records, next: stream.next };
  }
}
