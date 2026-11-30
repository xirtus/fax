import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createFaxServer } from '../../../server.mjs';
import { Store, token } from '../../../store.mjs';
import { createLeelooEntry } from '../entry.mjs';
import { DevicePairing } from '../device.mjs';

const host = 'passport.example.com:8443';
const origin = 'https://' + host;
const browserPath = '/auth/leeloo';
const devicePath = browserPath + '/device';
const cookie = 'a'.repeat(43);
const otherCookie = 'b'.repeat(43);
const principalId = 'passport-immutable-id';
const username = 'fax-member';
const browser = { Origin: origin, Cookie: 'leeloo_session=' + cookie };

async function fixture(t) {
  let now = 10_000;
  const operatorToken = token();
  const store = new Store(':memory:', operatorToken, { now: () => now });
  const admin = store.authenticate(operatorToken);
  const act = request => store.execute(admin, request);
  const { projectId } = act({ action: 'create_project', name: 'Enrolled project' });
  const { projectId: otherProject } = act({ action: 'create_project', name: 'Unenrolled project' });
  act({ action: 'register', username, name: 'Member' });
  act({ action: 'role', projectId, username, role: 'device' });
  act({ action: 'role', projectId: otherProject, username, role: 'device' });
  const sessionCalls = [];
  const entry = await createLeelooEntry({
    origin, enrollments: [{ principalId, projectId, username, role: 'chat' }],
  }, {
    SESSION_COOKIE: 'leeloo_session',
    deviceNow: () => now,
    async leelooSession({ cookies }) {
      sessionCalls.push(cookies.leeloo_session);
      if (cookies.leeloo_session === cookie) return { principalId };
      if (cookies.leeloo_session === otherCookie) return { principalId: 'other-Passport-account' };
      return null;
    },
  });
  const server = createFaxServer(store, { sessionEntry: entry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
  });
  function post(path, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path, method: 'POST',
        headers: { Host: host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode, headers: res.headers, data: JSON.parse(Buffer.concat(chunks).toString()),
        }));
      });
      req.on('error', reject);
      req.end(data);
    });
  }
  return {
    post, projectId, otherProject, sessionCalls, store, act,
    advance: duration => { now += duration; },
    grants: () => act({ action: 'grant_list', projectId }).grants,
  };
}

test('device pairing uses an independent backchannel and redeems one verified project approval exactly once', async t => {
  const { post, projectId, otherProject, sessionCalls, store, advance, grants } = await fixture(t);
  const start = await post(devicePath, { action: 'start' });
  const { deviceCode, userCode, verificationUri, expiresIn, interval } = start.data;
  assert.equal(start.status, 200);
  assert.equal(start.headers['cache-control'], 'no-store');
  assert.match(deviceCode, /^[a-zA-Z0-9_-]{43}$/);
  assert.match(userCode, /^[BCDFGHJKLMNPQRSTVWXZ]{5}-[BCDFGHJKLMNPQRSTVWXZ]{5}$/);
  assert.equal(verificationUri, origin + browserPath);
  assert.equal(expiresIn, 300);
  assert.equal(interval, 5);
  const otherStart = await post(devicePath, { action: 'start' });
  const poll = { action: 'poll', deviceCode };
  const approve = { action: 'approveDevice', projectId, userCode: userCode.replace('-', '').toLowerCase() };
  const early = await post(devicePath, poll);
  assert.equal(early.status, 429);
  assert.equal(early.headers['retry-after'], '5');
  advance(5000);
  assert.deepEqual((await post(devicePath, poll)).data, { status: 'pending' });
  assert.equal(sessionCalls.length, 0);
  assert.equal(grants().length, 0);
  assert.deepEqual((await post(browserPath, approve, browser)).data, { status: 'approved' });
  assert.deepEqual(sessionCalls, [cookie]);
  assert.equal(grants().length, 0);
  assert.equal((await post(browserPath, approve, browser)).status, 404);
  assert.equal((await post(devicePath, poll)).status, 429);
  advance(5000);
  assert.deepEqual((await post(devicePath, { ...poll, deviceCode: otherStart.data.deviceCode })).data, { status: 'pending' });
  const results = await Promise.all([post(devicePath, poll), post(devicePath, poll)]);
  assert.deepEqual(results.map(reply => reply.status).sort(), [200, 404]);
  const { data: grant, headers } = results.find(reply => reply.status === 200);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(grant.status, 'approved');
  assert.equal(grant.projectId, projectId);
  assert.equal(grant.expiresAt, 320_000);
  assert.equal(grants().length, 1);
  const account = store.authenticate(grant.token);
  assert.equal(account.username, username);
  assert.equal(account.admin, false);
  assert.equal(account.scope.role, 'chat');
  assert.equal(account.scope.projectId, projectId);
  const auth = { Authorization: 'Bearer ' + grant.token };
  assert.equal((await post('/api', { action: 'state', projectId: otherProject }, auth)).status, 404);
  assert.equal((await post('/api', { action: 'operations', op: 'x17_request', projectId }, auth)).status, 403);
  advance(300_000);
  assert.equal((await post('/api', { action: 'state', projectId }, auth)).status, 401);
});

test('pairing rejects forged identity, alternate origin/host, enrollment mismatch, and client-supplied grants', async t => {
  const { post, projectId, otherProject, sessionCalls, grants } = await fixture(t);
  assert.equal((await post(devicePath, { action: 'start' }, { Host: 'other.example', 'X-Forwarded-Host': host })).status, 403);
  const { data: { userCode } } = await post(devicePath, { action: 'start' });
  const approve = { action: 'approveDevice', projectId, userCode };
  assert.equal((await post(devicePath, approve, browser)).status, 400);
  assert.equal((await post(browserPath, approve, { ...browser, Origin: 'https://other.example' })).status, 403);
  assert.equal((await post(browserPath, approve, { Origin: origin, 'X-Forwarded-User': principalId })).status, 401);
  assert.equal(sessionCalls.length, 0);
  assert.equal((await post(browserPath, approve, { ...browser, Cookie: 'leeloo_session=' + otherCookie })).status, 403);
  assert.equal((await post(browserPath, { ...approve, projectId: otherProject }, browser)).status, 403);
  assert.equal((await post(browserPath, { ...approve, role: 'device', username: 'operator' }, browser)).status, 400);
  assert.equal((await post(devicePath, { action: 'poll', deviceCode: userCode })).status, 404);
  assert.deepEqual((await post(devicePath, { action: 'poll', deviceCode: 'c'.repeat(43) })).data,
    { error: 'Device pairing is unavailable.' });
  assert.equal(grants().length, 0);
});

test('expired approvals cannot mint and redemption uses current project membership', async t => {
  const { post, projectId, act, advance, grants } = await fixture(t);
  const { data: expired } = await post(devicePath, { action: 'start' });
  assert.equal((await post(browserPath, { action: 'approveDevice', projectId, userCode: expired.userCode }, browser)).status, 200);
  advance(300_000);
  assert.equal((await post(devicePath, { action: 'poll', deviceCode: expired.deviceCode })).status, 404);
  assert.equal(grants().length, 0);
  const { data: current } = await post(devicePath, { action: 'start' });
  assert.equal((await post(browserPath, { action: 'approveDevice', projectId, userCode: current.userCode }, browser)).status, 200);
  act({ action: 'role', projectId, username, role: 'remove' });
  advance(5000);
  const poll = { action: 'poll', deviceCode: current.deviceCode };
  const unavailable = await post(devicePath, poll);
  assert.equal(unavailable.status, 404);
  assert.deepEqual(unavailable.data, { error: 'Project is unavailable.' });
  assert.equal((await post(devicePath, poll)).status, 404);
  assert.equal(grants().length, 0);
});

test('pairing bounds starts and limits guesses per verified principal', () => {
  let now = 0;
  const pairing = new DevicePairing(origin + browserPath, () => now);
  const matches = status => ({ status });
  for (let i = 0; i < 30; i++) pairing.start();
  assert.throws(() => pairing.start(), matches(429));
  for (let i = 0; i < 6; i++) {
    assert.throws(() => pairing.approve('invalid', { principalId }), matches(404));
  }
  assert.throws(() => pairing.approve('invalid', { principalId }), matches(429));
  assert.throws(() => pairing.approve('invalid', { principalId: 'someone-else' }), matches(404));
  now += 60_000;
  const { userCode } = pairing.start();
  assert.deepEqual(pairing.approve(userCode, { principalId }), { status: 'approved' });
});
