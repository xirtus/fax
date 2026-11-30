import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { faxClient } from './client.mjs';
import { uploadFile } from './upload-file.mjs';
import { followSerialFile } from './serial-capture.mjs';

const usage = `Project Fax CLI
  fax-cli.mjs api                         JSON action from stdin
  fax-cli.mjs upload PROJECT FILE [ID]    Upload or resume a file artifact
  fax-cli.mjs download ID FILE            Stream an artifact into a new file
  fax-cli.mjs link-log PROJECT LEASE STREAM FROM END Attach captured log range to a leased image run
  fax-cli.mjs follow-log ID FILE [--once] Follow a serial capture file and resume automatically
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
    case 'upload': {
      const [projectId, file, id] = args;
      requireId(projectId, 'project');
      if (id) requireId(id, 'artifact');
      result = await uploadFile(client, projectId, file, { id, started: item => console.error(`Artifact ID for resume: ${item.id}`) });
      break;
    }
    case 'download': result = await download(client, ...args); break;
    case 'link-log': {
      const [projectId, id, streamId, from, end] = args;
      requireId(projectId, 'project');
      requireId(id, 'lease');
      requireId(streamId, 'log stream');
      if (args.length !== 5 || !/^\d+$/.test(from) || !/^\d+$/.test(end)) {
        throw new Error('Provide the start record and exclusive end record.');
      }
      const claim = process.env.FAX_X17_CLAIM;
      if (!/^[A-Za-z0-9_-]{43}$/.test(claim ?? '')) throw new Error('Set FAX_X17_CLAIM to the active lease claim.');
      result = await client.api({ action:'operations', op:'x17_log', projectId, id, claim, streamId,
        from: Number(from), end: Number(end) });
      break;
    }
    case 'follow-log': {
      const [id, path, option] = args;
      requireId(id, 'log stream');
      if (args.length > 3 || (option && option !== '--once')) throw new Error('Use follow-log ID FILE [--once].');
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        result = await followSerialFile(client, id, path, { once: option === '--once', signal: controller.signal });
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        return;
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
      break;
    }
    case 'ingest-log': result = await ingestLog(client, ...args); break;
    default: throw new Error('Unknown command. Run with --help.');
  }
  console.log(JSON.stringify(result, null, 2));
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
