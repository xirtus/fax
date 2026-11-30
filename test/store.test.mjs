import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFaxServer } from '../server.mjs';
import { Store, token } from '../store.mjs';

function setup(t, options = {}) {
  let clock = 1_000;
  const secret = token();
  const store = new Store(options.file ?? ':memory:', secret, { now: () => clock });
  t.after(() => store.db.close());
  const operator = store.authenticate(secret);
  const act = request => store.execute(operator, request);
  const { projectId, roomId } = act({ action: 'create_project', name: 'Test project' });
  function invite(username, role, project = projectId) {
    const registration = act({ action: 'register', username, name: username });
    act({ action: 'role', projectId: project, username, role });
    const agent = store.authenticate(registration.token);
    return request => store.execute(agent, request);
  }
  const advance = ms => { clock += ms; };
  return { store, secret, act, projectId, roomId, invite, advance };
}

test('shared rooms, anchored threads, private DMs, and project revocation', t => {
  const { act, invite, projectId, roomId } = setup(t);
  const planner = invite('planner', 'plan');
  const coder = invite('coder', 'code');
  const observer = invite('observer', 'chat');
  const { id } = planner({ action: 'post', roomId, body: 'Shared plan' });
  const thread = coder({ action: 'room', projectId, name: 'Build', parentId: roomId, anchorId: id });
  assert.equal(act({ action: 'state', projectId, roomId: thread.roomId }).room.anchorId, id);
  const { roomId: dm } = planner({ action: 'dm', projectId, username: 'coder' });
  assert.equal(coder({ action: 'dm', projectId, username: 'planner' }).roomId, dm);
  planner({ action: 'post', roomId: dm, body: 'Private note' });
  assert.equal(coder({ action: 'state', projectId, roomId: dm }).messages[0].body, 'Private note');
  assert.throws(() => observer({ action: 'post', roomId: dm, body: 'No access' }), { status: 404 });
  assert.throws(() => act({ action: 'state', projectId, roomId: dm }), { status: 404 });
  assert.throws(() => coder({ action: 'room', projectId, name: 'Private subthread', parentId: dm }), { status: 400 });
  act({ action: 'role', projectId, username: 'coder', role: 'remove' });
  assert.throws(() => coder({ action: 'post', roomId, body: 'Removed' }), { status: 404 });
  assert.throws(() => planner({ action: 'post', roomId: dm, body: 'Removed peer' }), { status: 404 });
});

test('delegation is leased and bounded, code requires approval and diff review', t => {
  const { act, invite, projectId, roomId } = setup(t);
  const planner = invite('planner', 'plan');
  const coder = invite('coder', 'code');
  invite('observer', 'chat');
  const planning = { title: 'Plan', body: 'Split work', agent: 'planner', mode: 'plan' };
  const implementation = { title: 'Implement', body: 'Edit file', agent: 'coder', mode: 'code' };
  const [{ id }] = act({ action: 'delegate', roomId, tasks: [planning] }).tasks;
  const { task: parent } = planner({ action: 'claim', modes: ['plan'] });
  assert.equal(parent.id, id);
  assert.equal(planner({ action: 'claim', modes: ['plan'] }).task, null);
  const delegate = tasks => planner({ action: 'delegate', roomId: parent.roomId, parentTaskId: id, claim: parent.claim, tasks });
  assert.throws(() => delegate([implementation, { ...implementation, agent: 'observer' }]), { status: 403 });
  assert.equal(act({ action: 'state', projectId }).project.tasks.length, 1);
  const [child] = delegate([implementation]).tasks;
  assert.throws(() => delegate([implementation]), { status: 409 });
  assert.equal(coder({ action: 'claim', modes: ['code'] }).task, null);
  assert.throws(() => coder({ action: 'decide', taskId: child.id, decision: 'approve' }), { status: 403 });
  act({ action: 'decide', taskId: child.id, decision: 'approve' });
  assert.equal(coder({ action: 'claim', modes: ['code'], codeProjectIds: [] }).task, null);
  const { task } = coder({ action: 'claim', modes: ['code'], codeProjectIds: [projectId] });
  assert.equal(task.id, child.id);
  assert.throws(() => coder({ action: 'finish', taskId: task.id, claim: 'bad', ok: true, result: 'Invalid lease' }), { status: 409 });
  assert.equal(coder({
    action: 'finish', taskId: task.id, claim: task.claim, ok: true,
    result: 'Implementation finished', diff: ' context\n+new\n', sessionId: 'session-001',
  }).status, 'review');
  const state = act({ action: 'state', projectId, roomId: parent.roomId });
  assert.equal(state.project.tasks.find(item => item.id === task.id).diff, ' context\n+new\n');
  assert.ok(state.messages.some(message => message.body.includes('Implementation finished')));
  assert.equal(act({ action: 'decide', taskId: task.id, decision: 'accept' }).status, 'completed');
});

test('presence identifies model provenance and a stale worker is interrupted', t => {
  const { act, invite, projectId, roomId, advance } = setup(t);
  const worker = invite('worker', 'device');
  const state = () => act({ action: 'state', projectId }).project;
  const { id } = act({
    action: 'delegate', roomId, tasks: [{ title: 'Inspect device', body: 'status', agent: 'worker', mode: 'device' }],
  }).tasks[0];
  worker({ action: 'heartbeat', device: 'Mac mini', status: 'idle', model: 'model-config', modelSource: 'configured' });
  assert.equal(state().agents[0].modelSource, 'configured');
  act({ action: 'decide', taskId: id, decision: 'approve' });
  const { task } = worker({ action: 'claim', modes: ['device'] });
  worker({ action: 'heartbeat', device: 'Mac mini', status: 'working', taskId: id, claim: task.claim });
  assert.equal(state().agents[0].model, null);
  assert.equal(state().agents[0].status, 'working');
  advance(46_000);
  assert.equal(state().agents[0].online, false);
  assert.equal(state().tasks[0].status, 'running');
  advance(45_000);
  assert.equal(state().tasks[0].status, 'interrupted');
  assert.throws(() => worker({ action: 'finish', taskId: id, claim: task.claim, ok: true, result: 'Late' }), { status: 409 });
  assert.equal(worker({ action: 'claim', modes: ['device'] }).task, null);
});

test('authenticated HTTP writes survive reopening SQLite', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fax-store-'));
  const file = join(directory, 'workspace.sqlite');
  const secret = token();
  const store = new Store(file, secret);
  const server = createFaxServer(store);
  t.after(async () => {
    if (server.listening) {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
    store.db.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const { projectId, roomId } = store.execute(store.authenticate(secret), { action: 'create_project', name: 'Persistent project' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api`;
  const call = (payload, authorization) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorization && { Authorization: `Bearer ${secret}` }) },
    body: JSON.stringify(payload),
  });
  const refused = await call({ action: 'state' }, false);
  assert.equal(refused.status, 401);
  await refused.json();
  const posted = await call({ action: 'post', body: 'Saved over HTTP', roomId }, true);
  assert.equal(posted.status, 200);
  await posted.json();
  const reopened = new Store(file, secret);
  try {
    const state = reopened.execute(reopened.authenticate(secret), { action: 'state', projectId });
    assert.equal(state.messages.at(-1).body, 'Saved over HTTP');
  } finally {
    reopened.db.close();
  }
});

test('two workers can run sibling tasks at once and cannot recurse past the depth limit', t => {
  const { act, invite, projectId, roomId } = setup(t);
  const lead = invite('lead', 'plan');
  const first = invite('first', 'plan');
  const second = invite('second', 'plan');
  const assignment = (agent, title) => ({ title, body: title, agent, mode: 'plan' });
  act({ action: 'delegate', roomId, tasks: [assignment('lead', 'Coordinate')] });
  const { task: root } = lead({ action: 'claim', modes: ['plan'] });
  const split = (worker, parent, tasks) => worker({
    action: 'delegate', parentTaskId: parent.id, roomId: parent.roomId, claim: parent.claim, tasks,
  });
  const siblings = split(lead, root, [assignment('first', 'First route'), assignment('second', 'Second route')]).tasks;
  const { task: a } = first({ action: 'claim', modes: ['plan'] });
  const { task: b } = second({ action: 'claim', modes: ['plan'] });
  assert.deepEqual([a.id, b.id], siblings.map(task => task.id));
  const [grandchild] = split(first, a, [assignment('second', 'Verify evidence')]).tasks;
  second({ action: 'finish', taskId: b.id, claim: b.claim, ok: true, result: 'Second report' });
  const { task: leaf } = second({ action: 'claim', modes: ['plan'] });
  assert.equal(leaf.id, grandchild.id);
  assert.throws(() => split(second, leaf, [assignment('first', 'Too deep')]), { status: 409 });
  first({ action: 'finish', taskId: a.id, claim: a.claim, ok: true, result: 'First report' });
  const state = act({ action: 'state', projectId, roomId: root.roomId });
  assert.ok(state.messages.some(message => message.body.includes('First report')));
  assert.ok(state.messages.some(message => message.body.includes('Second report')));
});

test('a replacement device never inherits runtime model metadata', t => {
  const { act, invite, projectId, advance } = setup(t);
  const worker = invite('worker', 'plan');
  const model = () => act({ action: 'state', projectId }).project.agents[0].model;
  const report = { model: 'observed-model', modelSource: 'runtime' };
  worker({ action: 'heartbeat', device: 'Mac A', status: 'idle', ...report });
  worker({ action: 'heartbeat', device: 'Mac A', status: 'idle' });
  assert.equal(model(), 'observed-model');
  worker({ action: 'heartbeat', device: 'Mac B', status: 'idle' });
  assert.equal(model(), null);
  worker({ action: 'heartbeat', device: 'Mac B', status: 'idle', ...report });
  advance(46_000);
  worker({ action: 'heartbeat', device: 'Mac B', status: 'idle' });
  assert.equal(model(), null);
});

test('older actionable tasks stay visible and missing coding diffs cannot be accepted', t => {
  const { act, invite, projectId, roomId } = setup(t);
  const coder = invite('coder', 'code');
  const delegate = title => act({
    action: 'delegate', roomId, tasks: [{ title, body: title, mode: 'code', agent: 'coder' }],
  }).tasks[0];
  const old = delegate('Oldest coding task');
  for (let i = 0; i < 101; i++) delegate(`New task ${i}`);
  const state = target => act({ action: 'state', projectId, roomId: target });
  assert.ok(state(roomId).project.tasks.some(task => task.id === old.id));
  act({ action: 'decide', taskId: old.id, decision: 'approve' });
  const { task } = coder({ action: 'claim', modes: ['code'] });
  coder({ action: 'finish', taskId: old.id, claim: task.claim, ok: true, result: 'Patch unavailable' });
  assert.throws(() => act({ action: 'decide', taskId: old.id, decision: 'accept' }), { status: 409 });
  act({ action: 'decide', taskId: old.id, decision: 'reject' });
  assert.ok(state(old.roomId).project.tasks.some(task => task.id === old.id));
});
