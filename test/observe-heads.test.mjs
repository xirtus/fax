import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHeadConfig, observeHeads } from '../fax-observe-heads.mjs';
import { Store, token } from '../store.mjs';

const baseHead = 'a'.repeat(40);
const original = 'b'.repeat(40);
const moved = 'c'.repeat(40);
const newer = 'd'.repeat(40);
const pull = { repo: 'xirtus/sexos', ref: 'refs/pull/42/head' };
const branch = { repo: 'xirtus/sexos', ref: 'refs/heads/topic/Feature' };

function githubPull(head, base = baseHead, state = 'open', number = 42, baseRef = 'master') {
  return Response.json({
    number, state, head: { sha: head, repo: { full_name: 'another-owner/sexos' } },
    base: { sha: base, ref: baseRef, repo: { full_name: 'Xirtus/SexOS' } },
  });
}

function setup(t) {
  const secret = token();
  let now = 1000;
  const store = new Store(':memory:', secret, { now: () => now++ });
  t.after(() => store.db.close());
  const me = store.authenticate(secret);
  const api = body => store.execute(me, body);
  const { projectId } = api({ action: 'create_project', name: 'Head observer test' });
  const calls = [];
  const client = { api: async body => { calls.push(body); return api(body); } };
  const operation = (op, fields = {}) => api({ action: 'operations', op, projectId, ...fields });
  const setHead = (item, head) => operation('image_head', { ...item, head });
  const image = (item, head) => operation('image_enqueue', {
    title: 'Bench and boot', baseHead, entries: [{ ...item, head, checks: ['Boot', 'Bench'] }],
  });
  return { client, calls, config: { projectId, sources: [pull] }, operation, setHead, image };
}

test('validates exact local configuration and normalizes repository case', () => {
  const config = { projectId: 'project-1', sources: [{ ...pull, repo: 'Xirtus/SexOS' }] };
  assert.deepEqual(checkHeadConfig(config), { projectId: config.projectId, sources: [pull], requeueMoved: false });
  for (const malformed of [
    { ...config, hold: true },
    { ...config, requeueMoved: 'true' },
    { ...config, sources: [pull, { ...pull, repo: 'Xirtus/SexOS' }] },
    { ...config, sources: [{ ...pull, repo: 'https://api.github.com/another/repo' }] },
    { ...config, sources: [{ ...pull, ref: 'refs/pull/42/merge' }] },
    { ...config, sources: [{ ...pull, ref: 'refs/heads/topic/../server' }] },
    { ...config, sources: [{ ...pull, ref: 'Refs/Heads/topic' }] },
    { ...config, sources: [{ ...pull, token: 'secrets-do-not-belong-in-config' }] },
  ]) {
    assert.throws(() => checkHeadConfig(malformed));
  }
});

test('uses exact read-only GitHub endpoints and records SHA with the previous Fax head', async t => {
  const { client, calls, config, operation, setHead } = setup(t);
  setHead(pull, original);
  setHead(branch, original);
  const reads = [];
  const report = await observeHeads(client, { ...config, sources: [pull, branch] }, {
    token: 'fake-scoped-token',
    fetcher: async (url, request) => {
      reads.push(url);
      assert.equal(request.method, 'GET');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer fake-scoped-token');
      return url.includes('/pulls/') ? githubPull(moved.toUpperCase())
        : Response.json({ ref: branch.ref, object: { type: 'commit', sha: original } });
    },
  });
  assert.deepEqual(reads, [
    'https://api.github.com/repos/xirtus/sexos/pulls/42',
    'https://api.github.com/repos/xirtus/sexos/git/ref/heads/topic/Feature',
  ]);
  assert.deepEqual(report, {
    projectId: config.projectId, complete: true, requeue: { status: 'disabled' },
    observations: [
      { ...pull, status: 'recorded', head: moved, expectedHead: original },
      { ...branch, status: 'unchanged', head: original, expectedHead: original },
    ],
  });
  assert.deepEqual(calls.filter(call => call.op === 'image_head').map(({ head, expectedHead }) => [head, expectedHead]), [
    [moved, original], [original, original],
  ]);
  assert.equal(operation('state').images.heads.find(item => item.ref === pull.ref).head, moved);
  assert.ok(!JSON.stringify(calls).includes('fake-scoped-token'));
});

test('404, permissions, and malformed authoritative responses preserve existing observations', async t => {
  const { client, calls, config, operation, setHead } = setup(t);
  setHead(pull, original);
  setHead(branch, original);
  for (const status of [403, 404, 429]) {
    const report = await observeHeads(client, { ...config, requeueMoved: true }, {
      fetcher: async (_url, request) => {
        assert.equal(Object.hasOwn(request.headers, 'Authorization'), false);
        return Response.json({ message: 'not accessible' }, { status });
      },
    });
    assert.equal(report.complete, false);
    assert.equal(report.observations[0].status, 'unavailable');
    assert.match(report.observations[0].reason, new RegExp(String(status)));
    assert.equal(report.requeue.status, 'skipped');
  }
  const wrongRefs = await observeHeads(client, { ...config, sources: [pull, branch] }, {
    fetcher: async url => url.includes('/pulls/')
      ? Response.json({ number: 43, head: { sha: moved }, base: { repo: { full_name: pull.repo } } })
      : Response.json({ ref: 'refs/heads/topic/FeatureB', object: { type: 'commit', sha: moved } }),
  });
  assert.equal(wrongRefs.complete, false);
  assert.ok(wrongRefs.observations.every(item => item.status === 'unavailable'));
  assert.ok(calls.every(call => call.op === 'state'));
  assert.ok(operation('state').images.heads.every(item => item.head === original));
});

test('a compare-and-set conflict leaves the newer observation in Fax', async t => {
  const { client, config, operation, setHead } = setup(t);
  setHead(pull, original);
  const report = await observeHeads(client, config, { fetcher: async () => {
    setHead(pull, newer);
    return githubPull(moved);
  } });
  assert.equal(report.complete, false);
  assert.equal(report.observations[0].status, 'conflict');
  assert.equal(operation('state').images.heads[0].head, newer);
});

test('rolls a moved manifest forward only once, including when its replacement has already finished', async t => {
  const { client, config, operation, setHead, image } = setup(t);
  setHead(pull, original);
  const old = image(pull, original);
  const fetcher = async () => githubPull(moved);
  const setting = { ...config, requeueMoved: true };
  const first = await observeHeads(client, setting, { fetcher });
  assert.equal(first.requeue.status, 'queued');
  assert.equal(first.requeue.previousId, old.id);
  const { run } = operation('image_claim');
  assert.equal(run.id, first.requeue.id);
  assert.deepEqual(run.manifest, { baseHead, entries: [{ ...pull, head: moved, checks: ['Boot', 'Bench'] }] });
  const second = await observeHeads(client, setting, { fetcher });
  assert.equal(second.requeue.status, 'skipped');

  operation('image_finish', {
    id: run.id, claim: run.claim, digest: run.digest,
    results: [{ ...pull, head: moved, checks: [{ name: 'Boot', passed: true }, { name: 'Bench', passed: true }] }],
  });
  const afterFinish = await observeHeads(client, setting, { fetcher });
  assert.deepEqual(afterFinish.requeue, second.requeue);
  const runs = operation('state').images.runs;
  assert.equal(runs.length, 2);
  assert.equal(runs.find(item => item.id === old.id).moved, true);
  assert.equal(runs.find(item => item.id === run.id).currentProof, true);
});

test('follows independent batches using their latest checklists despite unrelated GitHub failures', async t => {
  const { client, config, operation, setHead, image } = setup(t);
  const other = { ...pull, ref: 'refs/pull/43/head' };
  const unavailable = { ...pull, ref: 'refs/pull/44/head' };
  for (const source of [pull, other, unavailable]) setHead(source, original);
  image(pull, original);
  const first = operation('image_enqueue', { title: 'Updated checks', baseHead,
    entries: [{ ...pull, head: original, checks: ['Reboot'] }] });
  const second = image(other, original);
  image(unavailable, original);
  setHead(unavailable, newer);

  const settings = { ...config, sources: [pull, other, unavailable], requeueMoved: true };
  const fetcher = async url => {
    const number = Number(url.split('/').at(-1));
    return number === 44 ? new Response(null, { status: 503 }) : githubPull(moved, baseHead, 'open', number);
  };
  const report = await observeHeads(client, settings, { fetcher });
  assert.equal(report.complete, false);
  assert.equal(report.requeue.status, 'queued');
  const queued = report.requeue.results.filter(result => result.status === 'queued');
  assert.deepEqual(queued.map(result => result.previousId), [first.id, second.id]);
  assert.equal(report.requeue.results.filter(result => result.status === 'skipped').length, 1);
  assert.deepEqual(operation('image_run', { id: queued[0].id }).run.manifest.entries,
    [{ ...pull, head: moved, checks: ['Reboot'] }]);
  assert.equal((await observeHeads(client, settings, { fetcher })).requeue.status, 'skipped');
  assert.equal(operation('state').images.runs.length, 6);
});

test('a cancelled latest manifest does not revive an earlier batch', async t => {
  const { client, config, operation, setHead, image } = setup(t);
  setHead(pull, original);
  image(pull, original);
  const latest = operation('image_enqueue', { title: 'Updated checks', baseHead,
    entries: [{ ...pull, head: original, checks: ['Reboot'] }] });
  operation('image_cancel', { id: latest.id });
  const report = await observeHeads(client, { ...config, requeueMoved: true }, {
    fetcher: async () => githubPull(moved),
  });
  assert.equal(report.requeue.status, 'skipped');
  assert.equal(operation('state').images.runs.length, 2);
});

test('a closed pull request withdraws its current head and preserves historical results', async t => {
  const { client, config, operation, setHead, image } = setup(t);
  setHead(pull, original);
  const queued = image(pull, original);
  const { run } = operation('image_claim');
  operation('image_finish', {
    id: run.id, claim: run.claim, digest: run.digest,
    results: [{ ...pull, head: original, checks: [{ name: 'Boot', passed: true }, { name: 'Bench', passed: true }] }],
  });
  assert.equal(operation('state').images.runs[0].currentProof, true);
  const report = await observeHeads(client, { ...config, requeueMoved: true }, {
    fetcher: async () => githubPull(original, baseHead, 'closed'),
  });
  assert.equal(report.complete, true);
  assert.equal(report.observations[0].status, 'closed');
  assert.equal(report.requeue.status, 'skipped');
  assert.match(report.requeue.reason, /has closed/);
  const snapshot = operation('state').images;
  assert.equal(snapshot.heads[0].head, null);
  assert.equal(snapshot.runs.length, 1);
  assert.equal(snapshot.runs[0].currentProof, false);
  assert.equal(snapshot.runs[0].id, queued.id);
  assert.equal(snapshot.runs[0].results[0].head, original);
  assert.throws(() => image(pull, original), { status: 409 });
});

test('automatic reruns pin the tracked branch even when GitHub reports an older PR base SHA', async t => {
  const { client, config, operation, setHead } = setup(t);
  const baseSource = { ...branch, ref: 'refs/heads/master' };
  setHead(pull, original);
  setHead(baseSource, baseHead);
  operation('image_enqueue', { title: 'Track the base', baseHead, baseSource,
    entries: [{ ...pull, head: original, checks: ['Boot'] }] });
  const settings = { ...config, sources: [baseSource, pull], requeueMoved: true };
  const fetcher = (base, head, prBase = base, prRef = 'master') => async url => url.includes('/pulls/')
    ? githubPull(head, prBase, 'open', 42, prRef)
    : Response.json({ ref: baseSource.ref, object: { type: 'commit', sha: base } });
  const rerun = await observeHeads(client, settings, { fetcher: fetcher(baseHead, moved) });
  assert.equal(rerun.requeue.status, 'queued');
  const fresh = operation('image_run', { id: rerun.requeue.id }).run;
  assert.deepEqual(fresh.manifest.baseSource, baseSource);
  const retargeted = await observeHeads(client, settings, { fetcher: fetcher(newer, moved, newer, 'different') });
  assert.equal(retargeted.requeue.status, 'skipped');
  assert.match(retargeted.requeue.reason, /does not target/);
  assert.equal(operation('state').images.runs.length, 2);
  assert.deepEqual(operation('image_claim'), { run: null });
  const afterBaseMove = await observeHeads(client, settings, { fetcher: fetcher(newer, moved, baseHead) });
  assert.equal(afterBaseMove.requeue.status, 'queued');
  const { run } = operation('image_claim');
  assert.equal(run.id, afterBaseMove.requeue.id);
  assert.deepEqual(run.manifest, { baseHead: newer, baseSource, entries: [{ ...pull, head: moved, checks: ['Boot'] }] });
  const history = operation('image_run', { id: fresh.id }).run;
  assert.equal(history.manifest.baseHead, baseHead);
  assert.equal(history.moved, true);
});

test('a moved PR base and a branch-only manifest stay off automatic rollforward', async t => {
  const { client, calls, config, operation, setHead, image } = setup(t);
  setHead(pull, original);
  image(pull, original);
  const report = await observeHeads(client, { ...config, requeueMoved: true }, {
    fetcher: async () => githubPull(moved, newer),
  });
  assert.equal(report.complete, true);
  assert.equal(report.requeue.status, 'skipped');
  assert.match(report.requeue.reason, /base does not match/);

  setHead(branch, original);
  image(branch, original);
  const branchReport = await observeHeads(client, { ...config, requeueMoved: true, sources: [branch] }, {
    fetcher: async () => Response.json({ ref: branch.ref, object: { type: 'commit', sha: moved } }),
  });
  assert.equal(branchReport.complete, true);
  assert.equal(branchReport.requeue.status, 'skipped');
  assert.ok(branchReport.requeue.results.some(result => /PR base is needed/.test(result.reason)));
  assert.ok(calls.every(call => call.op !== 'image_enqueue'));
  assert.equal(operation('state').images.runs.length, 2);
});
