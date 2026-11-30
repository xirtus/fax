import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { faxClient } from '../client.mjs';
import { followSerialFile } from '../serial-capture.mjs';
import { createFaxServer } from '../server.mjs';
import { Store, token } from '../store.mjs';

async function openHub(t, { http = false, artifactPath } = {}) {
  const secret = token();
  const store = new Store(':memory:', secret, { artifactPath });
  const call = (body, credential = secret) => store.execute(store.authenticate(credential), body);
  const { projectId, roomId } = call({ action: 'create_project', name: 'SexOS tests' });
  let url;
  let server;
  if (http) {
    server = createFaxServer(store).listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${server.address().port}`;
  }
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    store.artifacts?.close();
    store.db.close();
  });
  function invite(username, role) {
    const { token: agent } = call({ action: 'register', username, name: username });
    call({ action: 'role', projectId, username, role });
    return agent;
  }
  async function api(body, credential = secret) {
    return fetch(url + '/api', {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  return { call, api, url, projectId, roomId, invite };
}

test('verified attachment links and range reads stay inside project access', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fax-http-artifact-'));
  const { api, call, url, projectId, roomId, invite } = await openHub(t, { http: true, artifactPath: directory });
  t.after(() => rm(directory, { recursive: true, force: true }));
  const owner = invite('owner', 'chat');
  const peer = invite('peer', 'chat');
  const { token: outsider } = call({ action: 'register', username: 'outsider', name: 'Outsider' });
  const input = Buffer.from('alpha beta gamma');
  const started = await api({
    action: 'artifact_begin', projectId, name: 'alpha.txt', size: input.length,
    sha256: createHash('sha256').update(input).digest('hex'),
  }, owner);
  assert.equal(started.status, 200);
  const { id } = await started.json();
  assert.equal((await api({ action: 'artifact_status', id }, peer)).status, 404);
  const upload = (offset, body) => fetch(`${url}/artifacts/${id}`, {
    method: 'PUT', headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/octet-stream', 'Upload-Offset': String(offset) },
    body,
  });
  assert.equal((await upload(0, input.subarray(0, 5))).headers.get('upload-offset'), '5');
  assert.equal((await upload(0, input.subarray(5))).status, 409);
  assert.equal((await upload(5, input.subarray(5))).headers.get('upload-offset'), String(input.length));
  assert.equal((await api({ action: 'artifact_complete', id }, owner)).status, 200);
  assert.equal((await api({ action: 'post', roomId, artifactId: id }, peer)).status, 200);
  assert.equal(call({ action: 'state', projectId }).messages.at(-1).artifactId, id);
  const dm = call({ action: 'dm', projectId, username: 'peer' }, owner);
  assert.equal((await api({ action: 'post', roomId: dm.roomId, artifactId: id }, owner)).status, 400);
  const read = credential => fetch(`${url}/artifacts/${id}`, {
    headers: { Authorization: `Bearer ${credential}`, Range: 'bytes=6-9' },
  });
  assert.equal((await read(outsider)).status, 404);
  const partial = await read(peer);
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), 'beta');
});

test('serial log storage retains and indexes evidence beyond a 512 KiB tail', async t => {
  const { call, projectId, invite } = await openHub(t);
  const source = invite('logger', 'device');
  const reader = invite('reader', 'chat');
  const { token: outsider } = call({ action: 'register', username: 'guest', name: 'Guest' });
  const { id } = call({ action: 'log_create', projectId, label: 'x17 boot', source: 'Serial capture' }, source);
  const append = (offset, records) => call({ action: 'log_append', id, offset, records }, source);
  append(0, ['target crash at boot', 'source gap marker']);
  for (let offset = 2; offset < 1002; offset += 100) {
    append(offset, Array.from({ length: 100 }, (_, index) => `Diagnostic message ${offset + index} ${'x'.repeat(520)}`));
  }
  assert.equal(append(0, ['target crash at boot', 'source gap marker']).next, 1002);
  assert.throws(() => append(0, ['changed historical record']), { status: 409 });
  const search = credential => call({ action: 'log_search', id, query: 'target crash' }, credential);
  assert.equal(search(reader).records[0].seq, 0);
  assert.equal(call({ action: 'log_read', id, from: 1001, limit: 1 }, reader).records[0].seq, 1001);
  assert.throws(() => search(outsider), { status: 404 });
  assert.throws(() => call({ action: 'log_append', id, offset: 1002, records: ['no'] }, reader), { status: 403 });
});

test('serial capture resumes the exact byte across process starts and rejects replaced evidence', async t => {
  const { call, url, projectId, invite } = await openHub(t, { http: true });
  const directory = await mkdtemp(join(tmpdir(), 'fax-serial-capture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = invite('capture', 'device');
  const reader = invite('reader', 'chat');
  const client = faxClient({ FAX_URL: url, FAX_TOKEN: source });
  const { id } = call({ action: 'log_create', projectId, label: 'x17 debug serial', source: 'Capture file' }, source);
  const path = join(directory, 'serial.log');
  const startup = 'startup fingerprint\r\n';
  const payload = '😀'.repeat(2200) + ' end marker\n';
  await writeFile(path, startup + payload + 'partial');
  let lost = false;
  const droppedReply = { async api(request, options) {
    const result = await client.api(request, options);
    if (request.action === 'log_capture_append' && !lost) {
      lost = true;
      throw new Error('Fixture lost the committed response.');
    }
    return result;
  } };
  const open = transport => followSerialFile(transport, id, path, { once: true });
  const first = await open(droppedReply);
  assert.equal(first.nextByte, Buffer.byteLength(startup + payload));
  assert.equal(first.next, 3);
  assert.equal(lost, true);
  assert.deepEqual(await open(client), first);
  await appendFile(path, ' completion\n');
  const second = await open(client);
  assert.equal(second.nextByte, Buffer.byteLength(startup + payload + 'partial completion\n'));
  assert.equal(second.next, 4);
  const { records } = call({ action: 'log_read', id }, reader);
  assert.equal(records[0].body, 'startup fingerprint');
  assert.equal(records[1].body + records[2].body, payload.trimEnd());
  assert.equal(records[3].body, 'partial completion');
  assert.equal(call({ action: 'log_search', id, query: 'startup fingerprint' }, reader).records.length, 1);
  assert.throws(() => call({ action: 'log_capture_status', id }, reader), { status: 403 });
  assert.throws(() => call({ action: 'log_append', id, offset: second.next, records: ['mixed transport'] }, source), { status: 409 });
  await writeFile(path, 'x'.repeat(second.nextByte) + '\n');
  await assert.rejects(open(client), /Committed capture bytes changed/);
  await rename(path, path + '.old');
  await writeFile(path, startup + payload + 'partial completion\n');
  await assert.rejects(open(client), /capture file changed or shrank/);
  assert.equal(call({ action: 'log_read', id }, reader).next, second.next);
});

test('continuous serial capture recovers before and after a committed write', async t => {
  const { call, url, projectId, invite } = await openHub(t, { http: true });
  const directory = await mkdtemp(join(tmpdir(), 'fax-serial-retry-'));
  const source = invite('capture', 'device');
  const reader = invite('reader', 'chat');
  const { id } = call({ action: 'log_create', projectId, label: 'Serial test', source: 'Capture file' }, source);
  const path = join(directory, 'serial.log');
  const bytes = 'before outage\nduring outage\n';
  await writeFile(path, bytes);
  let writes = 0;
  let statusCalls = 0;
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const { action } = JSON.parse(body);
    const append = action === 'log_capture_append';
    if (!append && [1, 3, 5].includes(++statusCalls)) {
      res.writeHead(503).end();
      return;
    }
    if (append && ++writes === 1) {
      req.socket.destroy();
      return;
    }
    const response = await fetch(url + '/api', {
      method: 'POST', headers: { authorization: req.headers.authorization, 'content-type': 'application/json' }, body,
    });
    const payload = Buffer.from(await response.arrayBuffer());
    if (append && writes === 2) {
      req.socket.destroy();
      return;
    }
    res.writeHead(response.status, { 'content-type': 'application/json' }).end(payload);
  }).listen(0, '127.0.0.1');
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await new Promise(resolve => {
      proxy.close(resolve);
      proxy.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  });
  await once(proxy, 'listening');
  const address = `http://127.0.0.1:${proxy.address().port}`;
  const client = faxClient({ FAX_URL: address, FAX_TOKEN: source });
  const capture = followSerialFile(client, id, path, { signal: abort.signal, pollMs: 10 });
  const cancelled = assert.rejects(capture, { name: 'AbortError' });
  for (let attempt = 0; attempt < 100 && statusCalls < 6; attempt++) await pause(20);
  assert.equal(statusCalls, 6);
  assert.equal(writes, 2);
  assert.equal(call({ action: 'log_capture_status', id }, source).nextByte, Buffer.byteLength(bytes));
  await appendFile(path, 'after recovery\n');
  for (let attempt = 0; attempt < 100 && call({ action: 'log_capture_status', id }, source).next < 3; attempt++) {
    await pause(20);
  }
  assert.deepEqual(call({ action: 'log_read', id }, reader).records.map(record => record.body),
    ['before outage', 'during outage', 'after recovery']);
  abort.abort();
  await cancelled;
  const unauthorized = faxClient({ FAX_URL: url, FAX_TOKEN: reader });
  await assert.rejects(followSerialFile(unauthorized, id, path), { status: 403 });
});

test('only accepted exact Git heads can queue separately approved publication', async t => {
  const { call, projectId, roomId, invite } = await openHub(t);
  const coder = invite('coder', 'code');
  const baseSha = 'a'.repeat(40);
  const headSha = 'b'.repeat(40);
  const repository = 'owner/project';
  call({ action: 'git_config', projectId, repository, baseBranch: 'main', baseSha });
  const { tasks: [initial] } = call({
    action: 'delegate', roomId, tasks: [{ title: 'Patch', body: 'Implement it', mode: 'code', agent: 'coder' }],
  });
  call({ action: 'decide', taskId: initial.id, decision: 'approve' });
  const { task: code } = call({ action: 'claim', modes: ['code'], codeProjectIds: [projectId] }, coder);
  assert.equal(code.git.runBranch, `fax/${initial.id}`);
  const git = { repository, runBranch: code.git.runBranch, baseBranch: 'main', baseSha, headSha };
  call({ action: 'finish', taskId: code.id, claim: code.claim, ok: true, result: 'Patch ready', diff: '+change', git }, coder);
  assert.throws(() => call({ action: 'git_publish', taskId: code.id }), { status: 409 });
  const revision = call({ action: 'git_revise', taskId: code.id, body: 'Improve tests' });
  assert.equal(call({ action: 'state', projectId }).project.tasks.find(item => item.id === revision.id).git.expectedSha, headSha);
  call({ action: 'decide', taskId: revision.id, decision: 'reject' });
  call({ action: 'decide', taskId: code.id, decision: 'accept' });
  const publishing = call({ action: 'git_publish', taskId: code.id });
  const claim = () => call({ action: 'claim', modes: ['publish'], publishProjectIds: [projectId] }, coder);
  assert.equal(claim().task, null);
  call({ action: 'decide', taskId: publishing.id, decision: 'approve' });
  const { task: approved } = claim();
  assert.equal(approved.git.expectedSha, headSha);
  assert.equal(approved.git.expectedRemoteSha, null);
  const reported = {
    action: 'finish', taskId: approved.id, claim: approved.claim, ok: true, result: 'Draft PR',
    git: { ...git, published: true, pullRequestUrl: `https://github.com/${repository}/pull/1` },
  };
  assert.throws(() => call({ ...reported, git: { ...reported.git, headSha: 'c'.repeat(40) } }, coder), { status: 400 });
  assert.equal(call(reported, coder).status, 'completed');

  const revise = call({ action: 'git_revise', taskId: code.id, body: 'Improve tests' });
  call({ action: 'decide', taskId: revise.id, decision: 'approve' });
  const { task: revised } = call({ action: 'claim', modes: ['code'], codeProjectIds: [projectId] }, coder);
  const revisedHead = 'd'.repeat(40);
  call({ action: 'finish', taskId: revised.id, claim: revised.claim, ok: true, result: 'Revised', diff: '+test',
    git: { ...git, headSha: revisedHead } }, coder);
  call({ action: 'decide', taskId: revised.id, decision: 'accept' });
  const update = call({ action: 'git_publish', taskId: revised.id });
  call({ action: 'decide', taskId: update.id, decision: 'approve' });
  const { task: approvedUpdate } = claim();
  assert.equal(approvedUpdate.git.expectedSha, revisedHead);
  assert.equal(approvedUpdate.git.expectedRemoteSha, headSha);
});

test('MCP stdio publishes the scoped tool set and uses the agent identity', async t => {
  const { call, url, roomId, invite } = await openHub(t, { http: true });
  const agent = invite('mcp-agent', 'chat');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../fax-mcp.mjs', import.meta.url))], {
    env: { ...process.env, FAX_URL: url, FAX_TOKEN: agent }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode == null) child.kill(); });
  const output = [];
  child.stdout.setEncoding('utf8').on('data', text => output.push(text));
  const msg = (id, method, params) => ({ jsonrpc: '2.0', ...(id && { id }), method, params });
  child.stdin.end([
    msg(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} }),
    msg(null, 'notifications/initialized'),
    msg(2, 'tools/list'),
    msg(3, 'tools/call', { name: 'fax_post', arguments: { roomId, body: 'Agent MCP note' } }),
    msg(4, 'tools/call', { name: 'fax_state', arguments: { action: 'register' } }),
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  assert.equal((await once(child, 'close'))[0], 0);
  const [hello, list, posted, denied] = output.join('').trim().split('\n').map(text => JSON.parse(text));
  assert.equal(hello.result.protocolVersion, '2025-11-25');
  assert.ok(list.result.tools.some(tool => tool.name === 'fax_thread'));
  assert.ok(JSON.parse(posted.result.content[0].text).id);
  assert.equal(denied.error.code, -32602);
  assert.equal(call({ action: 'state' }).messages.at(-1).author, 'mcp-agent');
});

test('temporary project grants expire and cannot expand a worker role', t => {
  let now = 1_000;
  const secret = token();
  const store = new Store(':memory:', secret, { now: () => now });
  t.after(() => store.db.close());
  const call = (request, credential = secret) => store.execute(store.authenticate(credential), request);
  const projectA = call({ action: 'create_project', name: 'A' });
  const projectB = call({ action: 'create_project', name: 'B' });
  call({ action: 'register', username: 'helper', name: 'Helper' });
  for (const { projectId } of [projectA, projectB]) {
    call({ action: 'role', projectId, username: 'helper', role: 'device' });
    call({ action: 'operations', op: 'x17_grant', projectId, username: 'helper', allowed: true });
  }
  const { projectId } = projectA;
  const grant = call({ action: 'grant_issue', projectId, username: 'helper', role: 'chat', ttlSeconds: 60 });
  assert.equal(call({ action: 'state' }, grant.token).projects.length, 1);
  assert.throws(() => call({ action: 'state', projectId: projectB.projectId }, grant.token), { status: 404 });
  assert.throws(() => call({
    action: 'operations', op: 'x17_request', projectId, purpose: 'No device rights', buildId: 'a', durationMinutes: 2,
  }, grant.token), { status: 403 });
  assert.equal(call({ action: 'grant_list', projectId }).grants[0].id, grant.id);
  assert.equal(call({ action: 'audit_list', projectId }).events[0].action, 'grant_issue');
  now += 60_000;
  assert.throws(() => call({ action: 'state' }, grant.token), { status: 401 });
});

test('a live task owner can hand off a plan while preserving its thread and ending the original claim', async t => {
  const { call, projectId, roomId, invite } = await openHub(t);
  const planner = invite('planner', 'plan');
  const replacement = invite('replacement', 'plan');
  call({
    action: 'delegate', roomId, tasks: [{ title: 'Investigate boot', body: 'Check ACPI', mode: 'plan', agent: 'planner' }],
  });
  const { task: source } = call({ action: 'claim', modes: ['plan'] }, planner);
  const next = call({
    action: 'handoff', taskId: source.id, claim: source.claim, agent: 'replacement',
    reason: 'Provider quota exhausted', body: 'The first serial stream covered the device read.',
  }, planner);
  const state = call({ action: 'state', projectId, roomId: source.roomId });
  assert.equal(state.project.tasks.find(task => task.id === source.id).status, 'interrupted');
  assert.ok(state.messages.some(message => message.taskId === next.id));
  assert.throws(() => call({
    action: 'finish', taskId: source.id, claim: source.claim, ok: true, result: 'Stale result',
  }, planner), { status: 409 });
  assert.equal(call({ action: 'claim', modes: ['plan'] }, replacement).task.id, next.id);
});
