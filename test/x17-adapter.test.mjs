import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { faxClient } from '../client.mjs';
import { claimX17, runX17 } from '../fax-x17.mjs';
import { createFaxServer } from '../server.mjs';
import { Store, token } from '../store.mjs';
import { uploadFile } from '../upload-file.mjs';

const testKey = 'x'.repeat(43);

const fakeBridge = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const path = name => fileURLToPath(new URL(name, import.meta.url));
const callsFile = path('calls.jsonl');
const reservationFile = path('reservation.txt');
const [command, method, params, ...options] = process.argv.slice(2);
const caller = options.at(-1);
const keyed = process.env.TETHER_FAX_LEASE_KEY === 'x'.repeat(43);
const reservation = readFileSync(reservationFile, 'utf8');
const prior = readFileSync(callsFile, 'utf8').trim().split('\\n').filter(Boolean).map(line => JSON.parse(line));
appendFileSync(callsFile, JSON.stringify({command, method, params:JSON.parse(params), options, keyed, leaked:Object.keys(process.env).some(key => key.startsWith('FAX_'))}) + '\\n');
const state = JSON.parse(readFileSync(path('fixture.json'), 'utf8'));
const statusCount = prior.filter(call => call.method === 'status').length;
const reply = result => console.log(JSON.stringify({id:1,ok:true,result}));
const reject = code => console.log(JSON.stringify({id:1,ok:false,error:{code}}));
if (method === 'status') {
  const status = state.statuses?.[statusCount] ?? state.status ?? {};
  reply({connected:true,kill_switch:false,active_lease:'',capability:'Full Control',
    fax_guarded:true,fax_reservation:reservation,fax_session:'fixture-session-1',...status});
} else if (method === 'fax_reserve') {
  if (!keyed || state.rejectReserve) reject('fax_auth_required');
  else if (reservation && reservation !== caller) reject('fax_reservation_busy');
  else {
    writeFileSync(reservationFile, caller);
    reply({caller});
  }
} else if (method === 'fax_release') {
  if (!keyed || reservation !== caller) process.exit(1);
  writeFileSync(reservationFile, '');
  reply({released:true});
} else {
  if (state.delay) await new Promise(done => setTimeout(done, state.delay));
  if (state.fail === method) process.exit(1);
  reply(state.result ?? {hostname:'x17 fixture'});
}
`;

async function setup(t, { bridge = {}, second = false, now = Date.now } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fax-x17-adapter-'));
  const adminToken = token();
  const store = new Store(':memory:', adminToken, { now, artifactPath:join(dir, 'artifacts') });
  const server = createFaxServer(store);
  t.after(async () => {
    await new Promise((done, reject) => {
      server.close(error => error ? reject(error) : done());
      server.closeAllConnections();
    });
    store.artifacts.close();
    store.db.close();
    await rm(dir, { recursive:true, force:true, maxRetries:5 });
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const { port } = server.address();
  const clientEnv = { FAX_URL:`http://127.0.0.1:${port}`, FAX_TOKEN:adminToken };
  const operator = faxClient(clientEnv);
  const { projectId } = await operator.api({ action:'create_project', name:'x17 fixture' });
  const op = (operation, fields = {}) => operator.api({ action:'operations', op:operation, projectId, ...fields });
  const queue = (owner, purpose) => owner.api({
    action:'operations', op:'x17_request', projectId, purpose, buildId:'fixture-build', durationMinutes:5,
  });
  const { id } = await queue(operator, 'Test fixture');
  const { lease } = await claimX17(operator, projectId);
  let next;
  if (second) {
    const { token: agentToken } = await operator.api({ action:'register', username:'second', name:'Second' });
    await operator.api({ action:'role', projectId, username:'second', role:'device' });
    await op('x17_grant', { username:'second', allowed:true });
    next = faxClient({ ...clientEnv, FAX_TOKEN:agentToken });
    await queue(next, 'Next fixture');
  }
  const bridgePath = join(dir, 'bridge.mjs');
  const callsPath = join(dir, 'calls.jsonl');
  const fixturePath = join(dir, 'fixture.json');
  await writeFile(bridgePath, fakeBridge);
  await writeFile(callsPath, '');
  await writeFile(join(dir, 'reservation.txt'), '');
  await writeFile(fixturePath, JSON.stringify(bridge));
  const env = { ...process.env, ...clientEnv, FAX_TETHER_BIN:bridgePath, FAX_X17_CLAIM:lease.claim, FAX_TETHER_LEASE_KEY:testKey };
  return {
    dir, operator, next, projectId, id,
    calls: async () => (await readFile(callsPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)),
    setBridge: state => writeFile(fixturePath, JSON.stringify(state)),
    state: async () => {
      const { x17 } = await op('state');
      return x17.requests.find(request => request.id === id);
    },
    op,
    run: (command, args = [], additional = {}, client = operator) =>
      runX17(client, { projectId, id, command, args, env, ...additional }),
  };
}

test('requires the active Fax claim, refuses arbitrary operations and releases after a healthy Tether check', async t => {
  const fax = await setup(t, { bridge:{ status:{ fax_guarded:false } } });
  await assert.rejects(fax.run('exec', ['format']), /allowed x17 operation/);
  await assert.rejects(fax.run('restart', ['restart; format']), /exact arguments/);
  await assert.rejects(fax.run('sysinfo', [], { env: {
    FAX_TETHER_BIN:join(fax.dir, 'bridge.mjs'), FAX_X17_CLAIM:'a'.repeat(43),
  } }), /Fax HTTP 409/);
  assert.deepEqual(await fax.calls(), []);

  assert.deepEqual(await fax.run('sysinfo'), { hostname:'x17 fixture' });
  assert.deepEqual(await fax.run('release', ['Hands off confirmed']), { status:'released' });
  assert.equal((await fax.state()).note, 'Hands off confirmed');
  const calls = await fax.calls();
  assert.deepEqual(calls.map(call => call.method), ['status','sysinfo','status']);
  for (const call of calls) {
    assert.equal(call.command, 'call');
    assert.deepEqual(call.params, {});
    assert.deepEqual(call.options.slice(0, 3), ['--control-port', '7179', '--caller']);
    assert.match(call.options[3], /^fax-[0-9a-f]{20}$/);
    assert.equal(call.leaked, false);
    assert.equal(call.keyed, false);
  }
});

test('preflight respects Tether kill switch, capability and hardware ownership', async t => {
  const fax = await setup(t, { bridge:{ status:{ kill_switch:true } } });
  await assert.rejects(fax.run('sysinfo'), /kill switch/);
  await fax.setBridge({ status:{ active_lease:'operator:hotswap' } });
  await assert.rejects(fax.run('screenshot'), /hardware lease holder/);
  await fax.setBridge({ status:{ capability:'Observe' } });
  await assert.rejects(fax.run('restart'), /must permit Full Control/);
  assert.deepEqual((await fax.calls()).map(call => call.method), ['status','status','status']);
  assert.equal((await fax.state()).status, 'active');
});

test('a requested restart freezes the queue until operator reconciliation', async t => {
  const fax = await setup(t, { bridge:{ result:{ code:0, output:'restart queued' } }, second:true });
  assert.deepEqual(await fax.run('restart'), {
    result:{ code:0, output:'restart queued' }, reconciliationRequired:true,
  });
  assert.equal((await fax.state()).status, 'reconcile');
  assert.deepEqual(await claimX17(fax.next, fax.projectId), { lease:null });
  const [, reserve, restart] = await fax.calls();
  assert.equal(reserve.method, 'fax_reserve');
  assert.equal(reserve.keyed, true);
  assert.equal(restart.keyed, true);
  assert.equal(restart.method, 'console');
  assert.deepEqual(restart.params, { line:'restart', timeout_ms:30_000 });
  await fax.op('x17_reconcile', { id:fax.id, note:'Fixture device returned and Tether is clear.' });
  assert.ok((await claimX17(fax.next, fax.projectId)).lease);
});

test('signed OTA uses fixed release inputs and interruption blocks unsafe handoff', async t => {
  const fax = await setup(t, { bridge:{ result:{ state:'refused', report:'unverified index' } } });
  await assert.rejects(fax.run('ota_push', [fax.dir]), /sexos-update\.txt/);
  assert.deepEqual(await fax.calls(), []);
  await Promise.all(['sexos-update.txt','sexos-update.sig','sexos-boot.img'].map(name =>
    writeFile(join(fax.dir, name), 'synthetic release fixture')));
  await assert.rejects(fax.run('ota_push', [fax.dir]), /verified OTA result.*reconciliation/);
  const calls = await fax.calls();
  assert.deepEqual(calls.map(call => call.method), ['status','fax_reserve','ota_push']);
  assert.equal(calls[2].params.apply, true);
  assert.match(calls[2].params.dir, /fax-x17-adapter-/);
  assert.equal((await fax.state()).status, 'reconcile');
});

test('a post-mutation disconnect records reconciliation while keeping the allowed ELF arguments', async t => {
  const fax = await setup(t, { bridge:{
    statuses:[{}, { connected:false }], result:{ server:'sexdisplay', pd:1, bytes:4 },
  } });
  const elf = join(fax.dir, 'fixture.elf');
  await writeFile(elf, Buffer.from([0x7f,0x45,0x4c,0x46]));
  await assert.rejects(fax.run('hotswap', ['sexdisplay', elf]), /disconnected.*reconciliation/);
  const calls = await fax.calls();
  assert.deepEqual(calls.map(call => call.method), ['status','fax_reserve','hotswap','status']);
  assert.equal(calls[2].params.server, 'sexdisplay');
  assert.match(calls[2].params.local_path, /fixture\.elf$/);
  assert.equal((await fax.state()).status, 'reconcile');
});

test('renews while a bridge process runs and blocks concurrent local use of a claim', async t => {
  const fax = await setup(t, { bridge:{ delay:220 } });
  const counted = {
    ...fax.operator,
    request: (...args) => {
      if (JSON.parse(args[1].body).op === 'x17_renew') renewals++;
      return fax.operator.request(...args);
    },
  };
  let renewals = 0;
  const working = fax.run('sysinfo', [], { renewalMs:25 }, counted);
  for (let attempt = 0; attempt < 80; attempt++) {
    if ((await fax.calls()).some(call => call.method === 'sysinfo')) break;
    await pause(5);
  }
  await assert.rejects(fax.run('status'), /Another local adapter call/);
  assert.deepEqual(await working, { hostname:'x17 fixture' });
  assert.ok(renewals >= 4, `observed ${renewals} renewal requests`);
});

test('monitors Tether during a long mutation and freezes on disconnect before the bridge returns', async t => {
  const fax = await setup(t, { bridge:{
    statuses:[{}, { connected:false }], delay:3_000,
    result:{ server:'sexdisplay', pd:1, bytes:4 },
  } });
  const elf = join(fax.dir, 'fixture.elf');
  await writeFile(elf, Buffer.from([0x7f,0x45,0x4c,0x46]));
  const began = performance.now();
  await assert.rejects(fax.run('hotswap', ['sexdisplay', elf], { renewalMs:80 }), /disconnected.*reconciliation/);
  assert.ok(performance.now() - began < 2_800, 'monitor interrupted the in-flight bridge call');
  assert.equal((await fax.state()).status, 'reconcile');
});

test('requires guarded Tether mutations and releases a matching reservation before ending the Fax window', async t => {
  const fax = await setup(t, { bridge:{ status:{ fax_guarded:false }, result:{ server:'sexdisplay', pd:1, bytes:4 } } });
  const elf = join(fax.dir, 'fixture.elf');
  await writeFile(elf, Buffer.from([0x7f,0x45,0x4c,0x46]));
  await assert.rejects(fax.run('hotswap', ['sexdisplay', elf]), /require a guarded Tether bridge/);
  assert.deepEqual((await fax.calls()).map(call => call.method), ['status']);
  await fax.setBridge({ rejectReserve:true });
  await assert.rejects(fax.run('hotswap', ['sexdisplay', elf]), /fax_auth_required/);
  assert.equal((await fax.state()).status, 'active');
  assert.equal((await fax.calls()).some(call => call.method === 'hotswap'), false);
  await fax.setBridge({ result:{ server:'sexdisplay', pd:1, bytes:4 } });
  await fax.run('hotswap', ['sexdisplay', elf]);
  const status = await fax.run('status');
  assert.match(status.fax_reservation, /^fax-[0-9a-f]{20}$/);
  await fax.run('release');
  const calls = await fax.calls();
  assert.equal(calls.at(-1).method, 'fax_release');
  assert.equal(calls.at(-1).keyed, true);
  assert.ok(calls.filter(call => call.method === 'status').every(call => !call.keyed));
  assert.equal((await fax.state()).status, 'released');
});

test('hold renews the reservation between device calls and stops without a reconciliation', async t => {
  const fax = await setup(t, { bridge:{ result:{ server:'sexdisplay', pd:1, bytes:4 } } });
  const elf = join(fax.dir, 'fixture.elf');
  await writeFile(elf, Buffer.from([0x7f,0x45,0x4c,0x46]));
  const stop = new AbortController();
  const holding = fax.run('hold', [], { signal:stop.signal, renewalMs:80 });
  t.after(async () => { stop.abort(); await holding.catch(() => {}); });
  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      if ((await fax.calls()).filter(call => call.method === 'fax_reserve').length >= 2) break;
      await pause(10);
    }
    assert.ok((await fax.calls()).filter(call => call.method === 'fax_reserve').length >= 2);
    await assert.rejects(fax.run('release'), /Stop the x17 hold command/);
    assert.equal((await fax.run('hotswap', ['sexdisplay', elf])).bytes, 4);
  } finally {
    stop.abort();
  }
  assert.deepEqual(await holding, { status:'hold_stopped' });
  assert.equal((await fax.state()).status, 'active');
  await fax.run('release');
  assert.equal((await fax.state()).status, 'released');
});

test('a replacement bridge session cannot release a window as a routine handoff', async t => {
  const fax = await setup(t, { bridge:{ result:{ server:'sexdisplay', pd:1, bytes:4 } } });
  const elf = join(fax.dir, 'fixture.elf');
  await writeFile(elf, Buffer.from([0x7f,0x45,0x4c,0x46]));
  await fax.run('hotswap', ['sexdisplay', elf]);
  await fax.setBridge({ status:{ fax_session:'fixture-session-2', fax_reservation:'' } });
  await assert.rejects(fax.run('release'), /session changed.*reconciliation/);
  assert.equal((await fax.state()).status, 'reconcile');
  assert.equal((await fax.calls()).some(call => call.method === 'fax_release'), false);
});

test('OTA for an image run requires the matching lease, unchanged proof and verified image bytes', async t => {
  const fax = await setup(t, { bridge:{ result:{ state:'written' } } });
  const source = { repo:'owner/sexos', ref:'refs/pull/1/head', head:'e'.repeat(40) };
  await fax.op('image_head', source);
  const { id:runId, digest } = await fax.op('image_enqueue', {
    title:'Pinned x17 fixture', baseHead:'d'.repeat(40), entries:[{ ...source, checks:['boot-image'] }],
  });
  const { run } = await fax.op('image_claim');
  const release = join(fax.dir, 'release');
  await mkdir(release);
  const image = Buffer.alloc(512, 1);
  const sha256 = createHash('sha256').update(image).digest('hex');
  const imagePath = join(release, 'sexos-boot.img');
  const receipt = { projectId:fax.projectId, runId, digest, version:'19', image:{ sha256, size:image.length } };
  const files = {
    'receipt.json': JSON.stringify(receipt),
    'build.log': 'fixture build',
    'sexos-boot.img': image,
    'fax-release.json': JSON.stringify(receipt),
    'sexos-update.txt': ['version=19', 'image=sexos-boot.img', 'bytes=512', 'sha256=' + sha256].join('\n'),
    'sexos-update.sig': 'fixture signature',
  };
  await Promise.all(Object.entries(files).map(([name, data]) => writeFile(join(release, name), data)));
  const artifacts = {};
  for (const [key, name] of Object.entries({ receipt:'receipt.json', log:'build.log', bootImage:'sexos-boot.img' })) {
    artifacts[key] = (await uploadFile(fax.operator, fax.projectId, join(release, name))).id;
  }
  await fax.op('image_finish', {
    id:runId, claim:run.claim, digest, artifacts, results:[{ ...source, checks:[{ name:'boot-image', passed:true }] }],
  });

  const mutations = async () => (await fax.calls()).filter(call => call.method === 'ota_push');
  await assert.rejects(fax.run('ota_run', [runId, release]), /different image run/);
  assert.deepEqual(await mutations(), []);
  await fax.run('release');
  const { id } = await fax.op('x17_request', { purpose:'Verify pinned run', buildId:runId, durationMinutes:5 });
  const { lease } = await claimX17(fax.operator, fax.projectId);
  const forLease = (command, args) => fax.run(command, args, {
    id, env:{ ...process.env, FAX_TETHER_BIN:join(fax.dir, 'bridge.mjs'), FAX_X17_CLAIM:lease.claim, FAX_TETHER_LEASE_KEY:testKey },
  });

  const apply = () => forLease('ota_run', [runId, release]);
  const verifyBoot = () => forLease('boot_run', [runId]);
  await assert.rejects(forLease('ota_push', [release]), /Use ota_run/);
  assert.deepEqual(await mutations(), []);
  await writeFile(imagePath, Buffer.alloc(image.length, 2));
  await assert.rejects(apply(), /failed its Fax digest check/);
  assert.deepEqual(await mutations(), []);
  await writeFile(imagePath, image);
  await writeFile(join(release, 'sexos-update.txt'), 'version=20');
  await assert.rejects(apply(), /signed index does not name the pinned image/);
  assert.deepEqual(await mutations(), []);
  await writeFile(join(release, 'sexos-update.txt'), files['sexos-update.txt']);
  assert.deepEqual(await apply(), { state:'written' });
  const [ota] = await mutations();
  assert.notEqual(ota.params.dir, release);
  await assert.rejects(stat(ota.params.dir), { code:'ENOENT' });

  await assert.rejects(verifyBoot(), /did not report the running boot image/);
  await fax.setBridge({ result:{ boot_image:{ state:'ready', sha256:'f'.repeat(64), bytes:image.length } } });
  await assert.rejects(verifyBoot(), /running a different boot image/);
  assert.equal((await fax.op('image_run', { id:runId })).run.x17Boot, null);
  await fax.setBridge({ result:{ boot_image:{ state:'ready', sha256, bytes:image.length } } });
  const { boot } = await verifyBoot();
  assert.equal(boot.leaseId, id);
  assert.equal(boot.sha256, sha256);
  assert.deepEqual((await fax.op('image_run', { id:runId })).run.x17Boot, boot);
  assert.deepEqual((await fax.calls()).findLast(call => call.method === 'sysinfo').params, { boot_proof:true });
  assert.deepEqual(await verifyBoot(), { boot });

  const log = (action, fields) => fax.operator.api({ action, projectId:fax.projectId, ...fields });
  const { id:streamId } = await log('log_create', { label:'x17 serial', source:'Fixture capture' });
  await log('log_append', { id:streamId, offset:0, records:['Previous boot', 'Pinned image started', 'New boot completed'] });
  const link = fields => fax.op('x17_log', { id, claim:lease.claim, streamId, from:1, end:3, ...fields });
  await assert.rejects(link({ claim:'a'.repeat(43) }), /claim is no longer active/);
  await assert.rejects(link({ end:4 }), /range of captured log records/);
  const { projectId:otherProject } = await fax.operator.api({ action:'create_project', name:'Other evidence' });
  const { id:otherStream } = await log('log_create', { projectId:otherProject, label:'Other', source:'Fixture capture' });
  await assert.rejects(link({ streamId:otherStream }), /unavailable for this project/);
  assert.equal((await link()).existing, false);
  assert.equal((await link()).existing, true);
  const { run: withLog } = await fax.op('image_run', { id:runId });
  assert.deepEqual(withLog.x17Logs, [{ leaseId:id, owner:'operator', streamId, label:'x17 serial', from:1, end:3 }]);

  await fax.op('image_head', { ...source, expectedHead:source.head, head:'f'.repeat(40) });
  await assert.rejects(apply(), /current passing proof/);
  assert.equal((await mutations()).length, 1);
  await assert.rejects(verifyBoot(), /current passing proof/);
  assert.deepEqual((await fax.op('image_run', { id:runId })).run.x17Boot, boot);
});
