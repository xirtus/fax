import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { signImage } from '../fax-sign-image.mjs'

const exec = promisify(execFile)
const id = value => `${value.repeat(8)}-0000-4000-8000-000000000000`

async function fixture(t, { badBytes = false, moves = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fax-sign-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const options = {
    projectId: id('1'), runId: id('2'), version: '19', output: join(dir, 'release'),
    signer: join(dir, 'signer'), privateKey: join(dir, 'local-key'), publicKey: join(dir, 'trusted-public-key'),
  }
  await Promise.all([options.signer, options.privateKey, options.publicKey].map(path => writeFile(path, 'fixture')))
  const bytes = Buffer.alloc(512, 1)
  const bootImage = id('3')
  const receipt = id('4')
  const entries = [{ repo: 'owner/sexos', ref: 'refs/pull/1/head', head: 'f'.repeat(40) }]
  const run = {
    id: options.runId, status: 'passed', currentProof: true, digest: 'a'.repeat(64),
    manifest: { baseHead: 'e'.repeat(40), entries }, artifacts: { bootImage, receipt },
  }
  const image = { name: 'sexos-boot.img', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  let lookups = 0
  const client = {
    async api(request) {
      assert.deepEqual(request, { action: 'operations', op: 'image_run', projectId: options.projectId, id: options.runId })
      return { run: { ...run, currentProof: !(moves && ++lookups === 2) } }
    },
    async request(url) {
      if (url.endsWith(receipt)) return Response.json({
        id: run.id, digest: run.digest, baseHead: run.manifest.baseHead, entries,
        checks: { 'boot-image': true }, image,
      })
      assert.equal(url, `/artifacts/${bootImage}`)
      return new Response(badBytes ? Buffer.alloc(512, 2) : bytes)
    },
  }
  return { client, options, run, bytes }
}

test('signs only the verified image with the caller’s local tool and key', async t => {
  const { client, options, run, bytes } = await fixture(t)
  const calls = []
  const result = await signImage(client, { ...options, invoke: async (bin, args) => {
    assert.equal(bin, options.signer)
    calls.push(args[0])
    if (args[0] === 'sign') {
      assert.equal(args[1], options.privateKey)
      assert.equal(args[2], options.version)
      assert.deepEqual(await readFile(args[3]), bytes)
      await writeFile(join(args[4], 'sexos-update.sig'), 'test proof')
    } else {
      assert.equal(args[1], options.publicKey)
      assert.equal(await readFile(join(args[2], 'sexos-update.sig'), 'utf8'), 'test proof')
    }
  } })
  assert.deepEqual(calls, ['sign', 'verify'])
  assert.equal(result.digest, run.digest)
  const local = await readFile(join(options.output, 'fax-release.json'), 'utf8')
  assert.deepEqual(JSON.parse(local), result)
  assert.ok(!local.includes(options.privateKey))
  await assert.rejects(signImage(client, options), /new release output directory/)
})

test('rejects tampered artifact bytes and a head move during signing', async t => {
  const damaged = await fixture(t, { badBytes: true })
  await assert.rejects(signImage(damaged.client, { ...damaged.options, invoke: async () => assert.fail('called signer') }),
    /failed its receipt check/)
  await assert.rejects(stat(damaged.options.output), { code: 'ENOENT' })
  const moved = await fixture(t, { moves: true })
  await assert.rejects(signImage(moved.client, { ...moved.options, invoke: async () => {} }), /current passing proof/)
  await assert.rejects(stat(moved.options.output), { code: 'ENOENT' })
})

test('the real SexOS release tool verifies the Fax package with a disposable key', {
  skip: !process.env.FAX_TEST_SEXOS_RELEASE,
}, async t => {
  const { client, options } = await fixture(t)
  const signer = process.env.FAX_TEST_SEXOS_RELEASE
  const keyDirectory = await mkdtemp(join(tmpdir(), 'fax-ephemeral-release-key-'))
  t.after(() => rm(keyDirectory, { recursive: true, force: true }))
  await exec(signer, ['keygen', keyDirectory])
  const publicKey = join(keyDirectory, 'release.pub')
  await signImage(client, { ...options, signer, privateKey: join(keyDirectory, 'release.key'), publicKey })
  const { stdout } = await exec(signer, ['verify', publicKey, options.output])
  assert.match(stdout, /good: version 19/)
})
