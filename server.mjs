import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { Store, RequestError, token } from './store.mjs';
import { seedDemo } from './demo.mjs';
import { ArtifactError } from './artifacts.mjs';

const MAX_BODY = 768 * 1024;
const TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml',
  png: 'image/png', ico: 'image/x-icon', webp: 'image/webp', woff2: 'font/woff2',
};
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; connect-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};
const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

async function readRequest(req) {
  const contentType = req.headers['content-type']?.split(';')[0].trim();
  if (contentType !== 'application/json') throw new RequestError(415, 'Send application/json.');
  if (Number(req.headers['content-length']) > MAX_BODY) throw new RequestError(413, 'Request is too large.');
  let size = 0;
  const chunks = [];
  // Leave the socket open long enough to send a bounded error response on chunked uploads.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) {
      req.resume();
      throw new RequestError(413, 'Request is too large.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'Request is not valid JSON.');
  }
}

function authenticate(store, req) {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? '');
  return store.authenticate(match?.[1]);
}

function requireArtifacts(store) {
  if (!store.artifacts) throw new RequestError(404, 'Artifact storage is unavailable.');
  return store.artifacts;
}

async function apiAction(store, me, body) {
  switch (body?.action) {
    case 'artifact_begin': return requireArtifacts(store).begin(me, body);
    case 'artifact_status': return requireArtifacts(store).status(me, body.id);
    case 'artifact_list': return { artifacts: requireArtifacts(store).list(me, body.projectId) };
    case 'artifact_complete': return await requireArtifacts(store).complete(me, body.id);
    default: return store.execute(me, body);
  }
}

async function artifactResponse(store, req, res, id) {
  const me = authenticate(store, req);
  const artifacts = requireArtifacts(store);
  if (req.method === 'PUT') {
    if (req.headers['content-type'] !== 'application/octet-stream') {
      throw new RequestError(415, 'Send application/octet-stream.');
    }
    const value = req.headers['upload-offset'];
    if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new RequestError(400, 'Supply Upload-Offset.');
    const length = req.headers['content-length'];
    const artifact = await artifacts.append(me, id, Number(value), req, length == null ? null : Number(length));
    json(res, 200, artifact, { 'Upload-Offset': String(artifact.offset) });
    return;
  }
  if (!['GET', 'HEAD'].includes(req.method)) throw new RequestError(405, 'Use GET, HEAD or PUT.');
  const opened = artifacts.open(me, id, req.headers.range);
  res.writeHead(opened.status, { ...SECURITY_HEADERS, ...opened.headers });
  if (req.method === 'HEAD') {
    opened.stream.destroy();
    res.end();
    return;
  }
  await pipeline(opened.stream, res);
}

export function createFaxServer(store, { sessionEntry } = {}) {
  return createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      const entry = await sessionEntry?.({
        req, path, readJson: () => readRequest(req), mintGrant: fields => store.issuePassportGrant(fields),
      });
      if (entry) {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': entry.contentType });
        res.end(req.method === 'HEAD' ? undefined : entry.body);
        return;
      }
      const artifact = /^\/artifacts\/([0-9a-f-]{36})$/.exec(path);
      if (artifact) {
        await artifactResponse(store, req, res, artifact[1]);
        return;
      }
      if (path === '/api') {
        if (req.method !== 'POST') throw new RequestError(405, 'Use POST for API actions.');
        const me = authenticate(store, req);
        const body = await readRequest(req);
        json(res, 200, await apiAction(store, me, body));
        return;
      }
      if (!['GET', 'HEAD'].includes(req.method)) throw new RequestError(405, 'Use GET or HEAD.');
      const file = path === '/' ? 'index.html' : path.slice(1);
      if (!/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(file)) throw new RequestError(404, 'Page is unavailable.');
      const type = TYPES[file.split('.').at(-1)];
      if (!type) throw new RequestError(404, 'Page is unavailable.');
      let data;
      try {
        data = await readFile(new URL(`./public/${file}`, import.meta.url));
      } catch (error) {
        if (error.code === 'ENOENT') throw new RequestError(404, 'Page is unavailable.');
        throw error;
      }
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) {
      if (!res.headersSent) {
        req.resume();
        if (error instanceof RequestError || error instanceof ArtifactError) {
          json(res, error.status, { error: error.message }, error.headers);
        }
        else {
          console.error(error);
          json(res, 500, { error: 'Project Fax could not complete the request.' });
        }
      }
    }
  });
}

export async function startFax({ sessionEntry } = {}) {
  process.umask(0o077);
  const demo = process.argv.includes('--demo');
  if (demo && sessionEntry) throw new Error('The Passport entry requires a persistent Fax workspace.');
  const host = process.env.FAX_HOST || '127.0.0.1';
  const port = Number(process.env.FAX_PORT || 7331);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('FAX_PORT must be a valid port.');
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('Project Fax binds to loopback. Use a same-origin TLS reverse proxy for remote workers.');
  }
  let secret = process.env.FAX_ADMIN_TOKEN;
  const data = resolve(process.env.FAX_DATA_DIR || '.fax');
  if (demo) {
    secret = token();
  } else {
    await mkdir(data, { recursive: true, mode: 0o700 });
    if (!secret) {
      const file = resolve(data, 'operator-token');
      if (!existsSync(file)) {
        try { writeFileSync(file, `${token()}\n`, { mode: 0o600, flag: 'wx' }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      secret = readFileSync(file, 'utf8').trim();
    }
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) {
      throw new Error('FAX_ADMIN_TOKEN must contain 32–256 letters, numbers, hyphens or underscores.');
    }
  }
  const statePath = demo ? mkdtempSync(join(tmpdir(), 'fax-demo-')) : data;
  const store = new Store(demo ? ':memory:' : resolve(statePath, 'fax.sqlite'), secret, {
    artifactPath: resolve(statePath, 'artifacts'),
  });
  if (demo) process.on('exit', () => {
    store.artifacts.close();
    rmSync(statePath, { recursive: true, force: true });
  });
  if (demo) seedDemo(store, secret);
  const server = createFaxServer(store, { sessionEntry });
  server.listen(port, host, () => {
    const actualPort = server.address().port;
    const url = `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}`;
    console.log(`Project Fax ${demo ? 'demo' : 'workspace'} · ${url}`);
    if (demo) console.log(`Open demo: ${url}/#token=${secret}`);
    else if (!process.env.FAX_ADMIN_TOKEN) console.log(`Operator token saved in ${resolve(data, 'operator-token')}`);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startFax().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
