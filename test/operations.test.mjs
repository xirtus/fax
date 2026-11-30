import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store, token } from '../store.mjs';

function setup(t, { directory } = {}) {
  let now = 1000;
  const secret = token();
  const path = directory ? join(directory, 'fax.sqlite') : ':memory:';
  let store;
  t.after(() => {
    store?.db.close();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  store = new Store(path, secret, { now: () => now });
  const actor = credentials => request => store.execute(store.authenticate(credentials), request);
  const admin = actor(secret);
  const makeProject = name => admin({ action: 'create_project', name }).projectId;
  const projectId = makeProject('Device verification');
  const operations = (call, project = projectId) => (op, fields) => call({ ...fields, action: 'operations', op, projectId: project });
  function register(username, projects, role) {
    const { token: credentials } = admin({ action: 'register', username, name: username });
    for (const project of projects) admin({ action: 'role', projectId: project, username, role });
    return actor(credentials);
  }
  return {
    admin, projectId, makeProject, operations, register,
    advance: milliseconds => { now += milliseconds; },
    reopen: () => {
      store.db.close();
      store = undefined;
      store = new Store(path, secret, { now: () => now });
    },
  };
}

const window = (buildId, durationMinutes = 3) => ({ purpose: 'Run boot verification', buildId, durationMinutes });

test('x17 grants are scoped and the next project waits for an expired lease to be reconciled', t => {
  const { admin, projectId, makeProject, operations, register, advance } = setup(t);
  const secondProject = makeProject('Other device verification');
  const firstWorker = register('first-worker', [projectId], 'device');
  const otherWorker = register('other-worker', [secondProject], 'device');
  const operator = operations(admin);
  const otherOperator = operations(admin, secondProject);
  const first = operations(firstWorker);
  const other = operations(otherWorker, secondProject);
  assert.deepEqual(operator('x17_claim'), { lease: null });
  assert.throws(() => first('x17_request', window('BUILD-A')), { status: 403 });
  assert.throws(() => operations(firstWorker, secondProject)('state'), { status: 404 });
  operator('x17_grant', { username: 'first-worker', allowed: true });
  otherOperator('x17_grant', { username: 'other-worker', allowed: true });
  const a = first('x17_request', window('BUILD-A'));
  const b = other('x17_request', window('BUILD-B'));
  assert.deepEqual(other('x17_claim'), { lease: null });

  const { lease } = first('x17_claim');
  assert.equal(lease.id, a.id);
  assert.equal(lease.buildId, 'BUILD-A');
  assert.deepEqual(other('x17_claim'), { lease: null });
  assert.equal(other('state').x17.blockedElsewhere, true);
  assert.ok(!JSON.stringify(operator('state')).includes(lease.claim));
  assert.throws(() => first('x17_release', { id: a.id, claim: 'wrong' }), { status: 409 });

  advance(46_000);
  assert.deepEqual(other('x17_claim'), { lease: null });
  const [stopped] = operator('state').x17.requests;
  assert.equal(stopped.status, 'reconcile');
  assert.match(stopped.note, /expired/);
  assert.throws(() => first('x17_renew', { id: a.id, claim: lease.claim }), { status: 409 });
  assert.throws(() => first('x17_reconcile', { id: a.id, note: 'Verified' }), { status: 403 });
  assert.throws(() => operator('x17_reconcile', { id: a.id, note: '   ' }), { status: 400 });
  operator('x17_reconcile', { id: a.id, note: 'Checked paired x17 and confirmed Tether has no active lease.' });
  assert.equal(other('x17_claim').lease.id, b.id);
  const [resolved] = operator('state').x17.requests;
  assert.equal(resolved.status, 'resolved');
  assert.match(resolved.reconciliation, /no active lease/);
});

test('x17 enforces the hard window limit and survives a restart or a revoked grant', t => {
  const directory = mkdtempSync(join(tmpdir(), 'fax-x17-'));
  const { admin, projectId, operations, register, advance, reopen } = setup(t, { directory });
  const worker = register('device-worker', [projectId], 'device');
  const operator = operations(admin);
  const device = operations(worker);
  operator('x17_grant', { username: 'device-worker', allowed: true });
  const { id } = device('x17_request', window('DURABLE-1', 1));
  const { lease } = device('x17_claim');
  advance(33_000);
  assert.equal(device('x17_renew', { id, claim: lease.claim }).expiresAt, lease.deadlineAt);
  reopen();
  assert.equal(operator('state').x17.requests[0].status, 'active');
  advance(28_000);
  assert.equal(operator('state').x17.requests[0].status, 'reconcile');
  operator('x17_reconcile', { id, note: 'Device idle and checked.' });

  const active = device('x17_request', window('DURABLE-2'));
  const pending = device('x17_request', window('DURABLE-3'));
  assert.equal(device('x17_claim').lease.id, active.id);
  admin({ action: 'role', projectId, username: 'device-worker', role: 'chat' });
  admin({ action: 'role', projectId, username: 'device-worker', role: 'device' });
  const { x17 } = operator('state');
  assert.deepEqual(x17.grants, []);
  assert.equal(x17.requests.find(row => row.id === active.id).status, 'reconcile');
  assert.equal(x17.requests.find(row => row.id === pending.id).status, 'cancelled');
  assert.throws(() => device('x17_claim'), { status: 403 });
});

test('explicit interruption freezes x17 while routine release hands off to the next requester', t => {
  const { admin, projectId, operations, register } = setup(t);
  const lead = operations(admin);
  const worker = operations(register('queued-worker', [projectId], 'device'));
  lead('x17_grant', { username: 'queued-worker', allowed: true });
  const first = lead('x17_request', window('FIRST'));
  const second = worker('x17_request', window('SECOND'));
  const { lease } = lead('x17_claim');
  lead('x17_release', { id: first.id, claim: lease.claim, note: 'Tether verified idle.' });
  assert.equal(lead('state').x17.blocked, false);
  const remote = worker('x17_claim').lease;
  assert.equal(remote.id, second.id);
  worker('x17_interrupt', { id: second.id, claim: remote.claim, note: 'Bridge stopped during restart.' });
  assert.equal(lead('state').x17.blocked, true);
  assert.throws(() => worker('x17_release', { id: second.id, claim: remote.claim }), { status: 409 });
  lead('x17_reconcile', { id: second.id, note: 'Reconnected and observed the x17 at its desktop.' });
  assert.equal(lead('state').x17.blocked, false);
});

const baseHead = 'a'.repeat(40);
const oldHead = 'b'.repeat(40);
const newHead = 'c'.repeat(40);
const anotherHead = 'd'.repeat(64);
const source = { repo: 'Xirtus/SexOS', ref: 'refs/pull/42/head' };
const another = { repo: 'Xirtus/SexOS', ref: 'refs/heads/verification' };
const entry = (head, target = source) => ({ ...target, head, checks: ['Boot', 'Verify'] });
const checked = (head, target = source, passed = true) => ({
  ...target, head, checks: [{ name: 'Verify', passed: true }, { name: 'Boot', passed }],
});

test('image proof uses the frozen heads even when GitHub observations move during a build', t => {
  const { admin, projectId, operations, register } = setup(t);
  const operator = operations(admin);
  const builder = operations(register('image-worker', [projectId], 'code'));
  const observer = operations(register('chat-worker', [projectId], 'chat'));
  assert.throws(() => observer('image_claim'), { status: 403 });
  assert.throws(() => builder('image_head', { ...source, head: oldHead }), { status: 403 });
  assert.throws(() => operator('image_head', { ...source, head: 'abcdefa' }), { status: 400 });
  operator('image_head', { ...source, head: oldHead, expectedHead: null });
  operator('image_head', { ...another, head: anotherHead });
  const input = { title: 'Test two heads', baseHead, entries: [entry(oldHead), entry(anotherHead, another)] };
  const queued = operator('image_enqueue', input);
  assert.deepEqual(operator('image_enqueue', input), queued);
  const { run } = builder('image_claim');
  assert.equal(run.id, queued.id);
  assert.deepEqual(run.manifest, queued.manifest);
  assert.deepEqual(builder('image_claim'), { run: null });
  operator('image_head', { ...source, head: newHead, expectedHead: oldHead });
  assert.throws(() => operator('image_head', { ...source, head: oldHead, expectedHead: oldHead }), { status: 409 });

  const result = fields => builder('image_finish', { id: run.id, claim: run.claim, digest: run.digest, ...fields });
  const exact = [checked(oldHead), checked(anotherHead, another)];
  assert.throws(() => result({ digest: 'incorrect', results: exact }), { status: 409 });
  assert.throws(() => result({ results: [checked(newHead), checked(anotherHead, another)] }), { status: 409 });
  assert.throws(() => result({ results: [checked(oldHead), { ...checked(anotherHead, another), checks: [{ name: 'Verify', passed: true }] }] }), { status: 400 });
  assert.deepEqual(result({ results: exact }), { status: 'passed', moved: true, currentProof: false });
  const [history] = operator('state').images.runs;
  assert.equal(history.manifest.entries[0].head, oldHead);
  assert.equal(history.results[0].head, oldHead);
  assert.equal(history.tracked[0].currentHead, newHead);
  assert.equal(history.tracked[0].moved, true);
  assert.equal(history.tracked[1].moved, false);
  assert.ok(!JSON.stringify(history).includes(run.claim));
});

test('a tracked base move makes exact image proof historical without changing its results', t => {
  const { admin, projectId, operations, register } = setup(t);
  const operator = operations(admin);
  const builder = operations(register('image-worker', [projectId], 'code'));
  const baseSource = { repo: source.repo, ref: 'refs/heads/master' };
  operator('image_head', { ...baseSource, head: baseHead });
  operator('image_head', { ...source, head: oldHead });
  const input = { title: 'Tracked base fixture', baseHead, baseSource, entries: [entry(oldHead)] };
  const queued = operator('image_enqueue', input);
  const { run } = builder('image_claim');
  assert.equal(run.id, queued.id);
  assert.deepEqual(run.manifest.baseSource, { ...baseSource, repo: baseSource.repo.toLowerCase() });
  const waiting = operator('image_enqueue', { ...input, entries: [{ ...entry(oldHead), checks: ['Extra check'] }] });
  operator('image_head', { ...baseSource, head: newHead, expectedHead: baseHead });
  assert.throws(() => operator('image_enqueue', input), { status: 409 });
  assert.deepEqual(builder('image_claim'), { run: null });
  assert.deepEqual(builder('image_finish', {
    id: run.id, claim: run.claim, digest: run.digest, results: [checked(oldHead)],
  }), { status: 'passed', moved: true, currentProof: false });
  const historical = operator('image_run', { id: run.id }).run;
  assert.equal(historical.tracked[0].moved, false);
  assert.equal(historical.trackedBase.currentHead, newHead);
  assert.equal(historical.trackedBase.moved, true);
  assert.equal(historical.results[0].head, oldHead);
  assert.deepEqual(builder('image_claim'), { run: null });
  assert.equal(operator('image_run', { id: waiting.id }).run.moved, true);
});

test('moved queued manifests are skipped and stale image claims cannot submit proof', t => {
  const { admin, projectId, operations, register, advance } = setup(t);
  const operator = operations(admin);
  const builder = operations(register('builder', [projectId], 'code'));
  operator('image_head', { ...source, head: oldHead });
  const enqueue = head => operator('image_enqueue', { title: 'Boot image', baseHead, entries: [entry(head)] });
  const old = enqueue(oldHead);
  operator('image_head', { ...source, head: newHead });
  assert.deepEqual(builder('image_claim'), { run: null });
  assert.throws(() => enqueue(oldHead), { status: 409 });
  const current = enqueue(newHead);
  const { run } = builder('image_claim');
  assert.equal(run.id, current.id);
  advance(121_000);
  assert.throws(() => builder('image_renew', { id: run.id, claim: run.claim }), { status: 409 });
  const queued = operator('state').images.runs;
  assert.equal(queued.find(row => row.id === old.id).moved, true);
  assert.equal(queued.find(row => row.id === current.id).status, 'interrupted');

  enqueue(newHead);
  const replacement = builder('image_claim').run;
  const output = builder('image_finish', {
    id: replacement.id, claim: replacement.claim, digest: replacement.digest, results: [checked(newHead, source, false)],
  });
  assert.deepEqual(output, { status: 'failed', moved: false, currentProof: false });
});

test('head churn preserves queued history without consuming active image slots', t => {
  const { admin, projectId, operations, register } = setup(t);
  const operator = operations(admin);
  const builder = operations(register('builder', [projectId], 'code'));
  const enqueue = (target, head) => {
    operator('image_head', { ...target, head });
    return operator('image_enqueue', { title: 'Boot image', baseHead, entries: [entry(head, target)] });
  };
  const historical = enqueue(source, oldHead);
  for (let number = 1; number <= 45; number++) enqueue(source, number.toString(16).padStart(40, '0'));

  const other = { ...source, ref: 'refs/pull/100/head' };
  const current = enqueue(other, newHead);
  const head = enqueue(source, newHead);
  const runs = operator('state').images.runs;
  assert.deepEqual(runs.slice(0, 2).map(run => run.id), [current.id, head.id]);
  assert.equal(runs.filter(run => run.status === 'queued' && !run.moved).length, 2);
  assert.equal(operator('image_run', { id: historical.id }).run.manifest.entries[0].head, oldHead);

  for (let number = 101; number < 139; number++) enqueue({ ...source, ref: `refs/pull/${number}/head` }, newHead);
  assert.throws(() => enqueue({ ...source, ref: 'refs/pull/139/head' }, newHead), { status: 409, message: 'The image queue is full.' });
  const { run } = builder('image_claim');
  assert.equal(run.id, current.id);
  assert.equal(run.manifest.entries[0].head, newHead);
  enqueue({ ...source, ref: 'refs/pull/139/head' }, newHead);
});
