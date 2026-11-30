import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkPlan, publishImageChecks } from '../scripts/github-image-checks.mjs'

const repository = 'fixture/sexos'
const projectId = 'fixture-project'
const config = { projectId, repositories: [repository] }
const tested = 'b'.repeat(40)
const base = 'a'.repeat(40)
const movedTo = 'c'.repeat(40)

function fixture() {
  const entry = { repo: repository, ref: 'refs/pull/42/head', head: tested, checks: ['Boot screen', 'Network check'] }
  const manifest = { baseHead: base, entries: [entry] }
  const digest = createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
  return { id: 'image-run-1', status: 'failed', moved: false, manifest, digest,
    tracked: [{ ...entry, currentHead: tested, moved: false }],
    results: [{ ...entry, checks: [{ name: 'Network check', passed: false }, { name: 'Boot screen', passed: true }],
      log: 'Private worker file path',
    }] }
}

const token = 'fixture-app-token'

test('GitHub check reporter writes immutable, idempotent proofs without exposing worker logs', async () => {
  const run = fixture()
  const observed = []
  let posts = 0
  const fetcher = async (href, options) => {
    const url = new URL(href)
    assert.equal(url.origin, 'https://api.github.com')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.Authorization, `Bearer ${token}`)
    assert.doesNotMatch(href, /refs%2F|refs\/pull|\/pull\/42/)
    if (options.method === 'GET') {
      assert.equal(url.pathname, `/repos/${repository}/commits/${tested}/check-runs`)
      assert.equal(url.searchParams.get('filter'), 'all')
      const check_runs = observed.filter(item => item.name === url.searchParams.get('check_name'))
      return Response.json({ total_count: check_runs.length, check_runs })
    }
    assert.equal(url.pathname, `/repos/${repository}/check-runs`)
    const body = JSON.parse(options.body)
    assert.equal(body.head_sha, tested)
    assert.equal(body.status, 'completed')
    assert.match(body.external_id, /^fax-image:[0-9a-f]{64}$/)
    assert.match(body.output.summary, new RegExp(run.digest))
    assert.doesNotMatch(options.body, /Private worker|\/pull\/42/)
    const record = { ...body, id: ++posts }
    observed.push(record)
    return Response.json(record, { status: 201 })
  }
  const first = await publishImageChecks(run, config, { token, fetcher })
  assert.deepEqual(first.published.map(item => item.conclusion), ['success', 'failure'])
  assert.equal(posts, 2)
  assert.notEqual(observed[0].external_id, observed[1].external_id)
  const second = await publishImageChecks(run, config, { token, fetcher })
  assert.ok(second.published.every(item => item.existing && item.head === tested))
  assert.equal(posts, 2)
})

test('the Checks App mints and uses a credential for only the tested repository', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fax-checks-app-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'app.pem')
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  await writeFile(path, privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 })
  const env = { FAX_GITHUB_CHECKS_APP_CLIENT_ID: 'Iv1.fixture', FAX_GITHUB_CHECKS_APP_KEY_FILE: path }
  const scoped = 'ghs_12345_e30.e30.fixture'
  let mints = 0
  let writes = 0
  let scope = { checks: 'write', metadata: 'read' }
  const fetcher = async (href, options) => {
    const url = new URL(href)
    assert.equal(url.origin, 'https://api.github.com')
    const credential = options.headers.Authorization.replace(/^Bearer /, '')
    if (url.pathname.endsWith('/installation') || url.pathname.endsWith('/access_tokens')) {
      const [header, claims, signature] = credential.split('.')
      assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256')
      assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, env.FAX_GITHUB_CHECKS_APP_CLIENT_ID)
      assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')))
      if (options.method === 'GET') {
        assert.equal(url.pathname, `/repos/${repository}/installation`)
        return Response.json({ id: 123 })
      }
      assert.equal(url.pathname, '/app/installations/123/access_tokens')
      assert.deepEqual(JSON.parse(options.body), { repositories: ['sexos'], permissions: { checks: 'write' } })
      mints += 1
      return Response.json({ token: scoped, repositories: [{ full_name: 'Fixture/SexOS' }], permissions: scope }, { status: 201 })
    }
    assert.equal(credential, scoped)
    if (options.method === 'GET') {
      assert.equal(url.pathname, `/repos/${repository}/commits/${tested}/check-runs`)
      return Response.json({ total_count: 0, check_runs: [] })
    }
    assert.equal(url.pathname, `/repos/${repository}/check-runs`)
    return Response.json({ ...JSON.parse(options.body), id: ++writes }, { status: 201 })
  }
  assert.equal((await publishImageChecks(fixture(), config, { env, fetcher })).published.length, 2)
  assert.equal(mints, 1)
  assert.equal(writes, 2)
  scope = { ...scope, contents: 'write' }
  await assert.rejects(publishImageChecks(fixture(), config, { env, fetcher }), /single-repository Checks credential/)
  assert.equal(writes, 2)
})

test('moved image proofs are skipped by default and cannot follow the new PR head', async () => {
  const run = fixture()
  run.moved = true
  run.tracked[0].currentHead = movedTo
  assert.deepEqual(checkPlan(run, config).checks, [])
  const result = await publishImageChecks(run, config, { token, fetcher: () => assert.fail('Do not contact GitHub') })
  assert.deepEqual(result.published, [])
  assert.ok(checkPlan(run, config, { includeMoved: true }).checks.every(item => item.body.head_sha === tested))
  run.results[0].head = movedTo
  assert.throws(() => checkPlan(run, config, { includeMoved: true }), /exact head/)
  const unlisted = { ...config, repositories: ['outside/allowlist'] }
  await assert.rejects(publishImageChecks(fixture(), unlisted, {
    token, fetcher: () => assert.fail('Do not contact GitHub'),
  }), /repository allowlist/)
})

test('x17 fingerprint checks are separate and stay attached to the booted commit', () => {
  const run = fixture()
  assert.throws(() => checkPlan(run, config, { bootOnly: true }), /no verified x17/)
  run.status = 'passed'
  run.results[0].checks[0].passed = true
  run.x17Boot = { leaseId: 'x17-lease-1', sha256: 'd'.repeat(64), bytes: 512 }
  const { checks } = checkPlan(run, config, { bootOnly: true })
  assert.equal(checks.length, 1)
  const [{ body }] = checks
  assert.equal(body.head_sha, tested)
  assert.equal(body.conclusion, 'success')
  assert.match(body.output.summary, new RegExp(run.x17Boot.sha256))
  assert.ok(checkPlan(run, config).checks.every(item => item.body.external_id !== body.external_id))
  run.moved = true
  run.tracked[0].currentHead = movedTo
  assert.deepEqual(checkPlan(run, config, { bootOnly: true }).checks, [])
  assert.equal(checkPlan(run, config, { bootOnly: true, includeMoved: true }).checks[0].body.head_sha, tested)
})
