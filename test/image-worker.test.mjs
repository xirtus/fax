import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createFaxServer } from '../server.mjs'
import { Store, token as makeToken } from '../store.mjs'

const exec = promisify(execFile)
const worker = fileURLToPath(new URL('../scripts/image-worker.mjs', import.meta.url))

test('image worker checks out exact heads and refuses stale proof or a ref moved outside the hub', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fax-image-test-'))
  let store
  let server
  t.after(async () => {
    if (server?.listening) {
      await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })
    }
    store?.artifacts?.close()
    store?.db.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const checkout = join(root, 'checkout')
  const mirror = join(root, 'mirror.git')
  await mkdir(checkout)
  const git = (args, cwd = checkout) => exec('git', args, { cwd }).then(({ stdout }) => stdout.trim())
  const commit = async title => {
    await git(['add', '.'])
    await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', title])
    return git(['rev-parse', 'HEAD'])
  }
  await git(['init', '-qb', 'main'])
  await writeFile(join(checkout, 'fixture.txt'), 'base')
  const baseHead = await commit('base')
  await git(['switch', '-qc', 'candidate'])
  await writeFile(join(checkout, 'fixture.txt'), 'candidate')
  const head = await commit('candidate')
  await git(['clone', '-q', '--bare', checkout, mirror], root)

  const evidence = join(root, 'evidence')
  await mkdir(evidence)
  const admin = makeToken()
  store = new Store(':memory:', admin, { artifactPath: join(root, 'artifacts') })
  server = createFaxServer(store)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  async function call(action, fields) {
    const response = await fetch(`${base}/api`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
      body: JSON.stringify({ action, ...fields }),
    })
    const body = await response.json()
    assert.equal(response.status, 200, JSON.stringify(body))
    return body
  }
  const { projectId } = await call('create_project', { name: 'Image fixture' })
  const agent = await call('register', { username: 'image-worker', name: 'Image worker' })
  await call('role', { projectId, username: 'image-worker', role: 'code' })
  const repo = 'fixture/source'
  const ref = 'refs/heads/candidate'
  const baseSource = { repo, ref: 'refs/heads/main' }
  const operations = (op, fields) => call('operations', { op, projectId, ...fields })
  await operations('image_head', { repo, ref, head })
  await operations('image_head', { ...baseSource, head: baseHead })
  const enqueue = () => operations('image_enqueue', {
    title: 'Exact-head fixture', baseHead, baseSource, entries: [{ repo, ref, head, checks: ['sexos-build', 'boot-image'] }],
  })

  const driver = join(root, 'driver.cjs')
  await writeFile(driver, `
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { readFileSync, writeFileSync, realpathSync, mkdirSync } = require('node:fs')
const { createHash } = require('node:crypto')
const { join } = require('node:path')
assert.equal(process.env.FAX_TOKEN, undefined)
assert.equal(process.env.FAX_GITHUB_TOKEN, undefined)
assert.equal(process.env.FAX_GITHUB_CHECKS_TOKEN, undefined)
assert.equal(process.env.AWS_SECRET_ACCESS_KEY, undefined)
assert.equal(process.env.SSH_AUTH_SOCK, undefined)
assert.equal(process.env.IMAGE_FIXTURE_SIGNING_MODE, 'test-only-signed-driver')
const input = JSON.parse(readFileSync(process.env.FAX_IMAGE_INPUT, 'utf8'))
if (process.argv[2] === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350)
const at = cwd => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
assert.equal(realpathSync(process.cwd()), realpathSync(input.baseWorktree))
assert.equal(input.baseHead, at(input.baseWorktree))
for (const entry of input.entries) assert.equal(entry.head, at(entry.worktree))
const stale = process.argv[2] === 'stale'
if (process.argv[2] === 'publish-evidence') {
  const out = join(${JSON.stringify(evidence)}, input.id)
  const img = Buffer.from('a packaged image fixture')
  mkdirSync(out)
  writeFileSync(join(out, 'build.log'), 'fixture package build')
  writeFileSync(join(out, 'sexos-boot.img'), img)
  writeFileSync(join(out, 'receipt.json'), JSON.stringify({
    id: input.id, digest: input.digest, baseHead: input.baseHead,
    entries: input.entries.map(({repo, ref, head}) => ({repo, ref, head})),
    checks: {'sexos-build': true, 'boot-image': true},
    image: {name: 'sexos-boot.img', size: img.length, sha256: createHash('sha256').update(img).digest('hex')},
  }))
}
writeFileSync(process.env.FAX_IMAGE_PROOF, JSON.stringify({
  digest: input.digest, baseHead: input.baseHead, results: input.entries.map(entry => ({
    repo: entry.repo, ref: entry.ref, head: stale ? input.baseHead : entry.head,
    checks: entry.checks.map(name => ({ name, passed: true })), log: 'fixture-checks',
  })),
}))
`)
  const config = join(root, 'worker.json')
  const run = async (mode, reporting = {}) => {
    await writeFile(config, JSON.stringify({ projectId, baseRepository: repo,
      repositories: { [repo]: { remote: mirror, refs: ['refs/heads/main', ref] } },
      build: [driver, mode], timeoutMs: 5000, inheritEnv: ['IMAGE_FIXTURE_SIGNING_MODE'], ...reporting.config,
    }))
    return exec(process.execPath, [...(reporting.runtimeArgs ?? []), worker, '--config', config, '--once'], {
      env: { ...process.env, FAX_URL: base, FAX_TOKEN: agent.token, FAX_GITHUB_TOKEN: 'not-for-builder',
        FAX_GITHUB_CHECKS_TOKEN: 'not-for-builder-checks', AWS_SECRET_ACCESS_KEY: 'fixture-ambient-cloud-key',
        SSH_AUTH_SOCK: '/unused/fixture-agent.sock', IMAGE_FIXTURE_SIGNING_MODE: 'test-only-signed-driver' },
      timeout: 15_000,
    })
  }
  const view = async id => (await operations('state')).images.runs.find(run => run.id === id)
  const correct = await enqueue()
  await run('publish-evidence', { config: { sexosOutputRoot: evidence } })
  const completed = await view(correct.id)
  assert.equal(completed.status, 'passed')
  assert.equal(completed.results[0].head, head)
  assert.deepEqual(Object.keys(completed.artifacts).sort(), ['bootImage', 'log', 'receipt'])
  const original = await fetch(`${base}/artifacts/${completed.artifacts.bootImage}`, {
    headers: { authorization: `Bearer ${admin}`, range: 'bytes=2-9' },
  })
  assert.equal(original.status, 206)
  assert.equal(await original.text(), 'packaged')

  const checksConfig = join(root, 'checks.json')
  const transcript = join(root, 'github-calls.log')
  const interceptor = join(root, 'fake-github.cjs')
  await writeFile(checksConfig, JSON.stringify({ projectId, repositories: [repo] }))
  await writeFile(interceptor, `
const { appendFileSync } = require('node:fs')
const assert = require('node:assert/strict')
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, options) => {
  const url = new URL(input)
  if (url.origin === ${JSON.stringify(base)}) return originalFetch(input, options)
  assert.equal(url.origin, 'https://api.github.com')
  assert.equal(options.headers.Authorization, 'Bearer not-for-builder-checks')
  appendFileSync(${JSON.stringify(transcript)}, JSON.stringify([url.pathname, options.method]) + '\\n')
  if (options.method === 'GET') return Response.json({ total_count: 0, check_runs: [] })
  assert.equal(JSON.parse(options.body).head_sha, ${JSON.stringify(head)})
  return Response.json({}, { status: 502 })
}
`)
  const optedIn = await enqueue()
  await assert.rejects(run('good', { config: { checksConfig }, runtimeArgs: ['--import', pathToFileURL(interceptor).href] }),
    error => error.code === 1 && /proof is saved/.test(error.stderr))
  assert.equal((await view(optedIn.id)).status, 'passed')
  const requests = (await readFile(transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(requests, [
    [`/repos/${repo}/commits/${head}/check-runs`, 'GET'],
    [`/repos/${repo}/check-runs`, 'POST'],
  ])

  const bogus = await enqueue()
  await assert.rejects(run('stale'), { code: 1 })
  const stale = await view(bogus.id)
  assert.equal(stale.status, 'interrupted')
  assert.equal(stale.results, null)
  assert.match(stale.note, /exact heads/)

  const movedBase = await enqueue()
  await git(['update-ref', baseSource.ref, head], mirror)
  await assert.rejects(run('unexpected'), { code: 1 })
  assert.match((await view(movedBase.id)).note, /tracked base moved/)
  await git(['update-ref', baseSource.ref, baseHead], mirror)

  const moved = await enqueue()
  await git(['update-ref', ref, baseHead], mirror)
  await assert.rejects(run('unexpected'), { code: 1 })
  const invalidated = await view(moved.id)
  assert.equal(invalidated.status, 'interrupted')
  assert.equal(invalidated.results, null)
  assert.match(invalidated.note, /fetched ref moved/)

  await git(['update-ref', ref, head], mirror)
  const alternate = { repo, ref: 'refs/heads/test/x17' }
  await git(['update-ref', alternate.ref, head], mirror)
  await operations('image_head', { ...alternate, head })
  const alternateManifest = () => operations('image_enqueue', {
    title: 'Tracked test branch', baseHead: head, baseSource: alternate,
    entries: [{ repo, ref, head, checks: ['boot-image'] }],
  })
  const repositories = { [repo]: { remote: mirror, refs: ['refs/heads/main', ref, alternate.ref] } }
  const rejected = await alternateManifest()
  await assert.rejects(run('unexpected', { config: { repositories } }), { code: 1 })
  assert.match((await view(rejected.id)).note, /not an approved branch/)
  const approved = await alternateManifest()
  await run('good', { config: { repositories, trackedBaseRefs: ['refs/heads/main', alternate.ref] } })
  const alternateResult = await view(approved.id)
  assert.equal(alternateResult.status, 'passed')
  assert.equal(alternateResult.manifest.baseHead, head)
  assert.deepEqual(alternateResult.manifest.baseSource, alternate)

  const interruption = join(root, 'interrupt-renewal.cjs')
  const renewLog = join(root, 'renewal-attempts.log')
  await writeFile(interruption, `
const { appendFileSync } = require('node:fs')
const originalFetch = globalThis.fetch
const originalInterval = globalThis.setInterval
globalThis.setInterval = (fn, ms, ...args) => originalInterval(fn, ms === 20000 ? 50 : ms, ...args)
let renewed = 0
globalThis.fetch = async (url, options) => {
  const request = typeof options?.body === 'string' && JSON.parse(options.body)
  if (request?.op !== 'image_renew') return originalFetch(url, options)
  renewed += 1
  appendFileSync(${JSON.stringify(renewLog)}, renewed + '\\n')
  if (renewed === 2) throw new TypeError('fixture connection refused')
  if (renewed === 3) return Response.json({ error: 'fixture gateway offline' }, { status: 503 })
  return originalFetch(url, options)
}
`)
  const recovery = await enqueue()
  await run('slow', { runtimeArgs: ['--import', pathToFileURL(interruption).href] })
  assert.deepEqual((await readFile(renewLog, 'utf8')).trim().split('\n').slice(0, 4), ['1', '2', '3', '4'])
  assert.equal((await view(recovery.id)).status, 'passed')
})
