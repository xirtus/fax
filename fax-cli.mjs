import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { faxClient } from './client.mjs';

const chunkBytes = 8 * 1024 * 1024;
const usage = `Project Fax CLI
  fax-cli.mjs api                         JSON action from stdin
  fax-cli.mjs upload PROJECT FILE [ID]    Upload or resume a file artifact
  fax-cli.mjs download ID FILE            Stream an artifact into a new file
  fax-cli.mjs ingest-log ID OFFSET        Append lines from stdin at the given offset
Use node to run the command. Set FAX_URL and FAX_TOKEN in the environment.`;

function requireId(id, label) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error(`Provide the ${label} ID.`);
  return id;
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 768 * 1024) throw new Error('JSON input is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function upload(client, projectId, file, id) {
  requireId(projectId, 'project');
  if (!file) throw new Error('Provide a local file to upload.');
  const local = await stat(file);
  if (!local.isFile()) throw new Error('Choose a regular file.');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  let item = id
    ? await client.api({ action: 'artifact_status', id: requireId(id, 'artifact') })
    : await client.api({ action: 'artifact_begin', projectId, name: basename(file), size: local.size, sha256 });
  if (item.projectId !== projectId || item.size !== local.size || item.sha256 !== sha256) {
    throw new Error('The file does not match the existing upload.');
  }
  console.error(`Artifact ID for resume: ${item.id}`);
  while (item.offset < item.size) {
    const length = Math.min(chunkBytes, item.size - item.offset);
    const response = await client.request(`/artifacts/${item.id}`, {
      method: 'PUT', duplex: 'half',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(length), 'Upload-Offset': String(item.offset) },
      body: createReadStream(file, { start: item.offset, end: item.offset + length - 1 }),
    });
    item = await response.json();
  }
  return item.complete ? item : client.api({ action: 'artifact_complete', id: item.id });
}

async function download(client, id, file) {
  requireId(id, 'artifact');
  if (!file) throw new Error('Provide a new output file.');
  const response = await client.request(`/artifacts/${id}`, { timeout: 30 * 60_000 });
  const output = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  let created = false;
  output.once('open', () => { created = true; });
  try {
    await pipeline(response.body, output);
  } catch (error) {
    if (created) await unlink(file).catch(() => {});
    throw error;
  }
  return { id, file };
}

async function ingestLog(client, id, offsetText) {
  requireId(id, 'log stream');
  let offset = Number(offsetText);
  if (offsetText == null || !/^\d+$/.test(offsetText) || !Number.isSafeInteger(offset)) throw new Error('Provide a source offset.');
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let records = [];
  let size = 0;
  let timer;
  let intervalError;
  // Serialize time-based flushes with reads from the same iterator.
  let pending = Promise.resolve();
  const flush = async () => {
    if (!records.length) return;
    const batch = records;
    records = [];
    size = 0;
    const { next } = await client.api({ action: 'log_append', id, offset, records: batch });
    offset += batch.length;
    if (next < offset) throw new Error('The hub did not commit these log records.');
  };
  const enqueue = callback => {
    pending = pending.then(callback);
    return pending;
  };
  try {
    timer = setInterval(() => {
      enqueue(flush).catch(error => {
        intervalError = error;
        input.close();
      });
    }, 1_000);
    for await (const line of input) {
      await enqueue(async () => {
        // Very long serial lines remain available in sequential segments.
        const parts = line.match(/[\s\S]{1,12000}/gu) ?? [''];
        for (const part of parts) {
          size += Buffer.byteLength(JSON.stringify(part), 'utf8');
          records.push(part);
          if (records.length >= 100 || size >= 384 * 1024) await flush();
        }
      });
    }
    if (intervalError) throw intervalError;
    await enqueue(flush);
  } finally {
    clearInterval(timer);
  }
  return { next: offset };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') {
    console.log(usage);
    return;
  }
  const client = faxClient();
  let result;
  switch (command) {
    case 'api': result = await client.api(JSON.parse(await readStdin())); break;
    case 'upload': result = await upload(client, ...args); break;
    case 'download': result = await download(client, ...args); break;
    case 'ingest-log': result = await ingestLog(client, ...args); break;
    default: throw new Error('Unknown command. Run with --help.');
  }
  console.log(JSON.stringify(result, null, 2));
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
