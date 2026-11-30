import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createFaxServer } from '../../../server.mjs';
import { Store, token } from '../../../store.mjs';
import { checkLeelooConfig, createLeelooEntry } from '../entry.mjs';

const origin = 'https://passport.example.com:8443';
const host = 'passport.example.com:8443';
const verified = 'a'.repeat(43);
const unknown = 'b'.repeat(43);
const principalId = 'passport-account-immutable-key';
const exampleId = '1e466a56-f9d5-494c-8361-ea3a7f628895';
const binding = { principalId, projectId: exampleId, username: 'local-human', role: 'chat', label: 'Team workspace' };

test('Leeloo configuration rejects wildcard origins, identities, operators and device mappings', () => {
  const config = { origin, loginPath: '/sign-in', enrollments: [binding] };
  assert.equal(checkLeelooConfig(config).host, host);
  for (const wrong of [
    { ...config, origin: 'http://passport.example.com' },
    { ...config, origin: 'https://*.example.com' },
    { ...config, origin: origin + '/fax' },
    { ...config, loginPath: '//other.example/sign-in' },
    { ...config, loginPath: '/auth/../login' },
    { ...config, enrollments: [{ ...binding, principalId: '*' }] },
    { ...config, enrollments: [{ ...binding, projectId: '*' }] },
    { ...config, enrollments: [{ ...binding, username: 'operator' }] },
    { ...config, enrollments: [{ ...binding, role: 'device' }] },
    { ...config, enrollments: [binding, { ...binding, username: 'other' }] },
  ]) assert.throws(() => checkLeelooConfig(wrong));
});

async function fixture(t, { failVerifier = false } = {}) {
  const operatorToken = token();
  let now = 6000;
  const store = new Store(':memory:', operatorToken, { now: () => now });
  const admin = store.authenticate(operatorToken);
  const act = request => store.execute(admin, request);
  const { projectId, roomId } = act({ action: 'create_project', name: 'Team workspace' });
  const otherProject = act({ action: 'create_project', name: 'Other workspace' }).projectId;
  const { token: enrollmentToken } = act({ action: 'register', username: binding.username, name: 'Fax Person' });
  act({ action: 'role', projectId, username: binding.username, role: 'device' });
  act({ action: 'role', projectId: otherProject, username: binding.username, role: 'device' });
  const calls = [];
  const entry = await createLeelooEntry({ origin, loginPath: '/sign-in', enrollments: [{ ...binding, projectId }] }, {
    SESSION_COOKIE: 'leeloo_session',
    async leelooSession(request) {
      calls.push(request);
      if (failVerifier) throw Error('postgresql://name:secret@db.internal/passport');
      if (request.cookies.leeloo_session === verified) return { principalId };
      if (request.cookies.leeloo_session === unknown) return { principalId: 'different-account' };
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

  const request = (body, options = {}) => new Promise((resolve, reject) => {
    const { path = '/auth/leeloo', method = 'POST', headers = {} } = options;
    const encoded = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, path, method,
      headers: { Host: host, Origin: origin, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(encoded), ...headers },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        const data = res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : text;
        resolve({ status: res.statusCode, headers: res.headers, data });
      });
    });
    req.on('error', reject);
    req.end(encoded);
  });
  return { act, calls, projectId, roomId, otherProject, store, request, enrollmentToken,
    advance: duration => { now += duration; } };
}

test('checks the authenticated Passport cookie and creates a real scoped Fax bearer', async t => {
  const testbed = await fixture(t);
  const { request, calls, act, projectId, roomId, otherProject, store, advance, enrollmentToken } = testbed;
  const headers = { Cookie: 'ignored=abc; leeloo_session=' + verified, 'X-Forwarded-User': 'operator' };
  const page = await request(undefined, { method: 'GET' });
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.data, /enrolled workspace/);
  assert.equal((await request(undefined, { method: 'GET', path: '/auth/leeloo.js' })).status, 200);
  const scoped = await request({ action: 'projects' }, { headers });
  assert.deepEqual(scoped.data, {
    signedIn: true, loginPath: '/sign-in', projects: [{ projectId, label: 'Team workspace' }],
  });
  assert.deepEqual(calls, [{ cookies: { leeloo_session: verified } }]);
  const reply = await request({ action: 'exchange', projectId }, { headers });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.equal(reply.data.expiresAt, 306_000);
  assert.notEqual(reply.data.token, enrollmentToken);
  const account = store.authenticate(reply.data.token);
  assert.equal(account.username, binding.username);
  assert.equal(account.admin, false);
  assert.equal(account.scope.role, 'chat');
  assert.equal(account.scope.projectId, projectId);
  const auth = { Authorization: 'Bearer ' + reply.data.token };
  assert.equal((await request({ action: 'post', roomId, body: 'Hello' }, { path: '/api', headers: auth })).status, 200);
  assert.equal((await request({ action: 'state', projectId: otherProject }, { path: '/api', headers: auth })).status, 404);
  assert.equal((await request({ action: 'grant_issue', projectId, username: binding.username, role: 'device', ttlSeconds: 300 }, { path: '/api', headers: auth })).status, 403);
  assert.equal((await request({ action: 'operations', op: 'x17_request', projectId, buildId: 'abc', purpose: 'abc', durationMinutes: 1 }, { path: '/api', headers: auth })).status, 403);
  assert.equal((await request({ action: 'issuePassportGrant', principalId, projectId }, { path: '/api', headers: auth })).status, 400);
  assert.equal(act({ action: 'grant_list', projectId }).grants[0].id, account.scope.id);
  advance(300_000);
  assert.equal((await request({ action: 'state', projectId }, { path: '/api', headers: auth })).status, 401);
});

test('rejects forged headers, wrong origin and host, duplicate cookies, and role-bearing requests', async t => {
  const { request, calls, projectId, otherProject, act } = await fixture(t);
  const body = { action: 'exchange', projectId };
  const headers = { Cookie: 'leeloo_session=' + verified };
  assert.equal((await request(body, { headers: { ...headers, Origin: 'https://other.example' } })).status, 403);
  assert.equal((await request(body, { headers: { ...headers, Host: 'other.example', 'X-Forwarded-Host': host } })).status, 403);
  assert.equal((await request(body, { headers: { 'X-Leeloo-Principal': principalId, 'X-Forwarded-User': principalId } })).status, 401);
  assert.equal((await request(body, { headers: { Cookie: headers.Cookie + '; ' + headers.Cookie } })).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await request(body, { headers: { Cookie: 'leeloo_session=' + unknown } })).status, 403);
  assert.equal((await request({ ...body, projectId: otherProject }, { headers })).status, 403);
  assert.equal((await request({ ...body, role: 'device', username: 'operator' }, { headers })).status, 400);
  assert.equal(act({ action: 'grant_list', projectId }).grants.length, 0);
});

test('the entry returns a generic unavailable error if the Passport verifier fails', async t => {
  const { request, projectId, act } = await fixture(t, { failVerifier: true });
  const reply = await request({ action: 'exchange', projectId }, { headers: { Cookie: 'leeloo_session=' + verified } });
  assert.equal(reply.status, 503);
  assert.deepEqual(reply.data, { error: 'Passport session verification is unavailable.' });
  assert.equal(act({ action: 'grant_list', projectId }).grants.length, 0);
});

test('the installed pinned upstream verifier rejects an absent or malformed cookie without a database', async t => {
  let upstream;
  try {
    upstream = await import('leeloo-multipass');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes("'leeloo-multipass'")) throw error;
    t.skip('The optional pinned Passport dependency is not installed.');
    return;
  }
  assert.equal(typeof upstream.configurePassport, 'function');
  assert.equal(typeof upstream.leelooSession, 'function');
  assert.equal(upstream.SESSION_COOKIE, 'leeloo_session');
  assert.equal(await upstream.leelooSession({ cookies: {} }), null);
  assert.equal(await upstream.leelooSession({ cookies: { [upstream.SESSION_COOKIE]: 'not-a-session' } }), null);
});
