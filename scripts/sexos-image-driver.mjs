import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { workerChildEnvironment } from './child-process.mjs'

const commit = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
const supported = new Set(['sexos-build', 'boot-image'])
const within = (parent, child) => {
  const distance = relative(parent, child)
  return distance === '' || (distance !== '..' && !distance.startsWith(`..${sep}`) && !isAbsolute(distance))
}

async function run(file, args, cwd, log, env, capture = false) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', capture ? 'pipe' : log.fd, log.fd] })
    let answer = ''
    child.stdout?.setEncoding('utf8').on('data', data => { answer += data })
    child.on('error', error => reject(new Error(`Could not start ${file}: ${error.code ?? 'unknown error'}`)))
    child.on('close', code => resolveRun({ ok: code === 0, output: answer.trim() }))
  })
}

const limineFiles = ['limine', 'limine-bios-cd.bin', 'limine-uefi-cd.bin', 'limine-bios.sys']

async function stageLimine(base, manifest) {
  if (manifest == null) return undefined
  if (typeof manifest.directory !== 'string' || !isAbsolute(manifest.directory) ||
      Object.keys(manifest.sha256 ?? {}).length !== limineFiles.length) {
    throw new Error('The Limine manifest needs an absolute directory and SHA-256 for each build input.')
  }
  const inputs = []
  for (const name of limineFiles) {
    const source = join(manifest.directory, name)
    const file = await lstat(source)
    if (!file.isFile() || file.size === 0 || file.size > 16 * 1024 ** 2) {
      throw new Error(`Limine input ${name} must be a nonempty regular file under 16 MiB.`)
    }
    const bytes = await readFile(source)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== manifest.sha256[name]) throw new Error(`Limine input ${name} does not match the pinned SHA-256.`)
    inputs.push({ name, bytes, sha256 })
  }
  const target = join(base, 'limine')
  await mkdir(target)
  for (const { name, bytes } of inputs) {
    await writeFile(join(target, name), bytes, { flag: 'wx', mode: name === 'limine' ? 0o700 : 0o600 })
  }
  return Object.fromEntries(inputs.map(({ name, sha256 }) => [name, sha256]))
}

export async function buildSexOSImage(input, outputRoot, proofFile, env = process.env, { limine } = {}) {
  if (input?.version !== 1 || !/^[0-9a-zA-Z_-]{8,80}$/.test(input.id ?? '') || !/^[0-9a-f]{64}$/.test(input.digest ?? '')
      || typeof input.baseRepository !== 'string' || !commit(input.baseHead) || !isAbsolute(input.baseWorktree ?? '')
      || !isAbsolute(outputRoot ?? '') || !isAbsolute(proofFile ?? '')
      || !Array.isArray(input.entries) || input.entries.length < 1 || input.entries.length > 12) {
    throw new Error('Provide a valid image-worker manifest, an absolute output directory, and a proof file.')
  }
  const base = await realpath(input.baseWorktree)
  for (const entry of input.entries) {
    if (entry?.repo !== input.baseRepository || !commit(entry.head) || !isAbsolute(entry.worktree ?? '') ||
        !Array.isArray(entry.checks) || !entry.checks.length || entry.checks.some(name => !supported.has(name))) {
      throw new Error('The SexOS driver builds one repository and supports the sexos-build and boot-image checks.')
    }
  }
  const root = await realpath(outputRoot)
  if (within(base, root)) throw new Error('Keep output outside the source worktree.')
  const output = join(root, input.id)
  await mkdir(output, { mode: 0o700 })
  const hooks = join(output, 'empty-hooks')
  await mkdir(hooks)
  const imagePath = join(output, 'sexos-boot.img')
  const log = await open(join(output, 'build.log'), 'wx', 0o600)
  const buildEnv = workerChildEnvironment(['CARGO_HOME', 'RUSTUP_HOME'], env)
  const gitEnv = { ...buildEnv,
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' }
  // Use an empty config file on both POSIX and Windows instead of a device path.
  gitEnv.GIT_CONFIG_GLOBAL = join(output, 'gitconfig')
  await writeFile(gitEnv.GIT_CONFIG_GLOBAL, '', { mode: 0o600, flag: 'wx' })
  const git = (cwd, args) => run('git', [
    '-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fax image worker', '-c', 'user.email=fax@localhost', ...args,
  ], cwd, log, gitEnv, true)
  let integrationHead = null
  let conflict = false
  let buildPassed = false
  let imagePassed = false
  let image
  let limineDigests
  try {
    const baseHead = await git(base, ['rev-parse', 'HEAD'])
    const clean = await git(base, ['status', '--porcelain'])
    const detached = await git(base, ['symbolic-ref', '-q', 'HEAD'])
    if (baseHead.output !== input.baseHead || !clean.ok || clean.output || detached.ok) {
      throw new Error('The base worktree must be clean and detached at the frozen commit.')
    }
    for (const entry of input.entries) {
      const head = await git(await realpath(entry.worktree), ['rev-parse', 'HEAD'])
      if (head.output !== entry.head) throw new Error('A candidate worktree moved before integration.')
      const merge = await git(base, ['merge', '--no-ff', '-m', `Fax image candidate ${entry.head}`, entry.head])
      if (!merge.ok) {
        await log.write(merge.output + '\n')
        const unmerged = await git(base, ['ls-files', '--unmerged'])
        if (!unmerged.ok || !unmerged.output) throw new Error('The frozen commits could not be integrated. See the build log.')
        await log.write(`Merge conflict integrating ${entry.head}. Build and packaging were skipped.\n`)
        conflict = true
        break
      }
    }
    if (!conflict) {
      const integrated = await git(base, ['rev-parse', 'HEAD'])
      if (!integrated.ok || !commit(integrated.output)) throw new Error('Could not identify the integration commit.')
      integrationHead = integrated.output
      limineDigests = await stageLimine(base, limine)
      buildPassed = (await run('bash', ['./scripts/entrypoint_build.sh'], base, log, buildEnv)).ok
    }
    if (buildPassed) {
      imagePassed = (await run('python3', ['scripts/make_boot_image.py', '--root', 'iso_root', '--out', imagePath], base, log, buildEnv)).ok
      if (imagePassed) {
        const file = await stat(imagePath)
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(imagePath)) hash.update(chunk)
        image = { name: 'sexos-boot.img', size: file.size, sha256: hash.digest('hex') }
        imagePassed = file.size > 0
      }
    }
  } finally {
    await log.close()
  }
  const checks = { 'sexos-build': buildPassed, 'boot-image': imagePassed }
  const format = { id: input.id, digest: input.digest, baseHead: input.baseHead, integrationHead,
    entries: input.entries.map(({ repo, ref, head }) => ({ repo, ref, head })), limine: limineDigests, checks, image: image ?? null }
  await writeFile(join(output, 'receipt.json'), JSON.stringify(format, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  const results = input.entries.map(({ repo, ref, head, checks: names }) => ({
    repo, ref, head, checks: names.map(name => ({ name, passed: checks[name] })), log: `Local build receipt ${input.id}/build.log`,
  }))
  await writeFile(proofFile, JSON.stringify({ digest: input.digest, baseHead: input.baseHead, results }), { mode: 0o600, flag: 'wx' })
  return format
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  async function main() {
    const { values } = parseArgs({ options: { out: { type: 'string' }, 'limine-manifest': { type: 'string' } } })
    const manifest = values['limine-manifest']
    if (!values.out || (manifest && !isAbsolute(manifest))) {
      throw new Error('Usage: node sexos-image-driver.mjs --out /absolute/results [--limine-manifest /absolute/limine.json]')
    }
    const limine = manifest ? JSON.parse(await readFile(manifest, 'utf8')) : undefined
    const input = JSON.parse(await readFile(process.env.FAX_IMAGE_INPUT, 'utf8'))
    const receipt = await buildSexOSImage(input, values.out, process.env.FAX_IMAGE_PROOF, process.env, { limine })
    console.log(`Retained SexOS build receipt under ${receipt.id}.`)
  }
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
