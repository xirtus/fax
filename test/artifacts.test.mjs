import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { ArtifactError, ArtifactStore } from '../artifacts.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = value => Readable.from([Buffer.from(value)]);
const upload = (name, data, projectId = 'one') => ({ projectId, name, size: Buffer.byteLength(data), sha256: sha256(data) });
const alice = { username: 'alice', access: new Set(['one']) };
const bob = { username: 'bob', access: new Set(['two']) };
const charlie = { username: 'charlie', access: new Set(['one']) };
const status = expected => error => error instanceof ArtifactError && error.status === expected;

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'fax-artifacts-'));
  let store;
  function reopen() {
    store?.close();
    store = new ArtifactStore(directory, {
      authorize(me, project) {
        if (!me.access.has(project)) throw new ArtifactError(404, 'Project is unavailable.');
      },
      ...options,
    });
    return store;
  }
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, store: reopen(), reopen };
}

async function readDownload(download) {
  const output = [];
  for await (const chunk of download.stream) output.push(chunk);
  return Buffer.concat(output).toString();
}

test('resumes committed chunks after restart and discards an unpublished tail', async t => {
  const { directory, store, reopen } = fixture(t, { maxChunk: 4 });
  const pending = store.begin(alice, upload('example.bin', 'abcdefgh'));
  assert.equal(pending.offset, 0);
  assert.deepEqual(store.list(alice, 'one'), []);
  assert.throws(() => store.open(alice, pending.id), status(404));
  assert.equal((await store.append(alice, pending.id, 0, bytes('abcd'), 4)).offset, 4);
  appendFileSync(join(directory, 'uploads', pending.id), 'stale');
  const restarted = reopen();
  assert.equal(restarted.status(alice, pending.id).offset, 4);
  await assert.rejects(restarted.append(alice, pending.id, 0, bytes('efgh')), error =>
    status(409)(error) && error.headers['Upload-Offset'] === '4');
  await restarted.append(alice, pending.id, 4, bytes('efgh'));
  const complete = await restarted.complete(alice, pending.id);
  assert.equal(complete.complete, true);
  assert.equal(complete.offset, 8);
  assert.equal(complete.uploadedBy, 'alice');
  assert.equal(await readDownload(restarted.open(alice, complete.id)), 'abcdefgh');
  assert.deepEqual(restarted.list(alice, 'one'), [complete]);
  assert.deepEqual(await restarted.complete(alice, pending.id), complete);
  assert.deepEqual(readdirSync(join(directory, 'uploads')), []);
});

test('limits raw chunks and resumes after a busy or interrupted append', async t => {
  const { store } = fixture(t, { maxChunk: 4 });
  const { id } = store.begin(alice, upload('trace.log', '123456'));
  await assert.rejects(store.append(alice, id, 0, bytes('12345'), 5), status(413));
  const live = new PassThrough();
  const appending = store.append(alice, id, 0, live, 4);
  await assert.rejects(store.append(alice, id, 0, bytes('1234')), status(409));
  live.end(Buffer.from('1234'));
  await appending;
  const broken = Readable.from((async function* () {
    yield Buffer.from('5');
    throw new Error('connection closed');
  })());
  await assert.rejects(store.append(alice, id, 4, broken), /connection closed/);
  assert.equal(store.status(alice, id).offset, 4);
  await assert.rejects(store.append(alice, id, 4, bytes('5'), 2), status(400));
  await assert.rejects(store.append(alice, id, 4, bytes('567')), status(413));
  assert.equal(store.status(alice, id).offset, 4);
  await store.append(alice, id, 4, bytes('56'), 2);
  const complete = await store.complete(alice, id);
  assert.equal(await readDownload(store.open(alice, complete.id)), '123456');
});

test('verifies SHA-256 and deduplicates blobs without exposing project metadata', async t => {
  const { directory, store } = fixture(t);
  const first = store.begin(alice, upload('source.txt', 'expected'));
  assert.throws(() => store.status(charlie, first.id), status(404));
  assert.throws(() => store.status(bob, first.id), status(404));
  assert.throws(() => store.list(bob, 'one'), status(404));
  await assert.rejects(store.append(bob, first.id, 0, bytes('expected')), status(404));
  await store.append(alice, first.id, 0, bytes('wrong---'));
  await assert.rejects(store.complete(alice, first.id), error => status(422)(error) && error.headers['Upload-Offset'] === '0');
  assert.equal(store.status(alice, first.id).offset, 0);
  assert.deepEqual(readdirSync(join(directory, 'content')), []);
  await store.append(alice, first.id, 0, bytes('expected'));
  await store.complete(alice, first.id);
  assert.equal(await readDownload(store.open(charlie, first.id)), 'expected');
  assert.throws(() => store.open(bob, first.id), status(404));

  const second = store.begin(bob, upload('mirror.txt', 'expected', 'two'));
  await store.append(bob, second.id, 0, bytes('expected'));
  await store.complete(bob, second.id);
  assert.deepEqual(readdirSync(join(directory, 'content')), [first.sha256]);
  assert.equal(store.list(bob, 'two')[0].name, 'mirror.txt');
  assert.equal(store.list(alice, 'one')[0].name, 'source.txt');
  assert.throws(() => store.open(alice, second.id), status(404));
});

test('serves byte ranges and rejects malformed or unsatisfiable ranges', async t => {
  const { store } = fixture(t);
  const { id } = store.begin(alice, upload('Démo @ local.txt', '0123456789'));
  await store.append(alice, id, 0, bytes('0123456789'));
  await store.complete(alice, id);

  for (const [requested, contentRange, expected] of [
    ['bytes=2-4', 'bytes 2-4/10', '234'],
    ['bytes=9-300', 'bytes 9-9/10', '9'],
    ['bytes=7-', 'bytes 7-9/10', '789'],
    ['bytes=-4', 'bytes 6-9/10', '6789'],
    ['bytes=-20', 'bytes 0-9/10', '0123456789'],
  ]) {
    const response = store.open(alice, id, requested);
    assert.equal(response.status, 206);
    assert.equal(response.headers['Content-Range'], contentRange);
    assert.equal(response.headers['Content-Length'], String(expected.length));
    assert.match(response.headers['Content-Disposition'], /filename\*=UTF-8''D%C3%A9mo%20%40/);
    assert.equal(await readDownload(response), expected);
  }
  for (const range of ['bytes=10-', 'bytes=3-2', 'bytes=-0', 'bytes=0-1,4-5', 'octets=0-2', 'bytes=9007199254740994-']) {
    assert.throws(() => store.open(alice, id, range), error =>
      status(416)(error) && error.headers['Content-Range'] === 'bytes */10');
  }
});

test('validates metadata and supports empty files', async t => {
  const { store } = fixture(t, { maxSize: 8 });
  for (const invalid of ['../secret', 'folder\\secret', '.', '..', 'bad\r\nname', '\uD800', '', undefined]) {
    assert.throws(() => store.begin(alice, upload(invalid, 'a')), status(400));
  }
  assert.throws(() => store.begin(alice, upload('large', 'ninechars')), status(400));
  assert.throws(() => store.begin(alice, { ...upload('bad', ''), sha256: '../../../secret' }), status(400));
  assert.throws(() => store.status(alice, '../../store.mjs'), status(404));
  const empty = store.begin(alice, upload('empty', ''));
  await store.complete(alice, empty.id);
  const response = store.open(alice, empty.id);
  assert.equal(response.headers['Content-Length'], '0');
  assert.equal(await readDownload(response), '');
  assert.throws(() => store.open(alice, empty.id, 'bytes=0-'), status(416));
});
