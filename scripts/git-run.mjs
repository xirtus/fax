import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { githubAppToken, githubToken, validGitHubApp } from './github-app.mjs'

const githubApi = 'https://api.github.com'
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const taskIdPattern = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/
const repositoryPattern = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i
const tokenEnvPattern = /^FAX_GITHUB_TOKEN(?:_[A-Z0-9_]+)?$/
const localRef = branch => `refs/heads/${branch}`
const preparedRef = taskId => `refs/fax/prepared/${taskId}`
const validTaskId = value => typeof value === 'string' && taskIdPattern.test(value)
const validRunBranch = value => typeof value === 'string' && value.startsWith('fax/') && validTaskId(value.slice(4))
const fullSha = value => typeof value === 'string' && shaPattern.test(value)

function validBase(branch) {
  return typeof branch === 'string' && branch.length <= 120 && !branch.startsWith('fax/') &&
    !branch.includes('..') && /^[a-z0-9][a-z0-9._/-]*$/i.test(branch) &&
    branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')) &&
    !branch.endsWith('.')
}

export function readGitPolicies(raw, env, workspaces) {
  const projects = JSON.parse(raw || '{}')
  if (!projects || typeof projects !== 'object' || Array.isArray(projects) || Object.keys(projects).length > 100) {
    throw new Error('FAX_GIT_PROJECTS must be a JSON object with up to 100 project policies')
  }
  const policies = new Map()
  for (const [id, policy] of Object.entries(projects)) {
    if (!Object.hasOwn(workspaces, id) || !policy || typeof policy !== 'object' ||
        !validRepository(policy.repository) || !validBase(policy.baseBranch) ||
        (policy.publish !== undefined && typeof policy.publish !== 'boolean')) {
      throw new Error('Each FAX_GIT_PROJECTS policy needs a mapped checkout, GitHub owner/repo, and baseBranch')
    }
    const tokenEnv = policy.githubTokenEnv ?? 'FAX_GITHUB_TOKEN'
    if (typeof tokenEnv !== 'string' || !tokenEnvPattern.test(tokenEnv)) {
      throw new Error('githubTokenEnv must name FAX_GITHUB_TOKEN or a suffixed FAX_GITHUB_TOKEN variable')
    }
    const token = env[tokenEnv]
    if (token && !githubToken(token)) {
      throw new Error('GitHub token has an invalid format')
    }
    const githubApp = policy.githubApp
    if (githubApp != null && !validGitHubApp(githubApp)) {
      throw new Error('githubApp needs a clientId and an absolute keyFile')
    }
    policies.set(id, { repository: policy.repository.toLowerCase(), baseBranch: policy.baseBranch,
      publish: policy.publish === true, token, githubApp })
  }
  return policies
}

function validRepository(slug) {
  if (typeof slug !== 'string' || !repositoryPattern.test(slug)) return false
  const repo = slug.split('/')[1].toLowerCase()
  return !['.', '..'].includes(repo) && !repo.endsWith('.git')
}

async function commitSha(git, cwd, ref, signal) {
  const sha = (await git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], signal)).trim()
  if (!fullSha(sha)) throw new Error('Git did not resolve a full commit SHA')
  return sha
}

async function refSha(git, cwd, ref, signal) {
  const output = await git(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', ref], signal)
  const exact = output.split('\n').find(line => line.startsWith(`${ref} `))
  const sha = exact?.slice(ref.length + 1).trim()
  return fullSha(sha) ? sha : null
}

function replaceRef(git, cwd, ref, sha, old, signal) {
  return git(cwd, ['update-ref', ref, sha, old ?? '0'.repeat(sha.length)], signal)
}

async function validateRun(git, checkout, policy, assignment, signal) {
  if (!policy || !assignment || !validRepository(assignment.repository) ||
      assignment.repository.toLowerCase() !== policy.repository ||
      assignment.baseBranch !== policy.baseBranch || !validRunBranch(assignment.runBranch) || (assignment.baseSha != null && !fullSha(assignment.baseSha)) ||
      (assignment.expectedSha != null && !fullSha(assignment.expectedSha))) {
    throw new Error('The assigned Git repository or branch does not match this project’s local policy')
  }
  const origin = (await git(checkout, ['config', '--get', 'remote.origin.url'], signal)).trim()
  const repo = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+)$/i
    .exec(origin)?.[1]?.replace(/\.git$/i, '').toLowerCase()
  if (repo !== policy.repository) throw new Error('The local checkout origin does not match the project repository')
}

export async function prepareRun(git, checkout, policy, assignment, signal, { restore } = {}) {
  await validateRun(git, checkout, policy, assignment, signal)
  const { runBranch, baseBranch, expectedSha } = assignment
  let baseSha
  if (expectedSha != null) {
    if (!assignment.baseSha) throw new Error('A revision needs the original base commit SHA')
    const ref = localRef(runBranch)
    const current = await refSha(git, checkout, ref, signal)
    baseSha = await commitSha(git, checkout, assignment.baseSha, signal)
    const source = assignment.sourceTaskId
    let prepared
    if (current !== expectedSha && expectedSha !== baseSha && validTaskId(source)) {
      prepared = await refSha(git, checkout, preparedRef(source), signal)
      if (!prepared && assignment.sourceBundleArtifactId && restore) {
        await restore(source, assignment.sourceBundleArtifactId, expectedSha)
        prepared = expectedSha
      }
    }
    await git(checkout, ['merge-base', '--is-ancestor', baseSha, expectedSha], signal)
    if (current !== expectedSha) {
      if (expectedSha !== baseSha && prepared !== expectedSha) {
        throw new Error('The run branch no longer matches the approved commit')
      }
      if (current) await git(checkout, ['merge-base', '--is-ancestor', current, expectedSha], signal)
      await replaceRef(git, checkout, ref, expectedSha, current, signal)
    }
  } else {
    const tip = await commitSha(git, checkout, localRef(baseBranch), signal)
    baseSha = assignment.baseSha ? await commitSha(git, checkout, assignment.baseSha, signal) : tip
    if (baseSha !== tip) await git(checkout, ['merge-base', '--is-ancestor', baseSha, tip], signal)
  }
  return { repository: policy.repository, baseBranch, runBranch, baseSha, expectedSha,
    startSha: expectedSha ?? baseSha }
}

export function writeRunBundle(git, checkout, taskId, baseSha, file, signal) {
  if (!validTaskId(taskId) || !fullSha(baseSha)) throw new Error('Invalid Git bundle source')
  return git(checkout, ['bundle', 'create', file, preparedRef(taskId), `^${baseSha}`], signal)
}

export async function importRunBundle(git, checkout, source, expectedSha, file, signal) {
  if (!validTaskId(source) || !fullSha(expectedSha)) throw new Error('Invalid Git bundle assignment')
  const ref = preparedRef(source)
  const heads = (await git(checkout, ['bundle', 'list-heads', file], signal)).trim()
  if (heads !== `${expectedSha} ${ref}`) throw new Error('Git bundle does not match the reviewed commit')
  await git(checkout, ['bundle', 'verify', file], signal)
  await git(checkout, ['-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true',
    'fetch', '--no-write-fetch-head', '--no-tags', '--no-auto-maintenance', '--', file, ref], signal)
}

export async function recordRun(git, worktree, run, taskId, signal) {
  if (!validTaskId(taskId)) throw new Error('The Git task ID is invalid')
  await git(worktree, ['add', '--all', '--', '.'], signal)
  const tree = (await git(worktree, ['write-tree'], signal)).trim()
  const initialTree = (await git(worktree, ['rev-parse', `${run.startSha}^{tree}`], signal)).trim()
  let headSha = run.startSha
  if (tree !== initialTree) {
    const args = ['-c', 'user.name=Project Fax', '-c', 'user.email=project-fax@localhost',
      '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', run.startSha, '-m', 'Project Fax coding task']
    headSha = (await git(worktree, args, signal)).trim()
    if (!fullSha(headSha)) throw new Error('Git did not create a full commit SHA')
  }
  const { repository, baseBranch, baseSha, runBranch } = run
  const patch = await git(worktree, ['diff', '--no-ext-diff', '--no-textconv', '--binary', baseSha, headSha, '--'],
    signal, { raw: true })
  await replaceRef(git, worktree, preparedRef(taskId), headSha, null, signal)
  return { patch, metadata: { repository, baseBranch, baseSha, runBranch, headSha } }
}

export async function promoteRun(git, checkout, run, taskId, headSha, signal) {
  const ref = localRef(run.runBranch)
  const current = await refSha(git, checkout, ref, signal)
  if (current === headSha) return
  if (current !== (run.expectedSha ?? null) || !validTaskId(taskId) ||
      await refSha(git, checkout, preparedRef(taskId), signal) !== headSha) {
    throw new Error('The run branch changed before the reviewed commit could be recorded locally')
  }
  await git(checkout, ['merge-base', '--is-ancestor', run.startSha, headSha], signal)
  await replaceRef(git, checkout, ref, headSha, current, signal)
}

async function githubRequest(fetcher, token, url, signal, options = {}) {
  const response = await fetcher(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`GitHub draft pull request API returned HTTP ${response.status}`)
  }
  return response.json()
}

function linkedDraft(pr, repository, baseBranch, runBranch) {
  const url = typeof pr?.html_url === 'string' ? new URL(pr.html_url) : null
  const pieces = url?.pathname.split('/')
  if (pr?.draft !== true || pr.head?.ref !== runBranch || pr.base?.ref !== baseBranch ||
      pr.head?.repo?.full_name?.toLowerCase() !== repository ||
      pr.base?.repo?.full_name?.toLowerCase() !== repository ||
      url?.origin !== 'https://github.com' || url.username || url.password || url.hash || url.search ||
      pieces.length !== 5 || `${pieces[1]}/${pieces[2]}`.toLowerCase() !== repository ||
      pieces[3] !== 'pull' || !/^\d+$/.test(pieces[4])) {
    throw new Error('GitHub did not identify a matching draft pull request')
  }
  return url.href
}

export async function pushGitHub(git, checkout, run, secret, signal) {
  const scratch = await mkdtemp(join(tmpdir(), 'project-fax-publish-'))
  try {
    const hooks = join(scratch, 'hooks')
    const global = join(scratch, 'gitconfig')
    const bare = join(scratch, 'objects.git')
    await mkdir(hooks)
    await writeFile(global, '', { mode: 0o600 })
    // Use a clean repository for network access, isolated from checkout URL rewrites and hooks.
    const env = { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
    const format = run.expectedSha.length === 64 ? 'sha256' : 'sha1'
    await git(scratch, ['init', '--bare', `--object-format=${format}`, `--template=${hooks}`, bare],
      signal, { env, hideError: true })
    await git(bare, ['-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--', checkout, localRef(run.runBranch)],
      signal, { env, hideError: true })
    if (await commitSha(git, bare, 'FETCH_HEAD', signal) !== run.expectedSha) {
      throw new Error('The run branch changed before publication')
    }
    const previous = run.expectedRemoteSha ?? ''
    if (previous !== '') {
      if (!fullSha(previous)) throw new Error('The expected GitHub branch head is invalid')
      await git(bare, ['merge-base', '--is-ancestor', previous, run.expectedSha], signal, { env, hideError: true })
    }
    const remote = `https://github.com/${run.repository}.git`
    const authorization = Buffer.from(`x-access-token:${secret}`).toString('base64')
    const authEnv = {
      ...env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${authorization}`,
    }
    const ref = localRef(run.runBranch)
    const refspec = `${run.expectedSha}:${ref}`
    await git(bare, ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
      '-c', 'credential.helper=', '-c', 'http.followRedirects=false',
      'push', '--no-verify', '--no-follow-tags', `--force-with-lease=${ref}:${previous}`, '--', remote, refspec], signal, { env: authEnv, hideError: true })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function publishRun(git, checkout, policy, task, signal, {
  fetcher = fetch, push = pushGitHub, restore,
} = {}) {
  if (!policy?.publish || !(policy.githubApp || policy.token)) throw new Error('GitHub publishing is not enabled for this local project')
  if (!task.git?.expectedSha || !task.git?.baseSha) throw new Error('Publishing requires an exact reviewed commit and its original base')
  const run = await prepareRun(git, checkout, policy, task.git, signal, { restore })
  run.expectedRemoteSha = task.git.expectedRemoteSha ?? null
  if (run.expectedRemoteSha !== null && !fullSha(run.expectedRemoteSha)) throw new Error('The expected GitHub branch head is invalid')
  const { repository, baseBranch, baseSha, runBranch, expectedSha } = run
  if (baseSha === expectedSha) throw new Error('This run has no new commit to publish')
  const token = policy.githubApp
    ? await githubAppToken(policy.githubApp, repository, { contents: 'write', pull_requests: 'write' },
      (credential, path, body) => githubRequest(fetcher, credential, githubApi + path, signal,
        body ? { method: 'POST', body: JSON.stringify(body) } : {}))
    : policy.token
  const query = new URLSearchParams({ state: 'open', head: `${repository.split('/')[0]}:${runBranch}`, base: baseBranch })
  const collection = `${githubApi}/repos/${repository}/pulls`
  const existing = await githubRequest(fetcher, token, `${collection}?${query}`, signal)
  if (!Array.isArray(existing) || existing.length > 1) throw new Error('GitHub returned ambiguous pull requests for this run')
  if (existing.length) {
    linkedDraft(existing[0], repository, baseBranch, runBranch)
    if (!fullSha(existing[0].head.sha) || ![expectedSha, run.expectedRemoteSha].includes(existing[0].head.sha)) {
      throw new Error('The draft PR head changed since the last Fax publication. Reconcile it before publishing.')
    }
  } else if (run.expectedRemoteSha !== null) {
    throw new Error('The previously published draft PR is no longer open. Reconcile it before publishing.')
  }
  await push(git, checkout, run, token, signal)
  const published = existing.length
    ? (await githubRequest(fetcher, token, `${collection}?${query}`, signal))[0]
    : await githubRequest(fetcher, token, collection, signal, {
      method: 'POST',
      body: JSON.stringify({ title: task.title.slice(0, 140), head: runBranch, base: baseBranch, draft: true,
        body: 'Published from an approved Project Fax review.' }),
    })
  const pullRequestUrl = linkedDraft(published, repository, baseBranch, runBranch)
  if (published.head.sha !== expectedSha) throw new Error('GitHub has not confirmed the reviewed commit yet. Retry the same publish request.')
  return { repository, baseBranch, baseSha, runBranch, headSha: expectedSha, published: true, pullRequestUrl }
}
