#!/usr/bin/env node

import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { faxClient } from '../client.mjs'
import { uploadFile } from '../upload-file.mjs'
import { allowedBuildEnvironment, launchWorkerChild, stopWorkerChild, workerChildEnvironment } from './child-process.mjs'
import { publishImageChecks } from './github-image-checks.mjs'

const limit = 512 * 1024
const pollMs = 2500
const renewMs = 20_000
const fullHash = value => typeof value === 'string' &&
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && !/^0+$/.test(value)
const repository = value => typeof value === 'string' &&
  /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/.test(value) && !/\/\.{1,2}$/.test(value)
const refName = value => typeof value === 'string' && value.length <= 240 &&
  (/^refs\/heads\/[a-z0-9._/-]+$/i.test(value) || /^refs\/pull\/[1-9][0-9]*\/head$/.test(value)) &&
  !value.includes('..') && !value.endsWith('.') &&
  value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
const checklist = list => Array.isArray(list) && list.length >= 1 && list.length <= 16 &&
  list.every(value => typeof value === 'string' && value.trim() === value && value.length >= 1 && value.length <= 90) &&
  new Set(list).size === list.length
const keyFor = ({ repo, ref }) => `${repo}:${ref}`

async function smallJson(path, label) {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > limit) throw new Error()
    const content = await readFile(path)
    if (content.length > limit) throw new Error()
    return JSON.parse(content.toString('utf8'))
  } catch {
    throw new Error(`${label} must be a regular JSON file no larger than 512 KiB`)
  }
}

async function configFrom(path) {
  const raw = await smallJson(path, 'Image-worker configuration')
  const { projectId, baseRepository, baseRef = 'refs/heads/main', trackedBaseRefs = [baseRef], repositories, build,
    checksConfig, inheritEnv, sexosOutputRoot, timeoutMs = (sexosOutputRoot == null ? 30 : 180) * 60_000 } = raw ?? {}
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(projectId) ||
      !repository(baseRepository) || !refName(baseRef) || !repositories ||
      typeof repositories !== 'object' || Array.isArray(repositories) || !Object.hasOwn(repositories, baseRepository)) {
    throw new Error('Configure projectId, baseRepository, baseRef and a repositories allowlist')
  }
  if (!Array.isArray(build) || !build.length || build.length > 32 ||
      build.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0')) ||
      !isAbsolute(build[0])) {
    throw new Error('Configure build with an absolute executable path followed by optional arguments')
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 4 * 60 * 60_000) {
    throw new Error('Configure timeoutMs between 1000 and 14400000')
  }
  const remotes = new Map()
  for (const [name, rule] of Object.entries(repositories)) {
    const refs = rule?.refs
    const remote = rule?.remote
    if (!repository(name) || !Array.isArray(refs) || !refs.length || refs.length > 1000 ||
        refs.some(ref => !refName(ref)) || typeof remote !== 'string') {
      throw new Error('Each repository rule needs an explicit remote and allowed full refs')
    }
    const network = remote === `https://github.com/${name}.git`
    if (!network && !isAbsolute(remote)) {
      throw new Error('Configure an absolute local Git path or the canonical HTTPS GitHub URL for its slug')
    }
    remotes.set(name, { remote: network ? remote : await realpath(remote), refs: new Set(refs), network })
  }
  if (!remotes.get(baseRepository).refs.has(baseRef)) throw new Error('Allowlist the configured base ref')
  if (!Array.isArray(trackedBaseRefs) || trackedBaseRefs.length < 1 || trackedBaseRefs.length > 40 ||
      trackedBaseRefs.some(ref => typeof ref !== 'string' || !ref.startsWith('refs/heads/') || !remotes.get(baseRepository).refs.has(ref))) {
    throw new Error('Configure trackedBaseRefs with allowlisted branches from the base repository')
  }
  let reporting = null
  if (checksConfig != null) {
    if (typeof checksConfig !== 'string' || !isAbsolute(checksConfig)) {
      throw new Error('checksConfig needs the absolute path of a GitHub Checks configuration file')
    }
    reporting = await smallJson(checksConfig, 'GitHub Checks configuration')
    if (reporting?.projectId !== projectId) throw new Error('GitHub Checks configuration must cover this exact project')
  }
  if (sexosOutputRoot != null && (typeof sexosOutputRoot !== 'string' || !isAbsolute(sexosOutputRoot))) {
    throw new Error('sexosOutputRoot needs the same absolute directory passed to the SexOS driver.')
  }
  const outputRoot = sexosOutputRoot == null ? null : await realpath(sexosOutputRoot)
  return { projectId, baseRepository, baseRef, trackedBaseRefs: new Set(trackedBaseRefs), remotes, build, timeoutMs, reporting, outputRoot,
    inheritEnv: allowedBuildEnvironment(inheritEnv) }
}

function freezeManifest({ manifest, digest }, config) {
  if (!fullHash(manifest?.baseHead) || !Array.isArray(manifest?.entries) ||
      !manifest.entries.length || manifest.entries.length > 12) {
    throw new Error('The queue did not provide a valid exact-head manifest')
  }
  const seen = new Set()
  const entries = manifest.entries.map(item => {
    if (!repository(item?.repo) || !refName(item?.ref) || !fullHash(item?.head) ||
        !checklist(item?.checks) || seen.has(keyFor(item))) {
      throw new Error('The exact-head manifest includes a malformed source or checklist')
    }
    if (!config.remotes.get(item.repo)?.refs.has(item.ref)) {
      throw new Error('The exact-head manifest names a repository or ref outside this worker’s allowlist')
    }
    seen.add(keyFor(item))
    return { repo: item.repo, ref: item.ref, head: item.head, checks: item.checks }
  })
  // Match the hub's canonical field order, independent of incoming JSON key order.
  const pinned = { baseHead: manifest.baseHead, entries }
  if (Object.hasOwn(manifest, 'baseSource')) {
    const { repo, ref } = manifest.baseSource ?? {}
    if (repo !== config.baseRepository || !config.trackedBaseRefs.has(ref)) {
      throw new Error('The tracked image base is not an approved branch for this worker')
    }
    pinned.baseSource = { repo, ref }
  }
  if (createHash('sha256').update(JSON.stringify(pinned)).digest('hex') !== digest) {
    throw new Error('The exact-head manifest digest failed verification')
  }
  return pinned
}

async function command(bin, args, { cwd, env, signal, timeout, error, capture = false }) {
  const scoped = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  scoped.throwIfAborted()
  const child = launchWorkerChild(bin, args, { cwd, env })
  const bytes = []
  let size = 0
  let oversized = false
  const stop = () => stopWorkerChild(child)
  scoped.addEventListener('abort', stop, { once: true })
  child.stdin.end()
  child.stdin.on('error', () => {})
  child.stderr.resume()
  if (capture) {
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size <= limit) bytes.push(chunk)
      else if (!oversized) {
        oversized = true
        stop()
      }
    })
  } else {
    child.stdout.resume()
  }
  try {
    const [exitCode] = await once(child, 'close')
    scoped.throwIfAborted()
    if (exitCode !== 0 || oversized) throw new Error(error)
    return Buffer.concat(bytes).toString('utf8').trim()
  } catch {
    scoped.throwIfAborted()
    throw new Error(error)
  } finally {
    scoped.removeEventListener('abort', stop)
  }
}

function gitRunner(env, signal) {
  return (cwd, args, error) => command('git', args, { cwd, env, signal, error, timeout: 180_000, capture: true })
}

async function prepareTrees(config, manifest, scratch, signal) {
  const hooks = join(scratch, 'empty-hooks')
  const global = join(scratch, 'gitconfig')
  await mkdir(hooks)
  await writeFile(global, '', { mode: 0o600 })
  const env = { ...workerChildEnvironment(), GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
  const git = gitRunner(env, signal)
  const mirrors = new Map()
  async function fetchRef(repo, ref, hash) {
    const rule = config.remotes.get(repo)
    const format = hash.length === 64 ? 'sha256' : 'sha1'
    let mirror = mirrors.get(repo)
    if (!mirror) {
      const path = join(scratch, `objects-${mirrors.size}.git`)
      await git(scratch, ['init', '--bare', `--object-format=${format}`, `--template=${hooks}`, path],
        'Could not initialize isolated Git objects for the image')
      mirror = { path, format }
      mirrors.set(repo, mirror)
    }
    if (mirror.format !== format) throw new Error('A repository contains mixed SHA formats')
    const protocol = rule.network ? 'https' : 'file'
    await git(mirror.path, ['-c', 'protocol.allow=never', '-c', `protocol.${protocol}.allow=always`,
      '-c', 'credential.helper=', '-c', 'http.followRedirects=false',
      'fetch', '--no-tags', '--no-recurse-submodules', '--', rule.remote, ref],
    `Could not fetch the allowlisted ref for ${repo}`)
    const observed = await git(mirror.path, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'],
      `The fetched ref for ${repo} did not identify a commit`)
    return { mirror: mirror.path, observed }
  }

  async function checkoutDetached(mirror, head, name) {
    const path = join(scratch, name)
    await git(mirror, ['-c', `core.hooksPath=${hooks}`, 'worktree', 'add', '--detach', path, head],
      'Could not open a temporary worktree at the exact image commit')
    const actual = await git(path, ['rev-parse', 'HEAD'], 'Could not confirm a detached image worktree')
    if (actual !== head) throw new Error('A worktree did not open at its verified commit')
    return path
  }

  const base = await fetchRef(config.baseRepository, manifest.baseSource?.ref ?? config.baseRef, manifest.baseHead)
  if (base.observed !== manifest.baseHead) {
    if (manifest.baseSource) throw new Error('The tracked base moved after the image manifest was frozen')
    await git(base.mirror, ['merge-base', '--is-ancestor', manifest.baseHead, base.observed],
      'The pinned base commit is not in the configured base ref’s history')
  }
  const baseWorktree = await checkoutDetached(base.mirror, manifest.baseHead, 'base')
  const entries = []
  for (const [index, entry] of manifest.entries.entries()) {
    const { mirror, observed } = await fetchRef(entry.repo, entry.ref, entry.head)
    if (observed !== entry.head) throw new Error(`The fetched ref moved after the manifest was frozen for ${entry.repo}`)
    const worktree = await checkoutDetached(mirror, entry.head, `head-${index}`)
    entries.push({ ...entry, worktree })
  }
  return { baseWorktree, entries }
}

function validateProof(proof, run, manifest) {
  if (proof?.digest !== run.digest || proof.baseHead !== manifest.baseHead ||
      !Array.isArray(proof.results) || proof.results.length !== manifest.entries.length) {
    throw new Error('The build proof does not identify the exact manifest and base')
  }
  const reported = new Map(proof.results.map(item => [keyFor(item ?? {}), item]))
  return manifest.entries.map(entry => {
    const expected = reported.get(keyFor(entry))
    if (expected?.head !== entry.head || !Array.isArray(expected.checks) ||
        expected.checks.length !== entry.checks.length) {
      throw new Error('The build proof does not report all exact heads and named checks')
    }
    const checks = new Map()
    for (const check of expected.checks) {
      if (!entry.checks.includes(check?.name) || typeof check.passed !== 'boolean' || checks.has(check.name)) {
        throw new Error('The build proof checklist is invalid')
      }
      checks.set(check.name, check.passed)
    }
    if (expected.log != null && (typeof expected.log !== 'string' || expected.log.length > 2000)) {
      throw new Error('A proof log reference exceeded the allowed format')
    }
    return { repo: entry.repo, ref: entry.ref, head: entry.head,
      checks: entry.checks.map(name => ({ name, passed: checks.get(name) })), log: expected.log ?? null }
  })
}

async function uploadBuildEvidence(client, config, run, manifest, results, signal) {
  const folder = join(config.outputRoot, run.id)
  if (await realpath(folder) !== folder) throw new Error('The image receipt directory is not a local run directory.')
  const evidence = join(folder, 'receipt.json')
  const receipt = await smallJson(evidence, 'SexOS build receipt')
  const entries = manifest.entries.map(({ repo, ref, head }) => ({ repo, ref, head }))
  if (receipt?.id !== run.id || receipt.digest !== run.digest || receipt.baseHead !== manifest.baseHead ||
      JSON.stringify(receipt.entries) !== JSON.stringify(entries) || results.some(result =>
        result.checks.some(check => receipt.checks?.[check.name] !== check.passed))) {
    throw new Error('The SexOS receipt does not identify this exact manifest.')
  }
  const publish = (path, expected) => uploadFile(client, run.projectId, path, { signal, expected })
  const artifacts = {
    receipt: (await publish(evidence)).id,
    log: (await publish(join(folder, 'build.log'))).id,
  }
  if (receipt.checks?.['boot-image'] === true) {
    if (receipt.image?.name !== 'sexos-boot.img' || !Number.isSafeInteger(receipt.image.size)
        || receipt.image.size <= 0 || !/^[0-9a-f]{64}$/.test(receipt.image.sha256 ?? '')) {
      throw new Error('The SexOS boot image evidence lacks a verified digest.')
    }
    artifacts.bootImage = (await publish(join(folder, 'sexos-boot.img'), receipt.image)).id
  }
  return artifacts
}

async function build(client, config, run, signal) {
  const manifest = freezeManifest(run, config)
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'fax-image-')))
  try {
    const selected = await prepareTrees(config, manifest, scratch, signal)
    const input = join(scratch, 'build-input.json')
    const proof = join(scratch, 'build-proof.json')
    await writeFile(input, JSON.stringify({ version: 1, id: run.id, digest: run.digest,
      baseRepository: config.baseRepository, baseHead: manifest.baseHead, ...selected }), { mode: 0o400 })
    await command(config.build[0], config.build.slice(1), {
      cwd: selected.baseWorktree, env: { ...workerChildEnvironment(config.inheritEnv), FAX_IMAGE_INPUT: input, FAX_IMAGE_PROOF: proof },
      signal, timeout: config.timeoutMs, error: 'The configured image builder did not complete successfully',
    })
    const results = validateProof(await smallJson(proof, 'Image build proof'), run, manifest)
    const artifacts = config.outputRoot ? await uploadBuildEvidence(client, config, run, manifest, results, signal) : undefined
    return { results, artifacts }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

function imageApi(client, projectId, op, args = {}, { timeout = 7000, signal } = {}) {
  return client.request('/api', {
    method: 'POST', timeout, signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'operations', op, projectId, ...args }),
  }).then(response => response.json())
}

async function work(client, config, run, cancellation, claimedAt) {
  cancellation.throwIfAborted()
  if (run?.projectId !== config.projectId || typeof run.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{8,80}$/.test(run.id) || typeof run.claim !== 'string' ||
      !/^[a-zA-Z0-9_-]{43}$/.test(run.claim)) {
    throw new Error('The hub did not return a valid image claim for this project')
  }
  const lease = new AbortController()
  const signal = AbortSignal.any([cancellation, lease.signal])
  const data = { id: run.id, claim: run.claim }
  const expires = (response, started) => Number.isSafeInteger(response.remainingMs)
    ? started + response.remainingMs : performance.now() + (response.expiresAt - Date.now())
  let deadline = expires(run, claimedAt)
  async function renew() {
    while (deadline > performance.now()) {
      const started = performance.now()
      try {
        const result = await imageApi(client, config.projectId, 'image_renew', data,
          { signal, timeout: Math.max(1, Math.min(7000, Math.ceil(deadline - started))) })
        if (result.status !== 'running') throw new Error('The hub did not confirm the image claim')
        deadline = expires(result, started)
        if (deadline > performance.now()) return
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof TypeError || error.name === 'TimeoutError' ||
            [408, 429].includes(error.status) || error.status >= 500)) throw error
        const remaining = deadline - performance.now()
        if (remaining > 0) await sleep(Math.min(1000, remaining), undefined, { signal })
      }
    }
    throw new Error('The last confirmed image claim expired before renewal')
  }
  await renew()
  let inFlight
  const timer = setInterval(() => {
    if (!inFlight) inFlight = renew().catch(() => lease.abort(new Error('Image claim could not be renewed')))
      .finally(() => { inFlight = undefined })
  }, renewMs)
  let proof
  let failure
  try {
    proof = await build(client, config, run, signal)
  } catch (error) {
    failure = error
  } finally {
    clearInterval(timer)
    await inFlight
  }
  signal.throwIfAborted()
  if (failure) {
    const note = failure.message.slice(0, 300)
    await imageApi(client, config.projectId, 'image_fail', { ...data, digest: run.digest, note })
    console.error(note)
    return false
  }
  const completed = await imageApi(client, config.projectId, 'image_finish', { ...data, digest: run.digest, ...proof })
  console.info(`Image ${run.id}: ${completed.status}`)
  if (config.reporting && !completed.moved) {
    try {
      const state = await imageApi(client, config.projectId, 'state')
      const settled = state.images.runs.find(item => item.id === run.id)
      const report = await publishImageChecks(settled, config.reporting)
      console.info(`Image ${run.id}: ${report.published.length} GitHub checks confirmed`)
    } catch (error) {
      console.error(`Image proof is saved. GitHub Checks reporting can be retried for run ${run.id}: ${error.message}`)
      return false
    }
  }
  return completed.status === 'passed'
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, once: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' } } })
  if (values.help) {
    console.log('Usage: node scripts/image-worker.mjs --config /absolute/config.json [--once]')
    return
  }
  if (!values.config || !isAbsolute(values.config)) throw new Error('Set --config to the absolute image-worker configuration path')
  const config = await configFrom(values.config)
  const client = faxClient()
  const cancellation = new AbortController()
  process.once('SIGINT', () => cancellation.abort())
  process.once('SIGTERM', () => cancellation.abort())
  do {
    try {
      const claimedAt = performance.now()
      const { run } = await imageApi(client, config.projectId, 'image_claim')
      if (run && !await work(client, config, run, cancellation.signal, claimedAt) && values.once) process.exitCode = 1
    } catch (error) {
      if (cancellation.signal.aborted) break
      console.error(error.message)
      if (values.once || /^Fax HTTP (401|403)\b/.test(error.message)) {
        process.exitCode = 1
        break
      }
    }
    if (!values.once) await sleep(pollMs, undefined, { signal: cancellation.signal }).catch(() => {})
  } while (!values.once && !cancellation.signal.aborted)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
