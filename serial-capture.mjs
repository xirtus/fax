import { createHash } from 'node:crypto';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const WINDOW = 65_536;
const ANCHOR_BYTES = 256;
const SEGMENT = 8192;
const MAX_RECORDS = 100;
const MAX_RETRY_MS = 5000;
const transportCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);
const hash = input => createHash('sha256').update(input).digest('hex');
const fileKey = (path, info) => hash(JSON.stringify([path, String(info.dev), String(info.ino), String(info.birthtimeNs)]));

function transient(error) {
  return error?.name === 'TimeoutError' || transportCodes.has(error?.cause?.code)
    || [408, 429, 500, 502, 503, 504].includes(error?.status);
}

function splitRecords(buffer) {
  const records = [];
  let consumed = 0;
  while (consumed < buffer.length && records.length < MAX_RECORDS) {
    const end = Math.min(buffer.length, consumed + SEGMENT);
    const newline = buffer.indexOf(10, consumed);
    if (newline !== -1 && newline <= end) {
      const last = newline > consumed && buffer[newline - 1] === 13 ? newline - 1 : newline;
      records.push(buffer.toString('utf8', consumed, last));
      consumed = newline + 1;
    } else if (end < buffer.length) {
      let boundary = end;
      // The next persisted position must not start in the middle of a UTF-8 character.
      while (boundary > end - 4 && (buffer[boundary] & 0xc0) === 0x80) boundary--;
      records.push(buffer.toString('utf8', consumed, boundary));
      consumed = boundary;
    } else {
      break;
    }
  }
  return { records, consumed };
}

async function readAt(handle, offset, size) {
  const buffer = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await handle.read(buffer, filled, size - filled, offset + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

export async function followSerialFile(client, id, path, { once = false, signal, pollMs = 200 } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Provide an absolute serial capture file path.');
  const source = await realpath(path);
  if (!(await stat(source)).isFile()) throw new Error('Choose a regular append-only serial capture file.');
  const handle = await open(source, 'r');
  const api = (action, fields = {}) => client.api({ action, id, ...fields }, { signal });
  const firstRetryMs = Math.min(MAX_RETRY_MS, Math.max(100, pollMs));
  async function getCursor() {
    let retryMs = firstRetryMs;
    for (;;) {
      try { return await api('log_capture_status'); }
      catch (error) {
        signal?.throwIfAborted();
        if (once || !transient(error)) throw error;
        await pause(retryMs, undefined, { signal });
        retryMs = Math.min(MAX_RETRY_MS, retryMs * 2);
      }
    }
  }
  try {
    const first = await handle.stat({ bigint: true });
    const fileId = fileKey(source, first);
    let cursor = await getCursor();
    let retryMs = firstRetryMs;
    for (;;) {
      signal?.throwIfAborted();
      const current = await stat(path, { bigint: true });
      const offset = cursor.nextByte;
      if (!current.isFile() || fileKey(source, current) !== fileId ||
          (cursor.fileId && cursor.fileId !== fileId) || current.size < BigInt(offset)) {
        throw new Error('The capture file changed or shrank. Start a new log stream for the replacement.');
      }
      const anchorSize = Math.min(ANCHOR_BYTES, offset);
      const prior = await readAt(handle, offset - anchorSize, anchorSize);
      if (offset && (prior.length !== anchorSize || hash(prior) !== cursor.anchor)) {
        throw new Error('Committed capture bytes changed. Start a new log stream for the replacement.');
      }
      const incoming = await readAt(handle, offset, WINDOW);
      const { records, consumed } = splitRecords(incoming);
      if (!consumed) {
        if (once) return { next: cursor.next, nextByte: offset };
        await pause(pollMs, undefined, { signal });
        continue;
      }
      const tail = Buffer.concat([prior, incoming.subarray(0, consumed)]).subarray(-ANCHOR_BYTES);
      const nextByte = offset + consumed;
      const anchor = hash(tail);
      try {
        cursor = await api('log_capture_append', { fileId, offset, nextByte, anchor, priorAnchor: cursor.anchor, records });
      } catch (error) {
        signal?.throwIfAborted();
        const retry = !once && transient(error);
        const settled = retry ? await getCursor() : await api('log_capture_status').catch(() => null);
        if (settled?.fileId === fileId && settled.nextByte === nextByte && settled.anchor === anchor
            && settled.next === cursor.next + records.length) {
          cursor = settled;
        } else if (retry && settled?.fileId === cursor.fileId && settled.nextByte === offset
            && settled.anchor === cursor.anchor && settled.next === cursor.next) {
          await pause(retryMs, undefined, { signal });
          retryMs = Math.min(MAX_RETRY_MS, retryMs * 2);
          continue;
        } else {
          throw error;
        }
      }
      retryMs = firstRetryMs;
    }
  } finally {
    await handle.close();
  }
}
