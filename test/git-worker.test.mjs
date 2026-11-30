import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { prepareRun, promoteRun, publishRun, pushGitHub, readGitPolicies, recordRun } from '../scripts/git-run.mjs'

const execGit = promisify(execFile)
const signal = new AbortController().signal
const repository = 'example/fax-fixture'
const branch = 'fax/6a27de00-2583-4e8f-9f52-0af5414e6302'
const ref = `refs/heads/${branch}`
const credential = 'fixture-only-token'

async function git(cwd, args, signal, { env, raw = false } = {}) {
  const out = await execGit('git', args, { cwd, signal, encoding: raw ? 'buffer' : 'utf8', env: { ...process.env, ...env } })
  return out.stdout
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'fax-git-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  await mkdir(checkout)
  await git(checkout, ['init', '-qb', 'main'], signal)
  await git(checkout, ['config', 'core.autocrlf', 'false'], signal)
  await git(checkout, ['remote', 'add', 'origin', `https://github.com/${repository}.git`], signal)
  await writeFile(join(checkout, 'hello.txt'), 'original\n')
  await git(checkout, ['add', '.'], signal)
  await git(checkout, ['-c', 'user.name=Fax Test', '-c', 'user.email=fax@example.invalid', 'commit', '-qm', 'fixture'], signal)
  const policy = readGitPolicies(JSON.stringify({ proj: { repository, baseBranch: 'main', publish: true } }),
    { FAX_GITHUB_TOKEN: credential }, { proj: checkout }).get('proj')
  const assignment = { repository, baseBranch: 'main', runBranch: branch }
  return { root, checkout, policy, assignment }
}

async function edit(fixture, request, name, contents, { promote = true } = {}) {
  const { root, checkout, policy } = fixture
  const prepared = await prepareRun(git, checkout, policy, request, signal)
  const tree = join(root, name)
  await git(checkout, ['worktree', 'add', '--detach', tree, prepared.startSha], signal)
  await writeFile(join(tree, 'hello.txt'), contents)
  const taskId = name === 'first' ? '6a27de00-2583-4e8f-9f52-0af5414e6302' : 'c31b376b-7d29-43c0-9733-beeefb67d734'
  const output = await recordRun(git, tree, prepared, taskId, signal)
  if (promote) await promoteRun(git, checkout, prepared, taskId, output.metadata.headSha, signal)
  return { ...output, taskId }
}

test('branch-backed worker binds each revision to its precise reviewed parent', async t => {
  const repo = await fixture(t)
  const first = await edit(repo, repo.assignment, 'first', 'first draft\n')
  assert.match(first.patch.toString(), /-original\n\+first draft/)
  assert.equal((await git(repo.checkout, ['rev-parse', ref], signal)).trim(), first.metadata.headSha)
  const request = { ...repo.assignment, baseSha: first.metadata.baseSha, expectedSha: first.metadata.headSha }
  const second = await edit(repo, request, 'second', 'second draft\n')
  assert.equal((await git(repo.checkout, ['rev-parse', `${ref}^`], signal)).trim(), first.metadata.headSha)
  assert.equal(second.metadata.baseSha, first.metadata.baseSha)
  assert.match(second.patch.toString(), /-original\n\+second draft/)
  await assert.rejects(prepareRun(git, repo.checkout, repo.policy, request, signal), /no longer matches/)
  await assert.rejects(prepareRun(git, repo.checkout, repo.policy, { ...request, repository: 'unapproved/project' }, signal),
    /does not match/)
  assert.equal(await readFile(join(repo.checkout, 'hello.txt'), 'utf8'), 'original\n')
})

test('an acknowledged exact commit recovers from its receipt without changing an unacknowledged branch', async t => {
  const repo = await fixture(t)
  const first = await edit(repo, repo.assignment, 'first', 'prepared first\n', { promote: false })
  assert.equal((await git(repo.checkout, ['for-each-ref', ref], signal)).trim(), '')
  const initial = { ...repo.assignment, baseSha: first.metadata.baseSha,
    expectedSha: first.metadata.headSha, sourceTaskId: first.taskId }
  await prepareRun(git, repo.checkout, repo.policy, initial, signal)
  assert.equal((await git(repo.checkout, ['rev-parse', ref], signal)).trim(), first.metadata.headSha)
  const second = await edit(repo, initial, 'second', 'prepared revision\n', { promote: false })
  assert.equal((await git(repo.checkout, ['rev-parse', ref], signal)).trim(), first.metadata.headSha)
  const acknowledged = { ...initial, expectedSha: second.metadata.headSha, sourceTaskId: second.taskId }
  await prepareRun(git, repo.checkout, repo.policy, acknowledged, signal)
  assert.equal((await git(repo.checkout, ['rev-parse', ref], signal)).trim(), second.metadata.headSha)
  await assert.rejects(prepareRun(git, repo.checkout, repo.policy, initial, signal))
  assert.equal((await git(repo.checkout, ['rev-parse', ref], signal)).trim(), second.metadata.headSha)
})

test('explicit publication pushes exactly the reviewed SHA and opens one matching draft', async t => {
  const repo = await fixture(t)
  const first = await edit(repo, repo.assignment, 'first', 'approved edit\n')
  const { baseSha, headSha } = first.metadata
  const task = { title: 'Reviewed greeting', git: { ...repo.assignment, baseSha, expectedSha: headSha } }
  const remote = join(repo.root, 'remote.git')
  await git(repo.root, ['init', '--bare', remote], signal)
  const demoGit = async (cwd, args, abort, options) => {
    if (!args.includes('push')) return git(cwd, args, abort, options)
    assert.equal(args.includes('--force'), false)
    assert.equal(args[args.indexOf('push') + 4], `https://github.com/${repository}.git`)
    assert.equal(args.at(-1), `${headSha}:${ref}`)
    assert.equal(args.some(arg => arg.includes(credential)), false)
    assert.equal(options.env.GIT_CONFIG_KEY_0, `http.https://github.com/${repository}.git.extraHeader`)
    assert.equal(options.env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from(`x-access-token:${credential}`).toString('base64')}`)
    const local = args.map(arg => arg === `https://github.com/${repository}.git`
      ? pathToFileURL(remote).href
      : arg === 'protocol.https.allow=always' ? 'protocol.file.allow=always' : arg)
    return git(cwd, local, abort, options)
  }
  let posted
  let posts = 0
  let pushes = 0
  const fetcher = async (href, options) => {
    const url = new URL(href)
    assert.equal(url.origin, 'https://api.github.com')
    assert.equal(url.pathname, `/repos/${repository}/pulls`)
    assert.equal(options.headers.Authorization, `Bearer ${credential}`)
    assert.equal(options.redirect, 'error')
    if (options.method === 'POST') {
      posts += 1
      assert.deepEqual(JSON.parse(options.body), { title: task.title, head: branch, base: 'main', draft: true,
        body: 'Published from an approved Project Fax review.' })
      assert.equal((await git(remote, ['rev-parse', ref], signal)).trim(), headSha)
      posted = {
        html_url: `https://github.com/${repository}/pull/73`,
        draft: true,
        head: { sha: headSha, ref: branch, repo: { full_name: repository } },
        base: { ref: 'main', repo: { full_name: repository } },
      }
      return Response.json(posted)
    }
    assert.equal(url.searchParams.get('head'), `example:${branch}`)
    return Response.json(posted ? [posted] : [])
  }
  const push = async (git, checkout, run, token, signal) => {
    pushes += 1
    return pushGitHub(demoGit, checkout, run, token, signal)
  }
  const firstPublication = await publishRun(git, repo.checkout, repo.policy, task, signal, { fetcher, push })
  assert.deepEqual(firstPublication, { ...first.metadata, published: true, pullRequestUrl: posted.html_url })
  await publishRun(git, repo.checkout, repo.policy, task, signal, { fetcher, push })
  assert.equal(posts, 1)
  assert.equal(pushes, 2)
  posted.draft = false
  await assert.rejects(publishRun(git, repo.checkout, repo.policy, task, signal, { fetcher, push }),
    /matching draft pull request/)
  assert.equal(pushes, 2)
})
