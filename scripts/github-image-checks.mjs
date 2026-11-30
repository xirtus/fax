#!/usr/bin/env node

import { createHash, createPrivateKey, sign } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { faxClient } from '../client.mjs'

const github = 'https://api.github.com'
const slug = value => typeof value === 'string' &&
  /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/.test(value) &&
  !/\/\.{1,2}$/.test(value)
const oid = value => typeof value === 'string' &&
  /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value)
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(value)
const refName = value => typeof value === 'string' && value.length <= 240 &&
  (/^refs\/heads\/[a-z0-9._/-]+$/i.test(value) || /^refs\/pull\/[1-9][0-9]*\/head$/.test(value)) &&
  !value.includes('..') && !value.endsWith('.') &&
  value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
const key = ({ repo, ref }) => `${repo}:${ref}`
const digest = text => createHash('sha256').update(text).digest('hex')
const accessToken = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,8192}$/.test(value)

export function checkPlan(run, config, { includeMoved = false, bootOnly = false } = {}) {
  if (!id(config.projectId) || !Array.isArray(config.repositories) || !config.repositories.length ||
      config.repositories.length > 100 || config.repositories.some(repo => !slug(repo))) {
    throw new Error('Configure a projectId and an allowlist of lowercase GitHub owner/repository names')
  }
  if (!id(run?.id) || !['passed', 'failed'].includes(run.status) || typeof run.moved !== 'boolean' ||
      !oid(run.manifest?.baseHead) || !Array.isArray(run.manifest?.entries) ||
      !run.manifest.entries.length || run.manifest.entries.length > 12 ||
      !Array.isArray(run.results) || run.results.length !== run.manifest.entries.length) {
    throw new Error('The selected Fax image run does not have settled exact-head proof')
  }
  const seen = new Set()
  const entries = run.manifest.entries.map(item => {
    if (!slug(item?.repo) || !config.repositories.includes(item.repo) || !refName(item?.ref) || !oid(item?.head) ||
        !Array.isArray(item?.checks) || !item.checks.length || item.checks.length > 16 ||
        item.checks.some(name => typeof name !== 'string' || !name.trim() || name.length > 90) ||
        new Set(item.checks).size !== item.checks.length || seen.has(key(item))) {
      throw new Error('The proof manifest contains an invalid source or one outside the repository allowlist')
    }
    seen.add(key(item))
    return { repo: item.repo, ref: item.ref, head: item.head, checks: item.checks }
  })
  const pinned = { baseHead: run.manifest.baseHead, entries }
  if (Object.hasOwn(run.manifest, 'baseSource')) {
    const { repo, ref } = run.manifest.baseSource ?? {}
    if (!slug(repo) || !refName(ref) || !ref.startsWith('refs/heads/')) {
      throw new Error('The proof manifest contains an invalid base branch')
    }
    pinned.baseSource = { repo, ref }
  }
  if (digest(JSON.stringify(pinned)) !== run.digest) {
    throw new Error('The proof manifest digest did not match')
  }
  const reported = new Map(run.results.map(item => [key(item ?? {}), item]))
  const checks = entries.flatMap(entry => {
    const result = reported.get(key(entry))
    if (result?.head !== entry.head || !Array.isArray(result.checks) || result.checks.length !== entry.checks.length) {
      throw new Error('A proof result did not match its exact head and checklist')
    }
    const outcomes = new Map()
    for (const item of result.checks) {
      if (!entry.checks.includes(item?.name) || typeof item.passed !== 'boolean' || outcomes.has(item.name)) {
        throw new Error('A proof result did not match its exact checklist')
      }
      outcomes.set(item.name, item.passed)
    }
    return entry.checks.map(check => {
      const fingerprint = digest(JSON.stringify([config.projectId, run.id, run.digest, entry.repo, entry.ref, entry.head, check]))
      const title = check.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() || 'Image proof'
      const name = `Fax · ${[...title].slice(0, 60).join('')} · ${fingerprint.slice(0, 10)}`
      const conclusion = outcomes.get(check) ? 'success' : 'failure'
      const summary = [
        `Result: ${conclusion}.`,
        `Tested commit: ${entry.head}`,
        `Base commit: ${run.manifest.baseHead}`,
        `Manifest SHA-256: ${run.digest}`,
        `Fax image run: ${run.id}`,
      ].join('\n')
      return { repository: entry.repo, body: { name, head_sha: entry.head, status: 'completed',
        conclusion, external_id: `fax-image:${fingerprint}`, output: { title: name, summary } } }
    })
  })
  if ((run.status === 'passed') !== checks.every(check => check.body.conclusion === 'success')) {
    throw new Error('The settled run status conflicts with its proof checks')
  }
  if (run.moved && !includeMoved) return { runId: run.id, moved: true, checks: [] }
  if (!bootOnly) return { runId: run.id, moved: run.moved, checks }
  const proof = run.x17Boot
  if (run.status !== 'passed' || !id(proof?.leaseId) || !oid(proof?.sha256) || proof.sha256.length !== 64 ||
      !Number.isSafeInteger(proof.bytes) || proof.bytes <= 0) {
    throw new Error('The selected Fax image run has no verified x17 boot fingerprint')
  }
  const bootChecks = entries.map(entry => {
    const fingerprint = digest(JSON.stringify([config.projectId, run.id, run.digest, entry.repo, entry.ref, entry.head, 'device-proof', 'x17-boot']))
    const name = `Fax · x17 boot fingerprint · ${fingerprint.slice(0, 10)}`
    const summary = [
      `Boot image SHA-256: ${proof.sha256}`,
      `Image size: ${proof.bytes} bytes`,
      `Tested commit: ${entry.head}`,
      `Manifest SHA-256: ${run.digest}`,
      `Fax image run: ${run.id}`,
    ].join('\n')
    return { repository: entry.repo, body: { name, head_sha: entry.head, status: 'completed',
      conclusion: 'success', external_id: `fax-image:${fingerprint}`, output: { title: name, summary } } }
  })
  return { runId: run.id, moved: run.moved, checks: bootChecks }
}

async function request(fetcher, token, path, body) {
  const response = await fetcher(github + path, { method: body ? 'POST' : 'GET',
    redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`GitHub Checks API returned HTTP ${response.status}`)
  }
  return response.json()
}

async function appAuthorization(env) {
  const issuer = env.FAX_GITHUB_CHECKS_APP_CLIENT_ID
  const path = env.FAX_GITHUB_CHECKS_APP_KEY_FILE
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(issuer ?? '') || !isAbsolute(path ?? '')) {
    throw new Error('Set FAX_GITHUB_CHECKS_TOKEN or configure the GitHub Checks App client ID and absolute key path')
  }
  const info = await lstat(path)
  if (!info.isFile() || info.size > 16 * 1024 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('The GitHub Checks App key must be a private regular PEM file')
  }
  const key = createPrivateKey(await readFile(path))
  if (key.asymmetricKeyType !== 'rsa') throw new Error('The GitHub Checks App needs an RSA private key')
  const now = Math.floor(Date.now() / 1000)
  const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url')
  const payload = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 9 * 60, iss: issuer })}`
  return `${payload}.${sign('RSA-SHA256', Buffer.from(payload), key).toString('base64url')}`
}

async function installationToken(fetcher, jwt, repository) {
  const installation = await request(fetcher, jwt, `/repos/${repository}/installation`)
  if (!Number.isSafeInteger(installation?.id) || installation.id < 1) throw new Error('GitHub returned an invalid installation ID')
  const body = { repositories: [repository.split('/')[1]], permissions: { checks: 'write' } }
  const result = await request(fetcher, jwt, `/app/installations/${installation.id}/access_tokens`, body)
  const scopedRepo = result?.repositories?.[0]?.full_name
  if (!accessToken(result?.token) || !Array.isArray(result.repositories) || result.repositories.length !== 1 ||
      typeof scopedRepo !== 'string' || scopedRepo.toLowerCase() !== repository || result.permissions?.checks !== 'write' ||
      Object.entries(result.permissions).some(([permission, level]) => permission !== 'checks' &&
        (permission !== 'metadata' || level !== 'read'))) {
    throw new Error('GitHub did not return the requested single-repository Checks credential')
  }
  return result.token
}

function identify(observed, body) {
  if (!Number.isSafeInteger(observed?.id) || observed.id < 1 || observed.external_id !== body.external_id ||
      observed.name !== body.name || observed.head_sha !== body.head_sha || observed.status !== body.status ||
      observed.conclusion !== body.conclusion) {
    throw new Error('GitHub did not return the exact completed check requested')
  }
  return observed.id
}

async function existingCheck(fetcher, token, path, body) {
  const matches = []
  for (let page = 1; page <= 10; page += 1) {
    const query = new URLSearchParams({ check_name: body.name, filter: 'all', per_page: '100', page: String(page) })
    const result = await request(fetcher, token, `${path}/commits/${body.head_sha}/check-runs?${query}`)
    if (!Array.isArray(result?.check_runs) || !Number.isSafeInteger(result.total_count)) {
      throw new Error('GitHub returned an invalid check-run list')
    }
    matches.push(...result.check_runs.filter(item => item?.external_id === body.external_id))
    if (result.check_runs.length < 100 || page * 100 >= result.total_count) {
      if (matches.length > 1) throw new Error('GitHub already shows duplicate runs for this proof')
      return matches[0]
    }
  }
  throw new Error('The GitHub check-run lookup exceeded its pagination limit')
}

export async function publishImageChecks(run, config, { token, env = process.env, fetcher = fetch, includeMoved = false, bootOnly = false } = {}) {
  const plan = checkPlan(run, config, { includeMoved, bootOnly })
  if (!plan.checks.length) return { ...plan, published: [] }
  token ??= env.FAX_GITHUB_CHECKS_TOKEN
  if (token != null && !accessToken(token)) throw new Error('Provide a valid GitHub Checks token')
  const jwt = token == null ? await appAuthorization(env) : null
  const installations = new Map()
  const published = []
  for (const { repository, body } of plan.checks) {
    if (jwt && !installations.has(repository)) installations.set(repository, await installationToken(fetcher, jwt, repository))
    const scopedToken = token ?? installations.get(repository)
    const path = `/repos/${repository}`
    const existing = await existingCheck(fetcher, scopedToken, path, body)
    const observed = existing ?? await request(fetcher, scopedToken, `${path}/check-runs`, body)
    published.push({ repository, head: body.head_sha, id: identify(observed, body),
      conclusion: body.conclusion, existing: Boolean(existing) })
  }
  return { runId: plan.runId, moved: plan.moved, published }
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, run: { type: 'string' },
    publish: { type: 'boolean' }, 'boot-only': { type: 'boolean' }, 'include-moved': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) {
    console.log('Usage: node scripts/github-image-checks.mjs --config /abs/checks.json --run RUN-ID [--publish] [--boot-only] [--include-moved]')
    return
  }
  if (!values.config || !isAbsolute(values.config) || !id(values.run)) {
    throw new Error('Provide --config with an absolute file path and --run with the Fax image run ID')
  }
  const configInfo = await lstat(values.config)
  if (!configInfo.isFile() || configInfo.size > 64 * 1024) throw new Error('Checks configuration must be a regular JSON file')
  const config = JSON.parse(await readFile(values.config, 'utf8'))
  if (!id(config?.projectId)) throw new Error('Checks configuration needs an explicit projectId')
  const client = faxClient()
  const { run } = await client.api({ action: 'operations', op: 'image_run', projectId: config.projectId, id: values.run })
  const options = { includeMoved: values['include-moved'], bootOnly: values['boot-only'] }
  const result = values.publish
    ? await publishImageChecks(run, config, options)
    : { dryRun: true, ...checkPlan(run, config, options) }
  console.log(JSON.stringify(result, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
